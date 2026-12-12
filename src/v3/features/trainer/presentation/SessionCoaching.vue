<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { WlButton, WlCard } from "@whitelife-core/ui-kit";
import { message as $t } from "../../../shared/domain/messages";
import type { Dictation, Preferences } from "../../../shared/domain/contracts";
import { useWorkspace } from "../../../shared/application/workspace";
import { useInteraction } from "../../../shared/application/interaction";
import CoachingEdit from "./CoachingEdit.vue";
const props = defineProps<{ entry: Dictation }>();
const workspace = useWorkspace();
const interaction = useInteraction();
const busy = ref(false);
const rejected = ref(false);
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});
const destination = computed(() => {
  const p = workspace.state.preferences;
  const profile = workspace.state.profiles.find(
    (item) => item.id === p.trainerProfile,
  );
  const model = p.trainerModel || profile?.model;
  if (
    !p.trainerEnabled ||
    !p.analyticsConsent ||
    !p.trainerAiEnabled ||
    !profile ||
    !model ||
    (profile.location === "cloud" && !p.cloudConsent)
  )
    return null;
  return {
    name: profile.name,
    id: profile.id,
    url: profile.url,
    model,
    cloud: profile.location === "cloud",
    scope: p.trainerScope,
  };
});
function scopeLabel(scope: Preferences["trainerScope"]) {
  if (scope === "original_text") return $t("trainer.scopeOriginal");
  return scope === "findings" ? $t("ui.a99905f9c8") : $t("ui.6935b172a3");
}
async function retry() {
  const to = destination.value;
  if (busy.value || !to) return;
  busy.value = true;
  rejected.value = false;
  try {
    if (
      to.cloud &&
      !(await interaction.confirm({
        title: $t("coach.confirm"),
        text: $t("coach.confirmText", {
          profile: to.name,
          model: to.model,
          scope: scopeLabel(to.scope),
        }),
        accept: $t("coach.retry"),
      }))
    )
      return;
    if (
      disposed ||
      props.entry.coachingStatus !== "failed" ||
      JSON.stringify(to) !== JSON.stringify(destination.value)
    )
      return;
    await workspace.trainer.retryCoaching(props.entry.id);
  } catch {
    rejected.value = true;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <WlCard
    class="session-coaching"
    role="region"
    :aria-label="$t('coach.heading')"
  >
    <div class="section-header">
      <h3>{{ $t("coach.heading") }}</h3>
      <small v-if="entry.coaching?.scope" class="muted">{{
        scopeLabel(entry.coaching.scope)
      }}</small>
    </div>
    <p v-if="entry.coachingStatus === 'pending'" role="status" class="muted">
      {{ $t("coach.processing") }}
    </p>
    <template v-else-if="entry.coachingStatus === 'failed'">
      <p class="muted" role="status">
        {{ rejected ? $t("coach.rejected") : $t("coach.interrupted") }}
      </p>
      <div v-if="destination" class="actions">
        <WlButton
          size="sm"
          variant="soft"
          :loading="busy"
          :disabled="busy"
          @click="retry"
          >{{ $t("coach.retry") }}</WlButton
        >
        <small class="muted"
          >{{ destination.name }} · {{ destination.model }} ·
          {{ scopeLabel(destination.scope) }}</small
        >
      </div>
      <RouterLink
        v-else
        class="text-link"
        to="/settings/connections?field=trainerModel"
        >{{ $t("ui.de885e7fab") }}</RouterLink
      >
    </template>
    <template v-else-if="entry.coaching">
      <p>{{ entry.coaching.summary }}</p>
      <section
        v-for="(tip, index) in entry.coaching.recommendations"
        :key="index"
      >
        <h4>{{ tip.title }}</h4>
        <p>{{ tip.observation }}</p>
        <CoachingEdit v-if="tip.edit" :edit="tip.edit" />
        <p>
          <strong>{{ $t("ui.64dd4b27bb") }}</strong> · {{ tip.exercise }}
        </p>
      </section>
    </template>
  </WlCard>
</template>
<style scoped>
.session-coaching {
  min-width: 0;
  background: var(--fono-surface);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.session-coaching :deep(.wl-card__content),
section {
  display: grid;
  gap: var(--fono-space-3);
}
.session-coaching :deep(.wl-card__content) {
  padding: var(--fono-space-4);
}
.section-header,
.actions {
  flex-wrap: wrap;
  gap: var(--fono-space-2);
  margin: 0;
}
section {
  border-top: 1px solid var(--fono-border);
  padding-top: var(--fono-space-3);
}
h3,
h4 {
  margin: 0;
  font-size: var(--fono-type-lg);
}
small {
  font-size: var(--fono-type-sm);
}
</style>
