import { ref, shallowRef } from "vue";
import {
  canAct,
  type TrayAction,
  type TrayPort,
  type TraySnapshot,
} from "../domain/panel";

export function useTray(port: TrayPort) {
  const state = shallowRef<TraySnapshot>();
  const pending = ref<TrayAction>();
  const copied = ref(false);
  const failure = ref<"tray.failed" | "tray.copyError">();
  let disposed = false;
  let dispose: (() => void) | undefined;

  function enabled(action: TrayAction) {
    return (
      action === "close" || (!pending.value && canAct(state.value, action))
    );
  }

  async function act(action: TrayAction) {
    if (disposed || !enabled(action)) return;
    pending.value = action;
    failure.value = undefined;
    copied.value = false;
    try {
      await port.act(action);
      copied.value = action === "copy_last";
    } catch {
      failure.value = action === "copy_last" ? "tray.copyError" : "tray.failed";
    } finally {
      pending.value = undefined;
    }
  }

  async function start() {
    try {
      dispose = await port.watch(
        (value) => {
          state.value = value;
          copied.value = false;
        },
        () => {
          state.value = undefined;
        },
        () => void act("close"),
      );
      if (disposed) dispose();
    } catch {
      failure.value = "tray.failed";
    }
  }

  function stop() {
    disposed = true;
    dispose?.();
  }
  return { state, copied, failure, enabled, act, start, stop };
}
