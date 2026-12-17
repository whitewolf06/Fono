import assert from "node:assert/strict";
import { before, after, beforeEach, afterEach, test } from "node:test";
import { createServer } from "vite";
import { createApp, createSSRApp, h, effectScope, nextTick } from "vue";
import { renderToString } from "@vue/server-renderer";
import { WlConfig, WlToastService } from "@whitelife-core/ui-kit";
let server, createWorkspace, workspace, storage;
before(async () => {
  storage = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  });
  server = await createServer({
    appType: "custom",
    configFile: "vite.config.ts",
    define: { __FONO_EXPERIMENTAL_LIVE__: true },
    server: { hmr: false, middlewareMode: true },
  });
  ({ createMockWorkspace: createWorkspace } = await server.ssrLoadModule(
    "/src/v3/app/mockWorkspace.ts",
  ));
});
beforeEach(() => {
  storage.clear();
  workspace = createWorkspace();
});
afterEach(() => workspace?.dispose());
after(async () => {
  await server?.close();
  delete globalThis.localStorage;
});

test("history shows local analysis states and only offers retry for eligible dictations", async () => {
  const { default: HistoryPage } = await server.ssrLoadModule(
    "/src/v3/features/history/presentation/HistoryPage.vue",
  );
  const { workspaceKey } = await server.ssrLoadModule(
    "/src/v3/shared/application/workspace.ts",
  );
  const { interactionKey, createInteraction } = await server.ssrLoadModule(
    "/src/v3/shared/application/interaction.ts",
  );
  Object.assign(workspace.state.preferences, {
    historyEnabled: true,
    analyticsConsent: true,
    trainerEnabled: true,
  });
  const entry = workspace.state.history[0];
  entry.analysisStatus = "failed";
  entry.analysisReady = false;

  const render = () => {
    const app = createSSRApp({ render: () => h(HistoryPage) });
    app.use(WlConfig).use(WlToastService);
    app.component("RouterLink", { render: () => null });
    app.provide(workspaceKey, workspace);
    app.provide(interactionKey, createInteraction());
    return renderToString(app);
  };
  assert.match(await render(), /Повторить анализ/);
  await workspace.history.setIncluded(entry.id, true);
  assert.match(await render(), /Локальный анализ готов/);

  entry.analysisStatus = "pending";
  entry.analysisReady = false;
  const pending = await render();
  assert.match(pending, /Диктовка ожидает локального анализа/);
  assert.doesNotMatch(pending, /Повторить анализ|Разобрать диктовку/);

  delete entry.original;
  const unavailable = await render();
  assert.match(unavailable, /Диктовка недоступна для анализа/);
  assert.doesNotMatch(unavailable, /Повторить анализ|Разобрать диктовку/);
  await assert.rejects(
    workspace.history.setIncluded(entry.id, true),
    /Диктовка недоступна для анализа/,
  );
});

test("trigger conflicts compare modifier order and keep an inactive shortcut out of the way", async () => {
  const { triggerConflict } = await server.ssrLoadModule(
    "/src/v3/shared/domain/triggers.ts",
  );
  const p = { ...workspace.state.preferences, hotkey: "Shift + Ctrl + Space" };
  assert.match(triggerConflict(p), /должны отличаться/);
  p.dictationTrigger = "right_ctrl";
  assert.match(triggerConflict(p), /входит в сочетание/);
  p.commandHotkey = "Alt + F9";
  assert.equal(triggerConflict(p), null);
  p.dictationTrigger = "right_alt";
  assert.match(triggerConflict(p), /входит в сочетание/);
  p.dictationTrigger = "x_button2";
  p.hotkey = "unused legacy";
  assert.equal(triggerConflict(p), null);
  p.commandHotkey = "Alt + F4";
  assert.match(triggerConflict(p), /закрывает окно/);
});

test("trigger changes wait for idle; failed saves keep the previous working selection", async () => {
  for (const phase of [
    "listening",
    "silence",
    "transcribing",
    "processing",
    "awaiting_action",
  ]) {
    workspace.state.phase = phase;
    await assert.rejects(
      workspace.settings.save({ dictationTrigger: "x_button1" }),
      /завершите/,
    );
    assert.equal(workspace.state.preferences.dictationTrigger, "shortcut");
  }
  workspace.state.phase = "idle";
  await workspace.settings.save({
    dictationTrigger: "right_alt",
    hotkeyMode: "toggle",
  });
  assert.equal(workspace.state.preferences.dictationTrigger, "right_alt");
  const saved = storage.get("fono-v3-demo-preferences-v1");
  workspace.state.scenario = "save-error";
  await assert.rejects(
    workspace.settings.save({ dictationTrigger: "x_button2" }),
    /Не удалось сохранить/,
  );
  assert.equal(workspace.state.preferences.dictationTrigger, "right_alt");
  assert.equal(storage.get("fono-v3-demo-preferences-v1"), saved);
  workspace.state.scenario = "normal";
  workspace.state.triggerCaptureActive = true;
  await assert.rejects(
    workspace.settings.save({ dictationTrigger: "caps_lock" }),
    /выбор кнопки/,
  );
  workspace.state.triggerCaptureActive = false;
});

test("focused capture waits for release, uses physical key codes and releases its native session", async () => {
  const { createTriggerCapture } = await server.ssrLoadModule(
    "/src/v3/shared/infrastructure/triggerCapture.ts",
  );
  const previous = globalThis.window;
  const listeners = new Map();
  const calls = [];
  globalThis.window = {
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
  };
  const emit = (name, fields) =>
    listeners.get(name)?.({
      type: name,
      preventDefault() {},
      stopImmediatePropagation() {},
      ...fields,
    });
  try {
    const results = [];
    const port = createTriggerCapture(workspace.state, {
      begin: async () => "id-1",
      end: async (id) => calls.push(id),
    });
    const session = await port.capture((r) => results.push(r));
    assert.equal(workspace.state.triggerCaptureActive, true);
    emit("keydown", { code: "ControlRight", ctrlKey: true });
    emit("keydown", { code: "KeyA", key: "ф", ctrlKey: true });
    emit("keydown", { code: "KeyA", repeat: true, ctrlKey: true });
    assert.equal(results.length, 0);
    emit("keyup", { code: "KeyA" });
    await session.cancel(); // Must coalesce with the in-flight restoration.
    assert.deepEqual(results, [
      {
        kind: "captured",
        candidate: { trigger: "shortcut", hotkey: "Ctrl + A" },
      },
    ]);
    assert.deepEqual(calls, ["id-1"]);
    assert.equal(workspace.state.triggerCaptureActive, false);
    assert.equal(listeners.size, 0);
    assert.equal(storage.size, 0);
    for (const [name, fields, kind] of [
      ["keyup", { code: "AltRight" }, "captured"],
      ["mouseup", { button: 4 }, "captured"],
      ["blur", {}, "cancelled"],
      ["keydown", { code: "Escape" }, "cancelled"],
      ["keydown", { code: "KeyQ", key: "private" }, "error"],
    ]) {
      const outcomes = [];
      const next = await port.capture((r) => outcomes.push(r));
      if (fields.code === "AltRight") emit("keydown", { code: "AltRight" });
      if (name === "mouseup") emit("mousedown", fields);
      emit(name, fields);
      await next.cancel();
      assert.equal(outcomes[0].kind, kind);
      assert.equal(listeners.size, 0);
      assert.equal(workspace.state.triggerCaptureActive, false);
    }
  } finally {
    globalThis.window = previous;
  }
});

test("capture restoration failure cannot accept a new trigger", async () => {
  const { createTriggerCapture } = await server.ssrLoadModule(
    "/src/v3/shared/infrastructure/triggerCapture.ts",
  );
  const previous = globalThis.window;
  const listeners = new Map();
  globalThis.window = {
    addEventListener: (n, f) => listeners.set(n, f),
    removeEventListener: (n) => listeners.delete(n),
  };
  try {
    const results = [];
    const port = createTriggerCapture(workspace.state, {
      begin: async () => "id",
      end: async () => {
        throw new Error("private native detail");
      },
    });
    const session = await port.capture((r) => results.push(r));
    await assert.rejects(
      port.capture(() => {}),
      /завершите/,
    );
    listeners.get("mousedown")({
      type: "mousedown",
      button: 3,
      preventDefault() {},
      stopImmediatePropagation() {},
    });
    listeners.get("mouseup")({
      type: "mouseup",
      button: 3,
      preventDefault() {},
      stopImmediatePropagation() {},
    });
    await session.cancel();
    assert.equal(results[0].kind, "error");
    assert.ok(!JSON.stringify(results).includes("private"));
    assert.equal(workspace.state.preferences.dictationTrigger, "shortcut");
    assert.equal(workspace.state.triggerCaptureActive, false);
  } finally {
    globalThis.window = previous;
  }
});

test("trigger UI names the actual button and explains double presses, conflicts and browser limits", async () => {
  const { default: Fields } = await server.ssrLoadModule(
    "/src/v3/features/preferences/presentation/TriggerFields.vue",
  );
  const { workspaceKey } = await server.ssrLoadModule(
    "/src/v3/shared/application/workspace.ts",
  );
  for (const trigger of [
    "shortcut",
    "right_alt",
    "right_ctrl",
    "caps_lock",
    "x_button1",
    "x_button2",
  ]) {
    const app = createSSRApp({
      render: () =>
        h(Fields, {
          modelValue: {
            ...workspace.state.preferences,
            dictationTrigger: trigger,
            hotkeyMode: "toggle",
          },
          active: false,
        }),
    });
    app.provide(workspaceKey, workspace);
    const html = await renderToString(app);
    assert.match(html, /Выбрать кнопку нажатием/);
    assert.match(html, /Педаль и USB-кнопка/);
    assert.match(html, /В браузере проверяется только форма/);
    if (["right_alt", "right_ctrl", "caps_lock"].includes(trigger))
      assert.match(html, /Дважды нажмите кнопку/);
    if (trigger === "right_ctrl")
      assert.match(html, /входит в сочетание команд/);
    if (trigger === "right_alt") assert.match(html, /AltGr/);
  }
});

test("selection preview is explicit demo memory and never enters history, result, storage or clipboard", async () => {
  const history = JSON.stringify(workspace.state.history),
    last = JSON.stringify(workspace.state.last);
  assert.equal(workspace.selection.state.current, null);
  assert.equal(workspace.state.preferences.selectionCaptureEnabled, false);
  assert.equal(workspace.state.preferences.selectionClipboardFallback, false);
  workspace.selection.demo();
  const old = workspace.selection.state.current.operationId;
  assert.equal(workspace.selection.state.current.source, "demo");
  workspace.selection.demo();
  const next = workspace.selection.state.current.operationId;
  await workspace.selection.cancel(old);
  assert.equal(workspace.selection.state.current.operationId, next);
  assert.equal(JSON.stringify(workspace.state.history), history);
  assert.equal(JSON.stringify(workspace.state.last), last);
  assert.equal(storage.size, 0);
  await workspace.selection.cancel(next);
  assert.equal(workspace.selection.state.current, null);
});

test("selection settings roundtrip but cannot overlap a trigger or change during a session", async () => {
  for (const phase of [
    "listening",
    "transcribing",
    "processing",
    "awaiting_action",
  ]) {
    workspace.state.phase = phase;
    await assert.rejects(
      workspace.settings.save({ selectionHotkey: "Ctrl + Alt + E" }),
      /завершите/,
    );
  }
  workspace.state.phase = "idle";
  await workspace.settings.save({
    selectionCaptureEnabled: true,
    selectionClipboardFallback: true,
    selectionHotkey: "Ctrl + Alt + E",
  });
  assert.equal(workspace.state.preferences.selectionHotkey, "Ctrl + Alt + E");
  const saved = JSON.parse(storage.get("fono-v3-demo-preferences-v1"));
  assert.equal(saved.selectionCaptureEnabled, true);
  assert.equal(saved.selectionClipboardFallback, true);
  assert.ok(!JSON.stringify(saved).includes("выделенного фрагмента"));
  await assert.rejects(
    workspace.settings.save({ selectionHotkey: "Ctrl + Shift + Space" }),
    /конфликтует/,
  );
  await assert.rejects(
    workspace.settings.save({ dictationTrigger: "right_alt" }),
    /конфликтует/,
  );
  assert.equal(workspace.state.preferences.dictationTrigger, "shortcut");
});

test("native selection adapter only reads an authorized memory snapshot and cancels its exact identity", async () => {
  const { createNativeSelectionCapture, selectionFromNative } =
    await server.ssrLoadModule(
      "/src/v3/features/selection/infrastructure/nativeSelection.ts",
    );
  const calls = [];
  let notify;
  let released = false;
  let snapshot = {
    operation_id: 7,
    phase: "ready",
    text: "private selected fragment",
    source: "ui_automation",
    auto_insert: false,
    history_enabled: false,
    target: "must not pass",
    digest: "must not pass",
  };
  const port = createNativeSelectionCapture(
    async (command, args) => {
      calls.push([command, args]);
      if (command === "cancel_selection_capture") snapshot = null;
      return snapshot;
    },
    async (channel, listener) => {
      assert.equal(channel, "selection-capture-changed");
      notify = listener;
      return () => {
        released = true;
      };
    },
  );
  const flush = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  await flush();
  assert.deepEqual(port.state.current, {
    operationId: 7,
    phase: "ready",
    text: "private selected fragment",
    source: "ui_automation",
    autoInsert: false,
    historyEnabled: false,
  });
  await port.cancel(6);
  assert.equal(calls.length, 1);
  await port.cancel(7);
  assert.deepEqual(calls[1], ["cancel_selection_capture", { operationId: 7 }]);
  assert.equal(port.state.current, null);
  assert.ok(
    calls.every(([name]) =>
      ["get_selection_capture", "cancel_selection_capture"].includes(name),
    ),
  );
  assert.equal(storage.size, 0);
  assert.equal(
    selectionFromNative({
      operation_id: 1,
      phase: "ready",
      text: "",
      source: "clipboard",
    }),
    null,
  );
  assert.equal(
    selectionFromNative({
      operation_id: 1,
      phase: "ready",
      text: "secret",
      source: "unknown",
    }),
    null,
  );
  assert.equal(
    selectionFromNative({
      operation_id: 1,
      phase: "ready",
      text: "x".repeat(32769),
      source: "ui_automation",
    }),
    null,
  );
  assert.ok(
    !selectionFromNative({
      operation_id: 1,
      phase: "error",
      message: "PRIVATE SOURCE PATH",
    }).message.includes("PRIVATE"),
  );
  port.dispose();
  assert.equal(released, true);
  const count = calls.length;
  notify(null);
  await flush();
  assert.equal(calls.length, count);
});

test("selection instruction is separate, consent is explicit and three demo edits keep the original", async () => {
  const { createMockSelectionCapture } = await server.ssrLoadModule(
    "/src/v3/features/selection/infrastructure/mockSelection.ts",
  );
  const port = createMockSelectionCapture();
  port.demo();
  const id = port.state.current.operationId,
    original = port.state.current.text;
  await port.startInstruction(id);
  assert.equal(port.state.current.edit.phase, "recording");
  assert.equal(port.state.current.edit.result, undefined);
  await port.stopInstruction(id, port.state.current.edit.operationId);
  assert.equal(port.state.current.edit.instruction, "Сделай формальнее");
  assert.equal(port.state.current.text, original);
  await assert.rejects(
    port.transform(id, "Сделай формальнее", false),
    /Подтвердите отправку/,
  );
  assert.equal(port.state.current.edit.result, undefined);
  for (const [instruction, expected] of [
    ["Сделай формальнее", /демонстрационный результат/],
    ["Переведи на английский", /This is a demonstration/],
    ["Сократи до трёх пунктов", /• Выделенный фрагмент/],
  ]) {
    await port.transform(id, instruction, true);
    assert.match(port.state.current.edit.result, expected);
    assert.equal(port.state.current.edit.instruction, instruction);
    assert.equal(port.state.current.text, original);
  }
  assert.equal(storage.size, 0);
  port.dispose();
});

test("cancelled selection edit cannot publish a late result or clear the next instruction", async () => {
  const { createMockSelectionCapture } = await server.ssrLoadModule(
    "/src/v3/features/selection/infrastructure/mockSelection.ts",
  );
  const port = createMockSelectionCapture();
  port.demo();
  const id = port.state.current.operationId,
    original = port.state.current.text;
  const pending = port.transform(id, "Переведи на английский", true);
  const old = port.state.current.edit.operationId;
  await port.cancelEdit(id, old);
  await pending;
  assert.equal(port.state.current.edit.result, undefined);
  assert.equal(port.state.current.text, original);
  await port.startInstruction(id);
  const next = port.state.current.edit.operationId;
  await port.cancelEdit(id, old);
  assert.equal(port.state.current.edit.operationId, next);
  await port.stopInstruction(id, next);
  assert.equal(port.state.current.edit.instruction, "Сделай формальнее");
  const late = port.transform(id, "Сократи до трёх пунктов", true);
  await port.cancel(id);
  await late;
  assert.equal(port.state.current, null);
  port.dispose();
});

test("native selection edits send instruction and exact IDs without renderer supplied material", async () => {
  const { createNativeSelectionCapture, selectionFromNative } =
    await server.ssrLoadModule(
      "/src/v3/features/selection/infrastructure/nativeSelection.ts",
    );
  const calls = [];
  const snapshot = {
    operation_id: 7,
    phase: "ready",
    text: "PRIVATE ORIGINAL",
    source: "ui_automation",
    target: "PRIVATE TARGET",
    edit: {
      phase: "recording",
      operation_id: 8,
      instruction: "Отдельная инструкция",
      result: null,
      message: "PRIVATE ERROR",
      digest: "PRIVATE DIGEST",
    },
  };
  const port = createNativeSelectionCapture(
    async (command, args) => {
      calls.push([command, args]);
      return snapshot;
    },
    async () => () => {},
  );
  await port.refresh();
  await port.transform(6, "ignored", true);
  assert.ok(calls.every(([command]) => command === "get_selection_capture"));
  await port.transform(7, "Сделай формальнее", true);
  assert.deepEqual(
    calls.find(([name]) => name === "transform_selection"),
    [
      "transform_selection",
      {
        operationId: 7,
        input: { instruction: "Сделай формальнее", transferConfirmed: true },
      },
    ],
  );
  await port.stopInstruction(7, 8);
  await port.cancelEdit(7, 8);
  assert.deepEqual(
    calls.find(([name]) => name === "cancel_selection_edit")[1],
    { operationId: 7, editOperationId: 8 },
  );
  const parsed = selectionFromNative(snapshot);
  assert.ok(!JSON.stringify(parsed).includes("PRIVATE TARGET"));
  assert.ok(!JSON.stringify(parsed.edit).includes("PRIVATE"));
  assert.ok(
    calls.every(([name]) => !/command_proposal|clipboard|insert/.test(name)),
  );
  port.dispose();
});

test("native selection editor explains transfer and never offers an immediate external replacement", async () => {
  const { createMockSelectionCapture } = await server.ssrLoadModule(
    "/src/v3/features/selection/infrastructure/mockSelection.ts",
  );
  const { default: Preview } = await server.ssrLoadModule(
    "/src/v3/features/selection/presentation/SelectionPreview.vue",
  );
  const { workspaceKey } = await server.ssrLoadModule(
    "/src/v3/shared/application/workspace.ts",
  );
  const port = createMockSelectionCapture();
  port.demo();
  const app = createSSRApp({ render: () => h(Preview) });
  app.use(WlConfig).use(WlToastService);
  app.provide(workspaceKey, { ...workspace, native: true, selection: port });
  const context = {};
  const html = await renderToString(app, context);
  const all = html + Object.values(context.teleports || {}).join("");
  assert.match(all, /Преобразовать в LLM/);
  assert.match(all, /текст получит его провайдер/);
  assert.match(all, /Отмена не возвращает уже отправленные данные/);
  assert.match(all, /Продиктовать инструкцию/);
  assert.doesNotMatch(all, />Вставить</);
  port.dispose();
});

test("replacement needs a fresh result, explicit confirmation and a separate target action", async () => {
  const { createMockSelectionCapture } = await server.ssrLoadModule(
    "/src/v3/features/selection/infrastructure/mockSelection.ts",
  );
  const port = createMockSelectionCapture();
  port.demo();
  const id = port.state.current.operationId,
    original = port.state.current.text;
  await port.transform(id, "Сделай формальнее", true);
  const first = port.state.current.edit.resultId;
  assert.equal(port.state.current.delivery.phase, "idle");
  await assert.rejects(port.demoReplace(), /недоступна/);
  await assert.rejects(port.armReplacement(id, first + 1), /недоступна/);
  await port.armReplacement(id, first);
  assert.equal(port.state.current.delivery.phase, "armed");
  await port.transform(id, "Переведи на английский", true);
  const next = port.state.current.edit.resultId;
  assert.notEqual(first, next);
  assert.equal(port.state.current.delivery.phase, "idle");
  await assert.rejects(port.armReplacement(id, first), /недоступна/);
  await port.armReplacement(id, next);
  await port.cancelDelivery(id, first);
  assert.equal(port.state.current.delivery.phase, "armed");
  await port.demoReplace();
  assert.equal(port.state.current.delivery.phase, "submitted");
  assert.equal(port.state.current.text, original);
  await assert.rejects(port.demoReplace(), /недоступна/);
  await assert.rejects(port.armReplacement(id, next), /недоступна/);
  await port.copyResult(id, next);
  assert.equal(port.state.current.delivery.phase, "copied");
  await port.transform(id, "Сократи до трёх пунктов", true);
  await assert.rejects(
    port.armReplacement(id, port.state.current.edit.resultId),
    /недоступна/,
  );
  assert.equal(storage.size, 0);
  port.dispose();
});

test("cancel and closing a replacement prevent late delivery into a successor selection", async () => {
  const { createMockSelectionCapture } = await server.ssrLoadModule(
    "/src/v3/features/selection/infrastructure/mockSelection.ts",
  );
  const port = createMockSelectionCapture();
  port.demo();
  const id = port.state.current.operationId;
  await port.transform(id, "Сделай формальнее", true);
  const result = port.state.current.edit.resultId;
  await port.armReplacement(id, result);
  await port.cancelDelivery(id, result);
  await assert.rejects(port.demoReplace(), /недоступна/);
  await port.armReplacement(id, result);
  const pending = port.demoReplace();
  await port.cancel(id);
  port.demo();
  await pending;
  assert.notEqual(port.state.current.operationId, id);
  assert.equal(port.state.current.delivery.phase, "idle");
  assert.equal(port.state.current.edit.result, undefined);
  await assert.rejects(port.copyResult(id, result), /изменился/);
  port.dispose();
});

test("native replacement adapter sends exact IDs, strips private proof and does no implicit insertion", async () => {
  const { createNativeSelectionCapture } = await server.ssrLoadModule(
    "/src/v3/features/selection/infrastructure/nativeSelection.ts",
  );
  const calls = [];
  const snapshot = {
    operation_id: 1,
    phase: "ready",
    text: "private original",
    source: "ui_automation",
    edit: {
      phase: "ready",
      result_id: 3,
      instruction: "formal",
      result: "result",
    },
    delivery: {
      phase: "idle",
      replace_allowed: true,
      target: "PRIVATE TARGET",
      digest: "PRIVATE PROOF",
      message: "PRIVATE ERROR",
    },
  };
  const port = createNativeSelectionCapture(
    async (name, args) => {
      calls.push([name, args]);
      return snapshot;
    },
    async () => () => {},
  );
  await port.refresh();
  assert.ok(calls.every(([name]) => name === "get_selection_capture"));
  assert.equal(port.state.current.edit.resultId, 3);
  assert.ok(!JSON.stringify(port.state.current.delivery).includes("PRIVATE"));
  await port.armReplacement(1, 3);
  await port.cancelDelivery(1, 3);
  await port.copyResult(1, 3);
  for (const name of [
    "arm_selection_replace",
    "cancel_selection_delivery",
    "copy_selection_result",
  ]) {
    assert.deepEqual(calls.find(([command]) => command === name)[1], {
      operationId: 1,
      resultId: 3,
    });
  }
  assert.ok(calls.every(([name]) => !/insert|submit|foreground/.test(name)));
  port.dispose();
});

test("confirmed replacement explains returning to the original selection and leaves copy available", async () => {
  const { createMockSelectionCapture } = await server.ssrLoadModule(
    "/src/v3/features/selection/infrastructure/mockSelection.ts",
  );
  const { default: Preview } = await server.ssrLoadModule(
    "/src/v3/features/selection/presentation/SelectionPreview.vue",
  );
  const { workspaceKey } = await server.ssrLoadModule(
    "/src/v3/shared/application/workspace.ts",
  );
  const port = createMockSelectionCapture();
  port.demo();
  const id = port.state.current.operationId;
  await port.transform(id, "Сделай формальнее", true);
  await port.armReplacement(id, port.state.current.edit.resultId);
  const app = createSSRApp({ render: () => h(Preview) });
  app.use(WlConfig).use(WlToastService);
  app.provide(workspaceKey, { ...workspace, native: true, selection: port });
  const context = {};
  const html = await renderToString(app, context);
  const all = html + Object.values(context.teleports || {}).join("");
  assert.match(all, /Подтвердить замену/);
  assert.match(all, /Копировать результат/);
  assert.match(all, /Вернитесь в исходное поле с тем же выделением/);
  assert.match(all, /Отменить замену/);
  assert.doesNotMatch(all, /Смоделировать замену/);
  port.dispose();
});

test("selection fields and preview distinguish a demo from real text and offer cancellation", async () => {
  const { default: Preview } = await server.ssrLoadModule(
    "/src/v3/features/selection/presentation/SelectionPreview.vue",
  );
  const { workspaceKey } = await server.ssrLoadModule(
    "/src/v3/shared/application/workspace.ts",
  );
  workspace.selection.demo();
  const app = createSSRApp({ render: () => h(Preview) });
  app.use(WlConfig).use(WlToastService);
  app.provide(workspaceKey, workspace);
  const context = {};
  const html = await renderToString(app, context);
  const all = html + Object.values(context.teleports || {}).join("");
  assert.match(all, /Выделенный текст/);
  assert.match(all, /Демонстрационный фрагмент/);
  assert.match(all, /историю он не записывается/);
  assert.match(all, /Отправка в ИИ запускается отдельной кнопкой/);
  assert.match(all, /Закрыть/);
});

test("selection overlay shares the port, explains transfer and keeps uncertain results copyable", async () => {
  const { default: Overlay } = await server.ssrLoadModule(
    "/src/v3/features/selection/presentation/SelectionOverlay.vue",
  );
  workspace.selection.demo();
  const port = workspace.selection;
  const id = port.state.current.operationId;
  await port.transform(id, "Сделай формальнее", true);
  await port.insertResult(id, port.state.current.edit.resultId);
  port.state.current.delivery = { phase: "uncertain", replaceAllowed: false };
  const app = createSSRApp({
    render: () =>
      h(Overlay, {
        port,
        native: true,
        preferences: workspace.state.preferences,
      }),
  });
  app.use(WlConfig).use(WlToastService);
  const html = await renderToString(app);
  assert.match(html, /Инструкция:/);
  assert.match(html, /Сделай формальнее/);
  assert.match(html, /Результат правки/);
  assert.match(html, /текст получит провайдер/);
  assert.match(html, /повтор отключён/);
  assert.match(html, /Копировать/);
  assert.match(html, /Отмена/);
  assert.doesNotMatch(html, /<textarea|<input|PRIVATE OS ERROR/);
  await port.copyResult(id, port.state.current.edit.resultId);
  assert.equal(port.state.current.delivery.phase, "copied");
  assert.equal(port.state.current.delivery.replaceAllowed, false);
});

test("overlay cancellation retains text during work and blocks a late replacement or archive", async () => {
  const { cancelSelection } = await server.ssrLoadModule(
    "/src/v3/features/selection/application/cancelSelection.ts",
  );
  workspace.state.preferences.selectionHistoryEnabled = true;
  const initial = workspace.state.history.length;
  const port = workspace.selection;
  port.demo();
  const id = port.state.current.operationId;
  const source = port.state.current.text;
  await port.transform(id, "Сделай формальнее", true);
  const result = port.state.current.edit.result;
  await port.startInstruction(id);
  await cancelSelection(port);
  assert.equal(port.state.current.text, source);
  assert.equal(port.state.current.edit.result, result);
  await port.transform(id, "Сделай формальнее", true);
  const insert = port.insertResult(id, port.state.current.edit.resultId);
  await cancelSelection(port);
  await insert;
  assert.equal(port.state.current.edit.result, result);
  assert.equal(port.state.current.delivery.phase, "blocked");
  assert.equal(workspace.state.history.length, initial);
  await port.copyResult(id, port.state.current.edit.resultId);
  assert.equal(port.state.current.delivery.phase, "copied");
  assert.equal(workspace.state.history.length, initial + 1);
  await cancelSelection(port);
  assert.equal(port.state.current, null);
});

test("selection history is opt-in at capture and acceptance, stores one final result only", async () => {
  const initial = workspace.state.history.length;
  const p = workspace.state.preferences;
  assert.equal(p.selectionHistoryEnabled, false);
  assert.equal(p.selectionAutoInsert, false);
  const port = workspace.selection;
  port.demo();
  let id = port.state.current.operationId;
  await port.transform(id, "Переведи на английский", true);
  p.selectionHistoryEnabled = true;
  await port.copyResult(id, port.state.current.edit.resultId);
  assert.equal(
    workspace.state.history.length,
    initial,
    "late opt-in cannot authorize an earlier capture",
  );
  port.demo();
  id = port.state.current.operationId;
  await port.transform(id, "Сделай формальнее", true);
  const result = port.state.current.edit.result;
  assert.equal(
    workspace.state.history.length,
    initial,
    "LLM generation is not acceptance",
  );
  p.historyEnabled = false;
  await port.copyResult(id, port.state.current.edit.resultId);
  assert.equal(
    workspace.state.history.length,
    initial,
    "revoked global history wins",
  );
  p.historyEnabled = true;
  await port.insertResult(id, port.state.current.edit.resultId);
  await port.copyResult(id, port.state.current.edit.resultId);
  assert.equal(workspace.state.history.length, initial + 1);
  assert.equal(workspace.state.history[0].text, result);
  assert.equal(workspace.state.history[0].original, undefined);
  assert.equal(workspace.state.history[0].metadata, undefined);
  assert.equal(workspace.state.history[0].analyticsIncluded, false);
  assert.ok([...storage.values()].every((raw) => !raw.includes(result)));
});

test("automatic selection insertion requires an earlier opt-in and cancellation prevents late archive", async () => {
  const p = workspace.state.preferences;
  const port = workspace.selection;
  const initial = workspace.state.history.length;
  port.demo();
  p.selectionAutoInsert = true;
  let id = port.state.current.operationId;
  await port.transform(id, "Сократи до трёх пунктов", true);
  assert.equal(port.state.current.delivery.phase, "idle");
  p.selectionHistoryEnabled = true;
  port.demo();
  id = port.state.current.operationId;
  p.selectionAutoInsert = false;
  await port.transform(id, "Сделай формальнее", true);
  assert.equal(port.state.current.delivery.phase, "idle", "revocation wins");
  p.selectionAutoInsert = true;
  port.demo();
  id = port.state.current.operationId;
  await port.transform(id, "Сделай формальнее", true);
  assert.equal(port.state.current.delivery.phase, "submitted");
  assert.equal(workspace.state.history.length, initial + 1);
  await assert.rejects(
    port.insertResult(id, port.state.current.edit.resultId),
    /Повторная замена/,
  );
  port.demo();
  id = port.state.current.operationId;
  const pending = port.transform(id, "Переведи на английский", true);
  await port.cancel(id);
  port.demo();
  const successor = port.state.current.operationId;
  await pending;
  assert.equal(port.state.current.operationId, successor);
  assert.equal(workspace.state.history.length, initial + 1);
});

test("direct overlay delivery sends exact selection and result IDs, never renderer output", async () => {
  const { createNativeSelectionCapture } = await server.ssrLoadModule(
    "/src/v3/features/selection/infrastructure/nativeSelection.ts",
  );
  const calls = [];
  const snapshot = {
    operation_id: 10,
    phase: "ready",
    text: "private material",
    source: "ui_automation",
    auto_insert: false,
    history_enabled: false,
    edit: {
      phase: "ready",
      instruction: "shorten",
      result: "short result",
      result_id: 11,
    },
    delivery: { phase: "idle", replace_allowed: true },
  };
  const port = createNativeSelectionCapture(
    async (command, args) => {
      calls.push([command, args]);
      return command === "get_selection_capture" ? snapshot : undefined;
    },
    async () => () => {},
  );
  await port.refresh();
  await port.insertResult(9, 11);
  assert.ok(calls.every(([name]) => name === "get_selection_capture"));
  await port.insertResult(10, 11);
  assert.deepEqual(
    calls.find(([name]) => name === "insert_selection_result"),
    ["insert_selection_result", { operationId: 10, resultId: 11 }],
  );
  port.dispose();
});

test("last result survives disabled and cleared history; raw archive requires consent", async () => {
  workspace.state.preferences.historyEnabled = false;
  workspace.state.preferences.processingEnabled = false;
  workspace.history.clear();
  workspace.dictation.start();
  await workspace.dictation.finish();
  assert.equal(workspace.state.history.length, 0);
  assert.ok(workspace.state.last.draft.includes("главное"));
  assert.ok(workspace.state.last.entry.original);
  workspace.state.preferences.historyEnabled = true;
  workspace.dictation.start();
  await workspace.dictation.finish();
  assert.equal(workspace.state.history[0].original, undefined);
});

test("manual edit, improvement and undo leave archived text unchanged", async () => {
  const originalArchive = workspace.state.history[0].text;
  workspace.dictation.edit("Ну, проверим интерфейс.");
  await workspace.dictation.improve();
  assert.equal(workspace.state.last.draft, "Проверим интерфейс.");
  workspace.dictation.undoImprove();
  assert.equal(workspace.state.last.draft, "Ну, проверим интерфейс.");
  assert.equal(workspace.state.history[0].text, originalArchive);
});

test("cancelled transcription cannot publish a late result", async () => {
  const before = workspace.state.last.entry.id;
  workspace.dictation.start();
  const completion = workspace.dictation.finish();
  workspace.dictation.cancel();
  await completion;
  assert.equal(workspace.state.phase, "cancelled");
  assert.equal(workspace.state.last.entry.id, before);
});

test("save errors roll back toggles and preserve committed fields", async () => {
  workspace.scenario("save-error");
  await assert.rejects(
    workspace.settings.toggle("serviceEnabled", false),
    /Не удалось сохранить/,
  );
  assert.equal(workspace.state.preferences.serviceEnabled, true);
  assert.equal(workspace.state.pending.serviceEnabled, false);
  await assert.rejects(workspace.settings.save({ language: "en" }));
  assert.equal(workspace.state.preferences.language, "ru");
});

test("pretranscription demo persists only its setting and rolls back when capture wins a save race", async () => {
  assert.equal(workspace.state.preferences.pretranscriptionEnabled, false);
  await workspace.settings.toggle("pretranscriptionEnabled", true);
  const reopened = createWorkspace();
  try {
    assert.equal(reopened.state.preferences.pretranscriptionEnabled, true);
    assert.equal(reopened.state.pretranscription, undefined);
  } finally {
    reopened.dispose();
  }
  workspace.state.scenario = "save-error";
  await assert.rejects(
    workspace.settings.toggle("pretranscriptionEnabled", false),
  );
  assert.equal(workspace.state.preferences.pretranscriptionEnabled, true);
  workspace.state.scenario = "normal";
  const saving = workspace.settings.toggle("pretranscriptionEnabled", false);
  assert.equal(workspace.state.pending.pretranscriptionEnabled, true);
  workspace.dictation.start();
  await assert.rejects(saving, /Сначала завершите/);
  assert.equal(workspace.state.preferences.pretranscriptionEnabled, true);
  assert.equal(workspace.state.pending.pretranscriptionEnabled, false);
  workspace.dictation.cancel();
});

test("mock offline model activation keeps CPU/language capabilities and prevents deleting the selected package", async () => {
  const id = "giga_am:v3_e2e_rnnt_int8";
  const model = workspace.state.models.find((m) => m.id === id);
  assert.ok(model);
  model.status = "installed";
  workspace.state.preferences.acceleration = "vulkan";
  await workspace.settings.save({ model: id, language: "en" });
  assert.equal(workspace.state.preferences.language, "auto");
  assert.equal(workspace.state.preferences.acceleration, "auto");
  assert.throws(() => workspace.settings.removeModel(id), /другую модель/);
  await assert.rejects(
    workspace.settings.save({ language: "en" }),
    /не поддерживает/,
  );
});

test("browser persistence contains preferences but never dictation or instructions", async () => {
  workspace.dictation.edit("PRIVATE TEST TRANSCRIPT");
  await workspace.settings.save({
    language: "en",
    instruction: "PRIVATE TEST PROMPT",
  });
  const serialized = [...storage.values()].join();
  assert.ok(serialized.includes('"language":"en"'));
  assert.ok(!serialized.includes("PRIVATE TEST"));
  const reloaded = createWorkspace();
  assert.equal(reloaded.state.preferences.language, "en");
  assert.equal(reloaded.state.preferences.instruction, "");
  reloaded.dispose();
});

test("demo GPU mode survives reload, rejects invalid modes and does not claim real GPU usage", async () => {
  await workspace.settings.save({ gpuModelResidency: "adaptive" });
  const reloaded = createWorkspace();
  try {
    assert.equal(reloaded.state.preferences.gpuModelResidency, "adaptive");
    assert.equal(reloaded.state.gpuMemory, undefined);
    await assert.rejects(
      reloaded.settings.save({ gpuModelResidency: "per-recording" }),
      /видеопамяти/,
    );
    assert.equal(reloaded.state.preferences.gpuModelResidency, "adaptive");
  } finally {
    reloaded.dispose();
  }
  storage.set(
    "fono-v3-demo-preferences-v1",
    JSON.stringify({ gpuModelResidency: "bad" }),
  );
  const legacy = createWorkspace();
  assert.equal(legacy.state.preferences.gpuModelResidency, "resident");
  legacy.dispose();
});

test("GPU usage reports only available finite measurements", async () => {
  const { gpuMemoryUsage } = await server.ssrLoadModule(
    "/src/v3/shared/domain/gpuMemory.ts",
  );
  assert.equal(gpuMemoryUsage(), null);
  assert.equal(
    gpuMemoryUsage({ monitoring: "unsupported", usedBytes: 5, totalBytes: 10 }),
    null,
  );
  assert.equal(
    gpuMemoryUsage({
      monitoring: "monitoring",
      usedBytes: NaN,
      totalBytes: 10,
    }),
    null,
  );
  assert.equal(
    gpuMemoryUsage({ monitoring: "monitoring", usedBytes: 0, totalBytes: 0 }),
    null,
  );
  assert.equal(
    gpuMemoryUsage({
      monitoring: "monitoring",
      usedBytes: 3 * 1024 ** 3,
      totalBytes: 8 * 1024 ** 3,
    }),
    "3.0 / 8.0 ГБ видеопамяти занято",
  );
});

test("missing device/model and unavailable AI have actionable failures", async () => {
  workspace.scenario("no-microphone");
  workspace.dictation.start();
  assert.equal(workspace.state.phase, "error");
  assert.match(workspace.state.error, /устройство/);
  workspace.scenario("no-model");
  workspace.dictation.start();
  assert.match(workspace.state.error, /Загрузите/);
  workspace.scenario("ai-error");
  const before = workspace.state.last.draft;
  await assert.rejects(workspace.dictation.improve(), /Текст не изменён/);
  assert.equal(workspace.state.last.draft, before);
});

test("trainer requires consent and cloud analysis requires explicit scope permission", async () => {
  await assert.rejects(
    workspace.settings.save({ trainerEnabled: true }),
    /согласие/,
  );
  await workspace.settings.save({
    trainerEnabled: true,
    analyticsConsent: true,
  });
  await assert.rejects(
    workspace.settings.save({
      trainerAiEnabled: true,
      trainerProfile: "cloud",
    }),
    /разрешение/,
  );
  workspace.trainer.clear();
  assert.ok(workspace.state.history.every((entry) => !entry.original));
});

test("queue capacity, cancellation and service state stay consistent", () => {
  workspace.scenario("queue");
  assert.throws(() => workspace.service.enqueue(), /заполнена/);
  workspace.service.cancel("queue-2");
  workspace.service.enqueue();
  assert.equal(
    workspace.state.jobs.filter((j) => ["queued", "running"].includes(j.state))
      .length,
    4,
  );
  workspace.scenario("service-off");
  assert.throws(() => workspace.service.enqueue(), /включите/);
});

test("voice application aliases validate and resolve through the same port", () => {
  workspace.commands.saveApp({
    id: "",
    name: "Редактор",
    phrase: "открой редактор",
    path: "editor.exe",
  });
  assert.match(workspace.commands.test("Открой редактор!"), /Редактор/);
  assert.throws(
    () =>
      workspace.commands.saveApp({
        id: "",
        name: "Другое",
        phrase: "открой редактор",
        path: "other.exe",
      }),
    /занята/,
  );
});

test("history filtering searches raw and final text and respects periods", async () => {
  const { filterHistory } = await server.ssrLoadModule(
    "/src/v3/features/history/application/history.ts",
  );
  assert.equal(
    filterHistory(workspace.state.history, "потом, потом", 7).length,
    1,
  );
  assert.equal(filterHistory(workspace.state.history, "", 7).length, 4);
});

test("saved forms stop being dirty and external toggles stay in sync", async () => {
  const { useDraft } = await server.ssrLoadModule(
    "/src/v3/features/preferences/application/useDraft.ts",
  );
  const { workspaceKey } = await server.ssrLoadModule(
    "/src/v3/shared/application/workspace.ts",
  );
  const { interactionKey, createInteraction } = await server.ssrLoadModule(
    "/src/v3/shared/application/interaction.ts",
  );
  const app = createApp({});
  app.provide(workspaceKey, workspace);
  app.provide(interactionKey, createInteraction());
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { addEventListener() {}, removeEventListener() {} },
  });
  const scope = effectScope();
  try {
    const form = app.runWithContext(() =>
      scope.run(() => useDraft(["language", "wakeEnabled"])),
    );
    form.draft.language = "en";
    assert.equal(form.dirty.value, true);
    await form.save();
    await nextTick();
    assert.equal(form.dirty.value, false);
    assert.equal(await form.canLeave(), true);
    form.draft.language = "ru";
    const saving = form.save();
    form.draft.language = "auto";
    await saving;
    await nextTick();
    assert.equal(form.draft.language, "auto");
    assert.equal(workspace.state.preferences.language, "ru");
    assert.equal(form.dirty.value, true);
    form.reset();
    await workspace.settings.toggle("wakeEnabled", false);
    await nextTick();
    assert.equal(form.draft.wakeEnabled, false);
    assert.equal(form.dirty.value, false);
  } finally {
    scope.stop();
    delete globalThis.window;
  }
});

test("server-only demo dictation does not require a dormant local model", async () => {
  const { capturePreferences } = await server.ssrLoadModule(
    "/src/v3/features/dictation/infrastructure/mockSession.ts",
  );
  workspace.state.models = [];
  workspace.state.preferences.model = "";
  workspace.state.preferences.recognitionSource = {
    ...workspace.state.preferences.recognitionSource,
    source: "fono_server",
    url: "http://127.0.0.1:17833",
    displayName: "Kari",
    model: "large_turbo",
  };
  const captured = capturePreferences(workspace.state);
  workspace.state.preferences.recognitionSource.model = "small";
  assert.equal(captured.modelLabel, "large_turbo");
  assert.equal(captured.preferences.recognitionSource.model, "large_turbo");
  workspace.dictation.start();
  assert.equal(workspace.state.phase, "listening");
  assert.equal(workspace.state.error, "");
  workspace.dictation.cancel();
  workspace.state.preferences.recognitionSource.source = "local";
  workspace.dictation.start();
  assert.equal(workspace.state.phase, "error");
});

test("recognition card names the selected Fono Server instead of a dormant local model", async () => {
  const { createRouter, createMemoryHistory } = await import("vue-router");
  const { default: Tools } = await server.ssrLoadModule(
    "/src/v3/features/dictation/presentation/VoiceTools.vue",
  );
  const { workspaceKey } = await server.ssrLoadModule(
    "/src/v3/shared/application/workspace.ts",
  );
  const { interactionKey, createInteraction } = await server.ssrLoadModule(
    "/src/v3/shared/application/interaction.ts",
  );
  workspace.state.preferences.model = "PRIVATE_LOCAL_MODEL";
  workspace.state.preferences.recognitionSource = {
    ...workspace.state.preferences.recognitionSource,
    source: "fono_server",
    url: "http://127.0.0.1:17833",
    displayName: "Kari",
    model: "large_turbo",
  };
  const app = createSSRApp({ render: () => h(Tools) });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: { render: () => null } }],
  });
  await router.push("/");
  app.use(router).use(WlConfig).use(WlToastService);
  app.provide(workspaceKey, workspace);
  app.provide(interactionKey, createInteraction());
  const html = await renderToString(app);
  assert.match(html, /Kari · large_turbo/);
  assert.doesNotMatch(html, /PRIVATE_LOCAL_MODEL/);
});

test("server-only onboarding can continue without local weights and keeps its catalog read-only", async () => {
  const { createRouter, createMemoryHistory, RouterView } = await import("vue-router");
  const { default: Page } = await server.ssrLoadModule(
    "/src/v3/features/onboarding/presentation/OnboardingPage.vue",
  );
  const { workspaceKey } = await server.ssrLoadModule(
    "/src/v3/shared/application/workspace.ts",
  );
  const { interactionKey, createInteraction } = await server.ssrLoadModule(
    "/src/v3/shared/application/interaction.ts",
  );
  const previous = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  workspace.state.onboardingStep = 1;
  workspace.state.models = [];
  workspace.state.preferences.model = "";
  workspace.state.preferences.recognitionSource = {
    ...workspace.state.preferences.recognitionSource,
    source: "fono_server",
    url: "http://127.0.0.1:17833",
    model: "large_turbo",
  };
  async function render() {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/", component: { render: () => null } },
        { path: "/onboarding", component: Page },
      ],
    });
    await router.push("/onboarding");
    const app = createSSRApp({ render: () => h(RouterView) });
    app.use(router).use(WlConfig).use(WlToastService);
    app.provide(workspaceKey, workspace);
    app.provide(interactionKey, createInteraction());
    return renderToString(app);
  }
  try {
    const remote = await render();
    const footer = remote.match(/<footer[^>]*class="wizard-footer"[^>]*>(.*?)<\/footer>/s)?.[1];
    assert.ok(footer);
    assert.doesNotMatch(footer, /\sdisabled(?:=|\s|>)/);
    assert.match(remote, /Модели сервера/);
    workspace.state.preferences.recognitionSource.source = "local";
    const local = await render();
    assert.match(local.match(/<footer[^>]*class="wizard-footer"[^>]*>(.*?)<\/footer>/s)?.[1] ?? "", /\sdisabled(?:=|\s|>)/);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

test("hidden live pipeline skips AI and publishes one result even when history is disabled", async () => {
  await workspace.settings.save({
    historyEnabled: false,
  });
  // Exercise the retained experimental pipeline without making it user-selectable.
  workspace.state.preferences.dictationMode = "live";
  workspace.state.aiAvailable = false;
  workspace.history.clear();
  workspace.dictation.start();
  assert.equal(workspace.state.live.phase, "listening");
  assert.equal(workspace.state.live.insertionState, "none");
  workspace.state.live.committedText = "Да, да, оставим повторы.";
  workspace.state.live.draftText = "Следующая мысль.";
  await workspace.dictation.finish();
  assert.equal(workspace.state.phase, "done");
  assert.equal(
    workspace.state.last.draft,
    "Да, да, оставим повторы. Следующая мысль.",
  );
  assert.equal(workspace.state.history.length, 0);
  assert.equal(workspace.state.error, "");
  await assert.rejects(workspace.dictation.improve(), /ИИ отключена/);
  workspace.dictation.edit("Правка после завершения");
  assert.equal(workspace.state.last.draft, "Правка после завершения");
});

test("focus pause keeps capture alive and resume is explicit; cancel keeps the confirmed draft", async () => {
  workspace.state.preferences.dictationMode = "live";
  workspace.dictation.start();
  workspace.state.live.insertionState = "paused_focus";
  assert.equal(workspace.state.phase, "listening");
  assert.equal(workspace.state.live.insertionState, "paused_focus");
  assert.throws(() => workspace.dictation.edit("Правка"), /завершите/);
  await assert.rejects(
    workspace.settings.save({ dictationMode: "standard" }),
    /завершите/,
  );
  await workspace.dictation.resumeInsertion();
  assert.equal(workspace.state.live.insertionState, "active");
  const before = workspace.state.history.length;
  workspace.state.live.committedText = "Подтверждённый текст.";
  const available = [
    workspace.state.live.committedText,
    workspace.state.live.draftText,
  ]
    .filter(Boolean)
    .join(" ");
  workspace.dictation.cancel();
  assert.equal(workspace.state.last.draft, available);
  assert.equal(workspace.state.history.length, before);
  assert.equal(workspace.state.live.phase, "cancelled");
});

test("unavailable wake refuses activation and setup while retaining the stored phrase and profile", async () => {
  const phrase = workspace.state.preferences.wakePhrase;
  const profile = JSON.parse(JSON.stringify(workspace.state.wakeSetup));
  assert.equal(workspace.state.preferences.wakeEnabled, false);
  for (const action of [
    () => workspace.settings.toggle("wakeEnabled", true),
    () => workspace.settings.save({ wakeEnabled: true }),
    () => workspace.wake.download(),
    () => workspace.wake.test(),
    () => workspace.wake.begin(),
    () => workspace.wake.record(),
    () => workspace.wake.beginValidation(),
    () => workspace.wake.validate("positive"),
  ])
    await assert.rejects(action(), /Временно недоступно/);
  assert.equal(workspace.state.preferences.wakePhrase, phrase);
  assert.deepEqual(
    JSON.parse(JSON.stringify(workspace.state.wakeSetup)),
    profile,
  );
  for (const scenario of ["normal", "save-error", "no-microphone"]) {
    workspace.scenario(scenario);
    assert.equal(workspace.state.preferences.wakeEnabled, false);
  }
});

test("previous enabled wake preferences normalize off without losing phrase or hotkey mode", async () => {
  storage.set(
    "fono-v3-demo-preferences-v1",
    JSON.stringify({
      wakeEnabled: true,
      wakePhrase: "my helper fono",
      wakeLanguage: "en",
      hotkeyMode: "toggle",
    }),
  );
  const reload = createWorkspace();
  try {
    assert.equal(reload.state.preferences.wakeEnabled, false);
    assert.equal(reload.state.preferences.wakePhrase, "my helper fono");
    assert.equal(reload.state.preferences.hotkeyMode, "toggle");
    await reload.settings.save({ language: "en" });
    assert.equal(
      JSON.parse(storage.get("fono-v3-demo-preferences-v1")).wakeEnabled,
      false,
    );
  } finally {
    reload.dispose();
  }
});

test("wake phrase validation matches native word limits and language alphabets", async () => {
  const { defaults, validatePreferences } = await server.ssrLoadModule(
    "/src/v3/features/preferences/domain/preferences.ts",
  );
  const { normalizeWakePhrase } = await server.ssrLoadModule(
    "/src/v3/features/preferences/domain/wakePhrase.ts",
  );
  assert.equal(defaults.wakePhrase, "Эй, фоно");
  assert.equal(validatePreferences({ ...defaults }), null);
  for (const phrase of [
    "Пожалуйста, активируй помощника",
    "Алё, фоно 2",
    "Компьютер",
    "123",
  ]) {
    assert.equal(
      validatePreferences({ ...defaults, wakePhrase: phrase }),
      null,
      phrase,
    );
  }
  assert.equal(normalizeWakePhrase("  АЛЁ, фоно! 2  "), "але фоно 2");
  assert.match(
    validatePreferences({ ...defaults, wakePhrase: "Эй, Fono" }),
    /кириллицу/,
  );
  assert.match(
    validatePreferences({
      ...defaults,
      wakeLanguage: "en",
      wakePhrase: "hey фоно",
    }),
    /латиницу/,
  );
  assert.equal(
    validatePreferences({
      ...defaults,
      wakeLanguage: "en",
      wakePhrase: "Wake up computer 2",
    }),
    null,
  );
  assert.match(
    validatePreferences({
      ...defaults,
      wakePhrase: "пожалуйста включи запись моего голоса",
    }),
    /от 1 до 4 слов/,
  );
  assert.match(
    validatePreferences({ ...defaults, wakePhrase: "!!!" }),
    /от 1 до 4 слов/,
  );
});

test("invalid mixed-script wake phrase does not change saved demo preferences", async () => {
  await assert.rejects(
    workspace.settings.save({ wakePhrase: "Эй, Fono" }),
    /кириллицу/,
  );
  assert.equal(workspace.state.preferences.wakePhrase, "Эй, фоно");
});

test("previous live demo preferences reload and save as classic without losing other preferences", async () => {
  storage.set(
    "fono-v3-demo-preferences-v1",
    JSON.stringify({
      dictationMode: "live",
      wakePhrase: "my helper fono",
      wakeLanguage: "en",
      processingEnabled: true,
      processingMode: "format",
      transcript: "PRIVATE LIVE TRANSCRIPT",
    }),
  );
  const reload = createWorkspace();
  try {
    assert.equal(reload.state.preferences.dictationMode, "standard");
    assert.equal(reload.state.preferences.wakeLanguage, "en");
    assert.equal(reload.state.preferences.processingEnabled, true);
    assert.equal(reload.state.preferences.processingMode, "format");
    assert.equal(reload.state.live, undefined);
    await reload.settings.save({ dictationMode: "live", overlayScale: 110 });
    assert.equal(reload.state.preferences.dictationMode, "standard");
    const saved = storage.get("fono-v3-demo-preferences-v1");
    assert.equal(JSON.parse(saved).dictationMode, "standard");
    assert.ok(!saved.includes("PRIVATE LIVE TRANSCRIPT"));
    reload.scenario("live-paused");
    assert.equal(reload.state.preferences.dictationMode, "standard");
    assert.equal(reload.state.live, null);
    assert.equal(reload.state.phase, "idle");
  } finally {
    reload.dispose();
  }
});

test("recovery replay is manual, never inserts or archives, and follows deletion and consent", async () => {
  const api = workspace.recoveryAudio;
  const before = workspace.state.history.length;
  const [first, second] = await api.list();
  let changes = 0;
  const unsubscribe = await api.onChange(() => changes++);
  assert.ok((await api.recognize(first.id)).length > 0);
  assert.equal(workspace.state.history.length, before);
  assert.equal((await api.list()).length, 2);
  await api.remove(first.id);
  await assert.rejects(api.recognize(first.id));
  assert.equal((await api.list())[0].id, second.id);
  workspace.state.preferences.audioRecoveryEnabled = false;
  assert.deepEqual(await api.list(), []);
  assert.equal(changes, 2);
  unsubscribe();
  workspace.state.preferences.audioRecoveryEnabled = true;
  assert.deepEqual(await api.list(), []);
  assert.equal(workspace.state.history.length, before);
  assert.ok(!JSON.stringify([...storage]).includes("preview-server"));
});

test("clearing history also removes stand-alone recovery recordings", async () => {
  await workspace.history.clear();
  assert.deepEqual(await workspace.recoveryAudio.list(), []);
});
