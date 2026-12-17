import { call, subscribe } from "../../../shared/infrastructure/native/ipc";
import type { RecoveryAudioPort } from "../domain/recoveryAudio";

export function createNativeRecoveryAudio(): RecoveryAudioPort {
  return {
    list: () => call("list_recovery_audio"),
    recognize: (id) => call("recognize_recovery_audio", { id }),
    remove: (id) => call("delete_recovery_audio", { id }),
    onChange: (listener) => subscribe("recovery-audio-changed", listener),
  };
}
