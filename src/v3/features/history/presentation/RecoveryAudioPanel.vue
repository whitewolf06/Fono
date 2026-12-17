<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { WlButton } from "@whitelife-core/ui-kit";
import { useWorkspace } from "../../../shared/application/workspace";
import { useFeedback } from "../../../shared/application/feedback";
import { useInteraction } from "../../../shared/application/interaction";
import {
  message as $t,
  type MessageKey,
} from "../../../shared/domain/messages";
import AppIcon from "../../../shared/presentation/AppIcon.vue";
import { exactDateLabel, durationLabel } from "../application/statistics";
import type { RecoveryAudioEntry } from "../domain/recoveryAudio";

const emit = defineEmits<{ count: [value: number] }>();
const workspace = useWorkspace();
const ui = useInteraction();
const { run, error, busy } = useFeedback();
const api = workspace.recoveryAudio;
const enabled = computed(
  () =>
    workspace.state.preferences.historyEnabled &&
    workspace.state.preferences.audioRecoveryEnabled,
);
const remote = computed(
  () => workspace.state.preferences.recognitionSource.source === "fono_server",
);
const entries = ref<RecoveryAudioEntry[]>([]);
const result = ref<{ id: string; text: string }>();
const recognizing = ref("");
const failed = ref(false);
const reasons = new Map<string, MessageKey>([
  ["gap", "recoveryAudio.gap"],
  ["insertion", "recoveryAudio.insertion"],
  ["server", "recoveryAudio.server"],
  ["recognition", "recoveryAudio.recognition"],
  ["processing_error", "recoveryAudio.processing_error"],
]);
let generation = 0;
let disposed = false;
let unlisten: (() => void) | undefined;
function replace(items: RecoveryAudioEntry[]) {
  entries.value = items;
  emit("count", items.length);
  if (!items.some((e) => e.id === result.value?.id)) result.value = undefined;
}
async function refresh() {
  const own = ++generation;
  if (!enabled.value || disposed) {
    failed.value = false;
    error.value = "";
    replace([]);
    return;
  }
  try {
    const items = await api.list();
    if (generation !== own || disposed) return;
    failed.value = false;
    replace(items);
  } catch {
    if (generation === own && !disposed) failed.value = true;
  }
}
watch(enabled, refresh, { flush: "sync" });
onMounted(async () => {
  try {
    const stop = await api.onChange(() => void refresh());
    if (disposed) {
      stop();
      return;
    }
    unlisten = stop;
  } catch {
    /* A fresh page read still works without event delivery. */
  }
  if (!disposed) await refresh();
});
onBeforeUnmount(() => {
  disposed = true;
  generation++;
  unlisten?.();
});
async function recognize(id: string) {
  if (busy.value) return;
  recognizing.value = id;
  try {
    await run(async () => {
      const text = await api.recognize(id);
      if (
        !disposed &&
        enabled.value &&
        entries.value.some((entry) => entry.id === id)
      )
        result.value = { id, text };
    });
  } finally {
    recognizing.value = "";
  }
}
async function remove(id: string) {
  if (
    busy.value ||
    !(await ui.confirm({
      title: $t("recoveryAudio.delete"),
      text: $t("recoveryAudio.deleteBody"),
      accept: $t("ui.be99b13612"),
      danger: true,
    }))
  )
    return;
  if (disposed || busy.value) return;
  await run(async () => {
    await api.remove(id);
    await refresh();
  });
}
</script>
<template>
  <section v-if="enabled && (entries.length || failed)" class="recovery-audio">
    <details v-if="entries.length">
      <summary>
        {{ $t("recoveryAudio.title") }} <span>{{ entries.length }}</span>
      </summary>
      <p>
        {{ $t("recoveryAudio.info") }}
        {{ remote ? $t("recoveryAudio.remote") : $t("recoveryAudio.local") }}
      </p>
      <div class="recovery-list">
        <article v-for="entry in entries" :key="entry.id">
          <div class="recovery-row">
            <div>
              <strong>{{
                $t(reasons.get(entry.reason) ?? "recoveryAudio.interrupted")
              }}</strong>
              <small
                >{{ exactDateLabel(new Date(entry.startedMs).toISOString()) }} ·
                {{ durationLabel(entry.durationMs) }}</small
              >
            </div>
            <div class="actions">
              <WlButton
                size="sm"
                :disabled="busy"
                :aria-busy="recognizing === entry.id"
                @click="recognize(entry.id)"
              >
                <template #icon><AppIcon name="undo" :size="16" /></template>
                {{
                  recognizing === entry.id
                    ? $t("recoveryAudio.waiting")
                    : $t("recoveryAudio.retry")
                }}
              </WlButton>
              <WlButton
                size="sm"
                variant="danger-quiet"
                :disabled="busy"
                :title="$t('recoveryAudio.delete')"
                :aria-label="$t('recoveryAudio.delete')"
                @click="remove(entry.id)"
              >
                <template #icon><AppIcon name="trash" :size="16" /></template>
              </WlButton>
            </div>
          </div>
          <div
            v-if="result?.id === entry.id"
            class="recovery-result"
            aria-live="polite"
          >
            <strong>{{ $t("recoveryAudio.result") }}</strong>
            <p>{{ result.text }}</p>
            <WlButton
              size="sm"
              variant="ghost"
              :disabled="busy"
              @click="
                run(
                  () => workspace.copy(result?.text ?? ''),
                  $t('ui.ec655e25c5'),
                )
              "
            >
              <template #icon><AppIcon name="copy" :size="16" /></template>
              {{ $t("ui.1ecddf40bf") }}
            </WlButton>
          </div>
        </article>
      </div>
    </details>
    <p v-if="failed || error" class="error-text" role="alert">
      {{ failed ? $t("recoveryAudio.error") : error }}
    </p>
  </section>
</template>
<style scoped>
.recovery-audio {
  margin-bottom: var(--fono-space-3);
  background: var(--fono-surface);
  border: 1px solid var(--fono-border);
  border-radius: var(--fono-radius);
  padding: var(--fono-space-3) var(--fono-space-4);
}
summary {
  cursor: pointer;
  font-weight: 600;
}
summary span {
  color: var(--fono-warning);
  margin-inline-start: var(--fono-space-1);
  font-variant-numeric: tabular-nums;
}
details > p,
small {
  display: block;
  color: var(--fono-muted);
  font-size: var(--fono-type-sm);
  margin-top: var(--fono-space-1);
  line-height: 1.5;
}
.recovery-list {
  margin-top: var(--fono-space-3);
  max-height: 50dvh;
  overflow: auto;
}
article {
  border-top: 1px solid var(--fono-border-soft);
  padding-block: var(--fono-space-3);
}
.recovery-row,
.actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--fono-space-2);
}
.recovery-row {
  justify-content: space-between;
}
.recovery-result {
  margin-top: var(--fono-space-2);
  border-radius: var(--fono-radius-sm);
  padding: var(--fono-space-3);
  background: var(--fono-surface-raised);
}
.recovery-result p {
  margin-block: var(--fono-space-2);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.6;
  user-select: text;
}
</style>
