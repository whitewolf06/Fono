import type { SpeechModelId } from "../../../shared/domain/speechModels";
import type { DictationTrigger } from "../../../shared/domain/triggers";

export interface TraySnapshot {
  status:
    | "ready"
    | "paused"
    | "wake_listening"
    | "recording"
    | "transcribing"
    | "processing"
    | "injecting"
    | "awaiting_action"
    | "loading"
    | "unloaded"
    | "error";
  paused: boolean;
  busy: boolean;
  lira: boolean | null;
  hasLast: boolean;
  source: "local" | "fono_server";
  model: SpeechModelId | null;
  hotkey: string;
  hotkeyMode: "hold" | "toggle";
  dictationTrigger: DictationTrigger;
}

export type TrayAction =
  | "open"
  | "settings"
  | "history"
  | "files"
  | "restart_overlay"
  | "pause"
  | "resume"
  | "lira_on"
  | "lira_off"
  | "copy_last"
  | "close"
  | "quit";

export interface TrayPort {
  watch(
    update: (value: TraySnapshot) => void,
    failed: () => void,
    escape: () => void,
  ): Promise<() => void>;
  ready(): Promise<void>;
  act(action: TrayAction): Promise<void>;
}

export function canAct(
  state: TraySnapshot | undefined,
  action: TrayAction,
): boolean {
  switch (action) {
    case "pause":
      return !!state && !state.paused && !state.busy;
    case "resume":
      return !!state && state.paused && !state.busy;
    case "lira_on":
      return state?.lira === false && !state.paused && !state.busy;
    case "lira_off":
      return state?.lira === true && !state.busy;
    case "copy_last":
      return !!state?.hasLast;
    case "quit":
      return !!state && !state.busy;
    default:
      return true;
  }
}
