import assert from "node:assert/strict";
import { before, after, beforeEach, test } from "node:test";
import { createSSRApp, effectScope, h, reactive } from "vue";
import { renderToString } from "vue/server-renderer";
import { createServer } from "vite";

let server,
  createControls,
  createNativeOverlay,
  bindLayout,
  OverlayPreview,
  defaults,
  rawDefaults;
let invoke, calls, callbacks, listeners;
const flush = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
before(async () => {
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: (...args) => invoke(...args),
      metadata: { currentWindow: { label: "overlay" } },
      transformCallback: (callback) => {
        const id = callbacks.size + 1;
        callbacks.set(id, callback);
        return id;
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: (event) => listeners.delete(event),
    },
  };
  server = await createServer({
    appType: "custom",
    configFile: "vite.config.ts",
    server: { hmr: false, middlewareMode: true },
  });
  ({ defaults } = await server.ssrLoadModule(
    "/src/v3/features/preferences/domain/preferences.ts",
  ));
  ({ DEFAULT_SETTINGS: rawDefaults } = await server.ssrLoadModule(
    "/src/v3/shared/infrastructure/native/ipcTypes.ts",
  ));
  ({ createOverlayControls: createControls } = await server.ssrLoadModule(
    "/src/v3/features/overlay/infrastructure/overlayControls.ts",
  ));
  ({ default: OverlayPreview } = await server.ssrLoadModule(
    "/src/v3/features/overlay/presentation/OverlayPreview.vue",
  ));
  ({ createNativeOverlay } = await server.ssrLoadModule(
    "/src/v3/features/overlay/infrastructure/nativeOverlay.ts",
  ));
  ({ bindOverlayLayout: bindLayout } = await server.ssrLoadModule(
    "/src/v3/features/overlay/infrastructure/overlayLayout.ts",
  ));
  // Native adapter setup needs a class marker, but no native window or DOM is opened.
  globalThis.document = { documentElement: { classList: { add() {} } } };
});
beforeEach(() => {
  calls = [];
  callbacks = new Map();
  listeners = new Map();
  invoke = async (name, args) => {
    calls.push([name, args]);
    if (name === "plugin:event|listen") {
      listeners.set(args.event, callbacks.get(args.handler));
      return args.handler;
    }
    if (name === "get_settings") return structuredClone(rawDefaults);
    if (
      name === "get_overlay_preview" ||
      name === "get_live_dictation" ||
      name === "get_pending_dictation"
    )
      return null;
    if (name === "get_desktop_snapshot")
      return {
        state: "idle",
        operation_id: 0,
        source: null,
        level: 0,
        last: null,
      };
  };
});
after(async () => {
  await server?.close();
  delete globalThis.window;
  delete globalThis.document;
});
const choice = (preset = "clean", targetLanguage = null) => ({
  preset,
  targetLanguage,
});
const pending = (sessionId, patch = {}) => ({
  sessionId,
  phase: "awaiting_action",
  originalText: "Текст для проверки",
  resultText: null,
  createdAt: "2026-10-04T12:00:00Z",
  preset: "clean",
  targetLanguage: null,
  processingEnabled: true,
  source: "hotkey",
  error: null,
  insertionBlocked: false,
  ...patch,
});
function setup(patch = {}) {
  const state = reactive({
    preferences: { ...defaults, hotkeyMode: "toggle" },
    phase: "listening",
    sessionId: 4,
    preview: null,
    pending: null,
    processingChoice: null,
    ...patch,
  });
  let settings = structuredClone(rawDefaults),
    disposed = false;
  const commits = [];
  const controls = createControls(
    state,
    () => settings,
    (value) => {
      settings = value;
      commits.push(value);
    },
    () => disposed,
  );
  return {
    state,
    controls,
    commits,
    dispose() {
      disposed = true;
      controls.dispose();
    },
  };
}
function saveChoices() {
  const saves = [],
    original = invoke;
  invoke = async (name, args) => {
    if (name !== "update_overlay_processing_choice")
      return original(name, args);
    calls.push([name, args]);
    const d = deferred();
    saves.push({ ...d, request: args.request });
    return d.promise;
  };
  return saves;
}
const saved = (preset, targetLanguage = null) => ({
  ...rawDefaults,
  processing_preset: preset,
  processing_target_language: targetLanguage,
});

test("recognition choices coalesce with style, Stop awaits the last language, and failed save restores the confirmed language", async () => {
  const profile = { ...choice(), recognitionLanguage: "en" };
  const { state, controls, dispose } = setup({ sessionChoice: profile }),
    saves = saveChoices(),
    stops = [];
  try {
    controls.choose({ ...profile, recognitionLanguage: "ru" });
    const failed = controls.finish(async () => stops.push("stop"));
    saves[0].reject(new Error("Не удалось сохранить выбор"));
    await assert.rejects(failed, /Не удалось сохранить/);
    assert.equal(state.processingChoice.recognitionLanguage, "en");
    assert.equal(state.sessionChoice.recognitionLanguage, "en");
    controls.choose({ ...profile, recognitionLanguage: "ru" });
    controls.choose({
      ...profile,
      preset: "formal",
      recognitionLanguage: "auto",
    });
    const finish = controls.finish(async () =>
      stops.push(state.sessionChoice.recognitionLanguage),
    );
    saves[1].resolve({ ...saved("clean"), language: "ru" });
    await flush();
    assert.deepEqual(stops, []);
    assert.equal(saves[2].request.recognitionLanguage, "auto");
    saves[2].resolve({ ...saved("formal"), language: "auto" });
    await finish;
    assert.deepEqual(stops, ["auto"]);
  } finally {
    dispose();
  }
});

test("late language response cannot overwrite a successor session", async () => {
  const { state, controls, commits, dispose } = setup({
      sessionChoice: { ...choice(), recognitionLanguage: "ru" },
    }),
    saves = saveChoices();
  try {
    controls.choose({ ...choice(), recognitionLanguage: "en" });
    state.sessionId = 5;
    state.sessionChoice = { ...choice(), recognitionLanguage: "auto" };
    saves[0].resolve({ ...saved("clean"), language: "en" });
    await flush();
    assert.equal(state.sessionChoice.recognitionLanguage, "auto");
    assert.equal(state.processingChoice, null);
    assert.equal(commits.length, 0);
  } finally {
    dispose();
  }
});

test("profile confirmed choice survives a failed manual save and a successful override keeps its other settings", async () => {
  const profile = {
    preset: "task",
    targetLanguage: "de",
    processingEnabled: false,
    translationEnabled: true,
  };
  const { state, controls, dispose } = setup({ sessionChoice: { ...profile } }),
    saves = saveChoices();
  try {
    controls.choose({ ...profile, preset: "formal" });
    saves[0].reject(new Error("save failed"));
    await flush();
    assert.deepEqual({ ...state.processingChoice }, profile);
    controls.choose({ ...profile, preset: "raw" });
    saves[1].resolve({
      ...saved("raw", "de"),
      ai_mode: "off",
      processing_translation_enabled: true,
    });
    await flush();
    assert.equal(state.sessionChoice.preset, "raw");
    assert.equal(state.sessionChoice.processingEnabled, false);
    assert.equal(state.sessionChoice.targetLanguage, "de");
  } finally {
    dispose();
  }
});

test("overlay renders only the chosen profile label from session context", async () => {
  const html = await renderToString(
    createSSRApp({
      render: () =>
        h(OverlayPreview, {
          preferences: defaults,
          applicationProfile: "IDE",
          processingChoice: {
            preset: "task",
            targetLanguage: null,
            processingEnabled: true,
            translationEnabled: false,
          },
        }),
    }),
  );
  assert.match(html, /Профиль: IDE/);
  assert.ok(!html.includes("code.exe"));
});

test("recording controls persist immediately and Finish awaits the latest selected style and translation", async () => {
  const { state, controls, commits, dispose } = setup(),
    saves = saveChoices(),
    stops = [];
  try {
    controls.choose(choice("formal", "en"));
    assert.equal(saves.length, 1);
    assert.deepEqual(saves[0].request, {
      sessionId: 4,
      preset: "formal",
      targetLanguage: "en",
    });
    controls.choose(choice("task", "de"));
    const finishing = controls.finish(async () => stops.push(state.sessionId));
    saves[0].resolve(saved("formal", "en"));
    await flush();
    assert.equal(saves.length, 2);
    assert.deepEqual(stops, []);
    assert.deepEqual(
      commits,
      [],
      "superseded response must not reset the latest choice",
    );
    saves[1].resolve(saved("task", "de"));
    await finishing;
    assert.deepEqual(stops, [4]);
    assert.equal(commits.length, 1);
    assert.deepEqual(state.processingChoice, choice("task", "de"));
  } finally {
    dispose();
  }
});

test("Finish never stops a changed session or an already transcribing/pending operation", async () => {
  for (const change of [
    (s) => {
      s.sessionId = 5;
    },
    (s) => {
      s.phase = "transcribing";
    },
    (s) => {
      s.pending = pending(4);
      s.phase = "awaiting_action";
    },
  ]) {
    const { state, controls, dispose } = setup(),
      saves = saveChoices(),
      stops = [];
    try {
      controls.choose(choice("formal"));
      const finishing = controls.finish(async () => stops.push("stop"));
      change(state);
      saves[0].resolve(saved("formal"));
      await finishing;
      assert.deepEqual(stops, []);
    } finally {
      dispose();
    }
  }
});

test("persistence failure visibly rolls back choice and blocks Finish until a successful retry or Cancel", async () => {
  const { state, controls, dispose } = setup(),
    saves = saveChoices(),
    stops = [];
  try {
    controls.choose(choice("formal", "en"));
    const finishing = controls.finish(async () => stops.push("stop"));
    saves[0].reject(new Error("Не удалось сохранить выбор"));
    await assert.rejects(finishing, /Не удалось сохранить/);
    assert.deepEqual(state.processingChoice, {
      ...choice(),
      processingEnabled: true,
      translationEnabled: rawDefaults.processing_translation_enabled,
      recognitionLanguage: rawDefaults.language,
    });
    assert.match(controls.state.error, /Не удалось сохранить/);
    await assert.rejects(
      controls.finish(async () => stops.push("stop")),
      /Не удалось сохранить/,
    );
    assert.deepEqual(stops, []);
    controls.choose(choice("format", "fr"));
    const retry = controls.finish(async () => stops.push("stop"));
    saves[1].resolve(saved("format", "fr"));
    await retry;
    assert.deepEqual(stops, ["stop"]);
    controls.cancel();
    assert.equal(controls.state.error, "");
  } finally {
    dispose();
  }
});

test("pending choice and resolution belong to the exact pending session; Cancel bypasses failed persistence", async () => {
  const { state, controls, dispose } = setup({
      phase: "awaiting_action",
      pending: pending(12),
      sessionId: null,
    }),
    saves = saveChoices(),
    resolved = [];
  try {
    controls.choose(choice("task", "ru"));
    assert.equal(saves[0].request.sessionId, 12);
    const oldRequest = {
      sessionId: 12,
      action: "process_and_insert",
      preset: "task",
      targetLanguage: "ru",
    };
    const oldAction = controls.resolve(oldRequest, async (r) =>
      resolved.push(r),
    );
    state.pending = pending(13);
    saves[0].resolve(saved("task", "ru"));
    await oldAction;
    assert.deepEqual(resolved, []);
    controls.choose(choice("formal", "en"));
    assert.equal(saves[1].request.sessionId, 13);
    const newRequest = {
      sessionId: 13,
      action: "process_and_insert",
      preset: "formal",
      targetLanguage: "en",
    };
    const newAction = controls.resolve(newRequest, async (r) =>
      resolved.push(r),
    );
    saves[1].resolve(saved("formal", "en"));
    await newAction;
    assert.deepEqual(resolved, [newRequest]);
    controls.choose(choice("format"));
    const failed = controls.resolve(
      { ...newRequest, action: "process_and_insert" },
      async (r) => resolved.push(r),
    );
    saves[2].reject(new Error("Сохранение недоступно"));
    await assert.rejects(failed, /недоступно/);
    const cancel = { sessionId: 13, action: "cancel" };
    await controls.resolve(cancel, async (r) => resolved.push(r));
    assert.deepEqual(resolved.at(-1), cancel);
    assert.equal(controls.state.error, "");
  } finally {
    dispose();
  }
});

test("raw insertion bypasses failed style persistence without processing; stale raw or Cancel cannot discard the current choice", async () => {
  const { state, controls, dispose } = setup({
      phase: "awaiting_action",
      pending: pending(30),
      sessionId: null,
    }),
    saves = saveChoices(),
    resolved = [];
  try {
    controls.choose(choice("formal", "en"));
    const processing = controls.resolve(
      {
        sessionId: 30,
        action: "process_and_insert",
        preset: "formal",
        targetLanguage: "en",
      },
      async (r) => resolved.push(r),
    );
    saves[0].reject(new Error("Выбор не сохранён"));
    await assert.rejects(processing, /не сохранён/);
    for (const action of ["insert_raw", "cancel"]) {
      await controls.resolve({ sessionId: 29, action }, async (r) =>
        resolved.push(r),
      );
      assert.match(
        controls.state.error,
        /не сохранён/,
        "stale actions cannot clear a current session error",
      );
    }
    assert.deepEqual(resolved, []);
    const raw = { sessionId: 30, action: "insert_raw" };
    await controls.resolve(raw, async (r) => resolved.push(r));
    assert.deepEqual(resolved, [raw]);
    assert.equal(controls.state.error, "");
    assert.equal(
      saves.length,
      1,
      "raw fallback performs no new persistence or model work",
    );
    assert.equal(state.pending.sessionId, 30);
  } finally {
    dispose();
  }
});

async function render(patch = {}, props = {}) {
  const app = createSSRApp({
    render: () =>
      h(OverlayPreview, {
        preferences: {
          ...defaults,
          hotkeyMode: "toggle",
          processingEnabled: true,
          overlayQuickProcessing: true,
          ...patch,
        },
        phase: "listening",
        interactive: true,
        elapsed: 31,
        ...props,
      }),
  });
  return renderToString(app);
}
function buttons(html) {
  return [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map(
    (m) => m[0],
  );
}

test("recognition selector follows session model capability, stays independent of translation, and locks after recording", async () => {
  const html = await render(
    { language: "ru", processingTranslation: "en" },
    {
      processingChoice: {
        ...choice("clean", "en"),
        recognitionLanguage: "auto",
      },
    },
  );
  assert.match(
    buttons(html).find((b) =>
      b.includes('aria-label="Выбрать язык распознавания"'),
    ),
    />Авто<\/button>/,
  );
  for (const phase of ["transcribing", "processing", "awaiting_action"]) {
    const locked = await render({}, { phase });
    assert.match(
      buttons(locked).find((b) =>
        b.includes('aria-label="Выбрать язык распознавания"'),
      ),
      /disabled/,
    );
  }
  const mono = await render(
    { model: "small" },
    { recognition: { options: [], fixedLanguage: "ru" } },
  );
  assert.doesNotMatch(mono, /aria-label="Выбрать язык распознавания"/);
  assert.match(mono, /Только RU/);
  assert.match(mono, /многоязычная модель Whisper/);
  const automatic = await render({ model: "parakeet:tdt_0.6b_v3_int8" });
  assert.doesNotMatch(automatic, /aria-label="Выбрать язык распознавания"/);
  assert.match(automatic, /Язык: авто/);
  const unknown = await render(
    {},
    { recognition: { options: [], fixedLanguage: null } },
  );
  assert.doesNotMatch(unknown, /aria-label="Выбрать язык распознавания"/);
});

test("browser demo applies language only while recording and refuses unavailable model choices", async () => {
  const { useOverlayDemo } = await server.ssrLoadModule(
    "/src/v3/features/overlay/application/useOverlayDemo.ts",
  );
  const preferences = { ...defaults },
    scope = effectScope();
  const demo = scope.run(() => useOverlayDemo(() => preferences));
  try {
    demo.chooseProcessing({ ...choice(), recognitionLanguage: "en" });
    assert.equal(preferences.language, "en");
    demo.select("awaiting_action");
    demo.chooseProcessing({ ...choice(), recognitionLanguage: "ru" });
    assert.equal(preferences.language, "en");
    demo.select("listening");
    preferences.model = "giga_am:v3_e2e_rnnt_int8";
    demo.chooseProcessing({ ...choice(), recognitionLanguage: "auto" });
    assert.equal(
      preferences.language,
      "en",
      "read-only monolingual backend cannot promise a language override",
    );
  } finally {
    scope.stop();
  }
});

test("recording shows switches even with processing off so it can be enabled during toggle capture", async () => {
  const enabled = await render();
  assert.match(enabled, /aria-label="Выбрать стиль обработки"/);
  assert.match(enabled, /aria-label="Выбрать язык перевода"/);
  assert.equal(
    buttons(enabled).filter((b) =>
      b.includes("overlay-indicator-action accept"),
    ).length,
    1,
  );
  assert.match(
    buttons(enabled).find((b) => b.includes("overlay-indicator-action accept")),
    /Завершить/,
  );
  assert.match(
    buttons(enabled).find((b) => b.includes("overlay-indicator-action cancel")),
    /Отменить запись/,
  );
  for (const patch of [
    { hotkeyMode: "hold" },
    { overlayQuickProcessing: false },
  ]) {
    const html = await render(patch);
    assert.doesNotMatch(html, /aria-label="Выбрать стиль обработки"/);
    assert.doesNotMatch(html, /aria-label="Выбрать язык перевода"/);
    assert.equal(
      buttons(html).filter((b) => b.includes("overlay-indicator-action accept"))
        .length,
      1,
    );
    assert.equal(
      buttons(html).filter((b) => b.includes("overlay-indicator-action cancel"))
        .length,
      1,
    );
  }
  const off = await render({ processingEnabled: false });
  assert.match(off, /aria-label="Постобработка"/);
  assert.match(off, /aria-label="Перевод"[^>]*disabled/);
});

test("saving blocks Finish and switches but Cancel remains available; ready result offers Copy and Close only", async () => {
  const html = await render(
    {},
    { processingSaving: true, processingChoice: choice("formal", "en") },
  );
  assert.match(
    buttons(html).find((b) => b.includes("overlay-indicator-action accept")),
    /\bdisabled\b/,
  );
  assert.doesNotMatch(
    buttons(html).find((b) => b.includes("overlay-indicator-action cancel")),
    /\bdisabled\b/,
  );
  const choices = buttons(html).filter((b) =>
    b.includes("overlay-indicator-option"),
  );
  assert.equal(choices.length, 2);
  assert.ok(choices.every((b) => /\bdisabled\b/.test(b)));
  const pendingHtml = await render(
    {},
    {
      phase: "awaiting_action",
      pending: pending(20, {
        copyOnly: true,
        preset: "formal",
        targetLanguage: "en",
        resultText: "Обработанный вариант",
      }),
    },
  );
  assert.match(pendingHtml, /Обработанный вариант/);
  assert.match(pendingHtml, /aria-label="Скопировать текст и закрыть"/);
  assert.doesNotMatch(pendingHtml, /overlay-indicator-action accept/);
  assert.match(
    buttons(pendingHtml).find((b) =>
      b.includes("overlay-indicator-action cancel"),
    ),
    /Закрыть без копирования/,
  );
});

test("native hydration waits for event bindings and never overwrites newer settings or preview events", async () => {
  const oldSettings = deferred(),
    oldPreview = deferred(),
    subscriptions = [],
    getters = [];
  const baseline = invoke;
  invoke = async (name, args) => {
    if (name === "plugin:event|listen") {
      calls.push([name, args]);
      const ready = deferred();
      subscriptions.push(() => {
        listeners.set(args.event, callbacks.get(args.handler));
        ready.resolve(args.handler);
      });
      return ready.promise;
    }
    if (name === "get_settings") {
      getters.push(name);
      return oldSettings.promise;
    }
    if (name === "get_overlay_preview") {
      getters.push(name);
      return oldPreview.promise;
    }
    return baseline(name, args);
  };
  const overlay = createNativeOverlay();
  try {
    await flush();
    assert.deepEqual(
      getters,
      [],
      "hydration must not race subscription installation",
    );
    subscriptions.forEach((ready) => ready());
    await flush();
    assert.ok(getters.includes("get_settings"));
    const fresh = {
      ...rawDefaults,
      hotkey_mode: "toggle",
      overlay_quick_processing: false,
      processing_preset: "formal",
      processing_target_language: "fr",
    };
    listeners.get("settings-changed")({ payload: fresh });
    listeners.get("overlay-preview")({
      payload: {
        overlay_scale: 1.2,
        overlay_opacity: 0.7,
        overlay_mini_mode: true,
      },
    });
    oldSettings.resolve({
      ...rawDefaults,
      hotkey_mode: "hold",
      processing_preset: "clean",
    });
    oldPreview.resolve({
      overlay_scale: 0.7,
      overlay_opacity: 1,
      overlay_mini_mode: false,
    });
    await flush();
    assert.equal(overlay.state.preferences.hotkeyMode, "toggle");
    assert.equal(overlay.state.preferences.overlayQuickProcessing, false);
    assert.equal(overlay.state.preferences.processingMode, "formal");
    assert.equal(overlay.state.preferences.overlayScale, 120);
    assert.equal(overlay.state.preferences.overlayOpacity, 70);
    assert.equal(overlay.state.preferences.overlayCompact, true);
  } finally {
    oldSettings.resolve(rawDefaults);
    oldPreview.resolve(null);
    subscriptions.forEach((ready) => ready());
    overlay.dispose();
    await flush();
  }
});

test("overlay hidden while listeners settle defers hydration until one show resync", async () => {
  const previousDocument = globalThis.document;
  const previousAdd = globalThis.window.addEventListener;
  const previousRemove = globalThis.window.removeEventListener;
  const handlers = new Map();
  const subscriptions = [];
  globalThis.document = {
    ...previousDocument,
    visibilityState: "visible",
    addEventListener: (name, handler) => handlers.set(name, handler),
    removeEventListener: (name) => handlers.delete(name),
  };
  globalThis.window.addEventListener = (name, handler) =>
    handlers.set(name, handler);
  globalThis.window.removeEventListener = (name) => handlers.delete(name);
  const baseline = invoke;
  invoke = async (name, args) => {
    if (name !== "plugin:event|listen") return baseline(name, args);
    calls.push([name, args]);
    const ready = deferred();
    subscriptions.push(() => {
      listeners.set(args.event, callbacks.get(args.handler));
      ready.resolve(args.handler);
    });
    return ready.promise;
  };
  const overlay = createNativeOverlay();
  try {
    await flush();
    assert.ok(subscriptions.length > 0);
    globalThis.document.visibilityState = "hidden";
    handlers.get("visibilitychange")();
    subscriptions.forEach((ready) => ready());
    await flush();
    assert.deepEqual(
      calls.filter(([name]) => name.startsWith("get_")),
      [],
      "late listener readiness must not start reads in a hidden overlay",
    );
    globalThis.document.visibilityState = "visible";
    handlers.get("visibilitychange")();
    handlers.get("focus")();
    for (let index = 0; index < 4; index++) await flush();
    for (const command of [
      "get_settings",
      "get_overlay_preview",
      "get_pending_dictation",
      "get_desktop_snapshot",
    ])
      assert.equal(
        calls.filter(([name]) => name === command).length,
        1,
        `${command} should run once after show + focus`,
      );
  } finally {
    subscriptions.forEach((ready) => ready());
    overlay.dispose();
    assert.equal(handlers.size, 0);
    globalThis.document = previousDocument;
    if (previousAdd) globalThis.window.addEventListener = previousAdd;
    else delete globalThis.window.addEventListener;
    if (previousRemove) globalThis.window.removeEventListener = previousRemove;
    else delete globalThis.window.removeEventListener;
    await flush();
  }
});

test("overlay ignores a session snapshot that completes after the window hides", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = { ...previousDocument, visibilityState: "visible" };
  const snapshot = deferred();
  const baseline = invoke;
  invoke = async (name, args) => {
    if (name !== "get_desktop_snapshot") return baseline(name, args);
    calls.push([name, args]);
    return snapshot.promise;
  };
  const overlay = createNativeOverlay();
  try {
    for (let index = 0; index < 4; index++) await flush();
    assert.equal(
      calls.filter(([name]) => name === "get_desktop_snapshot").length,
      1,
    );
    globalThis.document.visibilityState = "hidden";
    snapshot.resolve({
      state: "listening",
      operation_id: 73,
      source: "hotkey",
      level: 0.3,
      last: null,
    });
    await flush();
    assert.equal(overlay.state.sessionId, null);
    assert.equal(overlay.state.phase, "idle");
    assert.equal(overlay.state.level, 0);
  } finally {
    snapshot.resolve(null);
    overlay.dispose();
    globalThis.document = previousDocument;
    await flush();
  }
});

test("a terminal outcome cannot clear a successor pending event that arrived before its capture snapshot", async () => {
  const overlay = createNativeOverlay();
  try {
    for (let index = 0; index < 4; index++) await flush();
    listeners.get("pending-dictation")({ payload: pending(10) });
    listeners.get("backend-event-v1")({
      payload: {
        schema_version: 1,
        kind: "dictation_outcome",
        payload: { operation_id: 9, outcome: "cancelled" },
      },
    });
    assert.equal(overlay.state.pending.sessionId, 10);
    assert.equal(overlay.state.phase, "awaiting_action");
    assert.equal(overlay.state.dictationOutcome, undefined);
  } finally {
    overlay.dispose();
    await flush();
  }
});

test("a completed paste retires pending text before late events can show it again", async () => {
  const overlay = createNativeOverlay();
  try {
    for (let index = 0; index < 4; index++) await flush();
    listeners.get("pending-dictation")({ payload: pending(10) });
    listeners.get("backend-event-v1")({
      payload: {
        schema_version: 1,
        kind: "dictation_outcome",
        payload: { operation_id: 10, outcome: "completed" },
      },
    });
    assert.equal(overlay.state.pending, null);
    assert.equal(overlay.state.phase, "done");
    listeners.get("pending-dictation")({ payload: pending(10) });
    assert.equal(overlay.state.pending, null);
    listeners.get("pending-dictation")({ payload: pending(11) });
    assert.equal(overlay.state.pending.sessionId, 11);
  } finally {
    overlay.dispose();
    await flush();
  }
});

test("an inserting snapshot cannot flash the older awaiting-action text", async () => {
  const baseline = invoke;
  invoke = async (name, args) =>
    name === "get_pending_dictation"
      ? pending(9)
      : name === "get_desktop_snapshot"
        ? {
            state: "injecting",
            operation_id: 9,
            level: 0,
            source: "hotkey",
            last: null,
          }
        : baseline(name, args);
  const overlay = createNativeOverlay();
  try {
    for (let index = 0; index < 4; index++) await flush();
    const html = await render(
      {},
      {
        phase: overlay.state.phase,
        pending: overlay.state.pending,
        sessionId: overlay.state.sessionId,
      },
    );
    assert.doesNotMatch(html, /overlay-indicator-result/);
    assert.match(html, /data-phase="processing"/);
  } finally {
    overlay.dispose();
    await flush();
  }
});

test("a completed snapshot ignores the adjacent older pending getter", async () => {
  const baseline = invoke;
  invoke = async (name, args) =>
    name === "get_pending_dictation"
      ? pending(9)
      : name === "get_desktop_snapshot"
        ? {
            state: "idle",
            operation_id: 0,
            level: 0,
            source: null,
            last: null,
            outcome: { operation_id: 9, outcome: "completed" },
          }
        : baseline(name, args);
  const overlay = createNativeOverlay();
  try {
    for (let index = 0; index < 4; index++) await flush();
    assert.equal(overlay.state.pending, null);
    assert.equal(overlay.state.dictationOutcome, "completed");
  } finally {
    overlay.dispose();
    await flush();
  }
});

test("overlay hydration honors terminal snapshot even when the adjacent pending read is older", async () => {
  const baseline = invoke;
  invoke = async (name, args) =>
    name === "get_pending_dictation"
      ? pending(9)
      : name === "get_desktop_snapshot"
        ? {
            state: "idle",
            operation_id: 0,
            level: 0,
            source: null,
            last: null,
            outcome: { operation_id: 9, outcome: "cancelled" },
          }
        : baseline(name, args);
  const overlay = createNativeOverlay();
  try {
    for (let index = 0; index < 4; index++) await flush();
    assert.equal(overlay.state.pending, null);
    assert.equal(overlay.state.dictationOutcome, "cancelled");
    assert.equal(overlay.state.phase, "cancelled");
  } finally {
    overlay.dispose();
    await flush();
  }
});

test("a delayed outcome queues one overlay follow-up while the successor snapshot is in flight", async () => {
  const overlay = createNativeOverlay();
  const first = deferred();
  try {
    for (let index = 0; index < 4; index++) await flush();
    const baseline = invoke;
    let reads = 0;
    const successor = {
      state: "listening",
      operation_id: 10,
      source: "hotkey",
      level: 0,
      last: null,
    };
    invoke = async (name, args) =>
      name === "get_desktop_snapshot"
        ? ++reads === 1
          ? first.promise
          : successor
        : baseline(name, args);
    const emit = (kind, payload) =>
      listeners.get("backend-event-v1")({
        payload: { schema_version: 1, kind, payload },
      });
    emit("pipeline_state", { state: "listening" });
    await flush();
    assert.equal(reads, 1);
    emit("dictation_outcome", { operation_id: 9, outcome: "cancelled" });
    first.resolve(successor);
    for (let index = 0; index < 8; index++) await flush();
    assert.equal(reads, 2, "outcomes coalesce behind the active session read");
    assert.equal(overlay.state.sessionId, 10);
    assert.equal(overlay.state.phase, "listening");
    assert.equal(overlay.state.dictationOutcome, undefined);
    emit("audio_level", { operation_id: 10, level: 0.06, elapsed_ms: 4100 });
    assert.equal(overlay.state.level, 0.48);
  } finally {
    first.resolve(null);
    overlay.dispose();
    await flush();
  }
});

test("remote server checks stay informational and late responses cannot replace the next recording", async () => {
  const baseline = invoke;
  let reads = 0;
  let snapshot = {
    state: "listening",
    operation_id: 10,
    source: "hotkey",
    level: 0,
    last: null,
    remote_check: { operation_id: 10, state: "checking" },
  };
  let deferredSnapshot;
  invoke = async (name, args) => {
    if (name === "get_desktop_snapshot") {
      reads++;
      const delayed = deferredSnapshot;
      deferredSnapshot = undefined;
      return delayed ? delayed.promise : structuredClone(snapshot);
    }
    return baseline(name, args);
  };
  const overlay = createNativeOverlay();
  const emit = (kind, payload) =>
    listeners.get("backend-event-v1")({
      payload: { schema_version: 1, kind, payload },
    });
  try {
    for (let index = 0; index < 6; index++) await flush();
    assert.equal(overlay.state.remoteCheck.state, "checking");
    snapshot.remote_check = {
      operation_id: 10,
      state: "unavailable",
      reason: "timeout",
    };
    emit("remote_server_check", snapshot.remote_check);
    for (let index = 0; index < 4; index++) await flush();
    assert.equal(overlay.state.remoteCheck.reason, "timeout");
    assert.equal(overlay.state.phase, "listening");
    assert.equal(overlay.state.error, "");
    const readCount = reads;
    emit("remote_server_check", { operation_id: 9, state: "ready" });
    emit("remote_server_check", {
      operation_id: 10,
      state: "unavailable",
      reason: "PRIVATE invalid reason",
    });
    await flush();
    assert.equal(
      reads,
      readCount,
      "old and malformed probes cannot refresh current capture state",
    );

    const older = deferred();
    deferredSnapshot = older;
    emit("remote_server_check", { operation_id: 10, state: "starting" });
    await flush();
    snapshot = {
      ...snapshot,
      operation_id: 11,
      remote_check: { operation_id: 11, state: "ready" },
    };
    emit("pipeline_state", { state: "listening" });
    older.resolve({
      ...snapshot,
      operation_id: 10,
      remote_check: { operation_id: 10, state: "starting" },
    });
    for (let index = 0; index < 8; index++) await flush();
    assert.equal(overlay.state.sessionId, 11);
    assert.deepEqual(
      { ...overlay.state.remoteCheck },
      { operation_id: 11, state: "ready" },
    );
    emit("remote_server_check", {
      operation_id: 10,
      state: "unavailable",
      reason: "network",
    });
    await flush();
    assert.equal(overlay.state.remoteCheck.operation_id, 11);
    assert.equal(overlay.state.phase, "listening");

    await overlay.finish();
    await overlay.cancel();
    assert.ok(
      calls.some(
        ([name, args]) =>
          name === "finish_overlay_dictation" && args.sessionId === 11,
      ),
    );
    assert.ok(
      calls.some(
        ([name, args]) => name === "cancel_dictation" && args.sessionId === 11,
      ),
    );
  } finally {
    overlay.dispose();
    await flush();
  }
});

test("recording displays safe server status without blocking controls or leaking into later phases", async () => {
  const unavailable = {
    operation_id: 10,
    state: "unavailable",
    reason: "network",
  };
  const html = await render(
    {},
    {
      sessionId: 10,
      remoteCheck: unavailable,
      phase: "listening",
      interactive: true,
    },
  );
  assert.match(html, /Сервер недоступен/);
  const silence = await render(
    {},
    { sessionId: 10, remoteCheck: unavailable, phase: "silence", seconds: 3 },
  );
  assert.match(silence, /Сервер недоступен/);
  assert.match(silence, /Пауза · 3 с/);
  assert.ok(!html.includes('data-phase="error"'));
  assert.ok(!html.includes("резерв"));
  for (const phase of ["transcribing", "processing", "idle"]) {
    const later = await render(
      {},
      { sessionId: 10, remoteCheck: unavailable, phase },
    );
    assert.ok(!later.includes("Сервер недоступен"));
  }
  const next = await render(
    {},
    { sessionId: 11, remoteCheck: unavailable, phase: "listening" },
  );
  assert.ok(!next.includes("Сервер недоступен"));
  const malformed = await render(
    {},
    {
      sessionId: 10,
      remoteCheck: { ...unavailable, reason: "PRIVATE" },
      phase: "listening",
    },
  );
  assert.ok(!malformed.includes("PRIVATE"));
});

test("recording compatibility failures keep their typed reason and update action without changing operation ownership", async () => {
  const { isRemoteCheckSnapshot, remoteCheckStatus } =
    await server.ssrLoadModule("/src/v3/shared/domain/remoteCheck.ts");
  const { isBackendEventV1 } = await server.ssrLoadModule(
    "/src/v3/shared/infrastructure/native/backendEvents.ts",
  );
  const { bindMessageLocale, uiLocale } = await server.ssrLoadModule(
    "/src/v3/shared/domain/locale.ts",
  );
  const previous = uiLocale();
  let language = "ru";
  bindMessageLocale(() => language);
  try {
    for (const [reason, russian, english] of [
      [
        "incompatible_version",
        "Эта версия Fono Server несовместима с приложением. Обновите сервер.",
        "This Fono Server version is incompatible. Update the server.",
      ],
      [
        "unsupported_capabilities",
        "Сервер не поддерживает нужные возможности распознавания. Обновите Fono Server.",
        "The server does not support the required recognition capabilities. Update Fono Server.",
      ],
    ]) {
      const check = { operation_id: 10, state: "unavailable", reason };
      assert.equal(isRemoteCheckSnapshot(check), true);
      assert.equal(
        isBackendEventV1({
          schema_version: 1,
          kind: "remote_server_check",
          payload: check,
        }),
        true,
      );
      language = "ru";
      for (const fallback of ["none", "ask", "local"])
        assert.equal(
          remoteCheckStatus(check, 10, "listening", fallback),
          russian,
        );
      const html = await render(
        {},
        {
          sessionId: 10,
          remoteCheck: check,
          phase: "listening",
          interactive: true,
        },
      );
      assert.match(html, /Обновите/);
      assert.ok(!html.includes('data-phase="error"'));
      assert.doesNotMatch(html, /PRIVATE|Authorization:|Bearer /);
      language = "en";
      assert.equal(remoteCheckStatus(check, 10, "listening"), english);
      assert.equal(remoteCheckStatus(check, 11, "listening"), undefined);
      for (const phase of ["transcribing", "processing", "idle"])
        assert.equal(remoteCheckStatus(check, 10, phase), undefined);
      assert.equal(
        isRemoteCheckSnapshot({ ...check, reason: "PRIVATE_UNSUPPORTED" }),
        false,
      );
    }
  } finally {
    bindMessageLocale(() => previous);
  }
});

test("native terminal Close dismisses the overlay; only positive active session IDs can stop/cancel a capture", async () => {
  const overlay = createNativeOverlay();
  try {
    await flush();
    for (const phase of ["idle", "done", "error", "cancelled"]) {
      overlay.state.phase = phase;
      overlay.state.sessionId = null;
      overlay.state.preview = null;
      calls.length = 0;
      await overlay.cancel();
      assert.ok(
        calls.some(([name]) => name === "dismiss_dictation_overlay"),
        `terminal ${phase} Close must dismiss`,
      );
      assert.ok(
        !calls.some(([name]) =>
          /^(stop_dictation|cancel_dictation|confirm_dictation)$/.test(name),
        ),
        "terminal dismiss cannot operate on an unrelated capture",
      );
    }
    overlay.state.phase = "idle";
    overlay.state.preview = {
      overlay_scale: 1,
      overlay_opacity: 1,
      overlay_mini_mode: false,
    };
    calls.length = 0;
    await overlay.finish();
    assert.ok(calls.some(([name]) => name === "dismiss_dictation_overlay"));
    overlay.state.preview = null;
    overlay.state.phase = "listening";
    overlay.state.source = "hotkey";
    for (const sessionId of [null, 0]) {
      overlay.state.sessionId = sessionId;
      calls.length = 0;
      await overlay.finish();
      await overlay.cancel();
      assert.ok(
        !calls.some(([name]) =>
          /^(stop_dictation|cancel_dictation|confirm_dictation)$/.test(name),
        ),
      );
    }
    overlay.state.sessionId = 42;
    calls.length = 0;
    await overlay.finish();
    assert.deepEqual(
      calls.find(([name]) => name === "finish_overlay_dictation"),
      ["finish_overlay_dictation", { sessionId: 42 }],
    );
    await overlay.cancel();
    assert.deepEqual(
      calls.find(([name]) => name === "cancel_dictation"),
      ["cancel_dictation", { sessionId: 42 }],
    );
  } finally {
    overlay.dispose();
    await flush();
  }
});

test("physical shortcut acknowledgement waits for the latest persisted overlay switches", async () => {
  const overlay = createNativeOverlay();
  try {
    await flush();
    const saves = saveChoices();
    overlay.state.phase = "listening";
    overlay.state.sessionId = 42;
    overlay.chooseProcessing({
      ...choice("raw", "en"),
      processingEnabled: true,
      translationEnabled: false,
    });
    listeners.get("overlay-processing-flush")({
      payload: { sessionId: 42, requestId: 7 },
    });
    await flush();
    assert.ok(
      !calls.some(([name]) => name === "acknowledge_overlay_processing_flush"),
    );
    saves[0].resolve({
      ...saved("raw", "en"),
      ai_mode: "clean",
      processing_translation_enabled: false,
    });
    await flush();
    assert.deepEqual(
      calls.find(([name]) => name === "acknowledge_overlay_processing_flush"),
      [
        "acknowledge_overlay_processing_flush",
        { sessionId: 42, requestId: 7, error: null },
      ],
    );
    assert.equal(overlay.state.processingChoice.translationEnabled, false);
    assert.equal(overlay.state.processingChoice.targetLanguage, "en");
    assert.ok(
      !calls.some(([name]) => name === "finish_overlay_dictation"),
      "acknowledgement cannot finish or switch a session itself",
    );
  } finally {
    overlay.dispose();
    await flush();
  }
});

test("failed clipboard copy retains the exact pending result and only successful Copy completes without insertion", async () => {
  const overlay = createNativeOverlay();
  try {
    await flush();
    overlay.state.pending = pending(52, {
      copyOnly: true,
      resultText: "готовый текст",
    });
    overlay.state.phase = "awaiting_action";
    const baseline = invoke;
    let failure = true;
    invoke = async (name, args) => {
      if (name === "copy_dictation_text") {
        calls.push([name, args]);
        if (failure) throw new Error("Буфер недоступен");
        return;
      }
      return baseline(name, args);
    };
    await overlay.copy("готовый текст");
    assert.equal(overlay.state.pending.sessionId, 52);
    assert.equal(overlay.state.pending.resultText, "готовый текст");
    assert.match(overlay.state.error, /Буфер недоступен/);
    assert.equal(
      calls.find(([name]) => name === "copy_dictation_text")[1].sessionId,
      52,
    );
    assert.ok(!calls.some(([name]) => name === "resolve_pending_dictation"));
    failure = false;
    await overlay.copy("готовый текст");
    assert.deepEqual(
      calls.find(([name]) => name === "resolve_pending_dictation"),
      [
        "resolve_pending_dictation",
        { request: { sessionId: 52, action: "complete" } },
      ],
    );
    assert.equal(overlay.state.pending, null);
    assert.equal(overlay.state.copying, false);
    assert.ok(!calls.some(([name]) => name === "reinsert_dictation"));
  } finally {
    overlay.dispose();
    await flush();
  }
});

test("a late clipboard response cannot complete or close a successor pending session", async () => {
  const overlay = createNativeOverlay(),
    copied = deferred();
  try {
    await flush();
    overlay.state.pending = pending(61, { resultText: "старый" });
    const baseline = invoke;
    invoke = async (name, args) =>
      name === "copy_dictation_text" ? copied.promise : baseline(name, args);
    const copying = overlay.copy("старый");
    overlay.state.pending = pending(62, { resultText: "новый" });
    copied.resolve();
    await copying;
    assert.equal(overlay.state.pending.sessionId, 62);
    assert.ok(!calls.some(([name]) => name === "resolve_pending_dictation"));
  } finally {
    copied.resolve();
    overlay.dispose();
    await flush();
  }
});

test("native layout measures before resizing and keeps busy phases at the measured height", async () => {
  const previousDocument = globalThis.document;
  let height = 126,
    notify,
    disconnected = 0,
    observed;
  const widget = { getBoundingClientRect: () => ({ height }) };
  globalThis.document = {
    querySelector: (selector) => {
      assert.equal(selector, ".native-overlay .overlay-indicator");
      return widget;
    },
  };
  globalThis.ResizeObserver = class {
    constructor(callback) {
      notify = callback;
    }
    observe(element) {
      observed = element;
    }
    disconnect() {
      disconnected++;
    }
  };
  const state = reactive({
    preferences: { ...defaults, overlayScale: 150 },
    phase: "listening",
    pending: null,
    helpOpen: false,
    error: "",
  });
  const release = bindLayout(
    state,
    () => "",
    (error) => {
      throw error;
    },
  );
  try {
    await flush();
    assert.equal(observed, widget);
    const layouts = () =>
      calls
        .filter(([name]) => name === "set_overlay_layout")
        .map(([, args]) => args.layout);
    assert.equal(layouts()[0].contentHeight, 126);
    assert.equal(
      layouts().at(-1).contentHeight,
      126,
      "getRect already includes the 150% zoom",
    );
    const baseline = layouts().length;
    notify();
    notify();
    await flush();
    assert.equal(
      layouts().length,
      baseline,
      "unchanged bounds do not cause resize loops",
    );
    for (const phase of ["transcribing", "processing"]) {
      const beforePhase = layouts().length;
      state.phase = phase;
      await flush();
      assert.deepEqual(
        layouts()
          .slice(beforePhase)
          .map((layout) => layout.contentHeight),
        [],
        "a busy phase must not briefly resize to an unmeasured fallback",
      );
    }
    const beforeDensity = layouts().length;
    state.preferences.overlayCompact = true;
    await flush();
    assert.equal(
      layouts().length,
      beforeDensity + 1,
      "a width-changing preference must reach native even if measured height is unchanged",
    );
    const beforeHelp = layouts().length;
    height = 274;
    state.helpOpen = true;
    await flush();
    assert.deepEqual(
      layouts()
        .slice(beforeHelp)
        .map((layout) => layout.contentHeight),
      [274],
    );
    height = 94;
    state.helpOpen = false;
    await flush();
    assert.equal(layouts().at(-1).contentHeight, 94);
    const beforeDispose = layouts().length;
    release();
    assert.equal(disconnected, 1);
    height = 300;
    notify();
    state.helpOpen = true;
    await flush();
    assert.equal(layouts().length, beforeDispose);
  } finally {
    release();
    globalThis.document = previousDocument;
    delete globalThis.ResizeObserver;
  }
});

test("native layout ignores invalid renderer measurements and retains its static fallback", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = {
    querySelector: () => ({
      getBoundingClientRect: () => ({ height: Number.NaN }),
    }),
  };
  const state = reactive({
    preferences: { ...defaults },
    phase: "listening",
    pending: null,
    helpOpen: false,
    error: "",
  });
  const release = bindLayout(
    state,
    () => "",
    (error) => {
      throw error;
    },
  );
  try {
    await flush();
    const layouts = calls.filter(([name]) => name === "set_overlay_layout");
    assert.equal(layouts.length, 1);
    assert.equal(layouts[0][1].layout.contentHeight, null);
  } finally {
    release();
    globalThis.document = previousDocument;
  }
});

test("retained recording offers server retry, local fallback and cancel without text processing controls", async () => {
  const recovery = {
    session_id: 81,
    phase: "awaiting_action",
    reason: "server_failed",
    audio_secs: 12,
    local_available: true,
  };
  const html = await renderToString(
    createSSRApp({
      render: () =>
        h(OverlayPreview, {
          preferences: defaults,
          sessionId: 81,
          phase: "awaiting_action",
          recovery,
          interactive: true,
        }),
    }),
  );
  assert.match(html, /Повторить на сервере/);
  assert.match(html, /Распознать локально/);
  assert.match(html, /Отменить диктовку/);
  assert.match(html, /Запись остаётся в памяти/);
  assert.doesNotMatch(html, /overlay-indicator-toggles/);
  const busy = await renderToString(
    createSSRApp({
      render: () =>
        h(OverlayPreview, {
          preferences: defaults,
          sessionId: 81,
          phase: "transcribing",
          recovery: { ...recovery, phase: "recognizing" },
          interactive: true,
        }),
    }),
  );
  assert.match(busy, /Распознаю речь/);
  assert.match(busy, /class="voice-wave"/);
  assert.doesNotMatch(
    busy,
    /recovery-actions|Запись остаётся в памяти|Повторить на сервере|Распознать локально/,
  );
  assert.match(busy, /overlay-indicator-action cancel/);
  const old = await renderToString(
    createSSRApp({
      render: () =>
        h(OverlayPreview, {
          preferences: defaults,
          sessionId: 82,
          phase: "listening",
          recovery,
          interactive: true,
        }),
    }),
  );
  assert.doesNotMatch(old, /recovery-actions/);
});

test("automatic pending text stays behind the progress wave until insertion is blocked", async () => {
  const value = pending(92, {
    originalText: "Private dictation text",
    processingEnabled: false,
  });
  const working = await render(
    { processingTrigger: "automatic" },
    {
      phase: "awaiting_action",
      pending: value,
      sessionId: 92,
    },
  );
  assert.match(working, /data-phase="processing"/);
  assert.match(working, /class="voice-wave"/);
  assert.doesNotMatch(
    working,
    /Private dictation text|overlay-indicator-result|Текст готов/,
  );

  const blocked = await render(
    {},
    {
      phase: "awaiting_action",
      sessionId: 92,
      pending: {
        ...value,
        insertionBlocked: true,
        error: "Поле для вставки изменилось",
      },
    },
  );
  assert.match(blocked, /overlay-indicator-result/);
  assert.match(blocked, /Private dictation text/);
  assert.match(blocked, /Скопировать текст и закрыть/);
  assert.doesNotMatch(
    blocked,
    /dictation-notice-summary|dictation-notice-details/,
  );
});

test("native overlay hydrates retained PCM and does not revive it from a late event after cancel", async () => {
  const baseline = invoke;
  let snapshot = {
    state: "awaiting_action",
    operation_id: 91,
    source: "hotkey",
    level: 0,
    last: null,
    recovery: {
      session_id: 91,
      phase: "awaiting_action",
      reason: "choose_source",
      audio_secs: 8,
      local_available: false,
    },
  };
  invoke = async (name, args) => {
    if (name === "get_desktop_snapshot") return structuredClone(snapshot);
    if (name === "resolve_recovery_dictation") {
      snapshot = {
        state: "idle",
        operation_id: 0,
        source: null,
        level: 0,
        last: null,
        recovery: null,
        outcome: { operation_id: 91, outcome: "cancelled" },
      };
      return { kind: "cancelled" };
    }
    return baseline(name, args);
  };
  const overlay = createNativeOverlay();
  try {
    await flush();
    await flush();
    assert.equal(overlay.state.recovery.session_id, 91);
    assert.equal(overlay.state.phase, "awaiting_action");
    await overlay.recover({ session_id: 91, action: "cancel" });
    assert.equal(overlay.state.recovery, null);
    assert.equal(overlay.state.phase, "cancelled");
    listeners.get("recovery-dictation")?.({
      payload: {
        session_id: 90,
        phase: "recognizing",
        reason: "server_failed",
        audio_secs: 8,
        local_available: true,
      },
    });
    await flush();
    assert.equal(overlay.state.recovery, null);
  } finally {
    overlay.dispose();
    await flush();
  }
});
