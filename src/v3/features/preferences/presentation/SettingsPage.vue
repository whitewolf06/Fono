<script setup lang="ts">
import { message as $t } from "../../../shared/domain/messages";

import { computed, ref, watch, nextTick } from "vue";
import {
  useRoute,
  useRouter,
  onBeforeRouteLeave,
  onBeforeRouteUpdate,
} from "vue-router";
import { WlInput, WlButton } from "@whitelife-core/ui-kit";
import type { Section } from "../../../shared/domain/contracts";
import { sectionKeys } from "../domain/preferences";
import {
  sections,
  searchIndex,
  relocatedSettings,
  settingFocusFallbacks,
} from "../application/catalog";
import { useDraft } from "../application/useDraft";
import { useFeedback } from "../../../shared/application/feedback";
import { focusField } from "../../../shared/infrastructure/focus";
import PageHeading from "../../../shared/presentation/PageHeading.vue";
import AppIcon from "../../../shared/presentation/AppIcon.vue";
import SelectField from "../../../shared/presentation/SelectField.vue";
import PreferenceToggle from "./PreferenceToggle.vue";
import AudioFields from "./AudioFields.vue";
import PretranscriptionField from "./PretranscriptionField.vue";
import ModelManager from "./ModelManager.vue";
import ActivationFields from "./ActivationFields.vue";
import ProcessingFields from "./ProcessingFields.vue";
import ConnectionsFields from "./ConnectionsFields.vue";
import OverlayFields from "./OverlayFields.vue";
import PrivacyFields from "./PrivacyFields.vue";
import DiagnosticsPanel from "./DiagnosticsPanel.vue";
import DictionaryFields from "./DictionaryFields.vue";
import SnippetFields from "../../snippets/presentation/SnippetFields.vue";
import ApplicationProfiles from "./ApplicationProfiles.vue";
import CudaPackagePanel from "../../cuda-packages/presentation/CudaPackagePanel.vue";
import { useWorkspace } from "../../../shared/application/workspace";
import SettingsDisclosure from "../../../shared/presentation/SettingsDisclosure.vue";
const workspace = useWorkspace();
const route = useRoute();
const router = useRouter();
const query = ref("");
const section = computed(() => (route.params.section as Section) || "general");
const current = computed(() => sections.find((s) => s.id === section.value)!);
const { draft, dirty, reset, save, canLeave } = useDraft(
  () => sectionKeys[section.value],
);
const { run, busy, error } = useFeedback();
const whisperSelected = computed(
  () =>
    draft.recognitionSource.source !== "fono_server" &&
    (workspace.state.models.find((m) => m.id === draft.model)?.engine ||
      "whisper") === "whisper",
);
const version = __FONO_FRONTEND_BUILD__.version;
const results = computed(() =>
  searchIndex.filter(
    (item) =>
      (item.field !== "wake-live" ||
        workspace.wakeSamples.state.live.available) &&
      (item.field !== "wake-samples" ||
        (workspace.native &&
          workspace.wakeSamples.state.live.sampleToolsAvailable)) &&
      (item.label + " " + item.keywords)
        .toLocaleLowerCase("ru")
        .includes(query.value.trim().toLocaleLowerCase("ru")),
  ),
);
onBeforeRouteLeave(() => (busy.value ? false : canLeave()));
onBeforeRouteUpdate(async (to) => {
  if (busy.value) return false;
  if (to.params.section !== route.params.section && !(await canLeave()))
    return false;
});
watch(
  () => [route.params.section, route.query.field],
  async () => {
    query.value = "";
    await nextTick();
    if (typeof route.query.field === "string") {
      const field = route.query.field;
      const relocated = relocatedSettings[field];
      if (relocated && relocated !== section.value) {
        await router.replace({
          path: "/settings/" + relocated,
          query: { ...route.query, field },
        });
        return;
      }
      focusField(field, settingFocusFallbacks[field]);
    }
  },
  { immediate: true },
);
async function navigateResult(item: (typeof searchIndex)[number]) {
  await router.push({
    path: "/settings/" + item.section,
    query: { field: item.field },
  });
  if (
    query.value &&
    section.value === item.section &&
    route.query.field === item.field
  ) {
    query.value = "";
    await nextTick();
    focusField(item.field, settingFocusFallbacks[item.field]);
  }
}
</script>
<template>
  <div class="page settings-page">
    <PageHeading
      :title="$t('ui.985b5e0f2c')"
      :description="$t('ui.fdc56f94a6')"
    />
    <div class="settings-search">
      <AppIcon name="search" /><WlInput
        v-model="query"
        :aria-label="$t('ui.50e5300abb')"
        :placeholder="$t('ui.92d9d59819')"
      />
    </div>
    <div v-if="query.trim()" class="settings-results" aria-live="polite">
      <button
        v-for="result in results"
        :key="result.label"
        @click="navigateResult(result)"
      >
        <span>{{ result.label }}</span
        ><small>{{
          sections.find((s) => s.id === result.section)?.title
        }}</small
        ><AppIcon name="chevron-right" />
      </button>
      <p v-if="!results.length">{{ $t("ui.05b11c0956") }}</p>
    </div>
    <div v-else class="settings-layout">
      <nav class="settings-nav" :aria-label="$t('ui.ab71d4cec4')">
        <RouterLink
          v-for="item in sections"
          :key="item.id"
          :to="'/settings/' + item.id"
          :class="{ selected: item.id === section }"
          :aria-current="item.id === section ? 'page' : undefined"
          ><AppIcon :name="item.icon" /><span>{{
            item.title
          }}</span></RouterLink
        >
      </nav>
      <section class="settings-content">
        <header>
          <h2>{{ current.title }}</h2>
          <p>{{ current.description }}</p>
        </header>
        <div v-if="section === 'general'" class="form-stack">
          <SelectField
            id="uiLanguage"
            v-model="draft.uiLanguage"
            :label="$t('ui.9089a73112')"
            :options="[
              {
                value: 'auto',
                get label() {
                  return $t('ui.29e4a4bd7a');
                },
              },
              {
                value: 'ru',
                get label() {
                  return $t('ui.6da140fdd4');
                },
              },
              { value: 'en', label: 'English' },
            ]"
          />
          <PreferenceToggle
            id="autostart"
            name="autostart"
            :label="$t('ui.b312f5a759')"
            :description="$t('ui.b587cc4370')"
          />
          <SettingsDisclosure id="general-advanced">
            <SelectField
              id="insertion"
              v-model="draft.insertion"
              :label="$t('ui.5e399aa003')"
              :options="[
                {
                  value: 'clipboard',
                  get label() {
                    return $t('ui.4e9b12d77d');
                  },
                },
                {
                  value: 'sendinput',
                  get label() {
                    return $t('ui.f3cc63fc58');
                  },
                },
              ]"
            />
            <SettingsDisclosure
              id="application-rules"
              :title="
                $t('settings.applicationProfiles') +
                ' · ' +
                draft.applicationProfiles.length
              "
            >
              <ApplicationProfiles v-model="draft" />
            </SettingsDisclosure>
            <section id="about" class="about-fono">
              <h3>Fono {{ version }}</h3>
              <p>{{ $t("ui.69f4caaaac") }}</p>
              <small
                >{{ $t("ui.edc3ee4f1c")
                }}{{ workspace.native ? "" : $t("ui.e3348b9eff") }}</small
              ><RouterLink class="text-link" to="/onboarding">{{
                $t("ui.b6964d42aa")
              }}</RouterLink>
            </section>
            <RouterLink id="updates" class="text-link" to="/updates">{{
              $t("ui.455471db0c")
            }}</RouterLink>
          </SettingsDisclosure>
        </div>
        <AudioFields v-else-if="section === 'audio'" v-model="draft">
          <template #models="{ remote, server }">
            <SettingsDisclosure id="models" :title="$t('settings.models')">
              <ModelManager :remote="remote" :server="server" />
            </SettingsDisclosure>
          </template>
          <template #advanced>
            <SettingsDisclosure
              v-if="whisperSelected"
              id="cuda-tools"
              title="CUDA"
            >
              <CudaPackagePanel :unsaved="dirty" />
            </SettingsDisclosure>
            <PretranscriptionField
              v-if="draft.recognitionSource.source !== 'fono_server'"
            />
            <SettingsDisclosure
              id="dictionary-tools"
              :title="
                $t('settings.dictionary') +
                ' · ' +
                draft.dictionaryEntries.length
              "
            >
              <DictionaryFields v-model="draft" />
            </SettingsDisclosure>
            <SettingsDisclosure
              id="snippet-tools"
              :title="$t('settings.snippets') + ' · ' + draft.snippets.length"
            >
              <SnippetFields v-model="draft" />
            </SettingsDisclosure>
          </template>
        </AudioFields>
        <ActivationFields
          v-else-if="section === 'activation'"
          v-model="draft"
          advanced
        />
        <ProcessingFields
          v-else-if="section === 'processing'"
          v-model="draft"
          advanced
        />
        <ConnectionsFields
          v-else-if="section === 'connections'"
          v-model="draft"
        />
        <OverlayFields v-else-if="section === 'overlay'" v-model="draft" />
        <PrivacyFields v-else-if="section === 'privacy'" v-model="draft" />
        <DiagnosticsPanel v-else />
        <p v-if="error" class="error-text" role="alert">{{ error }}</p>
        <footer v-if="section !== 'diagnostics'" class="settings-save">
          <small>{{ dirty ? $t("ui.382dd64dc0") : $t("ui.10ab0c2bf1") }}</small
          ><WlButton
            :disabled="!dirty || busy || workspace.state.triggerCaptureActive"
            size="sm"
            @click="reset"
            >{{ $t("ui.8fbe9b75cb") }}</WlButton
          ><WlButton
            variant="primary"
            :disabled="!dirty || workspace.state.triggerCaptureActive"
            :loading="busy"
            size="sm"
            @click="run(save, $t('ui.babdb58139'))"
            >{{ $t("ui.b4d30cae52") }}</WlButton
          >
        </footer>
      </section>
    </div>
  </div>
</template>
