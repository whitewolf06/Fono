<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted } from "vue";
import AppIcon from "../../../shared/presentation/AppIcon.vue";
import FonoWordmark from "../../../shared/FonoWordmark.vue";
import { message as $t } from "../../../shared/domain/messages";
import { triggerLabel } from "../../../shared/domain/triggers";
import { engineNames } from "../../../shared/domain/speechModels";
import { useTray } from "../application/useTray";
import type { TrayPort } from "../domain/panel";

const props = defineProps<{ port: TrayPort }>();
const version = __FONO_FRONTEND_BUILD__.version;
const icon = import.meta.env.BASE_URL + "fono-icon.png";
const { state, enabled, act, start, stop, failure, copied } = useTray(
  props.port,
);
const pause = computed(() => (state.value?.paused ? "resume" : "pause"));
const lira = computed(() => (state.value?.lira ? "lira_off" : "lira_on"));
const keys = computed(() =>
  state.value ? triggerLabel(state.value).split("+") : [],
);
const info = computed(() => {
  const s = state.value;
  if (!s) return "";
  const source = $t(`tray.${s.source}`);
  if (!s.model) return source;
  const { engine, variant } = s.model;
  const label =
    engine === "whisper"
      ? variant.replace(/^./, (c) => c.toUpperCase())
      : variant;
  return engineNames[engine] + " " + label + " · " + source;
});
onMounted(async () => {
  await start();
  await nextTick();
  await props.port.ready();
});
onUnmounted(stop);
</script>

<template>
  <main class="tray-panel" aria-label="Fono">
    <header>
      <img :src="icon" alt="" width="32" height="32" />
      <FonoWordmark />
      <small>{{ version }}</small>
      <button
        :title="$t('tray.settings')"
        :aria-label="$t('tray.settings')"
        :disabled="!enabled('settings')"
        @click="act('settings')"
      >
        <AppIcon name="settings" />
      </button>
      <button
        :title="$t('tray.close')"
        :aria-label="$t('tray.close')"
        @click="act('close')"
      >
        <AppIcon name="x" />
      </button>
    </header>
    <section class="status-card">
      <div class="summary">
        <div class="details" role="status">
          <h3 :data-status="state?.status">
            <span>{{
              state ? $t(`tray.${state.status}`) : $t("tray.unavailable")
            }}</span>
          </h3>
          <div :class="{ failure }" :title="failure ? $t(failure) : info">
            {{ failure ? $t(failure) : info }}
          </div>
        </div>
        <button class="pause" :disabled="!enabled(pause)" @click="act(pause)">
          <AppIcon :name="state?.paused ? 'play' : 'pause'" :size="15" />{{
            $t(`tray.${pause}`)
          }}
        </button>
      </div>
      <div v-if="state" class="shortcut">
        <span>{{
          state.hotkeyMode === "toggle"
            ? $t("tray.toggle")
            : keys.length > 2
              ? $t("tray.holdShort")
              : $t("tray.hold")
        }}</span>
        <div class="keys">
          <template v-for="(key, index) in keys" :key="index">
            <span v-if="index">+</span><kbd>{{ key.trim() }}</kbd>
          </template>
        </div>
      </div>
    </section>
    <div class="quick">
      <button
        :disabled="!enabled('copy_last')"
        :title="state?.hasLast ? $t('tray.copyTitle') : $t('tray.noText')"
        aria-live="polite"
        @click="act('copy_last')"
      >
        <AppIcon :name="copied ? 'check' : 'copy'" />{{
          copied ? $t("tray.copied") : $t("tray.copy")
        }}
      </button>
      <button :disabled="!enabled('history')" @click="act('history')">
        <AppIcon name="history" />{{ $t("tray.history") }}
      </button>
    </div>
    <div class="tray-actions">
      <button :disabled="!enabled('open')" @click="act('open')">
        <AppIcon name="home" />{{ $t("tray.open")
        }}<AppIcon class="end" name="external-link" :size="15" />
      </button>
      <button :disabled="!enabled('files')" @click="act('files')">
        <AppIcon name="audio-file" />{{ $t("tray.files")
        }}<AppIcon class="end" name="chevron-right" :size="16" />
      </button>
      <button
        v-if="state?.lira != null"
        role="switch"
        :aria-checked="state.lira"
        :disabled="!enabled(lira)"
        @click="act(lira)"
      >
        <AppIcon name="microphone" />{{ $t("tray.lira")
        }}<span class="end switch" />
      </button>
      <button
        :disabled="!enabled('restart_overlay')"
        @click="act('restart_overlay')"
      >
        <AppIcon name="activity" />{{ $t("tray.restart") }}
      </button>
    </div>
    <footer>
      <button :disabled="!enabled('quit')" @click="act('quit')">
        <AppIcon name="logout" />{{ $t("tray.quit") }}
      </button>
    </footer>
  </main>
</template>
<style scoped src="./panel.css"></style>
