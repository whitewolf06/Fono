//! Win32 notifications and WebView2 COM objects stay on their owning UI thread.
mod presentation;

use std::{
    cell::Cell,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use parking_lot::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::{
    CoTaskMemPWSTR, ExecuteScriptCompletedHandler,
    Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
};
use windows::Win32::{
    Foundation::{HANDLE, HWND, LPARAM, LRESULT, RECT, WPARAM},
    System::Power::{
        RegisterSuspendResumeNotification, UnregisterSuspendResumeNotification, HPOWERNOTIFY,
    },
    UI::{
        Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetClientRect, IsChild, IsIconic, IsWindowVisible, DEVICE_NOTIFY_WINDOW_HANDLE,
            PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMECRITICAL, PBT_APMRESUMESUSPEND, WM_DISPLAYCHANGE,
            WM_NCDESTROY, WM_POWERBROADCAST, WM_SIZE, WM_WINDOWPOSCHANGED,
        },
    },
};

use super::{
    policy::{self, Policy, RenderSurface, Surface, Ticket, Trigger},
    Runtime,
};

const SUBCLASS_ID: usize = 0x464F_4E4F;
const MOUNT_PROBE: &str = "Boolean(document.getElementById('app')?.firstElementChild)";
// Both dictation and selection mount an overlay-indicator. Read only structural
// and layout properties; never return a field value, text, or a screenshot.
// A layout query can succeed while Chromium's frame scheduler is frozen.
// Keep the token local to our document. A late frame from a previous show,
// another attempt or an old renderer cannot validate the current surface.
static NEXT_FRAME: AtomicU64 = AtomicU64::new(1);
const ARM_FRAME: &str = r#"
(() => {
    const probe = { id: '__TOKEN__', ready: false };
    window.__fonoOverlayFrame = probe;
    requestAnimationFrame(() => requestAnimationFrame(() => { probe.ready = true; }));
})()
"#;
const DRAWABLE_OVERLAY_PROBE: &str = r#"
(() => {
    if (!document.getElementById('app')?.firstElementChild) return 'not_mounted';
    const card = document.querySelector('#app .native-overlay .overlay-indicator');
    if (!card) return 'card_missing';
    if (document.visibilityState === 'hidden') return 'document_hidden';
    if (getComputedStyle(card).visibility !== 'visible') return 'card_hidden';
    for (let node = card; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || Number(style.opacity) === 0 ||
            style.contentVisibility === 'hidden') return 'card_hidden';
    }
    const rect = card.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0 && rect.left < innerWidth &&
          rect.top < innerHeight && rect.right > 0 && rect.bottom > 0)) return 'card_out_of_view';
    const probe = window.__fonoOverlayFrame;
    if ('__TOKEN__' !== '' && (probe?.id !== '__TOKEN__' || !probe?.ready)) return 'frame_stalled';
    return 'card_drawable';
})()
"#;

struct Hook {
    app: AppHandle,
    surface: Surface,
    instance: u64,
    notification: HPOWERNOTIFY,
    shown: Cell<bool>,
}

pub(super) fn attach(window: &WebviewWindow, surface: Surface, instance: u64) -> tauri::Result<()> {
    let hwnd = HWND(window.hwnd()?.0);
    // SAFETY: this HWND is owned by the current Tauri UI thread. The registered
    // subclass owns the Box until detach/WM_NCDESTROY on this same thread.
    unsafe {
        let notification =
            RegisterSuspendResumeNotification(HANDLE(hwnd.0), DEVICE_NOTIFY_WINDOW_HANDLE)
                .map_err(|_| tauri::Error::WindowNotFound)?;
        let hook = Box::new(Hook {
            app: window.app_handle().clone(),
            surface,
            instance,
            notification,
            shown: Cell::new(is_shown(hwnd)),
        });
        let pointer = Box::into_raw(hook);
        if !SetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, pointer as usize).as_bool() {
            let hook = Box::from_raw(pointer);
            let _ = UnregisterSuspendResumeNotification(hook.notification);
            return Err(tauri::Error::WindowNotFound);
        }
    }
    if surface == Surface::Settings && !is_shown(hwnd) {
        sync_settings_visibility(window.app_handle().clone(), instance, hwnd);
    }
    Ok(())
}

// A hidden/minimized HWND may still have a visible Chromium document. Leave
// the Win32 callback before dispatching COM work to the owning UI thread.
// Always sample the current HWND there, even after a rapid hide/show pair.
fn sync_settings_visibility(app: AppHandle, instance: u64, hwnd: HWND) {
    let host = hwnd.0 as isize;
    tauri::async_runtime::spawn(async move {
        let Some(window) = app.get_webview_window(Surface::Settings.label()) else {
            return;
        };
        let policy = app.state::<Runtime>().policy.clone();
        let _ = window.with_webview(move |webview| {
            {
                let current = policy.lock();
                if current.is_closed() || current.instance(Surface::Settings) != instance {
                    return;
                }
            }
            let surface = Controller(webview.controller());
            if policy::sync_settings(&surface, is_shown(HWND(host as *mut _))).is_err() {
                tracing::warn!(event = "webview_recovery", stage = "settings_visibility");
            }
        });
    });
}

pub(super) fn detach(window: &WebviewWindow) {
    if let Ok(hwnd) = window.hwnd() {
        // SAFETY: shutdown and creation/destruction run on the HWND owner thread.
        unsafe {
            detach_hwnd(HWND(hwnd.0));
        }
    }
}

unsafe fn detach_hwnd(hwnd: HWND) {
    let mut pointer = 0;
    // SAFETY: access only our own subclass ID/procedure on this UI-thread HWND.
    unsafe {
        if GetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, Some(&mut pointer)).as_bool()
            && RemoveWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID).as_bool()
        {
            let hook = Box::from_raw(pointer as *mut Hook);
            let _ = UnregisterSuspendResumeNotification(hook.notification);
            if let Some(runtime) = hook.app.try_state::<Runtime>() {
                runtime.policy.lock().detach(hook.surface, hook.instance);
            }
        }
    }
}

fn is_resume(message: u32, event: usize) -> bool {
    message == WM_DISPLAYCHANGE
        || (message == WM_POWERBROADCAST
            && matches!(
                event as u32,
                PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMECRITICAL | PBT_APMRESUMESUSPEND
            ))
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    data: usize,
) -> LRESULT {
    // SAFETY: refdata is the Box owned by our subclass until WM_NCDESTROY.
    unsafe {
        if message == WM_NCDESTROY {
            detach_hwnd(hwnd);
        } else if matches!(message, WM_SIZE | WM_WINDOWPOSCHANGED) {
            let hook = &*(data as *const Hook);
            if hook.surface == Surface::Settings {
                let shown = is_shown(hwnd);
                if hook.shown.replace(shown) != shown {
                    sync_settings_visibility(hook.app.clone(), hook.instance, hwnd);
                }
            }
        } else if is_resume(message, wparam.0) {
            let hook = &*(data as *const Hook);
            if hook.surface == Surface::Overlay {
                super::display_changed(&hook.app, hook.instance);
            } else {
                super::request(hook.app.clone(), hook.surface, hook.instance);
            }
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }
}

struct Controller(ICoreWebView2Controller);
impl RenderSurface for Controller {
    type Error = webview2_com::Error;

    fn visible(&self) -> Result<bool, Self::Error> {
        let mut visible = Default::default();
        // SAFETY: all COM work occurs inside Tauri's with_webview UI callback.
        unsafe {
            self.0.IsVisible(&mut visible)?;
        }
        Ok(visible.as_bool())
    }

    fn set_visible(&self, visible: bool) -> Result<(), Self::Error> {
        // Controller visibility never shows/activates the native HWND.
        unsafe {
            self.0.SetIsVisible(visible)?;
        }
        Ok(())
    }

    fn refresh_bounds(&self) -> Result<(), Self::Error> {
        let mut bounds = Default::default();
        // Rebind the existing surface without changing document, bounds or focus.
        unsafe {
            self.0.Bounds(&mut bounds)?;
            self.0.SetBounds(bounds)?;
            self.0.NotifyParentWindowPositionChanged()?;
        }
        Ok(())
    }
}

pub(super) fn show_overlay_surface(window: &WebviewWindow, rebind: bool) -> bool {
    // This is called on Tauri's UI thread, where with_webview invokes its
    // callback inline. Never wait on the UI thread if the callback is missing.
    let host = if rebind && window.label() == Surface::Overlay.label() {
        window.hwnd().ok().map(|handle| handle.0 as isize)
    } else {
        None
    };
    let (sender, mut receiver) = tokio::sync::oneshot::channel();
    let queued = window.with_webview(move |webview| {
        let surface = Controller(webview.controller());
        let raised = host.map_or(true, |handle| presentation::raise(HWND(handle as *mut _)));
        let ready = policy::reconcile_visible(&surface, rebind).is_ok() && raised;
        let error = host
            .map(|handle| HWND(handle as *mut _))
            .filter(|host| is_shown(*host))
            .and_then(|host| overlay_geometry_error(&surface.0, host));
        if let Some(reason) = error {
            tracing::debug!(
                event = "webview_recovery",
                window = "overlay",
                stage = "show_geometry_error",
                reason
            );
        }
        let _ = sender.send(ready && error.is_none());
    });
    queued.is_ok() && matches!(receiver.try_recv(), Ok(true))
}

fn is_shown(hwnd: HWND) -> bool {
    // SAFETY: read visibility for the current probe HWND on the UI thread.
    unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() }
}

fn client_rect(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    // SAFETY: the caller uses a current HWND on the UI thread.
    unsafe { GetClientRect(hwnd, &mut rect) }.ok()?;
    Some(rect)
}

fn overlay_geometry_error(
    controller: &ICoreWebView2Controller,
    host: HWND,
) -> Option<&'static str> {
    let mut container = Default::default();
    let mut bounds = Default::default();
    // SAFETY: the WebView2 controller is used only inside its owning callback.
    if unsafe { controller.ParentWindow(&mut container) }.is_err()
        || unsafe { controller.Bounds(&mut bounds) }.is_err()
    {
        return Some("controller_geometry_unavailable");
    }
    let container = HWND(container.0);
    // Wry uses its own child HWND between the Tauri host and WebView2.
    // SAFETY: both HWNDs are from the same current WebView2 window.
    if !unsafe { IsChild(host, container).as_bool() && IsWindowVisible(container).as_bool() } {
        return Some("controller_child_hidden");
    }
    let Some(host_rect) = client_rect(host) else {
        return Some("host_geometry_unavailable");
    };
    let controller_rect = RECT {
        left: bounds.left,
        top: bounds.top,
        right: bounds.right,
        bottom: bounds.bottom,
    };
    if host_rect.right <= host_rect.left
        || host_rect.bottom <= host_rect.top
        || client_rect(container) != Some(host_rect)
        || controller_rect != host_rect
    {
        return Some("controller_bounds_mismatch");
    }
    None
}

fn dom_probe_error(result: &str, overlay_shown: bool) -> Option<&'static str> {
    let reason = match result {
        "true" if !overlay_shown => return None,
        "\"card_drawable\"" => return None,
        "\"card_missing\"" => "card_missing",
        "\"document_hidden\"" => "document_hidden",
        "\"card_hidden\"" => "card_hidden",
        "\"card_out_of_view\"" => "card_out_of_view",
        "\"frame_stalled\"" => "frame_stalled",
        _ => return Some("document_unavailable"),
    };
    // If the overlay hid during this async probe, only mounting matters.
    overlay_shown.then_some(reason)
}

fn hidden_host_result(requested: bool) -> ProbeResult {
    if requested {
        tracing::warn!(
            event = "webview_recovery",
            window = "overlay",
            stage = "host_hidden"
        );
        ProbeResult::Unavailable
    } else {
        ProbeResult::Obsolete
    }
}

#[derive(PartialEq, Eq, Debug)]
pub(super) enum ProbeResult {
    Ready,
    Unavailable,
    Obsolete,
}

pub(super) async fn probe(
    app: &AppHandle,
    ticket: Ticket,
    policy: Arc<Mutex<Policy>>,
    repair: bool,
) -> ProbeResult {
    let Some(window) = app.get_webview_window(ticket.surface.label()) else {
        return ProbeResult::Obsolete;
    };
    let mut token = String::new();
    if ticket.trigger == Trigger::OverlayShown {
        if !policy.lock().current(ticket) {
            return ProbeResult::Obsolete;
        }
        if repair {
            let retry_window = window.clone();
            let retry_policy = policy.clone();
            // Rebind *before* requesting frames, never between a successful
            // animation callback and the visibility check.
            if window
                .run_on_main_thread(move || {
                    if retry_policy.lock().current(ticket) {
                        crate::overlay::repair_on_ui(&retry_window);
                    }
                })
                .is_err()
            {
                return ProbeResult::Unavailable;
            }
        }
        token = NEXT_FRAME.fetch_add(1, Ordering::Relaxed).to_string();
        if window.eval(ARM_FRAME.replace("__TOKEN__", &token)).is_err() {
            return ProbeResult::Unavailable;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
        if !policy.lock().current(ticket) {
            return ProbeResult::Obsolete;
        }
    }
    let hwnd = window.hwnd().ok().map(|handle| handle.0 as isize);
    let session_app = app.clone();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let queued = window.with_webview(move |webview| {
        if !policy.lock().current(ticket) {
            let _ = sender.send(ProbeResult::Obsolete);
            return;
        }
        let controller = webview.controller();
        let surface = Controller(controller.clone());
        let shown_overlay = hwnd
            .filter(|_| ticket.surface == Surface::Overlay)
            .filter(|handle| is_shown(HWND(*handle as *mut _)));
        if ticket.trigger == Trigger::OverlayShown && shown_overlay.is_none() {
            let _ = sender.send(hidden_host_result(crate::overlay::requested_visible(
                &session_app,
            )));
            return;
        }
        let surface_ready = if !repair || ticket.trigger == Trigger::OverlayShown {
            surface.visible().unwrap_or(false)
        } else if shown_overlay.is_some() {
            // Do not toggle the controller off just before reading the page's
            // visibility. A normal show/reset has already attempted the rebind.
            policy::show(&surface).is_ok()
        } else {
            policy::refresh(&surface).is_ok()
        };
        if !surface_ready {
            tracing::warn!(
                event = "webview_recovery",
                window = ticket.surface.label(),
                stage = "surface_error",
                "WebView2 surface is not ready"
            );
        }
        let geometry_error = shown_overlay
            .and_then(|handle| overlay_geometry_error(&controller, HWND(handle as *mut _)));
        let script = if shown_overlay.is_some() {
            DRAWABLE_OVERLAY_PROBE.replace("__TOKEN__", &token)
        } else {
            MOUNT_PROBE.to_owned()
        };
        let script = CoTaskMemPWSTR::from(script.as_str());
        let handler = ExecuteScriptCompletedHandler::create(Box::new(move |status, result| {
            if !policy.lock().current(ticket) {
                let _ = sender.send(ProbeResult::Obsolete);
                return Ok(());
            }
            let still_shown = shown_overlay.is_some_and(|handle| is_shown(HWND(handle as *mut _)));
            if ticket.trigger == Trigger::OverlayShown && !still_shown {
                let _ = sender.send(hidden_host_result(crate::overlay::requested_visible(
                    &session_app,
                )));
                return Ok(());
            }
            let error = if status.is_err() {
                Some("script_failed")
            } else {
                geometry_error
                    .filter(|_| still_shown)
                    .or_else(|| dom_probe_error(&result, still_shown))
                    .or_else(|| {
                        shown_overlay
                            .filter(|_| still_shown)
                            .and_then(|handle| presentation::screen_error(HWND(handle as *mut _)))
                    })
            };
            if let Some(reason) = error {
                tracing::warn!(
                    event = "webview_recovery",
                    window = ticket.surface.label(),
                    stage = "renderer_health_error",
                    reason,
                    "WebView2 did not pass the renderer health check"
                );
            }
            let result = if surface_ready && error.is_none() {
                ProbeResult::Ready
            } else {
                ProbeResult::Unavailable
            };
            let _ = sender.send(result);
            Ok(())
        }));
        // SAFETY: controller, script and callback are created/used on the UI thread.
        let submitted = unsafe {
            controller
                .CoreWebView2()
                .and_then(|core| core.ExecuteScript(*script.as_ref().as_pcwstr(), &handler))
        };
        if submitted.is_err() {
            tracing::warn!(
                event = "webview_recovery",
                window = ticket.surface.label(),
                stage = "probe_error",
                "could not submit renderer health check"
            );
        }
    });
    if queued.is_err() {
        return ProbeResult::Unavailable;
    }
    let timeout = if ticket.trigger == Trigger::OverlayShown {
        2
    } else {
        8
    };
    match tokio::time::timeout(Duration::from_secs(timeout), receiver).await {
        Ok(Ok(result)) => result,
        _ => ProbeResult::Unavailable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::UI::WindowsAndMessaging::{
        PBT_APMPOWERSTATUSCHANGE, PBT_APMSUSPEND, WM_SIZE,
    };

    #[test]
    fn handles_resume_and_display_reconfiguration_but_not_suspend_or_regular_messages() {
        for event in [
            PBT_APMRESUMEAUTOMATIC,
            PBT_APMRESUMECRITICAL,
            PBT_APMRESUMESUSPEND,
        ] {
            assert!(is_resume(WM_POWERBROADCAST, event as usize));
        }
        assert!(is_resume(WM_DISPLAYCHANGE, 0));
        assert!(!is_resume(WM_POWERBROADCAST, PBT_APMSUSPEND as usize));
        assert!(!is_resume(
            WM_POWERBROADCAST,
            PBT_APMPOWERSTATUSCHANGE as usize
        ));
        assert!(!is_resume(WM_SIZE, 0));
    }

    #[test]
    fn unexpected_native_hide_does_not_end_the_probe_as_if_recording_had_finished() {
        assert_eq!(hidden_host_result(true), ProbeResult::Unavailable);
        assert_eq!(hidden_host_result(false), ProbeResult::Obsolete);
    }

    #[test]
    fn mounted_document_is_not_enough_for_a_shown_overlay() {
        assert_eq!(dom_probe_error("true", true), Some("document_unavailable"));
        for reason in [
            "card_missing",
            "document_hidden",
            "card_hidden",
            "card_out_of_view",
            "frame_stalled",
        ] {
            let result = format!("\"{reason}\"");
            assert_eq!(dom_probe_error(&result, true), Some(reason));
            assert_eq!(dom_probe_error(&result, false), None);
        }
        assert_eq!(dom_probe_error("\"card_drawable\"", true), None);
        assert_eq!(dom_probe_error("true", false), None);
        assert_eq!(
            dom_probe_error("\"not_mounted\"", false),
            Some("document_unavailable")
        );
    }
}
