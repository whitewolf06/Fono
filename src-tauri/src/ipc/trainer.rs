use crate::{
    application::{trainer_ai, trainer_report::TrainerReport, updates::activity},
    error::{AppError, AppResult},
    state::AppState,
};
use tauri::{AppHandle, Manager};

#[tauri::command]
pub async fn get_trainer_report(
    app: AppHandle,
    days: u32,
    refresh: bool,
    session_limit: Option<u32>,
) -> AppResult<TrainerReport> {
    let lease = activity::lease()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _lease = lease;
        let state = app.state::<AppState>();
        let revision = state.settings_revision();
        let settings = state.settings();
        let report = trainer_ai::report(
            &crate::history::for_app(&app),
            days,
            refresh,
            &settings,
            session_limit,
        )?;
        if state.settings_revision() != revision {
            return Err(AppError::Cancelled("Настройки изменились".into()));
        }
        Ok(report)
    })
    .await
    .map_err(|_| AppError::Internal("Не удалось построить локальный отчёт".into()))?
}

#[tauri::command]
pub async fn analyze_trainer_period(
    app: AppHandle,
    days: u32,
    fingerprint: String,
    share_text: bool,
    request_id: String,
    session_limit: Option<u32>,
) -> AppResult<TrainerReport> {
    super::blocking::run(move || {
        tauri::async_runtime::block_on(trainer_ai::analyze(
            app,
            days,
            fingerprint,
            share_text,
            request_id,
            session_limit,
        ))
    })
    .await
}

#[tauri::command]
pub async fn retry_trainer_coaching(app: AppHandle, id: String) -> AppResult<()> {
    super::blocking::run(move || {
        app.state::<crate::application::speech_analysis_queue::SpeechAnalysisQueue>()
            .retry(&app, id)
    })
    .await
}

#[tauri::command]
pub fn cancel_trainer_period(request_id: String) {
    trainer_ai::cancel(&request_id);
}
