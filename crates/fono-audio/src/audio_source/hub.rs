use super::capture::{Input, StopQueue};
use super::owner::run_owner;
use super::{ring::SampleRing, AudioCursor, AudioPacket};
use crate::error::{AudioError, AudioResult};
use crossbeam_channel::{bounded, Sender};
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct AudioConfig {
    pub(super) device_id: Option<String>,
    pub(super) sample_rate: u32,
}
type Subscriber = (Sender<AudioPacket>, Arc<AtomicBool>);

pub(super) struct Dispatch {
    pub(super) stop_queue: StopQueue,
    pub(super) subscribers: BTreeMap<u64, Subscriber>,
    pub(super) ring: SampleRing,
    pub(super) last_error: Option<String>,
}
pub(super) type SharedDispatch = Arc<Mutex<Dispatch>>;

#[derive(Debug, Clone, Serialize)]
pub struct AudioHubDiagnostics {
    pub cursor: AudioCursor,
    pub dropped_capture_packets: u64,
    pub dropped_subscriber_packets: u64,
    pub last_error: Option<String>,
}

#[derive(Clone)]
pub struct AudioHub {
    inner: Arc<HubInner>,
}
struct HubInner {
    output_gate: RwLock<()>,
    commands: Sender<Command>,
    dispatch: SharedDispatch,
    next_id: AtomicU64,
    dropped: Arc<AtomicU64>,
    subscriber_dropped: Arc<AtomicU64>,
    thread: Mutex<Option<JoinHandle<()>>>,
}
pub(super) enum Command {
    Ensure {
        config: AudioConfig,
        response: Sender<AudioResult<()>>,
    },
    StopIfUnused,
    Shutdown {
        response: Sender<()>,
    },
}
pub struct AudioSubscription {
    id: u64,
    inner: Arc<HubInner>,
    interrupted: Arc<AtomicBool>,
    capture_dropped_at_start: AtomicU64,
    worker: Option<JoinHandle<()>>,
}

impl AudioHub {
    pub const MAX_SUBSCRIBERS: usize = 4;
    pub fn new() -> Self {
        let (commands, receiver) = bounded(8);
        let dispatch = Arc::new(Mutex::new(Dispatch {
            stop_queue: StopQueue::default(),
            subscribers: BTreeMap::new(),
            ring: SampleRing::new(240_000),
            last_error: None,
        }));
        let dropped = Arc::new(AtomicU64::new(0));
        let subscriber_dropped = Arc::new(AtomicU64::new(0));
        let owner_dispatch = dispatch.clone();
        let owner_dropped = dropped.clone();
        let owner_subscriber_dropped = subscriber_dropped.clone();
        let thread = thread::spawn(move || {
            run_owner(
                receiver,
                owner_dispatch,
                owner_dropped,
                owner_subscriber_dropped,
            )
        });
        Self {
            inner: Arc::new(HubInner {
                output_gate: RwLock::new(()),
                commands,
                dispatch,
                next_id: AtomicU64::new(1),
                dropped,
                subscriber_dropped,
                thread: Mutex::new(Some(thread)),
            }),
        }
    }
    pub fn subscribe<F>(
        &self,
        device_id: Option<&str>,
        sample_rate: u32,
        callback: F,
    ) -> AudioResult<AudioSubscription>
    where
        F: Fn(&[i16]) + Send + Sync + 'static,
    {
        self.subscribe_packets(device_id, sample_rate, move |packet| {
            callback(&packet.samples)
        })
    }
    /// Run a short synchronous output only while no input subscriber exists.
    /// New subscribers wait until output (including its silent tail) ends.
    /// This gate is never acquired by a real-time input callback.
    pub fn with_idle_output<T>(&self, output: impl FnOnce() -> T) -> Option<T> {
        let _output = self.inner.output_gate.try_write()?;
        if !self.inner.dispatch.lock().subscribers.is_empty() {
            return None;
        }
        Some(output())
    }
    pub fn subscribe_packets<F>(
        &self,
        device_id: Option<&str>,
        sample_rate: u32,
        callback: F,
    ) -> AudioResult<AudioSubscription>
    where
        F: Fn(AudioPacket) + Send + Sync + 'static,
    {
        self.subscribe_impl(device_id, sample_rate, None, callback)
    }
    /// Register live delivery and replay the retained tail under one dispatch
    /// lock. Replay and subsequent packets use the same FIFO and sample clock.
    pub fn subscribe_packets_from<F>(
        &self,
        device_id: Option<&str>,
        sample_rate: u32,
        cursor: AudioCursor,
        callback: F,
    ) -> AudioResult<AudioSubscription>
    where
        F: Fn(AudioPacket) + Send + Sync + 'static,
    {
        self.subscribe_impl(device_id, sample_rate, Some(cursor), callback)
    }
    fn subscribe_impl<F>(
        &self,
        device_id: Option<&str>,
        sample_rate: u32,
        cursor: Option<AudioCursor>,
        callback: F,
    ) -> AudioResult<AudioSubscription>
    where
        F: Fn(AudioPacket) + Send + Sync + 'static,
    {
        let capture_dropped_at_start = self.inner.dropped.load(Ordering::Relaxed);
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = bounded::<AudioPacket>(2048);
        let interrupted = Arc::new(AtomicBool::new(false));
        // Reserve before Ensure so a second device cannot replace a live input.
        {
            let _input = self.inner.output_gate.read();
            let mut dispatch = self.inner.dispatch.lock();
            if dispatch.subscribers.len() >= Self::MAX_SUBSCRIBERS {
                return Err(AudioError::Audio("audio subscriber limit reached".into()));
            }
            dispatch
                .subscribers
                .insert(id, (tx.clone(), interrupted.clone()));
        }
        let (response, response_rx) = bounded(1);
        let config = AudioConfig {
            device_id: device_id.map(str::to_owned),
            sample_rate,
        };
        let result = self
            .inner
            .commands
            .send(Command::Ensure { config, response })
            .map_err(|_| AudioError::Audio("audio owner is unavailable".into()))
            .and_then(|_| {
                response_rx
                    .recv_timeout(Duration::from_secs(5))
                    .map_err(|_| AudioError::Audio("audio input initialization timed out".into()))?
            });
        if let Err(error) = result {
            self.inner.dispatch.lock().subscribers.remove(&id);
            let _ = self.inner.commands.try_send(Command::StopIfUnused);
            return Err(error);
        }
        if let Some(cursor) = cursor {
            let mut dispatch = self.inner.dispatch.lock();
            // Packets queued between reserve and replay are superseded by ring.
            while rx.try_recv().is_ok() {}
            match dispatch.ring.since(cursor) {
                Ok(packets) => {
                    for packet in packets {
                        if tx.try_send(packet).is_err() {
                            dispatch.subscribers.remove(&id);
                            return Err(AudioError::Audio(
                                "handoff queue capacity exceeded".into(),
                            ));
                        }
                    }
                }
                Err(message) => {
                    dispatch.subscribers.remove(&id);
                    let _ = self.inner.commands.try_send(Command::StopIfUnused);
                    return Err(AudioError::Audio(message));
                }
            }
        }
        drop(tx);
        let worker = thread::spawn(move || {
            while let Ok(packet) = rx.recv() {
                callback(packet);
            }
        });
        Ok(AudioSubscription {
            id,
            inner: self.inner.clone(),
            interrupted,
            capture_dropped_at_start: AtomicU64::new(capture_dropped_at_start),
            worker: Some(worker),
        })
    }
    pub fn cursor(&self) -> AudioCursor {
        self.inner.dispatch.lock().ring.cursor
    }
    pub fn snapshot_since(&self, cursor: AudioCursor) -> AudioResult<Vec<AudioPacket>> {
        self.inner
            .dispatch
            .lock()
            .ring
            .since(cursor)
            .map_err(AudioError::Audio)
    }
    pub fn diagnostics(&self) -> AudioHubDiagnostics {
        let dispatch = self.inner.dispatch.lock();
        AudioHubDiagnostics {
            cursor: dispatch.ring.cursor,
            dropped_capture_packets: self.inner.dropped.load(Ordering::Relaxed),
            dropped_subscriber_packets: self.inner.subscriber_dropped.load(Ordering::Relaxed),
            last_error: dispatch.last_error.clone(),
        }
    }
    pub fn shutdown(&self) {
        let Some(thread) = self.inner.thread.lock().take() else {
            return;
        };
        let (response, rx) = bounded(1);
        if self
            .inner
            .commands
            .send(Command::Shutdown { response })
            .is_ok()
        {
            let _ = rx.recv_timeout(Duration::from_secs(2));
        }
        let _ = thread.join();
    }
}
impl Default for AudioHub {
    fn default() -> Self {
        Self::new()
    }
}
impl AudioSubscription {
    /// A source disconnect or queue overflow belongs to this subscriber only.
    /// Reopening the physical stream must not erase an earlier interruption.
    pub fn interrupted(&self) -> bool {
        self.interrupted.load(Ordering::Acquire)
    }

    /// Put an exact Stop boundary behind packets accepted by the callback.
    /// Drop joins the subscriber worker after queued audio has been delivered.
    /// A dead capture worker must never leave Stop waiting for the device.
    pub fn finish_recording(self) -> (u64, bool) {
        let (done, wait) = bounded(1);
        let dispatch = self.inner.dispatch.clone();
        let id = self.id;
        let stop = Input::Stop(Box::new(move |resampler| {
            let (sample_rate, tail) = resampler.recording_tail();
            let mut d = dispatch.lock();
            if let Some((subscriber, gap)) = d.subscribers.remove(&id) {
                if !tail.is_empty() {
                    let cursor = d.ring.cursor;
                    let packet = AudioPacket {
                        start_sample: cursor.sample,
                        end_sample: cursor.sample + tail.len() as u64,
                        epoch: cursor.epoch,
                        sample_rate,
                        samples: tail.into(),
                    };
                    if subscriber.try_send(packet).is_err() {
                        gap.store(true, Ordering::Release);
                    }
                }
                let _ = done.try_send(());
            }
        }));
        let queued = self
            .inner
            .dispatch
            .lock()
            .stop_queue
            .upgrade()
            .is_some_and(|queue| queue.try_send(stop).is_ok());
        let drops = self.dropped_capture_packets();
        let drained = queued && wait.recv_timeout(Duration::from_millis(350)).is_ok();
        if !drained {
            tracing::warn!("could not confirm the recording tail before stop");
        }
        (drops, !drained || self.interrupted())
    }

    /// Physical input packets lost while this subscription was active.
    /// Read before dropping the subscription to preserve per-recording evidence.
    /// Losses from earlier subscriptions are excluded; a counter reset rebases
    /// this measurement instead of fabricating a large packet-loss count.
    pub fn dropped_capture_packets(&self) -> u64 {
        let baseline = self.capture_dropped_at_start.load(Ordering::Relaxed);
        let current = self.inner.dropped.load(Ordering::Relaxed);
        match super::capture_loss_delta(baseline, current) {
            Some(count) => count,
            None => {
                let _ = self.capture_dropped_at_start.compare_exchange(
                    baseline,
                    current,
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                );
                0
            }
        }
    }
}
impl Drop for HubInner {
    fn drop(&mut self) {
        if let Some(thread) = self.thread.get_mut().take() {
            let (response, rx) = bounded(1);
            if self.commands.send(Command::Shutdown { response }).is_ok() {
                let _ = rx.recv_timeout(Duration::from_secs(2));
            }
            let _ = thread.join();
        }
    }
}
impl Drop for AudioSubscription {
    fn drop(&mut self) {
        self.inner.dispatch.lock().subscribers.remove(&self.id);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        let _ = self.inner.commands.try_send(Command::StopIfUnused);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_is_skipped_for_an_existing_or_reserved_input() {
        let hub = AudioHub::new();
        let (tx, _rx) = bounded(1);
        hub.inner
            .dispatch
            .lock()
            .subscribers
            .insert(73, (tx, Arc::default()));
        assert_eq!(
            hub.with_idle_output(|| panic!("a cue must not enter capture")),
            None::<()>
        );
        hub.inner.dispatch.lock().subscribers.remove(&73);
        assert_eq!(hub.with_idle_output(|| 42), Some(42));
    }

    #[test]
    fn output_finishes_before_a_new_input_can_register() {
        let hub = AudioHub::new();
        let inner = hub.inner.clone();
        let (entered, receiver) = std::sync::mpsc::channel();
        let worker = hub
            .with_idle_output(|| {
                assert_eq!(hub.with_idle_output(|| 99), None);
                let worker = thread::spawn(move || {
                    let _input = inner.output_gate.read();
                    entered.send(()).unwrap();
                });
                assert!(receiver.recv_timeout(Duration::from_millis(30)).is_err());
                worker
            })
            .unwrap();
        receiver.recv_timeout(Duration::from_secs(1)).unwrap();
        worker.join().unwrap();
    }
    #[test]
    fn shutdown_is_idempotent() {
        let hub = AudioHub::new();
        hub.shutdown();
        hub.shutdown();
    }
    #[test]
    fn clone_drop_does_not_shutdown_the_owner() {
        let hub = AudioHub::new();
        drop(hub.clone());
        assert!(hub.inner.thread.lock().is_some());
    }

    fn subscription_at(hub: &AudioHub, baseline: u64) -> AudioSubscription {
        AudioSubscription {
            id: 0,
            inner: hub.inner.clone(),
            interrupted: Arc::default(),
            capture_dropped_at_start: AtomicU64::new(baseline),
            worker: None,
        }
    }

    #[test]
    fn stop_drains_the_physical_queue_and_filter_tail_without_touching_the_next_packet() {
        use crate::audio_source::resample::StreamingResampler;
        let hub = AudioHub::new();
        let subscription = subscription_at(&hub, 0);
        let (tx, rx) = bounded(4);
        let tx = Arc::new(tx);
        let (frames, output) = bounded(4);
        {
            let mut d = hub.inner.dispatch.lock();
            d.stop_queue = Arc::downgrade(&tx);
            d.subscribers
                .insert(0, (frames, subscription.interrupted.clone()));
        }
        tx.try_send(Input::Samples(vec![701; 4800])).unwrap();
        let dispatch = hub.inner.dispatch.clone();
        let worker = thread::spawn(move || {
            let mut filter = StreamingResampler::new(48000, 16000);
            let mut out = Vec::new();
            let mut continuous = Vec::new();
            for _ in 0..3 {
                match rx.recv_timeout(Duration::from_secs(2)).unwrap() {
                    Input::Samples(raw) => {
                        filter.process(&raw, &mut out);
                        continuous.extend_from_slice(&out);
                        let mut d = dispatch.lock();
                        let packet = d.ring.push(&out, 16000);
                        for (s, _) in d.subscribers.values() {
                            s.send(packet.clone()).unwrap();
                        }
                    }
                    Input::Stop(f) => f(&filter),
                }
            }
            continuous
        });
        assert_eq!(subscription.finish_recording(), (0, false));
        tx.try_send(Input::Samples(vec![902; 4800])).unwrap();
        let continuous = worker.join().unwrap();
        let recording = output
            .try_iter()
            .flat_map(|p| p.samples.to_vec())
            .collect::<Vec<_>>();
        let mut reference = StreamingResampler::new(48000, 16000);
        let mut first = Vec::new();
        reference.process(&[701; 4800], &mut first);
        let mut tail = Vec::new();
        reference.clone().finish(&mut tail);
        assert!(!tail.is_empty());
        assert_eq!(recording, [first.clone(), tail].concat());
        let mut next = Vec::new();
        reference.process(&[902; 4800], &mut next);
        assert_eq!(continuous, [first, next].concat());
    }

    #[test]
    fn stop_reports_missing_input_instead_of_silently_losing_queued_audio() {
        let hub = AudioHub::new();
        assert_eq!(subscription_at(&hub, 0).finish_recording(), (0, true));
    }

    #[test]
    fn subscription_capture_losses_exclude_previous_recordings() {
        let hub = AudioHub::new();
        hub.inner.dropped.store(12, Ordering::Relaxed);
        let subscription = subscription_at(&hub, 12);
        assert_eq!(subscription.dropped_capture_packets(), 0);
        hub.inner.dropped.fetch_add(1, Ordering::Relaxed);
        assert_eq!(subscription.dropped_capture_packets(), 1);
        assert_eq!(hub.diagnostics().dropped_capture_packets, 13);
    }

    #[test]
    fn subscription_capture_losses_handle_counter_wrap_and_reset() {
        let hub = AudioHub::new();
        let wrapped = subscription_at(&hub, u64::MAX - 1);
        hub.inner.dropped.store(1, Ordering::Relaxed);
        assert_eq!(wrapped.dropped_capture_packets(), 3);
        let reset = subscription_at(&hub, 100);
        hub.inner.dropped.store(0, Ordering::Relaxed);
        assert_eq!(reset.dropped_capture_packets(), 0);
        hub.inner.dropped.store(1, Ordering::Relaxed);
        assert_eq!(reset.dropped_capture_packets(), 1);
    }
}
