import type {
  RecoveryAudioPort,
  RecoveryAudioEntry,
} from "../domain/recoveryAudio";
import { message } from "../../../shared/domain/messages";

export function createMockRecoveryAudio() {
  let entries: RecoveryAudioEntry[] = [
    {
      id: "preview-gap",
      startedMs: Date.now() - 3600000,
      durationMs: 15400,
      reason: "gap",
    },
    {
      id: "preview-server",
      startedMs: Date.now() - 5400000,
      durationMs: 38200,
      reason: "server",
    },
  ];
  const listeners = new Set<() => void>();
  function update(value: RecoveryAudioEntry[]) {
    entries = value;
    for (const listener of listeners) listener();
  }
  const port: RecoveryAudioPort = {
    list: async () => [...entries],
    recognize: async (id) => {
      if (!entries.some((entry) => entry.id === id))
        throw new Error(message("recoveryAudio.error"));
      return message("recoveryAudio.demo");
    },
    remove: async (id) => update(entries.filter((entry) => entry.id !== id)),
    onChange: async (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { port, clear: () => update([]) };
}
