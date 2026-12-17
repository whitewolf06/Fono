//! Local safety copy for regular, user-initiated dictations. No disk or
//! network calls on the recording callback, no automatic replay into a field.
mod protection;
mod store;

use super::{
    desktop_transcription_runtime::DesktopTranscriptionRuntime,
    transcription_service::TranscriptionRuntime, updates::activity,
};
use crate::{
    error::{AppError, AppResult},
    pipeline::Pipeline,
    state::AppState,
    types::Settings,
};
use fono_core::{OperationCancellation, OperationSource};
use parking_lot::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
pub(crate) use store::Entry;
use store::Store;
use tauri::{AppHandle, Emitter, Manager};

pub(crate) struct Runtime {
    run: uuid::Uuid,
    io: Mutex<()>,
    suppressed: AtomicU64,
    replay: Mutex<()>,
}

impl Default for Runtime {
    fn default() -> Self {
        Self {
            run: uuid::Uuid::new_v4(),
            io: Mutex::new(()),
            suppressed: AtomicU64::new(0),
            replay: Mutex::new(()),
        }
    }
}

impl Runtime {
    fn id(&self, op: u64) -> String {
        format!("{}-{op}", self.run)
    }
}

fn enabled(settings: &Settings) -> bool {
    cfg!(windows) && settings.history_enabled && settings.audio_recovery_enabled
}

fn failure() -> AppError {
    AppError::Audio(
        "Не удалось открыть резервную запись. Проверьте доступ к файлам Fono и свободное место."
            .into(),
    )
}

fn with_store<T>(
    app: &AppHandle,
    f: impl FnOnce(&mut Store, &Runtime) -> store::Result<T>,
) -> AppResult<T> {
    let runtime = app.state::<Runtime>();
    let _io = runtime.io.lock();
    let path = crate::state::app_data_dir()
        .map_err(|_| failure())?
        .join("dictation-recovery.sqlite3");
    let mut store = Store::open(&path).map_err(|_| failure())?;
    f(&mut store, &runtime).map_err(|_| failure())
}

fn changed(app: &AppHandle) {
    let _ = app.emit("recovery-audio-changed", ());
}

fn warn(app: &AppHandle, op: u64) {
    tracing::warn!(operation = op, "local dictation safety copy unavailable");
    crate::events::emit_error(
        app,
        crate::events::ErrorCodeV1::Audio,
        "Не удалось сохранить резервную запись. Проверьте свободное место на диске.",
        Some(op),
    );
}

pub(crate) fn maintain(app: &AppHandle, settings: &Settings) -> AppResult<()> {
    let allowed = enabled(settings);
    if !allowed {
        return clear(app, None);
    }
    with_store(app, |db, runtime| {
        db.prune(
            chrono::Utc::now().timestamp_millis(),
            settings.history_retention_days,
            Some(&runtime.id(app.state::<Pipeline>().operation_id())),
        )
    })
}

pub(crate) fn clear(app: &AppHandle, history: Option<&str>) -> AppResult<()> {
    with_store(app, |db, runtime| {
        if history.is_none() {
            runtime
                .suppressed
                .fetch_max(app.state::<Pipeline>().operation_id(), Ordering::AcqRel);
        }
        db.clear_history(history)
    })?;
    changed(app);
    Ok(())
}

fn eligible(source: OperationSource, settings: &Settings, command: bool) -> bool {
    !command && matches!(source, OperationSource::Hotkey | OperationSource::Ui) && enabled(settings)
}

/// The writer is borrowed for one bounded memory copy only. A checkpoint
/// never holds the recording lock while encrypting, flushing or waiting on STT.
pub(crate) fn start(
    app: &AppHandle,
    op: u64,
    source: OperationSource,
    settings: &Settings,
    command: bool,
) {
    if !eligible(source, settings, command) {
        return;
    }
    let app = app.clone();
    let started = chrono::Utc::now().timestamp_millis();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            let Ok(lease) = activity::lease() else { break };
            let handle = app.clone();
            let result = tauri::async_runtime::spawn_blocking(move || {
                let _lease = lease;
                let pipeline = handle.state::<Pipeline>();
                let Some(writer) = pipeline.auto_stop_reader_for(op) else {
                    return Ok(false);
                };
                with_store(&handle, |db, runtime| {
                    if runtime.suppressed.load(Ordering::Acquire) >= op
                        || !enabled(&handle.state::<AppState>().settings())
                        || !pipeline.is_operation_active(op)
                    {
                        return Ok(false);
                    }
                    let id = runtime.id(op);
                    let at = db.count(&id)?;
                    let (offset, samples) = writer.lock().window(at as u64, store::RATE * 4);
                    if !samples.is_empty() && offset == at as u64 {
                        db.append(&id, started, at, &samples, None)?;
                    }
                    Ok(true)
                })
            })
            .await;
            match result {
                Ok(Ok(true)) => {}
                Ok(Ok(false)) => break,
                _ => {
                    tracing::warn!(
                        operation = op,
                        "audio checkpoint failed; will retry at Stop"
                    );
                    break;
                }
            }
        }
    });
}

/// Finalize the exact untrimmed PCM before VAD, remote availability or model
/// loading can fail. A very short recording may have no prior checkpoint.
pub(crate) fn seal(
    app: &AppHandle,
    op: u64,
    source: OperationSource,
    settings: &Settings,
    pcm: &[i16],
    gap: bool,
) {
    let pipeline = app.state::<Pipeline>();
    if !eligible(source, settings, pipeline.is_command_capture(op)) || pcm.is_empty() {
        return;
    }
    let result = with_store(app, |db, runtime| {
        if runtime.suppressed.load(Ordering::Acquire) >= op
            || !enabled(&app.state::<AppState>().settings())
            || !pipeline.is_operation_active(op)
        {
            return Ok(());
        }
        let now = chrono::Utc::now().timestamp_millis();
        let id = runtime.id(op);
        db.prune(now, settings.history_retention_days, Some(&id))?;
        let at = db.count(&id)?;
        let started = now - (pcm.len() * 1000 / store::RATE) as i64;
        db.append(
            &id,
            started,
            at,
            pcm.get(at..).ok_or(store::Unavailable)?,
            Some(if gap { "gap" } else { "processing" }),
        )
    });
    if result.is_err() {
        warn(app, op)
    } else if gap {
        changed(app)
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Outcome {
    Clean,
    Failed(&'static str),
    Link,
}

pub(crate) async fn finish(app: &AppHandle, op: u64, outcome: Outcome, history: Option<&str>) {
    let Ok(lease) = activity::lease() else { return };
    let handle = app.clone();
    let history = history.map(str::to_owned);
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _lease = lease;
        with_store(&handle, |db, runtime| {
            let id = runtime.id(op);
            match outcome {
                Outcome::Clean => db.discard_clean(&id),
                Outcome::Failed(reason) => db.mark(&id, reason, history.as_deref()),
                Outcome::Link => db.link(&id, history.as_deref()),
            }
        })
    })
    .await;
    if !matches!(result, Ok(Ok(()))) {
        warn(app, op);
    }
    if !matches!(outcome, Outcome::Link) {
        changed(app)
    }
}

pub(crate) fn cancelled(app: &AppHandle, op: u64) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        finish(&handle, op, Outcome::Clean, None).await;
    });
}

pub(crate) fn list(app: &AppHandle) -> AppResult<Vec<Entry>> {
    let settings = app.state::<AppState>().settings();
    if !enabled(&settings) {
        return Ok(Vec::new());
    }
    with_store(app, |db, runtime| {
        db.prune(
            chrono::Utc::now().timestamp_millis(),
            settings.history_retention_days,
            Some(&runtime.id(app.state::<Pipeline>().operation_id())),
        )?;
        let active = runtime.id(app.state::<Pipeline>().operation_id());
        db.list(Some(&active))
    })
}

pub(crate) fn delete(app: &AppHandle, id: &str) -> AppResult<()> {
    with_store(app, |db, runtime| {
        let op = app.state::<Pipeline>().operation_id();
        if id == runtime.id(op) {
            runtime.suppressed.fetch_max(op, Ordering::AcqRel);
        }
        db.delete(id)
    })?;
    changed(app);
    Ok(())
}

pub(crate) fn recognize(app: &AppHandle, id: &str) -> AppResult<String> {
    let runtime = app.state::<Runtime>();
    let _guard = runtime
        .replay
        .try_lock()
        .ok_or_else(|| AppError::Busy("Уже идёт повторное распознавание.".into()))?;
    let settings = app.state::<AppState>().settings();
    if !enabled(&settings) {
        return Err(failure());
    }
    let pcm = with_store(app, |db, runtime| {
        let active = runtime.id(app.state::<Pipeline>().operation_id());
        db.prune(
            chrono::Utc::now().timestamp_millis(),
            settings.history_retention_days,
            Some(&active),
        )?;
        // Only visible recovery entries are eligible for submission. A guessed
        // id must never turn an active recording into a network request.
        if !db.list(Some(&active))?.iter().any(|row| row.id == id) {
            return Err(store::Unavailable);
        }
        db.load(id)
    })?;
    let request = fono_types::TranscriptionRequest {
        pcm_samples: pcm,
        language: settings.language,
        model: None,
    };
    let response = DesktopTranscriptionRuntime::new(app.clone())
        .transcribe_file_with_progress(request, OperationCancellation::default(), &|_| {})
        .map_err(|_| {
            AppError::Audio(
                "Не удалось распознать запись. Проверьте выбранную модель и подключение. Аудио осталось в истории.".into(),
            )
        })?;
    if response.text.trim().is_empty() {
        return Err(AppError::Audio(
            "Не удалось разобрать речь. Аудио осталось в истории.".into(),
        ));
    }
    // Do not display stale private data after deletion or revocation.
    if !enabled(&app.state::<AppState>().settings()) || with_store(app, |db, _| db.count(id))? == 0
    {
        return Err(AppError::Cancelled("Запись удалена.".into()));
    }
    Ok(response.text)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn recovery_respects_history_consent_and_capture_scope() {
        let mut settings = Settings {
            history_enabled: true,
            audio_recovery_enabled: true,
            ..Settings::default()
        };
        assert!(eligible(OperationSource::Ui, &settings, false));
        assert!(eligible(OperationSource::Hotkey, &settings, false));
        for source in [
            OperationSource::Diagnostics,
            OperationSource::WakeWord,
            OperationSource::Service,
        ] {
            assert!(!eligible(source, &settings, false));
        }
        assert!(!eligible(OperationSource::Hotkey, &settings, true));
        settings.history_enabled = false;
        assert!(!eligible(OperationSource::Hotkey, &settings, false));
        settings.history_enabled = true;
        settings.audio_recovery_enabled = false;
        assert!(!eligible(OperationSource::Hotkey, &settings, false));
        assert_ne!(Runtime::default().id(1), Runtime::default().id(1));
    }
}
