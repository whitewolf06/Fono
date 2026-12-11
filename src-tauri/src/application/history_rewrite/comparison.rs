//! User-initiated editing of one trainer entry. No recommendation or variant is persisted.
use super::*;
use crate::llm::TranscriptComparison;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComparisonRequest {
    operation_id: String,
    entry_id: String,
    source_fingerprint: String,
    profile_id: String,
    profile_revision: String,
    cloud_consent: bool,
}

pub(crate) async fn compare(
    app: AppHandle,
    request: ComparisonRequest,
) -> AppResult<TranscriptComparison> {
    let lease = crate::application::updates::activity::lease()?;
    let (guard, cancel) = app.state::<Runtime>().begin(&request.operation_id)?;
    let state = app.state::<AppState>();
    let (settings, revision) = {
        let settings = state.settings.lock();
        (settings.clone(), state.settings_revision())
    };
    tauri::async_runtime::spawn(async move {
        let _lease = lease;
        let _guard = guard;
        compare_with(
            crate::history::for_app(&app),
            settings,
            || app.state::<AppState>().settings_revision() == revision,
            request,
            cancel,
        )
        .await
    })
    .await
    .map_err(|_| AppError::Internal("Фоновая операция не завершилась".into()))?
}

pub(super) async fn compare_with(
    repository: Arc<HistoryRepository>,
    settings: Settings,
    settings_current: impl Fn() -> bool,
    request: ComparisonRequest,
    cancel: OperationCancellation,
) -> AppResult<TranscriptComparison> {
    let source = repository.clone();
    let checks = settings.clone();
    let (_, material, client) = prepare(
        &settings,
        &request.profile_id,
        &request.profile_revision,
        request.cloud_consent,
        move || {
            let material = source.comparison_material(&request.entry_id, &checks)?;
            if material.fingerprint != request.source_fingerprint {
                return Err(rewrites::unavailable());
            }
            Ok(material)
        },
    )
    .await?;
    let obsolete = || {
        cancel.is_cancelled() || !settings_current() || repository.rewrite_epoch() != material.epoch
    };
    if obsolete() {
        return Err(cancelled());
    }
    let comparison = tokio::select! {
        biased;
        _ = wait_cancelled(cancel.clone(), repository.clone(), material.epoch) => return Err(cancelled()),
        value = client.compare_transcript(&material.text) => value?,
    };
    if obsolete() {
        return Err(cancelled());
    }
    Ok(comparison)
}
