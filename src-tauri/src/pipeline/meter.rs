//! Numeric UI telemetry is sampled outside the audio callback, only in capture.
use super::*;
use std::time::{Duration, Instant};

pub(super) fn sync(app: &AppHandle, state: PipelineState) {
    let pipeline = app.state::<Pipeline>();
    if state != PipelineState::Listening {
        pipeline.meter_operation.store(0, Ordering::Release);
        return;
    }
    let operation = pipeline.operation_id();
    if operation == 0 || pipeline.meter_operation.swap(operation, Ordering::AcqRel) == operation {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let started = Instant::now();
        let mut last_packet = started;
        let mut end = 0;
        loop {
            tokio::time::sleep(Duration::from_millis(40)).await;
            let pipeline = app.state::<Pipeline>();
            if pipeline.meter_operation.load(Ordering::Acquire) != operation
                || pipeline.operation_id() != operation
            {
                break;
            }
            let current = pipeline.recording_end();
            if current != end {
                last_packet = Instant::now();
                end = current;
            }
            let input_stalled = last_packet.elapsed() >= Duration::from_secs(2);
            crate::events::emit_audio_level(
                &app,
                crate::events::AudioLevelEventV1 {
                    operation_id: operation,
                    level: if input_stalled {
                        0.0
                    } else {
                        pipeline.current_level().clamp(0.0, 1.0)
                    },
                    input_stalled,
                    capture_gap: pipeline.capture_gap_for(operation),
                    elapsed_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
                    pretranscription: pipeline.pretranscription_status_for(operation),
                    auto_stop: pipeline.auto_stop_status_for(operation),
                },
            );
        }
    });
}
