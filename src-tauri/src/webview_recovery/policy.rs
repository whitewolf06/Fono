//! Resume bursts own one probe per window; stale callbacks cannot repair a
//! replacement or resurrect an interface after shutdown.

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Surface {
    Settings,
    Overlay,
}

impl Surface {
    pub fn from_label(label: &str) -> Option<Self> {
        match label {
            "settings" => Some(Self::Settings),
            "overlay" => Some(Self::Overlay),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Settings => "settings",
            Self::Overlay => "overlay",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Trigger {
    Refresh,
    OverlayShown,
    OverlayRestart,
    DisplayReset,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Ticket {
    pub surface: Surface,
    pub instance: u64,
    pub trigger: Trigger,
    sequence: u64,
}

// The display reset must not consume the health check for a recording that
// starts while the monitor is waking up. Both belong to this HWND only.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DisplayReset {
    Queued(Ticket),
    AfterHide,
}

#[derive(Default)]
struct Slot {
    instance: u64,
    pending: Option<Ticket>,
    display_reset: Option<DisplayReset>,
}

#[derive(Default)]
pub(super) struct Policy {
    next: u64,
    slots: [Slot; 2],
    closed: bool,
    overlay_show_recovery_requested: bool,
}

impl Policy {
    fn slot(&self, surface: Surface) -> &Slot {
        &self.slots[surface as usize]
    }

    fn slot_mut(&mut self, surface: Surface) -> &mut Slot {
        &mut self.slots[surface as usize]
    }

    pub fn attach(&mut self, surface: Surface) -> u64 {
        self.next += 1;
        let instance = self.next;
        *self.slot_mut(surface) = Slot {
            instance,
            ..Slot::default()
        };
        instance
    }

    pub fn request(&mut self, surface: Surface, instance: u64) -> Option<Ticket> {
        self.request_for(surface, instance, Trigger::Refresh)
    }

    fn request_for(&mut self, surface: Surface, instance: u64, trigger: Trigger) -> Option<Ticket> {
        let slot = self.slot(surface);
        if self.closed || slot.instance != instance || slot.pending.is_some() {
            return None;
        }
        self.next += 1;
        let ticket = Ticket {
            surface,
            instance,
            trigger,
            sequence: self.next,
        };
        self.slot_mut(surface).pending = Some(ticket);
        Some(ticket)
    }

    pub fn request_after_overlay_show(&mut self) -> Option<Ticket> {
        let instance = self.slot(Surface::Overlay).instance;
        if instance == 0 || self.closed || self.overlay_show_recovery_requested {
            return None;
        }
        // Keep this budget across replacements. The new renderer can also fail
        // when it is shown for the same recording or preview.
        let ticket = self.request_for(Surface::Overlay, instance, Trigger::OverlayShown)?;
        self.overlay_show_recovery_requested = true;
        Some(ticket)
    }

    pub fn request_display_reset(&mut self, instance: u64) -> Option<Ticket> {
        let slot = self.slot(Surface::Overlay);
        if self.closed
            || instance == 0
            || instance != slot.instance
            || slot.display_reset.is_some()
            || slot
                .pending
                .is_some_and(|t| t.trigger == Trigger::OverlayRestart)
        {
            return None;
        }
        self.next += 1;
        let ticket = Ticket {
            surface: Surface::Overlay,
            instance,
            trigger: Trigger::DisplayReset,
            sequence: self.next,
        };
        self.slot_mut(Surface::Overlay).display_reset = Some(DisplayReset::Queued(ticket));
        Some(ticket)
    }

    pub fn defer_display_reset(&mut self, ticket: Ticket) {
        if ticket.trigger == Trigger::DisplayReset && self.current(ticket) {
            self.slot_mut(Surface::Overlay).display_reset = Some(DisplayReset::AfterHide);
            // A previous successful show predates the display change. An
            // in-flight probe can still check this same visible interval.
            if self.slot(Surface::Overlay).pending.is_none() {
                self.overlay_show_recovery_requested = false;
            }
        }
    }

    pub fn resume_deferred_reset(&mut self) -> Option<Ticket> {
        let slot = self.slot_mut(Surface::Overlay);
        if slot.display_reset != Some(DisplayReset::AfterHide) {
            return None;
        }
        slot.display_reset = None;
        let instance = slot.instance;
        self.request_display_reset(instance)
    }

    pub fn request_overlay_restart(&mut self) -> Option<Ticket> {
        let slot = self.slot(Surface::Overlay);
        if self.closed
            || slot.instance == 0
            || slot
                .pending
                .is_some_and(|ticket| ticket.trigger == Trigger::OverlayRestart)
        {
            return None;
        }
        let instance = slot.instance;
        // A manual restart overrides queued probes of this overlay only.
        self.slot_mut(Surface::Overlay).pending = None;
        self.slot_mut(Surface::Overlay).display_reset = None;
        self.overlay_show_recovery_requested = true;
        self.request_for(Surface::Overlay, instance, Trigger::OverlayRestart)
    }

    pub fn overlay_hidden(&mut self) {
        self.overlay_show_recovery_requested = false;
        let slot = self.slot_mut(Surface::Overlay);
        if slot
            .pending
            .is_some_and(|ticket| ticket.trigger == Trigger::OverlayShown)
        {
            slot.pending = None;
        }
    }

    pub fn current(&self, ticket: Ticket) -> bool {
        let slot = self.slot(ticket.surface);
        !self.closed
            && match ticket.trigger {
                Trigger::DisplayReset => slot.display_reset == Some(DisplayReset::Queued(ticket)),
                _ => slot.pending == Some(ticket),
            }
    }

    #[cfg(windows)]
    pub fn instance(&self, surface: Surface) -> u64 {
        self.slot(surface).instance
    }

    pub fn finish(&mut self, ticket: Ticket) {
        if self.current(ticket) {
            let slot = self.slot_mut(ticket.surface);
            if ticket.trigger == Trigger::DisplayReset {
                slot.display_reset = None;
            } else {
                slot.pending = None;
            }
        }
    }

    pub fn detach(&mut self, surface: Surface, instance: u64) {
        if self.slot(surface).instance == instance {
            *self.slot_mut(surface) = Slot::default();
        }
    }

    pub fn close(&mut self) {
        self.closed = true;
        self.slots = Default::default();
    }

    pub fn restore_allowed(&self, ticket: Ticket) -> bool {
        let instance = self.slot(ticket.surface).instance;
        !self.closed && (instance == 0 || instance == ticket.instance)
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }
}

#[derive(Default)]
pub(super) struct InFlight(std::sync::atomic::AtomicUsize);

pub(super) struct FlightGuard<'a>(&'a InFlight);

impl InFlight {
    pub fn start(&self) -> FlightGuard<'_> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        FlightGuard(self)
    }
    pub fn active(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::SeqCst) > 0
    }
}
impl Drop for FlightGuard<'_> {
    fn drop(&mut self) {
        self.0 .0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// This port cannot navigate, replace a document, focus or show a native window.
pub(super) trait RenderSurface {
    type Error;
    fn visible(&self) -> Result<bool, Self::Error>;
    fn set_visible(&self, visible: bool) -> Result<(), Self::Error>;
    fn refresh_bounds(&self) -> Result<(), Self::Error>;
}

/// Gate only rendering. Suspending JS would lose session events when history
/// is disabled, and a hidden settings page still owns the last result.
pub(super) fn sync_settings<S: RenderSurface>(surface: &S, shown: bool) -> Result<(), S::Error> {
    if shown {
        reconcile_visible(surface, false)
    } else if surface.visible()? {
        surface.set_visible(false)
    } else {
        Ok(())
    }
}

pub(super) fn refresh<S: RenderSurface>(surface: &S) -> Result<(), S::Error> {
    if !surface.visible()? {
        return surface.refresh_bounds();
    }
    surface.set_visible(false)?;
    let refresh = surface.refresh_bounds();
    // Restore even after a bounds error: do not leave a healthy controller hidden.
    let restore = surface.set_visible(true);
    refresh.and(restore)
}

/// The native overlay just opened. Rebind the controller even if it still
/// reports itself as hidden, and make it visible even after a bounds error.
pub(super) fn show<S: RenderSurface>(surface: &S) -> Result<(), S::Error> {
    let bounds = surface.refresh_bounds();
    let visibility = surface.set_visible(true);
    bounds.and(visibility)
}

pub(super) fn reconcile_visible<S: RenderSurface>(
    surface: &S,
    rebind: bool,
) -> Result<(), S::Error> {
    match surface.visible() {
        Ok(true) if !rebind => Ok(()),
        Ok(true) => refresh(surface),
        _ => show(surface),
    }
}

#[cfg(test)]
mod tests;
