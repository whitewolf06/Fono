import { createApp } from "vue";
import { WlConfig, WlToastService } from "@whitelife-core/ui-kit";
import {
  initializeLocalization,
  installMessages,
  whiteUiLocale,
  followUiLanguage,
  setUiLanguage,
  browserSystemLanguage,
} from "./shared/infrastructure/localization";
import type { UiLanguage } from "./shared/domain/locale";
import { readPreferences } from "./shared/infrastructure/browser";
import type { Settings } from "./shared/infrastructure/native/ipcTypes";
import "@whitelife-core/ui-kit/styles/reset.css";
import "@whitelife-core/ui-kit/styles/base.css";
import "@whitelife-core/ui-kit/themes/graphite.css";
import "./styles.css";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isDesktop, call, subscribe } from "./shared/infrastructure/native/ipc";
import { waitForDesktopReady } from "./shared/infrastructure/native/startupReady";
import { workspaceKey } from "./shared/application/workspace";
import {
  createInteraction,
  interactionKey,
} from "./shared/application/interaction";
import {
  setupDocument,
  showStartupFailure,
} from "./shared/infrastructure/browser";
setupDocument();
const native = isDesktop();
initializeLocalization(
  native ? "auto" : readPreferences().uiLanguage,
  browserSystemLanguage(),
);
// Never initialize hash history or navigate to HomePage in the indicator.
async function loadMainWindow() {
  const [{ default: root }, { router }, createWorkspace] = await Promise.all([
    import("./app/App.vue"),
    import("./app/router"),
    native
      ? import("./app/nativeWorkspace").then((m) => m.createNativeWorkspace)
      : import("./app/mockWorkspace").then((m) => m.createMockWorkspace),
  ]);
  return { root, router, createWorkspace };
}
async function mount() {
  if (native)
    await waitForDesktopReady({
      listen: (ready) =>
        subscribe<boolean>("fono-runtime-ready", (value) => {
          if (value === true) ready();
        }),
      read: () => call<boolean>("get_runtime_ready"),
    });
  const overlay = native && getCurrentWindow().label === "overlay";
  if (native) {
    const locale = await call<{ language: UiLanguage; systemLanguage: string }>(
      "get_ui_locale",
    );
    initializeLocalization(locale.language, locale.systemLanguage);
  }
  const main = overlay ? null : await loadMainWindow();
  const app = createApp(
    main
      ? main.root
      : (await import("./features/overlay/presentation/NativeOverlay.vue"))
          .default,
  );
  installMessages(app);
  app.use(WlConfig, { locale: whiteUiLocale });
  app.use(WlToastService);
  if (main) {
    main.router.beforeEach((to) =>
      native && to.path === "/scenarios" ? "/" : true,
    );
    app.use(main.router);
    const workspace = main.createWorkspace();
    followUiLanguage(() => workspace.state.preferences.uiLanguage);
    app.provide(workspaceKey, workspace);
  }
  if (native)
    await subscribe<Settings>("settings-changed", (settings) =>
      setUiLanguage(settings.ui_language ?? "auto"),
    );
  app.provide(interactionKey, createInteraction());
  app.mount("#app");
}
void mount().catch(() => showStartupFailure());
