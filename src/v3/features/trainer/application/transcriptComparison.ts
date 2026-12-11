import { computed, reactive } from "vue";
import { message } from "../../../shared/domain/messages";
import type {
  HistoryRewritePort,
  RewriteProfile,
  TranscriptComparison,
} from "../../history/domain/rewrite";

export type TranscriptView = "original" | "concise" | "natural";

export function createTranscriptComparison(port: HistoryRewritePort) {
  const state = reactive({
    profiles: [] as RewriteProfile[],
    profileId: "",
    view: "original" as TranscriptView,
    result: null as TranscriptComparison | null,
    loading: false,
    generating: false,
    error: "",
  });
  const profile = computed(() =>
    state.profiles.find((p) => p.id === state.profileId),
  );
  let entryId = "";
  let fingerprint = "";
  let generation = 0;
  let operation: string | null = null;

  function cancel() {
    const id = operation;
    const cancelledAt = generation;
    operation = null;
    state.generating = false;
    if (id)
      void port.cancel(id).catch(() => {
        if (!operation && generation === cancelledAt)
          state.error = message("historyRewrite.cancelFailed");
      });
  }

  function reset() {
    cancel();
    generation++;
    entryId = "";
    fingerprint = "";
    state.profiles = [];
    state.loading = false;
    state.result = null;
    state.view = "original";
    state.error = "";
  }

  async function open(id: string) {
    reset();
    const current = generation;
    state.loading = true;
    try {
      const context = await port.context(id);
      if (generation !== current) return;
      if (!context.enabled || !context.originalFingerprint) {
        state.error = message("historyRewrite.sourceUnavailable");
        return;
      }
      entryId = id;
      fingerprint = context.originalFingerprint;
      state.profiles = context.profiles;
      state.profileId =
        [state.profileId, context.defaultProfileId].find(
          (key) =>
            key && state.profiles.some((p) => p.id === key && p.configured),
        ) ||
        state.profiles.find((p) => p.configured)?.id ||
        state.profiles[0]?.id ||
        "";
    } catch {
      if (generation === current)
        state.error = message("comparison.loadFailed");
    } finally {
      if (generation === current) state.loading = false;
    }
  }

  function selectProfile(id: unknown) {
    if (state.generating || id === state.profileId || typeof id !== "string")
      return;
    state.profileId = id;
    state.view = "original";
    state.result = null;
    state.error = "";
  }

  async function generate(
    confirmCloud: (p: RewriteProfile) => Promise<boolean>,
  ) {
    const selected = profile.value;
    if (!selected?.configured || !fingerprint || state.generating) return;
    const id = port.createOperationId();
    operation = id;
    state.generating = true;
    state.error = "";
    try {
      if (selected.cloud && !(await confirmCloud(selected))) return;
      if (operation !== id) return;
      const result = await port.compare({
        entryId,
        operationId: id,
        sourceFingerprint: fingerprint,
        profileId: selected.id,
        profileRevision: selected.revision,
        cloudConsent: selected.cloud,
      });
      if (operation !== id) return;
      state.result = result;
      state.view = "concise";
    } catch (error) {
      if (operation === id) {
        state.error =
          error instanceof Error && error.name === "NativeIpcError"
            ? error.message
            : message("comparison.failed");
      }
    } finally {
      if (operation === id) {
        operation = null;
        state.generating = false;
      }
    }
  }

  function selectView(value: string | null) {
    if (
      state.result &&
      (value === "original" || value === "concise" || value === "natural")
    )
      state.view = value;
  }

  return {
    state,
    profile,
    open,
    reset,
    cancel,
    selectProfile,
    generate,
    selectView,
  };
}
