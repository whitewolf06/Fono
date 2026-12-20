import { createApp } from "vue";
import TrayPanel from "./presentation/TrayPanel.vue";
import { nativeTray, previewTray } from "./infrastructure/trayPort";

export function createTrayApp(native: boolean) {
  return createApp(TrayPanel, { port: native ? nativeTray() : previewTray() });
}
