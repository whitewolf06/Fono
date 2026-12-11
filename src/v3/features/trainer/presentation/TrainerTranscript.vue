<script setup lang="ts">
import { computed, onBeforeUnmount, watch } from "vue";
import {
  WlButton,
  WlCard,
  WlSegmented,
  WlSelect,
} from "@whitelife-core/ui-kit";
import { message as $t } from "../../../shared/domain/messages";
import type { Dictation } from "../../../shared/domain/contracts";
import { useWorkspace } from "../../../shared/application/workspace";
import { useInteraction } from "../../../shared/application/interaction";
import { useFeedback } from "../../../shared/application/feedback";
import AppIcon from "../../../shared/presentation/AppIcon.vue";
import { transcriptWords } from "../domain/analysis";
import { createTranscriptComparison } from "../application/transcriptComparison";

const props = defineProps<{ entry: Dictation }>();
const workspace = useWorkspace();
const interaction = useInteraction();
const { busy, run, error } = useFeedback();
const comparison = createTranscriptComparison(workspace.historyRewrite);
const { state, profile } = comparison;
const versions = computed(() =>
  (["original", "concise", "natural"] as const).map((value) => ({
    value,
    label: $t(`comparison.${value}`),
  })),
);
const profiles = computed(() =>
  state.profiles.map((p) => ({
    value: p.id,
    label: `${p.name} · ${p.model || $t("historyRewrite.noModel")}`,
  })),
);
const original = computed(() => props.entry.original || "");
const shown = computed(() =>
  state.result && state.view !== "original"
    ? state.result[state.view]
    : original.value,
);
const counts = computed(
  () =>
    `${transcriptWords(original.value).length} → ${transcriptWords(shown.value).length}`,
);

watch(
  [
    () => props.entry.id,
    original,
    () => props.entry.analyticsIncluded,
    () => props.entry.analysisReady,
    () => {
      const p = workspace.state.preferences;
      return JSON.stringify([
        p.historyEnabled,
        p.trainerEnabled,
        p.analyticsConsent,
        p.retentionDays,
        p.profile,
        p.processingModel,
        workspace.state.profiles.map(
          ({ id, name, url, location, provider, model, hasApiKey }) => [
            id,
            name,
            url,
            location,
            provider,
            model,
            hasApiKey,
          ],
        ),
      ]);
    },
  ],
  () => {
    error.value = "";
    void comparison.open(props.entry.id);
  },
  { immediate: true },
);
onBeforeUnmount(comparison.reset);

function generate() {
  return comparison.generate((p) =>
    interaction.confirm({
      title: $t("historyRewrite.cloudTitle"),
      text: $t("comparison.cloud", { profile: p.name, model: p.model }),
      accept: $t("historyRewrite.send"),
      cancel: $t("historyRewrite.cancel"),
    }),
  );
}
</script>

<template>
  <WlCard class="trainer-detail-card trainer-original">
    <template #title>
      <div class="trainer-original-heading">
        <WlSegmented
          v-if="state.result"
          :model-value="state.view"
          :options="versions"
          :pt="{ root: { 'aria-label': $t('comparison.label') } }"
          @update:model-value="comparison.selectView"
        />
        <h3 v-else>{{ $t("ui.421252fcb5") }}</h3>
        <WlButton
          size="sm"
          variant="soft"
          :aria-label="$t('ui.1ecddf40bf')"
          :title="$t('ui.1ecddf40bf')"
          :disabled="busy || !shown"
          @click="
            run(
              () => workspace.copy(shown),
              state.view === 'original'
                ? $t('ui.26618376ef')
                : $t('comparison.copied'),
            )
          "
        >
          <template #icon><AppIcon name="copy" :size="14" /></template>
          <span class="copy-label">{{ $t("ui.1ecddf40bf") }}</span>
        </WlButton>
      </div>
    </template>
    <div class="comparison-content" :class="{ 'has-result': state.result }">
      <div class="comparison-actions">
        <div class="comparison-toolbar">
          <WlButton
            size="sm"
            variant="soft"
            :loading="state.generating"
            :disabled="
              !profile?.configured || state.generating || state.loading
            "
            @click="generate"
          >
            <template #icon><AppIcon name="sparkle" :size="15" /></template>
            <span aria-live="polite">{{
              state.generating
                ? $t("comparison.wait")
                : state.result
                  ? $t("comparison.again")
                  : $t("comparison.action")
            }}</span>
          </WlButton>
          <WlButton
            v-if="state.generating"
            size="sm"
            variant="soft"
            @click="comparison.cancel"
            >{{ $t("historyRewrite.cancel") }}</WlButton
          >
          <WlSelect
            v-else-if="profiles.length > 1"
            class="comparison-profile"
            size="sm"
            :aria-label="$t('historyRewrite.profile')"
            :title="profile && `${profile.name} · ${profile.model}`"
            :options="profiles"
            option-label="label"
            option-value="value"
            :model-value="state.profileId"
            @update:model-value="comparison.selectProfile"
          />
          <span v-else-if="profile" class="muted"
            >{{ profile.name }} · {{ profile.model }}</span
          >
          <WlButton
            v-else-if="state.error"
            size="sm"
            variant="soft"
            @click="comparison.open(entry.id)"
            >{{ $t("historyRewrite.refresh") }}</WlButton
          >
        </div>
        <p v-if="state.error" role="alert" class="error-text">
          {{ state.error }}
        </p>
        <p
          v-if="!state.loading && !profile?.configured && !state.error"
          class="muted"
        >
          {{
            profile
              ? $t("historyRewrite.incomplete")
              : $t("historyRewrite.noProfile")
          }}
          <RouterLink to="/settings/connections" class="text-link">{{
            $t("settings.connectionsTitle")
          }}</RouterLink>
        </p>
        <p v-else-if="profile?.configured" class="muted">
          {{
            workspace.native ? $t("comparison.scope") : $t("comparison.demo")
          }}
        </p>
      </div>
      <slot v-if="state.view === 'original' || !state.result" />
      <template v-else>
        <div
          class="trainer-original-text"
          tabindex="0"
          role="group"
          :aria-label="$t(`comparison.${state.view}`)"
          aria-live="polite"
        >
          {{ shown }}
        </div>
        <section class="comparison-edits">
          <header>
            <h3>{{ $t("comparison.edits") }}</h3>
            <span class="muted" :title="$t('comparison.words')"
              >{{ $t("ui.bc9f773ccc") }} · {{ counts }}</span
            >
          </header>
          <dl>
            <div v-for="(edit, index) in state.result.edits" :key="index">
              <dt>«{{ edit.quote }}»</dt>
              <dd>{{ edit.reason }}</dd>
            </div>
          </dl>
        </section>
      </template>
      <p v-if="error" role="alert" class="error-text">{{ error }}</p>
    </div>
  </WlCard>
</template>

<style scoped>
.trainer-detail-card {
  min-width: 0;
  container-type: inline-size;
  background: var(--fono-canvas);
}
.trainer-detail-card :deep(.wl-card__caption) {
  padding: var(--fono-space-4);
  background: var(--fono-canvas);
  border-radius: var(--fono-radius) var(--fono-radius) 0 0;
  position: sticky;
  top: 0;
  z-index: 1;
}
.trainer-detail-card :deep(.wl-card__content) {
  padding: 0 var(--fono-space-4) var(--fono-space-4);
}
.trainer-original-heading,
.comparison-toolbar,
.comparison-edits header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--fono-space-3);
}
.trainer-original-heading,
.comparison-edits header {
  justify-content: space-between;
}
.trainer-original-heading :deep(.wl-segmented__item[aria-pressed="true"]) {
  background: var(--wl-action-primary-bg);
  color: var(--wl-action-primary-text);
}
@container (width < 480px) {
  .trainer-original-heading:has(.wl-segmented) .copy-label {
    display: none;
  }
  .trainer-original-heading:has(.wl-segmented) :deep(.wl-btn__label) {
    display: none;
  }
}
h3 {
  font-size: var(--fono-type-lg);
  margin: 0;
}
.comparison-content {
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow-wrap: anywhere;
}
.comparison-content :deep(.trainer-original-text) {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--fono-text);
  font-size: var(--fono-type-md);
  line-height: 1.8;
}
.comparison-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--fono-space-2);
  font-size: var(--fono-type-sm);
  margin-bottom: var(--fono-space-4);
}
.comparison-actions p {
  margin: 0;
}
.has-result .comparison-actions,
.comparison-edits {
  margin: var(--fono-space-4) 0 0;
  padding-top: var(--fono-space-3);
  border-top: 1px solid var(--fono-border-soft);
}
.has-result .comparison-actions {
  order: 1;
}
.comparison-toolbar :deep(.comparison-profile) {
  flex: 1 1 24em;
  min-width: 0;
  max-width: 100%;
}
.comparison-edits header span {
  font-size: var(--fono-type-sm);
  font-variant-numeric: tabular-nums;
}
.comparison-edits dl {
  display: grid;
  gap: var(--fono-space-3);
  margin: var(--fono-space-3) 0 0;
}
.comparison-edits dt {
  color: var(--fono-accent);
  font-weight: 600;
}
.comparison-edits dd {
  color: var(--fono-secondary);
  margin: var(--fono-space-1) 0 0;
  line-height: 1.5;
}
</style>
