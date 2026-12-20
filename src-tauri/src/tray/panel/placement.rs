use tauri::{PhysicalPosition, PhysicalSize, WebviewWindow};

use crate::error::{AppError, AppResult};

pub(super) fn show(
    window: &WebviewWindow,
    anchor: PhysicalPosition<f64>,
    width: f64,
    height: f64,
) -> AppResult<()> {
    let monitor = window
        .monitor_from_point(anchor.x, anchor.y)?
        .or(window.primary_monitor()?)
        .ok_or_else(|| AppError::Internal("No monitor for tray".into()))?;
    let area = monitor.work_area();
    let (position, size) = bounds(
        anchor,
        area.position,
        area.size,
        monitor.scale_factor(),
        width,
        height,
    );
    // Move first, since moving between displays can change the WebView DPI.
    window.set_position(position)?;
    window.set_size(size)?;
    window.show()?;
    window.set_focus()?;
    Ok(())
}

fn bounds(
    anchor: PhysicalPosition<f64>,
    origin: PhysicalPosition<i32>,
    area: PhysicalSize<u32>,
    scale: f64,
    width: f64,
    height: f64,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let gap = (8.0 * scale).round() as i32;
    let x = anchor.x.round() as i32;
    let y = anchor.y.round() as i32;
    let axis = |start: i32, span: u32, logical: f64, point: i32, vertical: bool| {
        let margin = gap.min((span.saturating_sub(1) / 2) as i32);
        let first = start + margin;
        let last = start + span as i32 - margin;
        let size = ((logical * scale).ceil() as i32).clamp(1, (last - first).max(1));
        let ideal = if !vertical {
            point - size / 2
        } else if point - gap - size >= first || point > start + span as i32 / 2 {
            point - gap - size
        } else {
            point + gap
        };
        (ideal.clamp(first, (last - size).max(first)), size as u32)
    };
    let (left, w) = axis(origin.x, area.width, width.clamp(280.0, 420.0), x, false);
    let (top, h) = axis(origin.y, area.height, height.clamp(200.0, 660.0), y, true);
    (PhysicalPosition::new(left, top), PhysicalSize::new(w, h))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bottom_right_tray_respects_the_taskbar_and_scaled_work_area() {
        let (pos, size) = bounds(
            PhysicalPosition::new(1918., 1060.),
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1920, 1040),
            1.5,
            356.,
            450.,
        );
        assert_eq!(size, PhysicalSize::new(534, 675));
        assert_eq!(pos, PhysicalPosition::new(1374, 353));
    }

    #[test]
    fn top_or_side_tray_and_small_negative_coordinate_monitor() {
        let (pos, size) = bounds(
            PhysicalPosition::new(-1440., -180.),
            PhysicalPosition::new(-1400, -160),
            PhysicalSize::new(800, 500),
            1.25,
            356.,
            470.,
        );
        assert_eq!(pos, PhysicalPosition::new(-1390, -150));
        assert_eq!(size, PhysicalSize::new(445, 480));
        assert_eq!(pos.y + size.height as i32, 330);
    }
}
