<script setup lang="ts">
import { message as $t } from "../../../shared/domain/messages";
import type { CoachingEdit } from "../domain/report";
defineProps<{ edit: CoachingEdit }>();
</script>
<template>
  <div class="coaching-edit">
    <div>
      <small class="muted">{{ $t("coach.original") }}</small
      >{{ edit.quote }}
    </div>
    <div>
      <small>{{ $t("coach.alternative") }}</small
      >{{ edit.alternative }}
    </div>
  </div>
</template>
<style scoped>
.coaching-edit {
  display: grid;
  grid-template-columns: repeat(
    auto-fit,
    minmax(min(100%, var(--fono-trainer-day-select-width)), 1fr)
  );
  gap: var(--fono-space-2);
  overflow-wrap: anywhere;
}
.coaching-edit > div {
  border-radius: var(--fono-radius-sm);
  padding: var(--fono-space-3);
  background: var(--fono-surface-raised);
}
small {
  display: block;
  font-size: var(--fono-type-sm);
  margin-bottom: var(--fono-space-1);
}
.coaching-edit > div + div small {
  color: var(--fono-success);
}
</style>
