import { message } from "../../../shared/domain/messages";
import { call, subscribe } from "../../../shared/infrastructure/native/ipc";
import { createCoalescedRead } from "../../../shared/infrastructure/native/coalescedRead";
import type { TrayPort, TraySnapshot } from "../domain/panel";

function onEscape(close: () => void) {
  const handler = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.repeat) close();
  };
  document.addEventListener("keydown", handler);
  return () => document.removeEventListener("keydown", handler);
}

export function nativeTray(): TrayPort {
  document.documentElement.classList.add("tray-document");
  return {
    async watch(update, failed, escape) {
      const read = createCoalescedRead(
        () => call<TraySnapshot>("tray_snapshot"),
        update,
      );
      const refresh = () => read.refresh().catch(failed);
      const unlisten = await subscribe("tray-changed", refresh);
      const detach = onEscape(escape);
      await refresh();
      return () => {
        read.dispose();
        unlisten();
        detach();
      };
    },
    async ready() {
      const panel = document.querySelector(".tray-panel");
      if (!panel) throw new Error("Missing tray panel");
      const { width, height } = panel.getBoundingClientRect();
      await call("tray_ready", { width, height });
    },
    act: (action) => call<void>("tray_action", { action }),
  };
}

// The browser preview never queries the desktop or copies a real transcript.
export function previewTray(): TrayPort {
  const state: TraySnapshot = {
    status: "ready",
    paused: false,
    busy: false,
    lira: false,
    hasLast: true,
    source: "local",
    model: { engine: "whisper", variant: "small" },
    hotkey: "Ctrl+Space",
    hotkeyMode: "hold",
    dictationTrigger: "shortcut",
  };
  let push: ((value: TraySnapshot) => void) | undefined;
  return {
    async watch(update, _failed, escape) {
      push = update;
      push({ ...state });
      return onEscape(escape);
    },
    async ready() {},
    async act(action) {
      switch (action) {
        case "copy_last":
          return navigator.clipboard.writeText(message("tray.demo"));
        case "lira_on":
        case "lira_off":
          state.lira = action === "lira_on";
          break;
        case "pause":
        case "resume":
          state.paused = action === "pause";
          break;
        default: {
          const path = {
            history: "history",
            settings: "settings",
            files: "files",
            restart_overlay: "overlay",
            open: "",
            close: "",
            quit: "",
          }[action];
          location.assign("v3.html#/" + path);
          return;
        }
      }
      state.status = state.paused
        ? "paused"
        : state.lira
          ? "wake_listening"
          : "ready";
      push?.({ ...state });
    },
  };
}
