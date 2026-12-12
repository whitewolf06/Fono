<script setup lang="ts">
import { computed } from "vue";
import { WlButton, WlCard } from "@whitelife-core/ui-kit";
import { message as $t } from "../../../shared/domain/messages";
import type { TrainerReport } from "../domain/report";
import { formatMetric } from "../application/overview";
import { vocabularyExample } from "../application/transcriptHighlights";
import type { Dictation } from "../../../shared/domain/contracts";
const props = defineProps<{ report: TrainerReport; entries: Dictation[] }>();
const emit = defineEmits<{ select: [id: string] }>();
const data = computed(() => props.report.vocabulary);
const terms = computed(() => {
  if (!data.value || props.report.stale) return [];
  const originals = new Map(
    props.entries
      .filter((entry) => entry.analyticsIncluded !== false)
      .map((entry) => [entry.id, entry.original]),
  );
  return data.value.terms.map((term) => ({
    ...term,
    example: vocabularyExample(originals.get(term.sessionId) ?? "", term.label),
  }));
});
</script>
<template>
  <p v-if="report.stale || !data" class="notice">{{ $t("ui.e9fa4868eb") }}</p>
  <WlCard v-else class="vocabulary">
    <header>
      <h3>{{ $t("coach.diversity") }}</h3>
      <div class="stats">
        <div>
          <small>{{ $t("coach.now") }}</small>
          <strong>{{
            data.uniquePer50 == null
              ? $t("coach.few")
              : formatMetric(data.uniquePer50)
          }}</strong>
          <small>{{
            $t("coach.size", {
              sessions: report.snapshot.includedSessions,
              words: report.snapshot.totalWords,
            })
          }}</small>
        </div>
        <div>
          <small>{{
            $t("coach.before", { days: report.snapshot.days })
          }}</small>
          <strong>{{
            data.previousUniquePer50 == null
              ? $t("coach.few")
              : formatMetric(data.previousUniquePer50)
          }}</strong>
          <small>{{
            $t("coach.size", {
              sessions: data.previousSessions,
              words: data.previousWords,
            })
          }}</small>
        </div>
      </div>
      <p class="muted">{{ $t("coach.window") }}</p>
    </header>
    <div>
      <h3>{{ $t("coach.frequent") }}</h3>
      <p class="muted">
        {{ data.terms.length ? $t("coach.frequentHint") : $t("coach.empty") }}
      </p>
    </div>
    <ul v-if="data.terms.length">
      <li v-for="term in terms" :key="term.label">
        <div>
          <strong>{{ term.label }}</strong>
          <p v-if="term.example" class="example">
            {{ term.example.before }}<mark>{{ term.example.match }}</mark
            >{{ term.example.after }}
          </p>
          <small>{{
            $t("coach.frequency", {
              count: term.count,
              sessions: term.sessions,
            })
          }}</small>
        </div>
        <div>
          <span>{{
            $t("coach.rate", { value: formatMetric(term.perThousand) })
          }}</span>
          <small v-if="term.previousPerThousand != null">{{
            $t("coach.previousRate", {
              value: formatMetric(term.previousPerThousand),
            })
          }}</small>
        </div>
        <WlButton
          size="sm"
          variant="soft"
          :aria-label="$t('coach.exampleFor', { label: term.label })"
          @click="emit('select', term.sessionId)"
          >{{ $t("coach.example") }}</WlButton
        >
      </li>
    </ul>
  </WlCard>
</template>
<style scoped>
.vocabulary {
  background: var(--fono-surface);
  overflow-wrap: anywhere;
}
.vocabulary :deep(.wl-card__content),
header,
.stats {
  display: grid;
  gap: var(--fono-space-3);
}
.vocabulary :deep(.wl-card__content) {
  padding: var(--fono-space-4);
  gap: var(--fono-space-5);
}
.stats {
  grid-template-columns: repeat(
    auto-fit,
    minmax(min(var(--fono-trainer-day-select-width), 100%), 1fr)
  );
}
.stats > div {
  background: var(--fono-surface-raised);
  padding: var(--fono-space-3);
  border-radius: var(--fono-radius-sm);
}
h3,
.stats strong {
  font-size: var(--fono-type-lg);
  margin: 0;
}
.stats strong {
  display: block;
  margin: var(--fono-space-1) 0;
}
small,
.muted {
  display: block;
  color: var(--fono-muted);
  line-height: 1.6;
  font-size: var(--fono-type-sm);
}
ul {
  padding: 0;
  margin: 0;
  list-style: none;
}
li {
  display: flex;
  gap: var(--fono-space-3);
  align-items: center;
  flex-wrap: wrap;
  border-top: 1px solid var(--fono-border);
  padding: var(--fono-space-3) 0;
}
li > div {
  flex: 1 1 var(--fono-trainer-day-select-width);
  min-width: 0;
}
li > div:first-child {
  flex-grow: 3;
}
.example {
  font-size: var(--fono-type-md);
  line-height: 1.6;
  margin: var(--fono-space-1) 0;
}
.example mark {
  background: transparent;
  color: var(--fono-accent);
  font-weight: 600;
}
</style>
