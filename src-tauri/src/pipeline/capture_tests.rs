//! Capture fencing and final packet drain are tested without physical audio.
use super::Pipeline;
use crate::{
    audio::{AudioRecorder, RecordingWriter},
    error::{AppError, AppResult},
};
use fono_core::{OperationSource, TerminalReason};
use parking_lot::Mutex;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering},
    Arc,
};

#[derive(Default)]
struct CaptureProbe {
    writer: Mutex<Option<RecordingWriter>>,
    starts: AtomicUsize,
    stops: AtomicUsize,
    capture_drops: AtomicU64,
    capture_drops_measured: AtomicBool,
}
struct QueuedRecorder(Arc<CaptureProbe>);

impl AudioRecorder<RecordingWriter, AppError> for QueuedRecorder {
    fn start(
        &self,
        _: Option<&str>,
        writer: RecordingWriter,
        _: Arc<AtomicBool>,
        _: Arc<AtomicU32>,
        maximum: usize,
    ) -> AppResult<()> {
        let sequence = self.0.starts.fetch_add(1, Ordering::SeqCst) + 1;
        self.0.capture_drops.store(0, Ordering::SeqCst);
        writer.lock().append(&[sequence as i16], maximum);
        *self.0.writer.lock() = Some(writer);
        Ok(())
    }

    fn stop(&self) -> AppResult<()> {
        self.0.stops.fetch_add(1, Ordering::SeqCst);
        if let Some(writer) = self.0.writer.lock().take() {
            // The real AudioSubscription drains queued packets while dropping.
            writer.lock().append(&[7, 8], 100);
        }
        Ok(())
    }

    fn shutdown(&self) {}

    fn dropped_capture_packets(&self) -> Option<u64> {
        self.0
            .capture_drops_measured
            .load(Ordering::SeqCst)
            .then(|| self.0.capture_drops.load(Ordering::SeqCst))
    }
}

fn fixture() -> (Pipeline, Arc<CaptureProbe>) {
    let probe = Arc::new(CaptureProbe::default());
    (
        Pipeline::new_with_audio_owner(Box::new(QueuedRecorder(probe.clone()))),
        probe,
    )
}

#[test]
fn remote_check_failure_does_not_stop_or_replace_the_current_audio() {
    use super::remote_check::{RemoteCheckReason, RemoteCheckState};
    let (pipeline, probe) = fixture();
    let operation = pipeline
        .start_recording_from(None, OperationSource::Hotkey)
        .unwrap();
    let cancellation = pipeline.begin_remote_check_for(operation).unwrap();
    assert!(pipeline.begin_remote_check_for(operation).is_none());
    assert!(pipeline.complete_remote_check_for(
        operation,
        RemoteCheckState::Unavailable {
            reason: RemoteCheckReason::Timeout,
        }
    ));
    assert!(!cancellation.is_cancelled());
    assert!(pipeline.is_recording());
    assert!(pipeline.is_operation_active(operation));
    assert_eq!(probe.stops.load(Ordering::SeqCst), 0);
    assert_eq!(pipeline.recording_window(0, 8).1, vec![1]);
    let snapshot = pipeline.remote_check_for(operation).unwrap();
    pipeline
        .freeze_session_for_completion(operation, crate::types::Settings::default)
        .unwrap();
    assert_eq!(pipeline.remote_check_for(operation), Some(snapshot.clone()));
    assert_eq!(
        pipeline.stop_recording_for(operation).unwrap(),
        Some(vec![1, 7, 8])
    );
    assert_eq!(pipeline.remote_check_for(operation), Some(snapshot));
    pipeline
        .finish_operation(operation, TerminalReason::Completed)
        .unwrap();
    assert!(cancellation.is_cancelled());
    assert!(pipeline.remote_check_for(operation).is_none());
}

#[test]
fn stopping_pending_check_cancels_only_its_network_work_and_keeps_capture_controllable() {
    use super::remote_check::RemoteCheckState;
    let (pipeline, probe) = fixture();
    let operation = pipeline
        .start_recording_from(None, OperationSource::Ui)
        .unwrap();
    let dictation = pipeline.cancellation(operation).unwrap();
    let check = pipeline.begin_remote_check_for(operation).unwrap();
    pipeline
        .freeze_session_for_completion(operation, crate::types::Settings::default)
        .unwrap();
    assert!(check.is_cancelled());
    assert!(!dictation.is_cancelled());
    assert_eq!(
        pipeline.remote_check_for(operation).unwrap().state,
        RemoteCheckState::Cancelled
    );
    assert!(!pipeline.complete_remote_check_for(operation, RemoteCheckState::Ready));
    assert!(pipeline.begin_remote_check_for(operation).is_none());
    assert!(pipeline.is_recording());
    assert_eq!(probe.stops.load(Ordering::SeqCst), 0);
    assert_eq!(
        pipeline.stop_recording_for(operation).unwrap(),
        Some(vec![1, 7, 8])
    );
    pipeline
        .finish_operation(operation, TerminalReason::Completed)
        .unwrap();
}

#[test]
fn a_delayed_remote_reply_cannot_publish_into_the_next_capture() {
    use super::remote_check::{RemoteCheckReason, RemoteCheckState};
    use std::{sync::mpsc, thread};
    let (pipeline, probe) = fixture();
    let pipeline = Arc::new(pipeline);
    let old = pipeline
        .start_recording_from(None, OperationSource::Hotkey)
        .unwrap();
    let old_check = pipeline.begin_remote_check_for(old).unwrap();
    let (release, pending) = mpsc::sync_channel(1);
    let late_pipeline = pipeline.clone();
    let publications = Arc::new(AtomicUsize::new(0));
    let observed = publications.clone();
    let delayed = thread::spawn(move || {
        pending.recv().unwrap();
        late_pipeline.complete_remote_check_and_publish_for(old, RemoteCheckState::Ready, |_| {
            observed.fetch_add(1, Ordering::SeqCst);
        })
    });
    pipeline.cancel_for(old).unwrap();
    assert!(old_check.is_cancelled());
    assert_eq!(
        pipeline.stop_recording_for(old).unwrap(),
        Some(vec![1, 7, 8])
    );
    let next = pipeline
        .start_recording_from(None, OperationSource::Ui)
        .unwrap();
    let next_check = pipeline.begin_remote_check_for(next).unwrap();
    release.send(()).unwrap();
    assert!(!delayed.join().unwrap());
    assert_eq!(publications.load(Ordering::SeqCst), 0);
    assert!(!next_check.is_cancelled());
    assert_eq!(
        pipeline.remote_check_for(next).unwrap().state,
        RemoteCheckState::Checking
    );
    assert!(pipeline.complete_remote_check_for(
        next,
        RemoteCheckState::Unavailable {
            reason: RemoteCheckReason::Network
        }
    ));
    assert!(pipeline.is_recording());
    assert_eq!(pipeline.recording_window(0, 8).1, vec![2]);
    assert_eq!(probe.starts.load(Ordering::SeqCst), 2);
    assert_eq!(probe.stops.load(Ordering::SeqCst), 1);
    pipeline.stop_recording_for(next).unwrap();
    pipeline
        .finish_operation(next, TerminalReason::Completed)
        .unwrap();
}

#[test]
fn an_aborted_capture_cancels_its_probe_and_never_cancels_a_successor() {
    use super::remote_check::RemoteCheckState;
    let (pipeline, probe) = fixture();
    let old = pipeline.reserve_capture(OperationSource::Hotkey).unwrap();
    let old_check = pipeline.begin_remote_check_for(old).unwrap();
    assert!(pipeline.abort_capture_setup(old));
    assert!(old_check.is_cancelled());
    assert!(pipeline.remote_check_for(old).is_none());
    let next = pipeline
        .start_recording_from(None, OperationSource::Ui)
        .unwrap();
    let next_check = pipeline.begin_remote_check_for(next).unwrap();
    assert!(pipeline.abort_capture_setup(old));
    assert!(!next_check.is_cancelled());
    assert!(pipeline.is_recording());
    assert!(pipeline.complete_remote_check_for(next, RemoteCheckState::Starting));
    assert_eq!(probe.stops.load(Ordering::SeqCst), 0);
    pipeline.stop_recording_for(next).unwrap();
    pipeline
        .finish_operation(next, TerminalReason::Completed)
        .unwrap();
}

#[test]
fn cancelling_only_a_probe_does_not_cancel_its_dictation() {
    use super::remote_check::RemoteCheckState;
    let (pipeline, _) = fixture();
    let operation = pipeline
        .start_recording_from(None, OperationSource::Ui)
        .unwrap();
    let dictation = pipeline.cancellation(operation).unwrap();
    let check = pipeline.begin_remote_check_for(operation).unwrap();
    assert!(pipeline.cancel_remote_check_for(operation));
    assert!(!pipeline.cancel_remote_check_for(operation));
    assert!(check.is_cancelled());
    assert!(!dictation.is_cancelled());
    assert!(pipeline.is_recording());
    assert!(!pipeline.complete_remote_check_for(operation, RemoteCheckState::Ready));
    pipeline.stop_recording_for(operation).unwrap();
    pipeline
        .finish_operation(operation, TerminalReason::Completed)
        .unwrap();
}

#[test]
fn remote_status_publication_finishes_before_terminal_retirement_can_claim_the_operation() {
    use super::remote_check::RemoteCheckState;
    use std::{sync::mpsc, thread, time::Duration};
    let (pipeline, _) = fixture();
    let pipeline = Arc::new(pipeline);
    let operation = pipeline
        .start_recording_from(None, OperationSource::Ui)
        .unwrap();
    let check = pipeline.begin_remote_check_for(operation).unwrap();
    let (entered, entered_receiver) = mpsc::sync_channel(1);
    let (release, release_receiver) = mpsc::sync_channel(1);
    let events = Arc::new(Mutex::new(Vec::new()));
    let publisher_pipeline = pipeline.clone();
    let publication_events = events.clone();
    let publisher = thread::spawn(move || {
        publisher_pipeline.complete_remote_check_and_publish_for(
            operation,
            RemoteCheckState::Ready,
            |_| {
                entered.send(()).unwrap();
                release_receiver.recv().unwrap();
                publication_events.lock().push("availability");
            },
        )
    });
    entered_receiver
        .recv_timeout(Duration::from_secs(2))
        .unwrap();
    let terminal_pipeline = pipeline.clone();
    let terminal_events = events.clone();
    let (retired, retired_receiver) = mpsc::sync_channel(1);
    let finisher = thread::spawn(move || {
        terminal_pipeline
            .finish_operation(operation, TerminalReason::Completed)
            .unwrap();
        terminal_events.lock().push("terminal");
        retired.send(()).unwrap();
    });
    assert!(retired_receiver
        .recv_timeout(Duration::from_millis(20))
        .is_err());
    release.send(()).unwrap();
    assert!(publisher.join().unwrap());
    retired_receiver
        .recv_timeout(Duration::from_secs(2))
        .unwrap();
    finisher.join().unwrap();
    assert_eq!(*events.lock(), vec!["availability", "terminal"]);
    assert!(check.is_cancelled());
    assert!(pipeline.remote_check_for(operation).is_none());
    pipeline.stop_recording_for(operation).unwrap();
}

#[tokio::test]
async fn auto_stop_and_manual_stop_share_one_capture_result_and_cannot_claim_a_successor() {
    use super::{
        auto_stop::{Phase, Status},
        completion::{wait, FinishClaim},
    };
    use crate::application::dictation::DictationOutcome;
    let (pipeline, probe) = fixture();
    let old = pipeline
        .start_recording_from(None, OperationSource::Hotkey)
        .unwrap();
    assert!(pipeline.update_auto_stop(Status::new(old, 2_000)));
    let old_reader = pipeline.auto_stop_reader_for(old).unwrap();
    let Some(FinishClaim::Owner(ticket)) = pipeline.claim_completion_for(old).unwrap() else {
        panic!()
    };
    let Some(FinishClaim::Waiting(manual)) = pipeline.claim_completion_for(old).unwrap() else {
        panic!()
    };
    pipeline.stop_recording_for(old).unwrap();
    pipeline.finish_operation(old, TerminalReason::Completed);
    ticket.complete(&Ok(DictationOutcome::NoSpeech));
    assert!(matches!(
        wait(manual).await.unwrap(),
        DictationOutcome::NoSpeech
    ));
    let Some(FinishClaim::Waiting(late)) = pipeline.claim_completion_for(old).unwrap() else {
        panic!()
    };
    assert!(matches!(
        wait(late).await.unwrap(),
        DictationOutcome::NoSpeech
    ));
    assert_eq!(probe.stops.load(Ordering::SeqCst), 1);

    let next = pipeline
        .start_recording_from(None, OperationSource::Ui)
        .unwrap();
    assert!(pipeline.update_auto_stop(Status::new(next, 5_000)));
    assert!(!pipeline.update_auto_stop(Status {
        phase: Phase::Stopping,
        ..Status::new(old, 2_000)
    }));
    assert_eq!(pipeline.auto_stop_status_for(next).timeout_ms, 5_000);
    assert!(pipeline.auto_stop_reader_for(old).is_none());
    assert!(pipeline.stop_recording_for(old).unwrap().is_none());
    assert!(!std::sync::Arc::ptr_eq(
        &old_reader,
        &pipeline.auto_stop_reader_for(next).unwrap()
    ));
    let Some(FinishClaim::Owner(next_ticket)) = pipeline.claim_completion_for(next).unwrap() else {
        panic!()
    };
    assert!(pipeline.claim_completion_for(old).unwrap().is_none());
    let Some(FinishClaim::Waiting(next_waiter)) = pipeline.claim_completion_for(next).unwrap()
    else {
        panic!()
    };
    pipeline.stop_recording_for(next).unwrap();
    pipeline.finish_operation(next, TerminalReason::Completed);
    next_ticket.complete(&Ok(DictationOutcome::NoSpeech));
    assert!(matches!(
        wait(next_waiter).await.unwrap(),
        DictationOutcome::NoSpeech
    ));
    assert_eq!(probe.stops.load(Ordering::SeqCst), 2);
}

#[test]
fn cli_reserves_identity_without_audio_and_native_start_reuses_it() {
    let (pipeline, probe) = fixture();
    let operation = pipeline.reserve_capture(OperationSource::Hotkey).unwrap();
    assert_eq!(probe.starts.load(Ordering::SeqCst), 0);
    assert_eq!(pipeline.operation_id(), operation);
    assert!(!pipeline.is_recording());
    assert!(pipeline.reserve_capture(OperationSource::Hotkey).is_err());
    assert_eq!(
        pipeline.start_reserved_capture(operation, None).unwrap(),
        operation
    );
    assert_eq!(probe.starts.load(Ordering::SeqCst), 1);
    pipeline.set_command_capture(operation, true);
    assert!(pipeline.is_command_capture(operation));
    assert!(!pipeline.is_command_capture(operation + 1));
    pipeline.stop_recording_for(operation).unwrap();
    pipeline.finish_operation(operation, TerminalReason::Completed);
}

#[test]
fn late_profile_lookup_cannot_open_frozen_capture_or_replace_successor() {
    use crate::types::{Settings, TextPreset};
    let (pipeline, probe) = fixture();
    let old = pipeline.reserve_capture(OperationSource::Hotkey).unwrap();
    let profile = Settings {
        processing_preset: Some(TextPreset::Task),
        active_application_profile: Some("IDE".into()),
        ..Settings::default()
    };
    assert!(pipeline.initialize_session_settings_for(old, profile.clone()));
    let (_, _, frozen) = pipeline
        .freeze_session_for_completion(old, Settings::default)
        .unwrap();
    assert_eq!(frozen.processing_preset, Some(TextPreset::Task));
    assert!(!pipeline.initialize_session_settings_for(old, Settings::default()));
    assert!(pipeline.start_reserved_capture(old, None).is_err());
    assert_eq!(probe.starts.load(Ordering::SeqCst), 0);
    assert!(!pipeline.abort_capture_setup(old));
    assert!(pipeline.is_operation_active(old));
    pipeline.cancel_for(old).unwrap();
    let next = pipeline.reserve_capture(OperationSource::Ui).unwrap();
    assert!(pipeline.initialize_session_settings_for(next, Settings::default()));
    assert!(!pipeline.initialize_session_settings_for(old, profile));
    assert!(pipeline
        .session_settings_for(next)
        .unwrap()
        .active_application_profile
        .is_none());
    pipeline.cancel_for(next).unwrap();
}

#[test]
fn profile_setup_failure_drains_only_its_capture_and_never_successor_audio() {
    let (pipeline, probe) = fixture();
    let old = pipeline.reserve_capture(OperationSource::Hotkey).unwrap();
    pipeline
        .start_reserved_capture_with(old, None, &[41, 42], None)
        .unwrap();
    assert_eq!(pipeline.recording_window(0, 8).1, vec![41, 42, 1]);
    assert!(pipeline.abort_capture_setup(old));
    assert_eq!(probe.stops.load(Ordering::SeqCst), 1);
    let next = pipeline.reserve_capture(OperationSource::Hotkey).unwrap();
    pipeline.start_reserved_capture(next, None).unwrap();
    assert!(pipeline.abort_capture_setup(old));
    assert_eq!(probe.stops.load(Ordering::SeqCst), 1);
    assert!(pipeline.is_operation_active(next));
    assert!(pipeline.is_recording());
    pipeline
        .freeze_session_for_completion(next, crate::types::Settings::default)
        .unwrap();
    assert!(!pipeline.initialize_session_settings_for(next, crate::types::Settings::default()));
    assert!(!pipeline.abort_capture_setup(next));
    assert_eq!(probe.stops.load(Ordering::SeqCst), 1);
    assert!(pipeline.is_recording());
    pipeline.stop_recording_for(next).unwrap();
    pipeline.finish_operation(next, TerminalReason::Completed);
}

#[test]
fn cancelled_queued_start_cannot_open_audio_or_replace_successor() {
    let (pipeline, probe) = fixture();
    let old = pipeline.reserve_capture(OperationSource::Hotkey).unwrap();
    pipeline.cancel_for(old).unwrap();
    let next = pipeline.reserve_capture(OperationSource::Ui).unwrap();
    assert!(pipeline.start_reserved_capture(old, None).is_err());
    assert_eq!(probe.starts.load(Ordering::SeqCst), 0);
    assert_eq!(pipeline.operation_id(), next);
    pipeline.start_reserved_capture(next, None).unwrap();
    assert!(pipeline.stop_recording_for(old).unwrap().is_none());
    assert_eq!(probe.starts.load(Ordering::SeqCst), 1);
    pipeline.stop_recording_for(next).unwrap();
    pipeline.finish_operation(next, TerminalReason::Completed);
}

#[test]
fn old_stop_after_cancel_and_restart_cannot_detach_the_new_capture() {
    let (pipeline, probe) = fixture();
    pipeline
        .start_recording_from(None, OperationSource::Ui)
        .unwrap();
    let old = pipeline.operation_id();
    pipeline.cancel();
    assert!(pipeline.stop_capture_for(old).unwrap());
    pipeline
        .start_recording_from(None, OperationSource::Hotkey)
        .unwrap();
    let current = pipeline.operation_id();
    assert_ne!(old, current);

    assert!(pipeline.stop_recording_for(old).unwrap().is_none());
    assert!(!pipeline.stop_capture_for(old).unwrap());
    assert!(pipeline.is_recording());
    assert_eq!(pipeline.operation_id(), current);
    assert_eq!(pipeline.recording_end(), 1);
    assert_eq!(probe.stops.load(Ordering::SeqCst), 1);
    assert_eq!(
        pipeline.stop_recording_for(current).unwrap(),
        Some(vec![2, 7, 8])
    );
    assert_eq!(probe.stops.load(Ordering::SeqCst), 2);
}

#[test]
fn stop_capture_drains_once_and_collect_keeps_the_final_packets() {
    let (pipeline, probe) = fixture();
    pipeline
        .start_recording_from(None, OperationSource::Diagnostics)
        .unwrap();
    let operation = pipeline.operation_id();
    assert!(pipeline.stop_capture_for(operation).unwrap());
    assert!(!pipeline.is_recording());
    assert_eq!(pipeline.recording_end(), 3);
    assert!(pipeline.stop_capture_for(operation).unwrap());
    assert_eq!(probe.stops.load(Ordering::SeqCst), 1);
    assert_eq!(
        pipeline.stop_recording_for(operation).unwrap(),
        Some(vec![1, 7, 8])
    );
    assert!(pipeline.stop_recording_for(operation).unwrap().is_none());
    assert_eq!(probe.stops.load(Ordering::SeqCst), 1);
    pipeline.finish_operation(operation, TerminalReason::Completed);
}

#[test]
fn capture_loss_is_frozen_at_stop_and_never_assigned_to_a_replacement_operation() {
    let (pipeline, probe) = fixture();
    probe.capture_drops_measured.store(true, Ordering::SeqCst);
    let old = pipeline
        .start_recording_from(None, OperationSource::Ui)
        .unwrap();
    probe.capture_drops.store(7, Ordering::SeqCst);
    pipeline.stop_recording_for(old).unwrap();
    assert_eq!(pipeline.capture_dropped_packets_for(old), Some(7));
    assert!(pipeline.capture_gap_for(old));
    pipeline.cancel_for(old).unwrap();

    let current = pipeline
        .start_recording_from(None, OperationSource::Hotkey)
        .unwrap();
    assert_eq!(probe.capture_drops.load(Ordering::SeqCst), 0);
    assert_eq!(pipeline.capture_dropped_packets_for(old), None);
    assert!(!pipeline.capture_gap_for(old));
    assert!(!pipeline.capture_gap_for(current));
    assert_eq!(pipeline.capture_dropped_packets_for(current), None);
    // A late Stop must neither stop this recording nor reuse the old count.
    assert!(pipeline.stop_recording_for(old).unwrap().is_none());
    probe.capture_drops.store(2, Ordering::SeqCst);
    pipeline.stop_capture_for(current).unwrap();
    assert_eq!(pipeline.capture_dropped_packets_for(current), Some(2));
    // Later global loss and repeated Stop cannot rewrite this stopped session.
    probe.capture_drops.store(99, Ordering::SeqCst);
    pipeline.stop_capture_for(current).unwrap();
    pipeline.stop_recording_for(current).unwrap();
    assert_eq!(pipeline.capture_dropped_packets_for(current), Some(2));
    assert_eq!(pipeline.capture_dropped_packets_for(old), None);
    pipeline.finish_operation(current, TerminalReason::Completed);
    assert_eq!(pipeline.capture_dropped_packets_for(current), None);
}

#[test]
fn missing_capture_loss_measurement_is_unknown_instead_of_a_fabricated_zero() {
    let (pipeline, _) = fixture();
    let operation = pipeline
        .start_recording_from(None, OperationSource::Ui)
        .unwrap();
    pipeline.stop_recording_for(operation).unwrap();
    assert_eq!(pipeline.capture_dropped_packets_for(operation), None);
}

#[test]
fn old_cancel_after_restart_preserves_new_capture_and_cancellation_token() {
    let (pipeline, probe) = fixture();
    pipeline
        .start_recording_from(None, OperationSource::WakeWord)
        .unwrap();
    let old = pipeline.operation_id();
    pipeline.cancel_for(old).unwrap();
    pipeline.stop_recording_for(old).unwrap();
    pipeline
        .start_recording_from(None, OperationSource::Hotkey)
        .unwrap();
    let current = pipeline.operation_id();
    let cancellation = pipeline.cancellation(current).unwrap();

    assert!(pipeline.cancel_for(old).is_none());
    assert!(pipeline.is_operation_active(current));
    assert!(!cancellation.is_cancelled());
    assert!(pipeline.is_recording());
    assert_eq!(probe.stops.load(Ordering::SeqCst), 1);
    assert_eq!(
        pipeline.stop_recording_for(current).unwrap(),
        Some(vec![2, 7, 8])
    );
}

#[tokio::test]
async fn cancelled_diagnostic_timer_cannot_collect_a_replacement_capture() {
    let (pipeline, probe) = fixture();
    pipeline
        .start_recording_from(None, OperationSource::Diagnostics)
        .unwrap();
    let old = pipeline.operation_id();
    let cancellation = pipeline.cancellation(old).unwrap();
    // Cancel while the diagnostic caller is waiting for its sample duration.
    let delayed = crate::application::dictation::collect_samples(
        &pipeline,
        old,
        std::time::Duration::from_millis(1),
        cancellation,
    );
    pipeline.cancel_for(old).unwrap();
    pipeline.stop_recording_for(old).unwrap();
    pipeline
        .start_recording_from(None, OperationSource::Hotkey)
        .unwrap();
    let current = pipeline.operation_id();
    assert!(matches!(delayed.await, Err(AppError::Cancelled(_))));
    assert!(pipeline.is_recording());
    assert!(pipeline.is_operation_active(current));
    assert_eq!(probe.stops.load(Ordering::SeqCst), 1);
    assert_eq!(
        pipeline.stop_recording_for(current).unwrap(),
        Some(vec![2, 7, 8])
    );
}

#[test]
fn stale_settings_cannot_replace_the_new_session_snapshot() {
    let (pipeline, _) = fixture();
    let old = pipeline
        .start_recording_from(None, OperationSource::Ui)
        .unwrap();
    let old_settings = crate::types::Settings {
        language: "ru".into(),
        ..crate::types::Settings::default()
    };
    assert!(pipeline.set_session_settings_for(old, old_settings.clone()));
    pipeline.cancel_for(old).unwrap();
    pipeline.stop_recording_for(old).unwrap();
    let current = pipeline
        .start_recording_from(None, OperationSource::Hotkey)
        .unwrap();
    assert!(pipeline.session_settings_for(current).is_none());
    let mut current_settings = old_settings.clone();
    current_settings.language = "en".into();
    assert!(pipeline.set_session_settings_for(current, current_settings));

    assert!(!pipeline.set_session_settings_for(old, old_settings));
    assert!(pipeline.session_settings_for(old).is_none());
    assert_eq!(
        pipeline.session_settings_for(current).unwrap().language,
        "en"
    );
    assert_eq!(pipeline.operation_id(), current);
    assert!(pipeline.is_recording());
}

#[test]
fn late_result_commit_does_not_run_after_cancel_and_replacement() {
    let (pipeline, _) = fixture();
    let old = pipeline
        .start_recording_from(None, OperationSource::Ui)
        .unwrap();
    assert_eq!(pipeline.while_operation(old, || "raw"), Some("raw"));
    pipeline.cancel_for(old).unwrap();
    pipeline.stop_recording_for(old).unwrap();
    let current = pipeline
        .start_recording_from(None, OperationSource::Hotkey)
        .unwrap();
    let cancellation = pipeline.cancellation(current).unwrap();
    let mut published = false;

    let result = pipeline.while_operation(old, || {
        published = true;
        "obsolete result"
    });
    assert!(result.is_none());
    assert!(!published);
    assert!(!cancellation.is_cancelled());
    assert!(pipeline.is_recording());
    assert_eq!(pipeline.operation_id(), current);
    assert_eq!(
        pipeline.while_operation(current, || "current result"),
        Some("current result")
    );
}
