import { reactive } from "vue";
import {
  isRecoveryDictation,
  type RecoveryDictation,
} from "../../../shared/domain/recovery";
import { createRecoveryActions } from "../../../shared/infrastructure/native/recovery";
import {
  isRemoteCheckSnapshot,
  type RemoteCheckSnapshot,
} from "../../../shared/domain/remoteCheck";
import { toggleAutoStopCountdown } from "../../../shared/domain/toggleAutoStop";
import { createNativeSelectionCapture } from "../../selection/infrastructure/nativeSelection";
import type {
  DictationOutcomeEvent,
  DictationOutcomeKind,
} from "../../../shared/domain/dictationOutcome";
import type { NativeDictationOutcome } from "../../../shared/infrastructure/native/dictationContracts";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Settings } from "../../../shared/infrastructure/native/ipcTypes";
import type { Phase, LiveDictation } from "../../../shared/domain/contracts";
import { defaults } from "../../preferences/domain/preferences";
import { preferencesFromNative } from "../../../shared/infrastructure/native/mapping";
import {
  call,
  subscribe,
  subscribeBackend,
} from "../../../shared/infrastructure/native/ipc";
import type {
  NativeSnapshot,
  NativeLiveSnapshot,
} from "../../../shared/infrastructure/native/dictation";
import { livePhase } from "../../dictation";
import type {
  PendingDictation,
  OverlayProcessingChoice,
} from "../../../shared/domain/processing";
import { createPendingOverlay } from "./pendingOverlay";
import { createOverlayControls } from "./overlayControls";
import { bindOverlayLayout } from "./overlayLayout";
import { bindNativeVisibility } from "../../../shared/infrastructure/native/visibility";
import {
  createOverlayHydration,
  type NativeOverlayPreview as Preview,
} from "./overlayHydration";
export function createNativeOverlay() {
  document.documentElement.classList.add("native-overlay-document");
  const state = reactive({
    preferences: { ...defaults },
    phase: "idle" as Phase,
    dictationOutcome: undefined as DictationOutcomeKind | undefined,
    level: 0,
    seconds: 0,
    elapsed: 0,
    captureHealth: undefined as "stalled" | "gap" | undefined,
    error: "",
    source: null as string | null,
    live: null as LiveDictation | null,
    pending: null as PendingDictation | null,
    preview: null as Preview | null,
    sessionId: null as number | null,
    remoteCheck: null as RemoteCheckSnapshot | null,
    remoteFallback: null as "none" | "ask" | "local" | null,
    recovery: null as RecoveryDictation | null,
    processingChoice: null as OverlayProcessingChoice | null,
    sessionChoice: null as OverlayProcessingChoice | null,
    recognition: {
      options: [],
      fixedLanguage: null,
    } as import("../../../shared/domain/recognition").OverlayRecognitionCapability,
    applicationProfile: null as string | null,
    helpOpen: false,
    copying: false,
  });
  let settings: Settings | null = null,
    disposed = false,
    polling = false,
    started = Date.now(),
    operation = -1;
  const pending = createPendingOverlay(state, () => disposed);
  function outcome(value: DictationOutcomeEvent) {
    if (
      disposed ||
      value.operation_id <
        Math.max(operation, state.pending?.sessionId || 0, state.sessionId || 0)
    )
      return;
    if (
      value.operation_id === operation &&
      ["cancelled", "superseded"].includes(state.dictationOutcome || "") &&
      !["cancelled", "superseded"].includes(value.outcome)
    )
      return;
    operation = value.operation_id;
    state.dictationOutcome = value.outcome;
    if (
      ["completed", "no_speech", "cancelled", "superseded"].includes(
        value.outcome,
      )
    ) {
      pending.retire(value.operation_id);
      state.phase =
        value.outcome === "completed"
          ? "done"
          : value.outcome === "cancelled"
            ? "cancelled"
            : "idle";
      state.error = "";
      state.level = 0;
      state.remoteCheck = null;
      state.remoteFallback = null;
      state.recovery = null;
    }
  }
  const releases: (() => void)[] = [];
  const readiness: Promise<unknown>[] = [];
  const visibility = bindNativeVisibility(() => {
    void hydration
      .load(readiness)
      .then(() => Promise.all([refreshSession(false), selection.refresh?.()]))
      .catch(fail);
  });
  const selection = createNativeSelectionCapture(
    call,
    subscribe,
    visibility.visible,
  );
  let moveTimer: ReturnType<typeof setTimeout> | undefined;
  let sessionRevision = 0;
  let queued = false;
  const fail = (error: unknown) => {
    if (disposed) return;
    state.error = error instanceof Error ? error.message : String(error);
  };
  const controls = createOverlayControls(
    state,
    () => settings,
    (s) => {
      sessionRevision++;
      settings = s;
      applySettings();
    },
    () => disposed,
  );
  const releaseLayout = bindOverlayLayout(
    state,
    () => controls.state.error,
    fail,
    () => selection.state.current,
  );
  function applySettings() {
    if (settings) state.preferences = preferencesFromNative(settings, []);
    if (state.preferences.dictationMode !== "live") state.live = null;
    if (state.preview && state.phase === "idle")
      Object.assign(state.preferences, {
        overlayEnabled: true,
        overlayScale: state.preview.overlay_scale * 100,
        overlayOpacity: state.preview.overlay_opacity * 100,
        overlayCompact: state.preview.overlay_mini_mode,
      });
  }
  function bind<T>(channel: string, listener: (v: T) => void) {
    const ready = subscribe<T>(channel, (value) => {
      if (!disposed) listener(value);
    })
      .then((release) => (disposed ? release() : releases.push(release)))
      .catch(fail);
    readiness.push(ready);
  }
  const hydration = createOverlayHydration({
    disposed: () => disposed,
    visible: visibility.visible,
    settings: (s) => {
      settings = s;
      applySettings();
    },
    preview: (p) => {
      state.preview = p;
      applySettings();
    },
    pending,
  });
  bind<Settings>("settings-changed", hydration.settingsChanged);
  bind<{ sessionId: number; requestId: number }>(
    "overlay-processing-flush",
    (request) => {
      void controls
        .flushFor(request.sessionId)
        .then(() =>
          call("acknowledge_overlay_processing_flush", {
            ...request,
            error: null,
          }),
        )
        .catch((error) =>
          call("acknowledge_overlay_processing_flush", {
            ...request,
            error: error instanceof Error ? error.message : String(error),
          }),
        )
        .catch(fail);
    },
  );
  bind<string>("overlay-processing-flush-error", (error) => {
    state.error = error;
  });
  function applyLive(v: NativeLiveSnapshot | null) {
    if (!(
      typeof __FONO_EXPERIMENTAL_LIVE__ !== "undefined" &&
      __FONO_EXPERIMENTAL_LIVE__
    ))
      return;
    if (!v || (settings && settings.dictation_mode !== "live")) return;
    if (state.live && Number(v.session_id) < Number(state.live.sessionId))
      return;
    if (
      state.live?.sessionId === v.session_id &&
      state.live.revision >= v.revision
    ) {
      if (state.live.revision === v.revision) {
        state.elapsed = Math.floor(v.elapsed_ms / 1000);
        state.level = Math.min(1, Math.max(0, v.audio_level));
      }
      return;
    }
    state.live = {
      sessionId: v.session_id,
      revision: v.revision,
      committedText: v.committed_text,
      draftText: v.draft_text,
      pendingText: v.pending_text,
      insertionState: v.insertion_state,
      phase: v.phase,
      lagMs: v.lag_ms,
      warning: v.warning || undefined,
    };
    state.phase = livePhase(state.live);
    state.elapsed = Math.floor(v.elapsed_ms / 1000);
    state.level = Math.min(1, Math.max(0, v.audio_level));
    state.source = v.source;
  }
  if (
    typeof __FONO_EXPERIMENTAL_LIVE__ !== "undefined" &&
    __FONO_EXPERIMENTAL_LIVE__
  )
    bind<NativeLiveSnapshot>("dictation-live", applyLive);
  bind<PendingDictation | null>("pending-dictation", pending.apply);
  bind<RecoveryDictation | null>("recovery-dictation", () => {
    sessionRevision++;
    void refreshSession().catch(fail);
  });
  bind<Preview | null>("overlay-preview", hydration.previewChanged);
  if (typeof __FONO_WAKE_WORD__ !== "undefined" && __FONO_WAKE_WORD__)
    bind<{ remaining_ms: number; speaking: boolean }>(
      "wake-dictation-countdown",
      (v) => {
        state.seconds = v.speaking ? 0 : Math.ceil(v.remaining_ms / 1000);
      },
    );
  const window = getCurrentWindow();
  void window
    .onMoved(({ payload: { x, y } }) => {
      clearTimeout(moveTimer);
      moveTimer = setTimeout(() => {
        void call("save_overlay_position", { x, y }).catch(fail);
      }, 500);
    })
    .then((release) => (disposed ? release() : releases.push(release)))
    .catch(fail);
  async function refreshSession(readPending = true) {
    if (disposed || !visibility.visible()) return;
    if (polling) {
      queued = true;
      return;
    }
    polling = true;
    const revision = sessionRevision;
    const ticket = pending.stamp();
    try {
      const [v, live, dictation] = await Promise.all([
        call<NativeSnapshot>("get_desktop_snapshot"),
        typeof __FONO_EXPERIMENTAL_LIVE__ !== "undefined" &&
        __FONO_EXPERIMENTAL_LIVE__
          ? call<NativeLiveSnapshot | null>("get_live_dictation")
          : Promise.resolve(null),
        readPending
          ? call<PendingDictation | null>("get_pending_dictation")
          : Promise.resolve(state.pending),
      ]);
      if (disposed || !visibility.visible()) return;
      if (revision !== sessionRevision) return;
      if (v.operation_id > 0 && v.operation_id < operation) return;
      if (!pending.current(ticket)) return;
      state.sessionId = v.operation_id > 0 ? v.operation_id : null;
      state.remoteFallback =
        v.remote_fallback === "local" ||
        v.remote_fallback === "ask" ||
        v.remote_fallback === "none"
          ? v.remote_fallback
          : null;
      state.recovery =
        isRecoveryDictation(v.recovery) &&
        v.recovery.session_id === v.operation_id &&
        !(
          v.outcome?.operation_id === v.operation_id &&
          ["completed", "no_speech", "cancelled", "superseded"].includes(
            v.outcome.outcome,
          )
        )
          ? v.recovery
          : null;
      state.remoteCheck =
        isRemoteCheckSnapshot(v.remote_check) &&
        v.remote_check.operation_id === v.operation_id
          ? v.remote_check
          : null;
      const session = v.session_preferences;
      state.sessionChoice =
        session?.sessionId === state.sessionId ? session : null;
      state.recognition =
        state.sessionChoice && session
          ? session.recognition
          : (v.recognition ?? { options: [], fixedLanguage: null });
      state.applicationProfile =
        session?.sessionId === state.sessionId ? session.profileName : null;
      pending.observeOperation(v.operation_id);
      // Separate getters can pair an older waiting record with a newer send.
      // Keep the indicator busy until insertion finishes or actually fails.
      pending.apply(
        dictation?.sessionId === v.operation_id &&
          ["transcribing", "processing", "injecting"].includes(v.state)
          ? { ...dictation, phase: "processing", error: null }
          : dictation,
        ticket,
      );
      // Pending and snapshot are separate native reads. A terminal snapshot
      // retires an adjacent older pending value before it can take ownership.
      if (
        v.outcome &&
        (v.operation_id === 0 || v.operation_id === v.outcome.operation_id) &&
        ["completed", "no_speech", "cancelled", "superseded"].includes(
          v.outcome.outcome,
        )
      )
        outcome(v.outcome);
      if (state.pending) {
        operation = Math.max(operation, state.pending.sessionId);
        applySettings();
        return;
      }
      if (state.recovery) {
        operation = Math.max(operation, state.recovery.session_id);
        state.phase =
          state.recovery.phase === "recognizing"
            ? "transcribing"
            : "awaiting_action";
        state.error = "";
        state.elapsed = state.recovery.audio_secs;
        applySettings();
        return;
      }
      applyLive(live);
      if (state.live && state.preferences.dictationMode === "live") {
        applySettings();
        return;
      }
      if (v.operation_id > 0 && operation !== v.operation_id) {
        operation = v.operation_id;
        state.captureHealth = undefined;
        state.dictationOutcome = undefined;
        state.error = "";
        started = Date.now();
        state.seconds = 0;
      }
      state.source = v.source;
      if (v.source !== "wake_word") {
        const countdown = toggleAutoStopCountdown(v.auto_stop, v.operation_id);
        state.seconds =
          countdown && !countdown.speaking
            ? Math.ceil(countdown.remaining_ms / 1000)
            : 0;
      }
      state.phase =
        v.state === "injecting"
          ? "processing"
          : v.state === "listening" && state.seconds > 0
            ? "silence"
            : v.state;
      state.level = Math.min(1, v.level * 8);
      state.elapsed = Math.floor((Date.now() - started) / 1000);
      if (
        v.outcome &&
        (v.operation_id === 0 || v.operation_id === v.outcome.operation_id)
      )
        outcome(v.outcome);
      applySettings();
    } catch (error) {
      if (pending.current(ticket)) fail(error);
    } finally {
      polling = false;
      if (queued && !disposed) {
        queued = false;
        void refreshSession();
      }
    }
  }
  readiness.push(
    subscribeBackend((event) => {
      if (disposed || !visibility.visible()) return;
      if (event.kind === "dictation_outcome") {
        sessionRevision++;
        outcome(event.payload);
        void refreshSession();
      } else if (event.kind === "remote_server_check") {
        if (
          event.payload.operation_id <
          Math.max(
            operation,
            state.sessionId || 0,
            state.pending?.sessionId || 0,
          )
        )
          return;
        sessionRevision++;
        void refreshSession();
      } else if (event.kind === "audio_level") {
        if (
          event.payload.operation_id !== operation ||
          !["listening", "silence"].includes(state.phase)
        )
          return;
        state.captureHealth = event.payload.input_stalled
          ? "stalled"
          : event.payload.capture_gap
            ? "gap"
            : undefined;
        state.level = Math.min(1, Math.max(0, event.payload.level * 8));
        if (state.source === "ui" || state.source === "hotkey") {
          const countdown = toggleAutoStopCountdown(
            event.payload.auto_stop,
            operation,
          );
          state.seconds =
            countdown && !countdown.speaking
              ? Math.ceil(countdown.remaining_ms / 1000)
              : 0;
          state.phase =
            countdown && !countdown.speaking ? "silence" : "listening";
        }
        state.elapsed = Math.floor(event.payload.elapsed_ms / 1000);
      } else if (
        ["pipeline_state", "pipeline_mode", "error"].includes(event.kind)
      ) {
        sessionRevision++;
        void refreshSession();
      }
    })
      .then((release) => (disposed ? release() : releases.push(release)))
      .catch(fail),
  );
  if (visibility.visible())
    void hydration
      .load(readiness)
      .then(() => refreshSession(false))
      .catch(fail);
  const recover = createRecoveryActions({
    current: () => state.recovery,
    operation: () => state.sessionId || operation,
    recognizing: (value) => {
      state.recovery = value;
      state.phase = "transcribing";
    },
    invalidate: () => {
      sessionRevision++;
    },
    refresh: () => refreshSession(),
    outcome: (operation_id, result) =>
      outcome({ operation_id, outcome: result.kind }),
    disposed: () => disposed,
  });
  return {
    state,
    selection,
    processing: controls.state,
    chooseProcessing: (choice: OverlayProcessingChoice) => {
      state.error = "";
      controls.choose(choice);
    },
    setHelp: (open: boolean) => {
      state.helpOpen = open;
    },
    drag: () => window.startDragging().catch(fail),
    resume: () =>
      typeof __FONO_EXPERIMENTAL_LIVE__ !== "undefined" &&
      __FONO_EXPERIMENTAL_LIVE__
        ? call("resume_live_insertion").catch(fail)
        : Promise.resolve(),
    resolve: (request: Parameters<typeof pending.resolve>[0]) =>
      controls.resolve(request, pending.resolve).catch(fail),
    copy: pending.copy,
    recover: (request: Parameters<typeof recover>[0]) =>
      recover(request).catch(fail),
    finish: () => {
      const sessionId = state.sessionId;
      return controls
        .finish(() =>
          state.preview && state.phase === "idle"
            ? call("dismiss_dictation_overlay")
            : sessionId !== null && sessionId > 0
              ? call<NativeDictationOutcome>("finish_overlay_dictation", {
                  sessionId,
                }).then((result) => {
                  if (result && state.sessionId === sessionId)
                    outcome({ operation_id: sessionId, outcome: result.kind });
                })
              : Promise.resolve(),
        )
        .catch(fail);
    },
    cancel: () => {
      controls.cancel();
      return (
        state.recovery
          ? recover({ session_id: state.recovery.session_id, action: "cancel" })
          : state.pending
            ? pending.resolve({
                sessionId: state.pending.sessionId,
                action: "cancel",
              })
            : ["idle", "done", "error", "cancelled"].includes(state.phase)
              ? call("dismiss_dictation_overlay")
              : state.sessionId !== null && state.sessionId > 0
                ? call("cancel_dictation", { sessionId: state.sessionId })
                : Promise.resolve()
      ).catch(fail);
    },
    dispose() {
      disposed = true;
      visibility.dispose();
      clearTimeout(moveTimer);
      controls.dispose();
      selection.dispose();
      releaseLayout();
      releases.forEach((stop) => stop());
    },
  };
}
