//! The left-click panel lives only while open. The native right-click menu
//! remains available even when the renderer is unavailable.
mod placement;

use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent, Wry,
};

use super::{appearance, menu_action, request_refresh, Status, RESTART_OVERLAY_MENU_ID};
use crate::{
    application::wake_lira,
    error::{AppError, AppResult},
    ipc::desktop_v3::DesktopSession,
    pipeline::Pipeline,
    state::AppState,
    types::{DictationTrigger, HotkeyMode, ModelId, SttSource},
};

pub(crate) const LABEL: &str = "tray-panel";

pub(crate) fn allows_command(name: &str) -> bool {
    matches!(
        name,
        "get_runtime_ready" | "get_ui_locale" | "tray_snapshot" | "tray_ready" | "tray_action"
    )
}

#[derive(Default)]
struct Panel {
    anchor: PhysicalPosition<f64>,
    opened: Option<Instant>,
    blurred: Option<Instant>,
}

pub(super) fn bind(app: &tauri::App, icon: &TrayIcon<Wry>) {
    app.manage(Mutex::new(Panel::default()));
    icon.on_tray_icon_event(|icon, event| {
        let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            position,
            ..
        } = event
        else {
            return;
        };
        let app = icon.app_handle().clone();
        // Leave the native tray callback before creating another WebView2.
        tauri::async_runtime::spawn(async move {
            let ui = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Err(error) = toggle(&ui, position) {
                    tracing::warn!(%error, "could not open tray panel");
                    menu_action(&ui, "show");
                }
            });
        });
    });
}

fn toggle(app: &AppHandle, anchor: PhysicalPosition<f64>) -> AppResult<()> {
    if let Some(window) = app.get_webview_window(LABEL) {
        window.destroy()?;
        return Ok(());
    }
    let now = Instant::now();
    let panel = app.state::<Mutex<Panel>>();
    {
        let mut panel = panel.lock();
        // A second click on the tray can blur the popup before MouseUp.
        if panel
            .blurred
            .take()
            .is_some_and(|at| now.duration_since(at) < Duration::from_millis(220))
        {
            return Ok(());
        }
        panel.anchor = anchor;
    }
    let _lease = crate::application::updates::activity::lease()?;
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("v3.html?view=tray".into()))
        .title("Fono")
        .inner_size(356.0, 560.0)
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .transparent(true)
        .shadow(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .focused(false)
        .visible(false)
        .build()?;
    panel.lock().opened = Some(now);
    let handle = app.clone();
    window.on_window_event(move |event| {
        let state = handle.state::<Mutex<Panel>>();
        match event {
            WindowEvent::Focused(false) if state.lock().opened == Some(now) => {
                state.lock().blurred = Some(Instant::now());
                dismiss(&handle, now);
            }
            WindowEvent::Destroyed => {
                let mut state = state.lock();
                if state.opened == Some(now) {
                    state.opened = None;
                }
            }
            _ => {}
        }
    });
    // Failed page loads must not leave an invisible renderer behind.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(10)).await;
        let ui = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if ui.state::<Mutex<Panel>>().lock().opened == Some(now) {
                if let Some(window) = ui.get_webview_window(LABEL) {
                    if !window.is_visible().unwrap_or(false) {
                        let _ = window.destroy();
                    }
                }
            }
        });
    });
    Ok(())
}

fn dismiss(app: &AppHandle, instance: Instant) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            if ui.state::<Mutex<Panel>>().lock().opened == Some(instance) {
                if let Some(window) = ui.get_webview_window(LABEL) {
                    let _ = window.destroy();
                }
            }
        });
    });
}

pub(crate) fn invalidate(app: &AppHandle) {
    if app
        .try_state::<Mutex<Panel>>()
        .is_some_and(|state| state.lock().opened.is_some())
    {
        let _ = app.emit_to(LABEL, "tray-changed", ());
    }
}

fn check_window(window: &WebviewWindow) -> AppResult<()> {
    if window.label() != LABEL {
        return Err(AppError::Config("Invalid tray window".into()));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn tray_ready(window: WebviewWindow, width: f64, height: f64) -> AppResult<()> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    app.run_on_main_thread(move || {
        let anchor = window.state::<Mutex<Panel>>().lock().anchor;
        if let Err(error) = placement::show(&window, anchor, width, height) {
            tracing::warn!(%error, "could not position tray panel");
            let _ = window.destroy();
        }
    })?;
    Ok(())
}

// This DTO deliberately contains no history, transcript, model path or endpoint.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    status: Status,
    paused: bool,
    busy: bool,
    lira: Option<bool>,
    has_last: bool,
    source: SttSource,
    model: Option<ModelId>,
    hotkey: String,
    hotkey_mode: HotkeyMode,
    dictation_trigger: DictationTrigger,
}

#[tauri::command]
pub(crate) fn tray_snapshot(window: WebviewWindow) -> AppResult<Snapshot> {
    check_window(&window)?;
    let app = window.app_handle();
    let state = appearance(app);
    let settings = app.state::<AppState>().settings();
    let has_last = app
        .state::<DesktopSession>()
        .last
        .lock()
        .as_ref()
        .is_some_and(|last| !last.text.is_empty());
    Ok(Snapshot {
        status: state.status,
        paused: state.paused,
        busy: app.state::<Pipeline>().current_operation().is_some(),
        lira: wake_lira::available().then_some(state.lira_enabled),
        has_last,
        source: settings.stt_source,
        model: settings.recognition_model_id(),
        hotkey: settings.hotkey,
        hotkey_mode: settings.hotkey_mode,
        dictation_trigger: settings.dictation_trigger,
    })
}

#[derive(Debug, Deserialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Action {
    Open,
    Settings,
    History,
    Files,
    RestartOverlay,
    Pause,
    Resume,
    LiraOn,
    LiraOff,
    CopyLast,
    Close,
    Quit,
}

impl Action {
    fn route(self) -> Option<&'static str> {
        match self {
            Self::Settings => Some("/settings"),
            Self::History => Some("/history"),
            Self::Files => Some("/files"),
            _ => None,
        }
    }
}

#[tauri::command]
pub(crate) async fn tray_action(window: WebviewWindow, action: Action) -> AppResult<()> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    match action {
        Action::CopyLast => {
            let text = app
                .state::<DesktopSession>()
                .last
                .lock()
                .as_ref()
                .map(|last| last.text.clone())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::Config("No recent dictation".into()))?;
            return crate::ipc::text::copy_dictation_text(app, text, None).await;
        }
        Action::LiraOn | Action::LiraOff => {
            if !wake_lira::available()
                || app.state::<Pipeline>().current_operation().is_some()
                || (action == Action::LiraOn && app.state::<AppState>().is_dictation_paused())
            {
                invalidate(&app);
                return Err(AppError::Config("Voice activation unavailable".into()));
            }
            let result = super::set_lira(&app, action == Action::LiraOn).await;
            request_refresh(&app);
            return result;
        }
        _ => {}
    }
    let ui = app.clone();
    app.run_on_main_thread(move || {
        if matches!(action, Action::Pause | Action::Resume | Action::Quit)
            && ui.state::<Pipeline>().current_operation().is_some()
        {
            invalidate(&ui);
            return;
        }
        if matches!(action, Action::Pause | Action::Resume) {
            // A delayed panel click must never cancel a newly started recording.
            ui.state::<AppState>()
                .set_dictation_paused(action == Action::Pause);
            request_refresh(&ui);
            return;
        }
        let _ = window.destroy();
        match action {
            Action::Quit => menu_action(&ui, "quit"),
            Action::RestartOverlay => menu_action(&ui, RESTART_OVERLAY_MENU_ID),
            Action::Open | Action::Settings | Action::History | Action::Files => {
                menu_action(&ui, "show");
                if let Some(route) = action.route() {
                    let _ = ui.emit_to("settings", "tray-navigate", route);
                }
            }
            _ => {}
        }
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_can_only_use_its_own_commands_and_startup_queries() {
        for command in [
            "get_runtime_ready",
            "get_ui_locale",
            "tray_snapshot",
            "tray_ready",
            "tray_action",
        ] {
            assert!(allows_command(command));
        }
        for command in [
            "get_settings",
            "get_desktop_snapshot",
            "get_dictation_history",
            "copy_dictation_text",
            "start_dictation",
        ] {
            assert!(!allows_command(command));
        }
    }

    #[test]
    fn tray_accepts_known_actions_and_only_routes_to_existing_pages() {
        for (input, route) in [
            ("settings", Some("/settings")),
            ("files", Some("/files")),
            ("history", Some("/history")),
            ("open", None),
            ("copy_last", None),
            ("restart_overlay", None),
            ("lira_off", None),
        ] {
            let action: Action = serde_json::from_value(input.into()).unwrap();
            assert_eq!(action.route(), route);
        }
        assert!(serde_json::from_value::<Action>("/arbitrary".into()).is_err());
    }
}
