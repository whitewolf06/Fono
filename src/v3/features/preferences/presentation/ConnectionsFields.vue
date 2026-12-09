<script setup lang="ts">
import { message as $t } from "../../../shared/domain/messages";
import type { Preferences } from "../../../shared/domain/contracts";
import ProcessingConnectionFields from "./ProcessingConnectionFields.vue";
import ProfileManager from "./ProfileManager.vue";
import RecognitionSourceFields from "./RecognitionSourceFields.vue";
import TrainerAiFields from "./TrainerAiFields.vue";

const draft = defineModel<Preferences>({ required: true });
</script>

<template>
  <div class="connections-fields form-stack">
    <ProfileManager id="connection-tools" />
    <section class="form-stack">
      <h3>{{ $t("ui.84ed05650c") }}</h3>
      <ProcessingConnectionFields v-model="draft" />
    </section>
    <TrainerAiFields id="trainer-ai-tools" v-model="draft" />
    <RecognitionSourceFields v-model="draft" />
  </div>
</template>

<style scoped>
.connections-fields > * + * {
  border-top: 1px solid var(--fono-border);
  padding-block-start: var(--fono-space-5);
}
</style>
