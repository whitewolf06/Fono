//! Overlay recovery and temporary previews, independent of dictation operations.

use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::error::{AppError, AppResult};
use crate::overlay_geometry::GeometryState;
use crate::state::AppState;
use crate::types::Settings;

mod dispatch;
mod position;
mod visibility;
mod window_layout;

pub(crate) use visibility::request as request_visibility;
#[cfg(windows)]
pub(crate) use visibility::{idle_for_display_reset, requested_visible};

#[derive(Clone, Copy, Serialize)]
pub struct OverlayPreview {
    id: u64,
    pub overlay_scale: f32,
    pub overlay_opacity: f32,
    pub overlay_mini_mode: bool,
}

#[derive(Default)]
pub struct OverlayRuntime {
    next_id: AtomicU64,
    preview: Mutex<Option<OverlayPreview>>,
    geometry: Mutex<GeometryState>,
    positions: position::Queue,
}

/// Renderer-only display flags survive native settings/visibility synchronization.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OverlayLayout {
    pub help_open: bool,
    #[serde(default)]
    pub error_visible: bool,
    #[serde(default)]
    pub content_height: Option<f64>,
}

#[derive(Debug, Serialize)]
pub struct OverlayDimensions {
    pub width: f64,
    pub height: f64,
}

#[tauri::command]
pub async fn set_overlay_layout(
    app: AppHandle,
    layout: OverlayLayout,
) -> AppResult<OverlayDimensions> {
    dispatch::run(app.clone(), move || {
        let runtime = app.state::<OverlayRuntime>();
        {
            let mut geometry = runtime.geometry.lock();
            geometry.help_open = layout.help_open;
            geometry.error_visible = layout.error_visible;
            geometry.content_height =
                crate::overlay_geometry::valid_content_height(layout.content_height);
        }
        window_layout::apply(&app, &overlay_window(&app)?)
    })
    .await
}

#[tauri::command]
pub fn get_overlay_preview(runtime: State<'_, OverlayRuntime>) -> Option<OverlayPreview> {
    *runtime.preview.lock()
}

pub fn has_preview(app: &AppHandle) -> bool {
    app.state::<OverlayRuntime>().preview.lock().is_some()
}

pub fn validate_appearance(scale: f32, opacity: f32) -> AppResult<()> {
    if !scale.is_finite()
        || !(0.5..=2.0).contains(&scale)
        || !opacity.is_finite()
        || !(0.1..=1.0).contains(&opacity)
    {
        return Err(AppError::Config(
            "Некорректный масштаб или непрозрачность оверлея".into(),
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn show_overlay_preview(
    app: AppHandle,
    overlay_scale: f32,
    overlay_opacity: f32,
    overlay_mini_mode: bool,
) -> AppResult<()> {
    validate_appearance(overlay_scale, overlay_opacity)?;
    let ticket = reserve_preview(&app.state::<OverlayRuntime>());
    show_preview_ticket(
        app,
        ticket,
        Some((overlay_scale, overlay_opacity, overlay_mini_mode)),
        false,
    )
    .await
}

async fn show_preview_ticket(
    app: AppHandle,
    ticket: u64,
    appearance: Option<(f32, f32, bool)>,
    recover_renderer: bool,
) -> AppResult<()> {
    let ui_app = app.clone();
    dispatch::run(app, move || {
        let runtime = ui_app.state::<OverlayRuntime>();
        if !preview_ticket_current(&runtime, ticket) {
            return Ok(());
        }
        let window = preview_window_on_ui(&ui_app)?;
        // Creating WebView2 can dispatch a newer preview or cancellation.
        if !preview_ticket_current(&runtime, ticket) {
            return Ok(());
        }
        let preview = preview_appearance(&ui_app, ticket, appearance);
        *runtime.preview.lock() = Some(preview);
        let shown = match show_window_on_ui(&ui_app, &window, recover_renderer) {
            Ok(shown) => shown,
            Err(error) => {
                *runtime.preview.lock() = None;
                let _ = ui_app.emit("overlay-preview", Option::<OverlayPreview>::None);
                return Err(error);
            }
        };
        // Cleanup belongs to the owned window task, even if its caller is cancelled.
        arm_preview_expiry(ui_app.clone(), ticket);
        if recover_renderer {
            crate::webview_recovery::check_overlay_renderer(&ui_app);
        } else if !shown.renderer_ready {
            crate::webview_recovery::check_overlay_after_show(&ui_app, true);
        }
        ui_app.emit("overlay-preview", Some(preview))?;
        Ok(())
    })
    .await
}

fn preview_appearance(
    app: &AppHandle,
    id: u64,
    appearance: Option<(f32, f32, bool)>,
) -> OverlayPreview {
    let (overlay_scale, overlay_opacity, overlay_mini_mode) = appearance.unwrap_or_else(|| {
        let settings = app.state::<AppState>().settings();
        (
            settings.overlay_scale,
            settings.overlay_opacity,
            settings.overlay_mini_mode,
        )
    });
    OverlayPreview {
        id,
        overlay_scale,
        overlay_opacity,
        overlay_mini_mode,
    }
}

/// Runs when the replacement has taken ownership. An existing recording,
/// pending result or preview already provides its own visible feedback.
#[cfg(windows)]
pub(crate) fn prepare_restart_preview(app: &AppHandle) {
    if requested_visible(app)
        || app.state::<crate::pipeline::Pipeline>().state() != crate::types::PipelineState::Idle
    {
        return;
    }
    let runtime = app.state::<OverlayRuntime>();
    let id = reserve_preview(&runtime);
    let preview = preview_appearance(app, id, None);
    *runtime.preview.lock() = Some(preview);
    arm_preview_expiry(app.clone(), id);
    let _ = app.emit("overlay-preview", Some(preview));
}

fn arm_preview_expiry(app: AppHandle, id: u64) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        let ui_app = app.clone();
        let result = dispatch::run(app, move || {
            // Serialize expiry with showing a newer preview and its event.
            if clear_preview_if_current(&ui_app.state::<OverlayRuntime>(), id) {
                ui_app.emit("overlay-preview", Option::<OverlayPreview>::None)?;
                request_visibility(&ui_app);
            }
            Ok(())
        })
        .await;
        if result.is_err() {
            tracing::warn!("could not expire overlay preview on UI thread");
        }
    });
}

#[tauri::command]
pub async fn reset_overlay_position(app: AppHandle) -> AppResult<()> {
    let activity = crate::application::updates::activity::lease()?;
    // A later dismissal also invalidates a preview still waiting on persistence.
    let ticket = reserve_preview(&app.state::<OverlayRuntime>());
    let owned_app = app.clone();
    app.state::<OverlayRuntime>()
        .positions
        .run(async move {
            let _activity = activity;
            let ui_app = owned_app.clone();
            let placement = dispatch::run(owned_app.clone(), move || {
                let runtime = ui_app.state::<OverlayRuntime>();
                if !preview_ticket_current(&runtime, ticket) {
                    return Ok(None);
                }
                let window = preview_window_on_ui(&ui_app)?;
                if !preview_ticket_current(&runtime, ticket) {
                    return Ok(None);
                }
                window_layout::place(&ui_app, &window, None).map(Some)
            })
            .await;
            let position = match placement {
                Ok(Some((x, y))) => persist_position(&owned_app, x, y).await,
                Ok(None) => return Ok(()),
                Err(error) => Err(error),
            };
            // Repair the renderer even if placing or saving the new position failed.
            let preview = show_preview_ticket(owned_app, ticket, None, true).await;
            position.and(preview)
        })
        .await
}

pub fn restore_position(app: &AppHandle, _settings: &Settings) -> AppResult<()> {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = position_operation(&app, |ui_app| {
            // Startup work may be delayed; use the latest saved preferences.
            let settings = ui_app.state::<AppState>().settings();
            window_layout::restore(ui_app, &overlay_window(ui_app)?, &settings)
        })
        .await;
        if result.is_err() {
            tracing::warn!("could not restore overlay position on UI thread");
        }
    });
    Ok(())
}

struct ShownOverlay {
    opening: bool,
    renderer_ready: bool,
}

/// Re-read the session after the asynchronous probe, before touching the
/// display. This never resets the preview, the captured field or the recording.
#[cfg(windows)]
pub(crate) fn repair_on_ui(window: &WebviewWindow) {
    let app = window.app_handle();
    if requested_visible(app) && show_window_on_ui(app, window, true).is_err() {
        tracing::warn!(
            event = "webview_recovery",
            window = "overlay",
            stage = "reshow_failed"
        );
    }
}

/// Called only on the main thread.
fn show_window_on_ui(
    app: &AppHandle,
    window: &WebviewWindow,
    rebind_renderer: bool,
) -> AppResult<ShownOverlay> {
    let minimized = window.is_minimized().unwrap_or(false);
    let opening = minimized || !window.is_visible().unwrap_or(false);
    show_with_available_layout(window_layout::apply(app, window), || {
        if minimized && window.unminimize().is_err() {
            tracing::warn!("could not unminimize overlay before showing it");
        }
        window.show()?;
        if !window.is_visible()? || window.is_minimized()? {
            return Err(AppError::Internal(
                "Окно индикатора осталось скрытым".into(),
            ));
        }
        Ok(())
    })?;
    let renderer_ready =
        crate::webview_recovery::show_overlay_surface(window, opening || rebind_renderer);
    Ok(ShownOverlay {
        opening,
        renderer_ready,
    })
}

fn preview_window_on_ui(app: &AppHandle) -> AppResult<WebviewWindow> {
    if let Some(window) = app.get_webview_window("overlay") {
        return Ok(window);
    }
    #[cfg(windows)]
    if let Some(window) = crate::webview_recovery::create_missing_overlay(app)? {
        return Ok(window);
    }
    overlay_window(app)
}

fn show_with_available_layout(
    layout: AppResult<OverlayDimensions>,
    show: impl FnOnce() -> AppResult<()>,
) -> AppResult<()> {
    if layout.is_err() {
        tracing::warn!("could not update overlay layout; showing at last available bounds");
    }
    show()
}

/// Called by the debounced renderer movement listener. Check the live window,
/// so hiding/minimizing and stale timers after a reset cannot overwrite its position.
pub async fn save_position(app: &AppHandle, x: i32, y: i32) -> AppResult<()> {
    position_operation(app, move |ui_app| {
        let window = overlay_window(ui_app)?;
        if !window.is_visible()? || window.is_minimized()? {
            return Ok(None);
        }
        let current = window.outer_position()?;
        if current.x != x || current.y != y || !window_layout::position_fits(&window, x, y)? {
            return Ok(None);
        }
        let position = ui_app
            .state::<OverlayRuntime>()
            .geometry
            .lock()
            .position_to_save((x, y));
        Ok(position)
    })
    .await
}

async fn position_operation(
    app: &AppHandle,
    work: impl FnOnce(&AppHandle) -> AppResult<Option<(i32, i32)>> + Send + 'static,
) -> AppResult<()> {
    let activity = crate::application::updates::activity::lease()?;
    let owned_app = app.clone();
    app.state::<OverlayRuntime>()
        .positions
        .run(async move {
            let _activity = activity;
            let ui_app = owned_app.clone();
            let position = dispatch::run(owned_app.clone(), move || work(&ui_app)).await?;
            if let Some((x, y)) = position {
                persist_position(&owned_app, x, y).await?;
            }
            Ok(())
        })
        .await
}

fn overlay_window(app: &AppHandle) -> AppResult<WebviewWindow> {
    app.get_webview_window("overlay")
        .ok_or_else(|| AppError::Internal("Окно оверлея недоступно".into()))
}

async fn persist_position(app: &AppHandle, x: i32, y: i32) -> AppResult<()> {
    let app = app.clone();
    let activity = crate::application::updates::activity::lease()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _activity = activity;
        persist_position_blocking(&app, x, y)
    })
    .await
    .map_err(|_| AppError::Internal("Не удалось сохранить положение индикатора".into()))?
}

fn persist_position_blocking(app: &AppHandle, x: i32, y: i32) -> AppResult<()> {
    let state = app.state::<AppState>();
    let base = state.settings();
    if base.overlay_x == Some(x) && base.overlay_y == Some(y) {
        return Ok(());
    }
    let mut settings = base.clone();
    settings.overlay_x = Some(x);
    settings.overlay_y = Some(y);
    state.persist_settings_delta(&base, &settings)?;
    Ok(())
}

#[tauri::command]
pub async fn position_overlay(app: AppHandle, position: String) -> AppResult<()> {
    if position != "top" && position != "bottom" {
        return Err(AppError::Config("Неизвестное положение индикатора".into()));
    }
    position_operation(&app, move |ui_app| {
        window_layout::place(ui_app, &overlay_window(ui_app)?, Some(&position)).map(Some)
    })
    .await
}
#[tauri::command]
pub fn hide_overlay_preview(app: AppHandle) -> AppResult<()> {
    invalidate_preview(&app.state::<OverlayRuntime>());
    app.emit("overlay-preview", Option::<OverlayPreview>::None)?;
    request_visibility(&app);
    Ok(())
}

fn reserve_preview(runtime: &OverlayRuntime) -> u64 {
    runtime.next_id.fetch_add(1, Ordering::AcqRel) + 1
}

fn preview_ticket_current(runtime: &OverlayRuntime, id: u64) -> bool {
    runtime.next_id.load(Ordering::Acquire) == id
}

fn invalidate_preview(runtime: &OverlayRuntime) {
    reserve_preview(runtime);
    *runtime.preview.lock() = None;
}

fn clear_preview_if_current(runtime: &OverlayRuntime, id: u64) -> bool {
    let mut preview = runtime.preview.lock();
    if preview.as_ref().map(|preview| preview.id) != Some(id) {
        return false;
    }
    *preview = None;
    true
}
