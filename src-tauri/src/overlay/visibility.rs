use tauri::{AppHandle, Manager};

use crate::{
    error::{AppError, AppResult},
    state::AppState,
    types::PipelineState,
};

#[derive(Clone, Copy)]
pub(super) struct Snapshot {
    pub phase: PipelineState,
    pub enabled: bool,
    pub pending: bool,
    pub preview: bool,
}

impl Snapshot {
    pub fn visible(self) -> bool {
        (self.enabled && self.phase != PipelineState::Idle) || self.pending || self.preview
    }

    #[cfg(any(windows, test))]
    pub(super) fn idle_for_display_reset(self) -> bool {
        self.phase == PipelineState::Idle && !self.pending && !self.preview
    }
}

fn read(app: &AppHandle) -> Snapshot {
    let state = app.state::<AppState>();
    Snapshot {
        phase: app.state::<crate::pipeline::Pipeline>().state(),
        enabled: state.settings().overlay_enabled,
        pending: crate::application::dictation::workflow::has_pending(app)
            || app
                .state::<crate::application::selection_capture::Runtime>()
                .is_active(),
        preview: super::has_preview(app),
    }
}

#[cfg(windows)]
pub(crate) fn requested_visible(app: &AppHandle) -> bool {
    read(app).visible()
}

#[cfg(windows)]
pub(crate) fn idle_for_display_reset(app: &AppHandle) -> bool {
    read(app).idle_for_display_reset()
        && app
            .state::<crate::pipeline::Pipeline>()
            .current_operation()
            .is_none()
}

/// Fire-and-forget: callers may hold a session fence, but never wait on the UI.
/// An old Idle request cannot hide a new recording or a newer preview.
pub(crate) fn request(app: &AppHandle) {
    let requested_at = std::time::Instant::now();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if synchronize(&app, requested_at, false).await.is_ok() {
            return;
        }
        tracing::debug!("retrying overlay visibility after a window or renderer error");
        // Give a transient failure one more chance. The callback reads
        // current state again, so this cannot reopen a finished session.
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        if synchronize(&app, requested_at, true).await.is_err() {
            tracing::warn!("could not synchronize overlay visibility on UI thread after retry");
        }
    });
}

async fn synchronize(
    app: &AppHandle,
    requested_at: std::time::Instant,
    retry: bool,
) -> AppResult<()> {
    let read_app = app.clone();
    let apply_app = app.clone();
    super::dispatch::run_latest(
        app.clone(),
        move || read(&read_app),
        move |snapshot| {
            let (window, snapshot) = match apply_app.get_webview_window("overlay") {
                Some(window) => (Some(window), snapshot),
                #[cfg(windows)]
                None if snapshot.visible() => {
                    let Some(window) = crate::webview_recovery::create_missing_overlay(&apply_app)?
                    else {
                        return Ok(());
                    };
                    // Window creation can process nested UI messages.
                    (Some(window), read(&apply_app))
                }
                None => (None, snapshot),
            };
            if !snapshot.visible() {
                crate::webview_recovery::overlay_hidden(&apply_app);
                return window.map_or(Ok(()), |window| window.hide().map_err(AppError::from));
            }
            let Some(window) = window else {
                return Ok(());
            };
            let shown = match super::show_window_on_ui(&apply_app, &window, retry) {
                Ok(shown) => shown,
                Err(error) => {
                    if retry && read(&apply_app).visible() {
                        crate::webview_recovery::check_overlay_after_show(&apply_app, true);
                    }
                    return Err(error);
                }
            };
            if !shown.renderer_ready {
                if retry && read(&apply_app).visible() {
                    crate::webview_recovery::check_overlay_after_show(&apply_app, true);
                }
                return Err(AppError::Internal(
                    "could not refresh overlay renderer".into(),
                ));
            }
            if shown.opening || retry {
                crate::webview_recovery::check_overlay_after_show(&apply_app, false);
            }
            #[cfg(all(windows, debug_assertions))]
            if snapshot.phase == PipelineState::Listening {
                if let Some(operation) = apply_app
                    .state::<crate::pipeline::Pipeline>()
                    .current_operation()
                    .filter(|op| op.source == fono_core::OperationSource::WakeWord)
                {
                    tracing::info!(
                        event = "lira_overlay_visibility_applied",
                        operation = operation.id,
                        dispatch_ms = requested_at.elapsed().as_millis() as u64,
                        "wake overlay visibility applied on UI thread"
                    );
                }
            }
            #[cfg(not(all(windows, debug_assertions)))]
            let _ = requested_at;
            Ok(())
        },
    )
    .await
}
