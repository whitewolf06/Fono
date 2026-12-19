use super::*;
use std::cell::RefCell;

#[test]
fn display_burst_rebuilds_once_without_taking_the_settings_or_show_probe() {
    let mut policy = Policy::default();
    let main = policy.attach(Surface::Settings);
    let overlay = policy.attach(Surface::Overlay);
    let settings = policy.request(Surface::Settings, main).unwrap();
    assert!(policy.request_display_reset(main).is_none());
    let reset = policy.request_display_reset(overlay).unwrap();
    assert_eq!(reset.trigger, Trigger::DisplayReset);
    assert!(policy.request_display_reset(overlay).is_none());
    let show = policy.request_after_overlay_show().unwrap();
    policy.finish(show);
    assert!(policy.current(reset));
    policy.overlay_hidden();
    assert!(policy.resume_deferred_reset().is_none());
    policy.finish(reset);
    assert!(policy.current(settings));
    assert!(policy.request_display_reset(overlay).is_some());
}

#[test]
fn busy_display_reset_waits_for_hide_and_rechecks_each_new_session() {
    let mut policy = Policy::default();
    let overlay = policy.attach(Surface::Overlay);
    let show = policy.request_after_overlay_show().unwrap();
    let reset = policy.request_display_reset(overlay).unwrap();
    policy.defer_display_reset(reset);
    assert!(policy.current(show));
    assert!(!policy.current(reset));
    assert!(policy.request_display_reset(overlay).is_none());
    policy.overlay_hidden();
    let next = policy.resume_deferred_reset().unwrap();
    assert_ne!(reset, next);
    assert!(policy.resume_deferred_reset().is_none());
    policy.finish(reset);
    assert!(policy.current(next));
    let new_show = policy.request_after_overlay_show().unwrap();
    policy.defer_display_reset(next);
    assert!(policy.current(new_show));
    policy.overlay_hidden();
    assert!(policy.resume_deferred_reset().is_some());
}

#[test]
fn a_resume_during_recording_rechecks_a_previously_healthy_window_only_once() {
    let mut p = Policy::default();
    let instance = p.attach(Surface::Overlay);
    let initial = p.request_after_overlay_show().unwrap();
    p.finish(initial);
    let reset = p.request_display_reset(instance).unwrap();
    p.defer_display_reset(reset);
    let after_sleep = p.request_after_overlay_show().unwrap();
    assert_ne!(initial, after_sleep);
    assert!(p.request_after_overlay_show().is_none());
    p.overlay_hidden();
    assert!(!p.current(after_sleep));
    assert!(p.resume_deferred_reset().is_some());
}

#[test]
fn an_explicit_probe_cannot_consume_the_next_show_without_scheduling_it() {
    let mut p = Policy::default();
    let instance = p.attach(Surface::Overlay);
    let old = p.request(Surface::Overlay, instance).unwrap();
    assert!(p.request_after_overlay_show().is_none());
    p.finish(old);
    assert!(p.request_after_overlay_show().is_some());
}

#[test]
fn manual_restart_supersedes_queued_or_deferred_display_reset() {
    for busy in [false, true] {
        let mut policy = Policy::default();
        let instance = policy.attach(Surface::Overlay);
        let reset = policy.request_display_reset(instance).unwrap();
        if busy {
            policy.defer_display_reset(reset);
        }
        let manual = policy.request_overlay_restart().unwrap();
        assert!(!policy.current(reset));
        policy.finish(reset);
        assert!(policy.request_display_reset(instance).is_none());
        policy.overlay_hidden();
        assert!(policy.resume_deferred_reset().is_none());
        assert!(policy.current(manual));
    }
}

#[test]
fn display_reset_cannot_outlive_its_window_or_shutdown() {
    let mut policy = Policy::default();
    let old = policy.attach(Surface::Overlay);
    let reset = policy.request_display_reset(old).unwrap();
    policy.defer_display_reset(reset);
    policy.detach(Surface::Overlay, old);
    let replacement = policy.attach(Surface::Overlay);
    assert!(policy.resume_deferred_reset().is_none());
    assert!(policy.request_display_reset(old).is_none());
    let current = policy.request_display_reset(replacement).unwrap();
    policy.defer_display_reset(reset);
    assert!(policy.current(current));
    policy.close();
    assert!(!policy.current(current));
    assert!(policy.request_display_reset(replacement).is_none());
}

#[test]
fn duplicate_notifications_share_one_probe_but_windows_are_independent() {
    let mut policy = Policy::default();
    let main = policy.attach(Surface::Settings);
    let overlay = policy.attach(Surface::Overlay);
    let first = policy.request(Surface::Settings, main).unwrap();
    assert!(policy.request(Surface::Settings, main).is_none());
    assert!(policy.request(Surface::Overlay, overlay).is_some());
    policy.finish(first);
    assert!(policy.request(Surface::Settings, main).is_some());
}

#[test]
fn late_completion_does_not_clear_a_new_probe() {
    let mut policy = Policy::default();
    let main = policy.attach(Surface::Settings);
    let first = policy.request(Surface::Settings, main).unwrap();
    policy.finish(first);
    let second = policy.request(Surface::Settings, main).unwrap();
    policy.finish(first);
    assert!(policy.current(second));
    assert!(!policy.current(first));
}

#[test]
fn replacing_a_window_invalidates_old_hooks_and_timeouts() {
    let mut policy = Policy::default();
    let old = policy.attach(Surface::Overlay);
    let ticket = policy.request(Surface::Overlay, old).unwrap();
    let new = policy.attach(Surface::Overlay);
    policy.detach(Surface::Overlay, old);
    assert!(!policy.current(ticket));
    assert!(policy.request(Surface::Overlay, old).is_none());
    assert!(policy.request(Surface::Overlay, new).is_some());
}

#[test]
fn visible_interval_gets_one_recovery_across_completion_and_replacement() {
    let mut policy = Policy::default();
    let first = policy.attach(Surface::Overlay);
    let ticket = policy.request_after_overlay_show().unwrap();
    assert_eq!(ticket.instance, first);
    assert!(policy.request_after_overlay_show().is_none());
    policy.finish(ticket);
    assert!(policy.request_after_overlay_show().is_none());
    policy.detach(Surface::Overlay, first);
    let replacement = policy.attach(Surface::Overlay);
    assert!(policy.request_after_overlay_show().is_none());
    policy.overlay_hidden();
    let ticket = policy.request_after_overlay_show().unwrap();
    assert_eq!(ticket.instance, replacement);
}

#[test]
fn hiding_retires_the_old_show_probe_before_the_next_recording() {
    let mut policy = Policy::default();
    policy.attach(Surface::Overlay);
    let old = policy.request_after_overlay_show().unwrap();
    policy.overlay_hidden();
    assert!(!policy.current(old));
    let next = policy.request_after_overlay_show().unwrap();
    policy.finish(old);
    assert!(policy.current(next));
}

#[test]
fn hiding_keeps_a_probe_requested_for_resume_or_explicit_reset() {
    let mut policy = Policy::default();
    let instance = policy.attach(Surface::Overlay);
    let reset = policy.request(Surface::Overlay, instance).unwrap();
    assert!(policy.request_after_overlay_show().is_none());
    policy.overlay_hidden();
    assert!(policy.current(reset));
}

#[test]
fn manual_restart_supersedes_overlay_probe_and_coalesces_duplicate_requests() {
    let mut policy = Policy::default();
    policy.attach(Surface::Overlay);
    let settings = policy.attach(Surface::Settings);
    let settings_probe = policy.request(Surface::Settings, settings).unwrap();
    let old_probe = policy.request_after_overlay_show().unwrap();
    let restart = policy.request_overlay_restart().unwrap();
    assert!(!policy.current(old_probe));
    assert!(policy.current(settings_probe));
    assert!(policy.request_overlay_restart().is_none());
    policy.finish(old_probe);
    policy.overlay_hidden();
    assert!(policy.current(restart));
    policy.finish(restart);
    assert!(policy.request_overlay_restart().is_some());
}

#[test]
fn destroyed_windows_cannot_be_repaired_by_a_late_callback() {
    let mut policy = Policy::default();
    let instance = policy.attach(Surface::Settings);
    let ticket = policy.request(Surface::Settings, instance).unwrap();
    policy.detach(Surface::Settings, instance);
    assert!(!policy.current(ticket));
    assert!(policy.request(Surface::Settings, instance).is_none());
}

#[test]
fn shutdown_cancels_pending_and_future_work() {
    let mut policy = Policy::default();
    let instance = policy.attach(Surface::Settings);
    let ticket = policy.request(Surface::Settings, instance).unwrap();
    policy.close();
    assert!(policy.is_closed());
    assert!(!policy.current(ticket));
    assert!(!policy.restore_allowed(ticket));
    assert!(policy.request(Surface::Settings, instance).is_none());
    let new = policy.attach(Surface::Settings);
    assert!(policy.request(Surface::Settings, new).is_none());
}

#[test]
fn nested_restore_keeps_process_alive_until_both_creations_finish() {
    let flight = InFlight::default();
    assert!(!flight.active());
    let outer = flight.start();
    {
        let _nested = flight.start();
        assert!(flight.active());
    }
    assert!(flight.active());
    drop(outer);
    assert!(!flight.active());
}

#[test]
fn restore_waits_for_destroy_without_replacing_a_newer_window() {
    let mut policy = Policy::default();
    let instance = policy.attach(Surface::Settings);
    let ticket = policy.request(Surface::Settings, instance).unwrap();
    assert!(policy.restore_allowed(ticket));
    policy.detach(Surface::Settings, instance);
    assert!(policy.restore_allowed(ticket));
    policy.attach(Surface::Settings);
    assert!(!policy.restore_allowed(ticket));
}

#[test]
fn only_owned_window_labels_are_recoverable() {
    assert_eq!(Surface::from_label("settings").unwrap().label(), "settings");
    assert_eq!(Surface::from_label("overlay").unwrap().label(), "overlay");
    assert!(Surface::from_label("other").is_none());
}

struct FakeSurface {
    visible: bool,
    bounds_fail: bool,
    restore_fail: bool,
    calls: RefCell<Vec<&'static str>>,
}

impl RenderSurface for FakeSurface {
    type Error = &'static str;
    fn visible(&self) -> Result<bool, Self::Error> {
        Ok(self.visible)
    }
    fn set_visible(&self, visible: bool) -> Result<(), Self::Error> {
        self.calls
            .borrow_mut()
            .push(if visible { "restore" } else { "hide" });
        if visible && self.restore_fail {
            Err("restore")
        } else {
            Ok(())
        }
    }
    fn refresh_bounds(&self) -> Result<(), Self::Error> {
        self.calls.borrow_mut().push("bounds");
        if self.bounds_fail {
            Err("bounds")
        } else {
            Ok(())
        }
    }
}

fn surface(visible: bool, bounds_fail: bool, restore_fail: bool) -> FakeSurface {
    FakeSurface {
        visible,
        bounds_fail,
        restore_fail,
        calls: RefCell::default(),
    }
}

#[test]
fn settings_only_change_visibility_when_crossing_the_tray_boundary() {
    let visible = surface(true, false, false);
    sync_settings(&visible, true).unwrap();
    sync_settings(&visible, false).unwrap();
    assert_eq!(*visible.calls.borrow(), ["hide"]);

    let hidden = surface(false, false, false);
    sync_settings(&hidden, false).unwrap();
    sync_settings(&hidden, true).unwrap();
    assert_eq!(*hidden.calls.borrow(), ["bounds", "restore"]);
}

#[test]
fn showing_settings_attempts_restore_even_if_the_bounds_are_stale() {
    let hidden = surface(false, true, false);
    assert!(sync_settings(&hidden, true).is_err());
    assert_eq!(*hidden.calls.borrow(), ["bounds", "restore"]);
}

#[test]
fn refresh_preserves_hidden_overlay_visibility() {
    let surface = surface(false, false, false);
    refresh(&surface).unwrap();
    assert_eq!(*surface.calls.borrow(), ["bounds"]);
}

#[test]
fn visible_surface_is_rebound_and_restored_without_navigation() {
    let surface = surface(true, false, false);
    refresh(&surface).unwrap();
    assert_eq!(*surface.calls.borrow(), ["hide", "bounds", "restore"]);
}

#[test]
fn refresh_error_still_restores_the_original_visibility() {
    let surface = surface(true, true, false);
    assert_eq!(refresh(&surface), Err("bounds"));
    assert_eq!(*surface.calls.borrow(), ["hide", "bounds", "restore"]);
}

#[test]
fn opening_overlay_restores_a_hidden_controller_even_after_bounds_failure() {
    let surface = surface(false, true, false);
    assert_eq!(reconcile_visible(&surface, false), Err("bounds"));
    assert_eq!(*surface.calls.borrow(), ["bounds", "restore"]);
}

#[test]
fn explicit_overlay_reset_rebinds_a_controller_that_already_reports_visible() {
    let surface = surface(true, false, false);
    reconcile_visible(&surface, false).unwrap();
    assert!(surface.calls.borrow().is_empty());
    reconcile_visible(&surface, true).unwrap();
    assert_eq!(*surface.calls.borrow(), ["hide", "bounds", "restore"]);
}

#[test]
fn visibility_retry_reports_a_bounds_error_even_if_controller_is_visible() {
    let surface = surface(true, true, false);
    assert_eq!(reconcile_visible(&surface, true), Err("bounds"));
    assert_eq!(*surface.calls.borrow(), ["hide", "bounds", "restore"]);
}

#[test]
fn restore_failure_is_not_reported_as_success() {
    let surface = surface(true, false, true);
    assert_eq!(refresh(&surface), Err("restore"));
}
