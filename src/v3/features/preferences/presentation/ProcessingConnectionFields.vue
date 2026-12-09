<script setup lang="ts">
import { computed } from "vue";
import { message as $t } from "../../../shared/domain/messages";
import type { Preferences } from "../../../shared/domain/contracts";
import { useWorkspace } from "../../../shared/application/workspace";
import SelectField from "../../../shared/presentation/SelectField.vue";
import LlmModelField from "./LlmModelField.vue";

const draft = defineModel<Preferences>({ required: true });
const workspace = useWorkspace();
const profiles = computed(() =>
  workspace.state.profiles.map((profile) => ({
    value: profile.id,
    label: profile.name,
  })),
);
</script>

<template>
  <SelectField
    id="profile"
    v-model="draft.profile"
    :label="$t('ui.c5dc7ac1f2')"
    :options="profiles"
  />
  <LlmModelField
    id="processingModel"
    v-model="draft.processingModel"
    :label="$t('ui.c967a64fc4')"
    :profile="draft.profile"
  />
</template>
