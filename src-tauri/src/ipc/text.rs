use tauri::AppHandle;

use crate::error::AppResult;

#[tauri::command]
pub async fn copy_dictation_text(
    app: AppHandle,
    text: String,
    session_id: Option<u64>,
) -> AppResult<()> {
    // The clipboard object is created, used and dropped by the blocking job.
    let owner = session_id.filter(|id| crate::application::dictation::workflow::retains(&app, *id));
    let result = super::blocking::run(move || crate::injection::copy_text(&text)).await;
    if let (Err(_), Some(operation)) = (&result, owner) {
        crate::application::audio_recovery::finish(
            &app,
            operation,
            crate::application::audio_recovery::Outcome::Failed("insertion"),
            None,
        )
        .await;
    }
    result
}

#[tauri::command]
pub async fn reinsert_dictation(app: AppHandle, session_id: u64, text: String) -> AppResult<()> {
    crate::application::dictation::workflow::reinsert(app, session_id, text).await
}
