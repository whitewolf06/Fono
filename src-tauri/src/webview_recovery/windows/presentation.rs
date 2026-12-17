//! Native visibility is independent of the DOM in a transparent WebView2.
//! Only check our own HWND hierarchy, never the contents of another window.
use windows::Win32::{
    Foundation::{HWND, POINT},
    Graphics::Gdi::{ClientToScreen, MonitorFromPoint, MONITOR_DEFAULTTONULL},
    UI::WindowsAndMessaging::{
        GetWindowLongW, IsChild, SetWindowPos, WindowFromPoint, GWL_EXSTYLE, HWND_TOPMOST,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE, WS_EX_TOPMOST,
    },
};

use super::client_rect;

const RAISE_FLAGS: windows::Win32::UI::WindowsAndMessaging::SET_WINDOW_POS_FLAGS =
    windows::Win32::UI::WindowsAndMessaging::SET_WINDOW_POS_FLAGS(
        SWP_NOACTIVATE.0 | SWP_NOMOVE.0 | SWP_NOSIZE.0 | SWP_NOOWNERZORDER.0,
    );

pub(super) fn raise(host: HWND) -> bool {
    // SAFETY: the caller owns this HWND on the UI thread. Never activate,
    // unhide or resize here. Visibility remains owned by the native session.
    unsafe { SetWindowPos(host, HWND_TOPMOST, 0, 0, 0, 0, RAISE_FLAGS) }.is_ok()
}

pub(super) fn screen_error(host: HWND) -> Option<&'static str> {
    // SAFETY: the probe has checked this HWND is still the current shown host.
    if unsafe { GetWindowLongW(host, GWL_EXSTYLE) } as u32 & WS_EX_TOPMOST.0 == 0 {
        return Some("host_not_topmost");
    }
    let Some(rect) = client_rect(host) else {
        return Some("host_geometry_unavailable");
    };
    let mut origin = POINT::default();
    // SAFETY: origin is a writable client coordinate on the owning thread.
    if !unsafe { ClientToScreen(host, &mut origin) }.as_bool() {
        return Some("host_geometry_unavailable");
    }
    check_points(rect.right, rect.bottom, |x, y| {
        let point = POINT {
            x: origin.x.saturating_add(x),
            y: origin.y.saturating_add(y),
        };
        // SAFETY: hit testing doesn't move the pointer, inject input, or
        // inspect any fields. A WebView2 child can be the actual recipient.
        unsafe {
            if MonitorFromPoint(point, MONITOR_DEFAULTTONULL).is_invalid() {
                return None;
            }
            let hit = WindowFromPoint(point);
            Some(hit == host || IsChild(host, hit).as_bool())
        }
    })
}

fn check_points(
    width: i32,
    height: i32,
    mut hit: impl FnMut(i32, i32) -> Option<bool>,
) -> Option<&'static str> {
    if width <= 0 || height <= 0 {
        return Some("host_geometry_unavailable");
    }
    // Sample the interior, away from rounded corners. One exposed point
    // suffices, e.g. while another topmost window overlaps one side.
    let mut on_screen = false;
    for (x, y) in [
        (width / 2, height / 4),
        (width / 3, height / 2),
        (width - 1 - width / 3, height / 2),
    ] {
        match hit(x, y) {
            Some(true) => return None,
            Some(false) => on_screen = true,
            None => {}
        }
    }
    Some(if on_screen {
        "host_occluded"
    } else {
        "host_off_screen"
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::UI::WindowsAndMessaging::SWP_SHOWWINDOW;

    #[test]
    fn restacking_never_activates_or_unhides_the_overlay() {
        assert!(RAISE_FLAGS.contains(SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE));
        assert!(!RAISE_FLAGS.contains(SWP_SHOWWINDOW));
    }

    #[test]
    fn a_drawable_webview_can_be_off_screen_or_completely_covered() {
        assert_eq!(check_points(286, 88, |_, _| None), Some("host_off_screen"));
        assert_eq!(
            check_points(286, 88, |_, _| Some(false)),
            Some("host_occluded")
        );
        assert_eq!(check_points(286, 88, |x, _| Some(x > 160)), None);
        assert_eq!(check_points(1, 1, |x, y| Some(x == 0 && y == 0)), None);
        assert_eq!(
            check_points(286, 0, |_, _| panic!()),
            Some("host_geometry_unavailable")
        );
    }
}
