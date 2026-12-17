use super::{
    hub::{AudioConfig, Command, SharedDispatch},
    AudioStream,
};
use crate::error::{AudioError, AudioResult};
use crossbeam_channel::{Receiver, RecvTimeoutError};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::Duration;
pub(super) fn run_owner(
    rx: Receiver<Command>,
    dispatch: SharedDispatch,
    dropped: Arc<AtomicU64>,
    subscriber_dropped: Arc<AtomicU64>,
) {
    serve(
        rx,
        dispatch.clone(),
        |config| {
            start_stream(
                config,
                dispatch.clone(),
                dropped.clone(),
                subscriber_dropped.clone(),
            )
        },
        AudioStream::needs_reopen,
    );
}

fn serve<S>(
    rx: Receiver<Command>,
    dispatch: SharedDispatch,
    mut open: impl FnMut(&AudioConfig) -> AudioResult<S>,
    finished: impl Fn(&S) -> bool,
) {
    let mut active: Option<(AudioConfig, Option<S>)> = None;
    let mut epoch = 0;
    loop {
        // CPAL streams must be closed and opened on this thread. Keep the
        // subscriptions (including the dictation writer) across reconnects.
        let command = if let Some((config, stream)) = active.as_mut() {
            let wait = Duration::from_millis(if stream.is_some() { 200 } else { 1000 });
            match rx.recv_timeout(wait) {
                Ok(command) => command,
                Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) => {
                    if dispatch.lock().subscribers.is_empty() {
                        active.take();
                    } else if stream.as_ref().map_or(true, &finished) {
                        stream.take();
                        epoch += 1;
                        {
                            let mut d = dispatch.lock();
                            for (_, gap) in d.subscribers.values() {
                                gap.store(true, Ordering::Release);
                            }
                            d.ring.reset(epoch, config.sample_rate);
                            d.last_error = None;
                        }
                        match open(config) {
                            Ok(new_stream) => {
                                tracing::info!("audio input reopened for current subscribers");
                                *stream = Some(new_stream);
                            }
                            Err(_) => {
                                dispatch.lock().last_error =
                                    Some("audio input unavailable; reconnecting".into());
                            }
                        }
                    }
                    continue;
                }
            }
        } else {
            let Ok(command) = rx.recv() else { break };
            command
        };
        match command {
            Command::Ensure { config, response } => {
                let existing_error = dispatch.lock().last_error.clone();
                let result = if active.as_ref().is_some_and(|(c, s)| {
                    c == &config && s.as_ref().is_some_and(|stream| !finished(stream))
                }) && existing_error.is_none()
                {
                    Ok(())
                } else if active.is_some() && dispatch.lock().subscribers.len() > 1 {
                    Err(AudioError::Audio(existing_error.unwrap_or_else(|| {
                        "consumers requested different audio inputs".into()
                    })))
                } else {
                    active.take();
                    epoch += 1;
                    {
                        let mut d = dispatch.lock();
                        d.ring.reset(epoch, config.sample_rate);
                        d.last_error = None;
                    }
                    open(&config).map(|stream| active = Some((config, Some(stream))))
                };
                let _ = response.send(result);
            }
            Command::StopIfUnused => {
                if dispatch.lock().subscribers.is_empty() {
                    active.take();
                }
            }
            Command::Shutdown { response } => {
                active.take();
                dispatch.lock().subscribers.clear();
                let _ = response.send(());
                break;
            }
        }
    }
}
fn start_stream(
    config: &AudioConfig,
    dispatch: SharedDispatch,
    dropped: Arc<AtomicU64>,
    subscriber_dropped: Arc<AtomicU64>,
) -> AudioResult<AudioStream> {
    let rate = config.sample_rate;
    let errors = dispatch.clone();
    let stream_dispatch = dispatch.clone();
    let stream = AudioStream::start_with_errors(
        config.device_id.as_deref(),
        rate,
        move |samples| {
            let mut d = dispatch.lock();
            let packet = d.ring.push(samples, rate);
            let mut overflow = false;
            for (subscriber, gap) in d.subscribers.values() {
                if subscriber.try_send(packet.clone()).is_err() {
                    gap.store(true, Ordering::Release);
                    subscriber_dropped.fetch_add(1, Ordering::Relaxed);
                    overflow = true;
                }
            }
            if overflow {
                d.last_error = Some("audio consumer overflow: frames were lost".into());
            }
        },
        move |message| {
            let mut d = errors.lock();
            for (_, gap) in d.subscribers.values() {
                gap.store(true, Ordering::Release);
            }
            d.last_error = Some(message);
            tracing::warn!("audio input interrupted; owner will reopen it");
        },
        dropped,
    )?;
    stream_dispatch.lock().stop_queue = stream.stop_queue.clone();
    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio_source::{hub::Dispatch, ring::SampleRing};
    use std::sync::atomic::AtomicBool;

    #[test]
    fn disconnected_source_reopens_after_failed_attempt_and_keeps_the_subscriber() {
        let (cmd, rx) = crossbeam_channel::bounded(4);
        let (frames, read) = crossbeam_channel::bounded(4);
        let gap = Arc::new(AtomicBool::default());
        let d = Arc::new(parking_lot::Mutex::new(Dispatch {
            stop_queue: Default::default(),
            subscribers: [(11, (frames, gap.clone()))].into_iter().collect(),
            ring: SampleRing::new(16000),
            last_error: None,
        }));
        let thread = std::thread::spawn(move || {
            let mut tries = 0;
            serve(
                rx,
                d.clone(),
                |config| {
                    tries += 1;
                    assert_eq!(config.device_id.as_deref(), Some("fixture"));
                    if tries == 2 {
                        return Err(AudioError::Audio("unavailable".into()));
                    }
                    let mut hub = d.lock();
                    let packet = hub.ring.push(&[tries], config.sample_rate);
                    hub.subscribers[&11].0.send(packet).unwrap();
                    Ok(tries == 1)
                },
                |disconnected| *disconnected,
            );
        });
        let (response, started) = crossbeam_channel::bounded(1);
        cmd.send(Command::Ensure {
            config: AudioConfig {
                device_id: Some("fixture".into()),
                sample_rate: 16000,
            },
            response,
        })
        .unwrap();
        started
            .recv_timeout(Duration::from_secs(3))
            .unwrap()
            .unwrap();
        let before = read.recv_timeout(Duration::from_secs(3)).unwrap();
        let after = read.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(&*before.samples, &[1]);
        assert_eq!(&*after.samples, &[3]);
        assert_ne!(before.epoch, after.epoch);
        assert!(gap.load(Ordering::Acquire));
        drop(cmd);
        thread.join().unwrap();
    }
}
