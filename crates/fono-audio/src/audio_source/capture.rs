use super::{
    convert::{convert_to_i16, mix_to_mono, sample_format_priority},
    resample::StreamingResampler,
};
use crate::error::{AudioError, AudioResult};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, SampleRate};
use crossbeam_channel::bounded;
use std::collections::VecDeque;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const POOL_SIZE: usize = 128;
const MAX_INTERLEAVED_SAMPLES: usize = 65_536;
// Absorb short scheduling stalls without allocating in the callback. A burst
// is a discontinuity, not a reason to abandon the remaining microphone input.
const INPUT_TIMEOUT: Duration = Duration::from_secs(2);
const CAPTURE_LOSS_WINDOW: Duration = Duration::from_secs(2);
const MAX_TOLERATED_CAPTURE_LOSSES: u64 = 8;

struct CaptureLossMonitor {
    observed: u64,
    recent: VecDeque<(Duration, u64)>,
    recent_dropped: u64,
}

impl CaptureLossMonitor {
    fn new(observed: u64) -> Self {
        Self {
            observed,
            recent: VecDeque::with_capacity(MAX_TOLERATED_CAPTURE_LOSSES as usize),
            recent_dropped: 0,
        }
    }

    fn observe(&mut self, total_dropped: u64, elapsed: Duration) -> (u64, u64) {
        while let Some(&(at, count)) = self.recent.front() {
            if elapsed.saturating_sub(at) < CAPTURE_LOSS_WINDOW {
                break;
            }
            self.recent.pop_front();
            self.recent_dropped -= count;
        }
        let newly_dropped = super::capture_loss_delta(self.observed, total_dropped).unwrap_or(0);
        self.observed = total_dropped;
        self.recent_dropped = self.recent_dropped.saturating_add(newly_dropped);
        // Report each burst once and re-arm for subsequent loss, keeping history bounded.
        if newly_dropped > 0 && self.recent_dropped <= MAX_TOLERATED_CAPTURE_LOSSES {
            self.recent.push_back((elapsed, newly_dropped));
        }
        let recent = self.recent_dropped;
        if recent > MAX_TOLERATED_CAPTURE_LOSSES {
            self.recent.clear();
            self.recent_dropped = 0;
        }
        (newly_dropped, recent)
    }
}

// Stop is ordered with physical packets. Only the non-RT subscriber creates
// a fence. The device callback still just fills and enqueues pooled buffers.
pub(super) enum Input {
    Samples(Vec<i16>),
    Stop(Box<dyn FnOnce(&StreamingResampler) + Send>),
}

pub(super) type StopQueue = std::sync::Weak<crossbeam_channel::Sender<Input>>;

pub struct AudioStream {
    pub(super) stop_queue: StopQueue,
    stream: Option<cpal::Stream>,
    stopped: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}
impl AudioStream {
    pub(super) fn needs_reopen(&self) -> bool {
        self.worker.as_ref().is_some_and(JoinHandle::is_finished)
    }

    pub fn start<F>(
        device_id: Option<&str>,
        target_sample_rate: u32,
        on_frames: F,
    ) -> AudioResult<Self>
    where
        F: FnMut(&[i16]) + Send + 'static,
    {
        Self::start_with_errors(
            device_id,
            target_sample_rate,
            on_frames,
            |message| tracing::error!(%message,"audio input failed"),
            Arc::new(AtomicU64::new(0)),
        )
    }
    pub(super) fn start_with_errors<F, E>(
        device_id: Option<&str>,
        target_sample_rate: u32,
        mut on_frames: F,
        mut on_error: E,
        dropped: Arc<AtomicU64>,
    ) -> AudioResult<Self>
    where
        F: FnMut(&[i16]) + Send + 'static,
        E: FnMut(String) + Send + 'static,
    {
        if target_sample_rate == 0 {
            return Err(AudioError::Audio("zero sample rate".into()));
        }
        let host = cpal::default_host();
        let device = match device_id {
            Some(id) => host
                .input_devices()?
                .find(|d| d.name().ok().as_deref() == Some(id))
                .ok_or_else(|| AudioError::Audio(format!("device not found: {id}")))?,
            None => host
                .default_input_device()
                .ok_or_else(|| AudioError::Audio("no default input device".into()))?,
        };
        let supported: Vec<_> = device.supported_input_configs()?.collect();
        let range = supported
            .iter()
            .min_by_key(|config| {
                let min = config.min_sample_rate().0;
                let max = config.max_sample_rate().0;
                let distance = if min <= target_sample_rate && target_sample_rate <= max {
                    0
                } else {
                    min.abs_diff(target_sample_rate)
                        .min(max.abs_diff(target_sample_rate))
                };
                (
                    usize::from(config.channels() != 1),
                    distance,
                    sample_format_priority(config.sample_format()),
                )
            })
            .ok_or_else(|| AudioError::Audio("no supported input config".into()))?;
        let rate = target_sample_rate.clamp(range.min_sample_rate().0, range.max_sample_rate().0);
        let supported_config = (*range).with_sample_rate(SampleRate(rate));
        let channels = supported_config.channels() as usize;
        let format = supported_config.sample_format();
        let config: cpal::StreamConfig = supported_config.into();
        let (pool_tx, pool_rx) = bounded::<Vec<i16>>(POOL_SIZE);
        for _ in 0..POOL_SIZE {
            pool_tx
                .send(Vec::with_capacity(MAX_INTERLEAVED_SAMPLES))
                .unwrap();
        }
        // Reserve space for stop fences even when every sample buffer is in use.
        let (raw_tx, raw_rx) = bounded::<Input>(POOL_SIZE + super::AudioHub::MAX_SUBSCRIBERS);
        let raw_tx = Arc::new(raw_tx);
        let stop_queue = Arc::downgrade(&raw_tx);
        let (error_tx, error_rx) = bounded::<()>(1);
        let callback_pool = pool_tx.clone();
        let worker_dropped = dropped.clone();
        let stream = device.build_input_stream_raw(
            &config,
            format,
            move |data: &cpal::Data, _| {
                let sample_bytes = match format {
                    SampleFormat::I8 | SampleFormat::U8 => 1,
                    SampleFormat::I16 | SampleFormat::U16 => 2,
                    SampleFormat::I32 | SampleFormat::U32 | SampleFormat::F32 => 4,
                    _ => 8,
                };
                if data.bytes().len() / sample_bytes > MAX_INTERLEAVED_SAMPLES {
                    dropped.fetch_add(1, Ordering::Relaxed);
                    return;
                }
                if let Ok(mut buffer) = pool_rx.try_recv() {
                    convert_to_i16(data, format, &mut buffer);
                    if let Err(error) = raw_tx.try_send(Input::Samples(buffer)) {
                        dropped.fetch_add(1, Ordering::Relaxed);
                        if let Input::Samples(buffer) = error.into_inner() {
                            let _ = callback_pool.try_send(buffer);
                        }
                    }
                } else {
                    dropped.fetch_add(1, Ordering::Relaxed);
                }
            },
            move |_| {
                let _ = error_tx.try_send(());
            },
            None,
        )?;
        let initial_dropped = worker_dropped.load(Ordering::Relaxed);
        stream.play()?;
        let stopped = Arc::new(AtomicBool::new(false));
        let stop = stopped.clone();
        let worker = thread::spawn(move || {
            let started = Instant::now();
            let mut last_packet = started;
            let mut losses = CaptureLossMonitor::new(initial_dropped);
            let mut mono = Vec::with_capacity(MAX_INTERLEAVED_SAMPLES);
            let mut resampler = StreamingResampler::new(rate, target_sample_rate);
            let mut output = Vec::with_capacity(resampler.output_capacity(MAX_INTERLEAVED_SAMPLES));
            while !stop.load(Ordering::Acquire) {
                let (newly_dropped, recent_dropped) =
                    losses.observe(worker_dropped.load(Ordering::Relaxed), started.elapsed());
                if recent_dropped > MAX_TOLERATED_CAPTURE_LOSSES {
                    tracing::warn!(recent_dropped, "audio input overrun; continuing capture");
                } else if newly_dropped > 0 {
                    tracing::warn!(
                        newly_dropped,
                        recent_dropped,
                        "audio capture degraded: input packets were lost"
                    );
                }
                // Drain already queued packets before giving the device back to
                // its owner. Never treat actual silence (packets of zeros) as a stall.
                if raw_rx.is_empty() {
                    if error_rx.try_recv().is_ok() {
                        on_error("audio input stream failed".into());
                        break;
                    }
                    if last_packet.elapsed() >= INPUT_TIMEOUT {
                        on_error("audio input stopped delivering frames".into());
                        break;
                    }
                }
                match raw_rx.recv_timeout(Duration::from_millis(20)) {
                    Ok(Input::Stop(finish)) => finish(&resampler),
                    Ok(Input::Samples(mut raw)) => {
                        last_packet = Instant::now();
                        let input = if channels == 1 {
                            &raw[..]
                        } else {
                            mix_to_mono(&raw, channels, &mut mono);
                            &mono[..]
                        };
                        resampler.process(input, &mut output);
                        if !output.is_empty() {
                            on_frames(&output);
                        }
                        raw.clear();
                        let _ = pool_tx.try_send(raw);
                    }
                    Err(crossbeam_channel::RecvTimeoutError::Timeout) => {}
                    Err(crossbeam_channel::RecvTimeoutError::Disconnected) => {
                        on_error("audio input disconnected".into());
                        break;
                    }
                }
            }
        });
        Ok(Self {
            stop_queue,
            stream: Some(stream),
            stopped,
            worker: Some(worker),
        })
    }
}

impl Drop for AudioStream {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        self.stream.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolated_drop_is_counted_without_stopping_capture() {
        let dropped = AtomicU64::new(12);
        let mut losses = CaptureLossMonitor::new(dropped.load(Ordering::Relaxed));
        dropped.fetch_add(1, Ordering::Relaxed);
        let (newly_dropped, recent) =
            losses.observe(dropped.load(Ordering::Relaxed), Duration::from_millis(20));
        assert_eq!(newly_dropped, 1);
        assert_eq!(dropped.load(Ordering::Relaxed), 13);
        assert!(recent <= MAX_TOLERATED_CAPTURE_LOSSES);
        assert_eq!(losses.observe(13, Duration::from_millis(40)), (0, 1));
        assert_eq!(losses.observe(13, Duration::from_secs(3)), (0, 0));
    }

    #[test]
    fn sustained_packet_loss_marks_a_gap_and_rearms() {
        let mut losses = CaptureLossMonitor::new(0);
        for count in 1..=MAX_TOLERATED_CAPTURE_LOSSES {
            let (_, recent) = losses.observe(count, Duration::from_millis(count * 100));
            assert!(recent <= MAX_TOLERATED_CAPTURE_LOSSES);
        }
        let (_, recent) = losses.observe(9, Duration::from_millis(900));
        assert!(recent > MAX_TOLERATED_CAPTURE_LOSSES);
        assert_eq!(losses.observe(9, Duration::from_millis(910)), (0, 0));
        assert_eq!(losses.observe(10, Duration::from_millis(920)), (1, 1));
    }

    #[test]
    fn separated_loss_bursts_do_not_accumulate_forever() {
        let mut losses = CaptureLossMonitor::new(0);
        assert_eq!(losses.observe(8, Duration::ZERO), (8, 8));
        assert_eq!(losses.observe(9, CAPTURE_LOSS_WINDOW), (1, 1));
        assert!(losses.recent.len() <= MAX_TOLERATED_CAPTURE_LOSSES as usize);
    }

    #[test]
    fn a_large_loss_after_stall_is_counted_without_poisoning_following_frames() {
        let mut losses = CaptureLossMonitor::new(10);
        assert_eq!(losses.observe(110, Duration::from_secs(5)), (100, 100));
        assert!(losses.recent.is_empty());
        assert_eq!(losses.observe(110, Duration::from_secs(6)), (0, 0));
    }

    #[test]
    fn cumulative_counter_wrap_is_counted_and_reset_is_rebased() {
        let mut wrapped = CaptureLossMonitor::new(u64::MAX - 1);
        assert_eq!(wrapped.observe(1, Duration::ZERO), (3, 3));
        let mut reset = CaptureLossMonitor::new(100);
        assert_eq!(reset.observe(0, Duration::ZERO), (0, 0));
        assert_eq!(reset.observe(1, Duration::from_millis(20)), (1, 1));
    }
}
