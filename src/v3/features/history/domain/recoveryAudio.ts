export interface RecoveryAudioEntry {
  id: string;
  startedMs: number;
  durationMs: number;
  reason: string;
}

export interface RecoveryAudioPort {
  list(): Promise<RecoveryAudioEntry[]>;
  recognize(id: string): Promise<string>;
  remove(id: string): Promise<void>;
  onChange(listener: () => void): Promise<() => void>;
}
