import type { WakePort, WakeSetupState, WakeCapabilities } from "./wake";
import type { DictationMetadata } from "./historyMetadata";
import type { DiagnosticReportPort } from "./diagnosticReport";
import type { UpdatesPort } from "./updates";
import type { GpuModelResidency, GpuMemoryStatus } from "./gpuMemory";
import type { ApplicationProfile } from "./applicationProfiles";
import type {
  PendingDictation,
  PendingDictationRequest,
  ProcessingPreset,
  ProcessingTrigger,
  ProcessingTranslation,
  ProcessingPrompts,
  ProcessingPromptCatalog,
  ProcessingPreviewInput,
  ProcessingPreviewResult,
} from "./processing";
import type { DictationOutcomeKind } from "./dictationOutcome";
export type Phase =
  | "idle"
  | "listening"
  | "silence"
  | "transcribing"
  | "processing"
  | "awaiting_action"
  | "done"
  | "cancelled"
  | "error";
export type Health = "ready" | "off" | "missing" | "loading" | "error";
export type DictationMode = "standard" | "live";
export interface LiveDictation {
  sessionId: string;
  revision: number;
  committedText: string;
  draftText: string;
  pendingText: string;
  insertionState: "active" | "paused_focus" | "failed" | "none";
  phase: "listening" | "draining" | "done" | "cancelled" | "error";
  lagMs: number;
  warning?: string;
}
export type Section =
  | "general"
  | "audio"
  | "activation"
  | "processing"
  | "connections"
  | "overlay"
  | "privacy"
  | "diagnostics";
export type QuickPanel =
  | "microphone"
  | "wake"
  | "recognition"
  | "processing"
  | "hotkey"
  | "command-hotkey";
export interface Preferences {
  recognitionSource: import("./recognitionSource").RecognitionSourceSettings;
  uiLanguage: import("./locale").UiLanguage;
  snippetsEnabled: boolean;
  snippets: import("../../features/snippets/domain/snippets").Snippet[];
  applicationProfiles: ApplicationProfile[];
  pretranscriptionEnabled: boolean;
  dictationMode: DictationMode;
  microphone: string;
  model: string;
  language: string;
  acceleration: string;
  whisperDecoding: "fast" | "accurate";
  whisperThreads: number | null;
  gpuModelResidency: GpuModelResidency;
  dictionaryEnabled: boolean;
  dictionaryLlmEnabled: boolean;
  dictionaryEntries: PersonalDictionaryEntry[];
  wakeEnabled: boolean;
  wakePhrase: string;
  wakeLanguage: "ru" | "en";
  silenceMs: number;
  hotkey: string;
  dictationTrigger: import("./triggers").DictationTrigger;
  selectionCaptureEnabled: boolean;
  selectionHotkey: string;
  selectionClipboardFallback: boolean;
  selectionAutoInsert: boolean;
  selectionHistoryEnabled: boolean;
  hotkeyMode: "hold" | "toggle";
  toggleAutoStopMs: number;
  recordingSoundsEnabled: boolean;
  recordingSoundsVolume: number;
  commandHotkey: string;
  wakeThreshold: number;
  speechThreshold: number;
  processingEnabled: boolean;
  processingMode: ProcessingPreset;
  processingTrigger: ProcessingTrigger;
  processingTranslation: ProcessingTranslation;
  processingTranslationEnabled: boolean;
  processingPrompts: ProcessingPrompts;
  profile: string;
  processingModel: string;
  instruction: string;
  autostart: boolean;
  insertion: string;
  overlayEnabled: boolean;
  overlayCompact: boolean;
  overlayQuickProcessing: boolean;
  overlayScale: number;
  overlayOpacity: number;
  overlayPosition: string;
  historyEnabled: boolean;
  audioRecoveryEnabled: boolean;
  applicationContextEnabled: boolean;
  historyRetentionDays: number;
  trainerEnabled: boolean;
  analyticsConsent: boolean;
  retentionDays: number;
  trainerAiEnabled: boolean;
  trainerAutomatic: boolean;
  trainerModel: string;
  trainerProfile: string;
  trainerScope: "metrics_only" | "findings" | "original_text";
  cloudConsent: boolean;
  serviceEnabled: boolean;
  verboseLogging: boolean;
}
export interface PersonalDictionaryEntry {
  written: string;
  spoken: string[];
}
export type ToggleKey = {
  [K in keyof Preferences]: Preferences[K] extends boolean ? K : never;
}[keyof Preferences];
export interface Dictation {
  applicationContext?: import("../../features/history/domain/applicationContext").ApplicationContext;
  analyticsIncluded?: boolean;
  metadata?: DictationMetadata;
  findings?: {
    title: string;
    count: number;
    example: string;
    advice: string;
  }[];
  analysisReady?: boolean;
  analysisStatus?: "disabled" | "pending" | "ready" | "failed" | "expired";
  coachingStatus?: Dictation["analysisStatus"];
  coaching?: import("../../features/trainer/domain/report").SessionCoaching;
  id: string;
  createdAt: string;
  text: string;
  original?: string;
  duration: number;
  title: string;
}
export interface LastSession {
  entry: Dictation | null;
  variant: "original" | "result";
  draft: string;
  edited: boolean;
  undo: string | null;
}
export interface ConnectionProfile {
  apiKey?: string;
  hasApiKey?: boolean;
  id: string;
  name: string;
  provider: string;
  location: string;
  url: string;
  model: string;
}
export interface SpeechModel {
  benchmark?: string;
  engine?: import("./speechModels").SpeechEngine;
  license?: string;
  licenseUrl?: string;
  languages?: string[];
  multilingual?: boolean;
  punctuation?: boolean;
  languageSelection?: boolean;
  decodingOptions?: boolean;
  accelerations?: string[];
  downloadPhase?: "downloading" | "verifying";
  downloadError?: string;
  custom?: boolean;
  id: string;
  name: string;
  size: string;
  description: string;
  status: "installed" | "available" | "downloading";
  progress: number;
}
export interface LaunchApp {
  id: string;
  name: string;
  phrase: string;
  path: string;
}
export interface ServiceJob {
  file?: boolean;
  progress?: number;
  preparing?: boolean;
  hasTimestamps?: boolean;
  id: string;
  name: string;
  state: "queued" | "running" | "done" | "error" | "cancelled";
  text?: string;
  error?: string;
  seconds: number;
}
export interface Diagnostic {
  id: string;
  title: string;
  health: Health;
  detail: string;
  section: Section;
}
export type Scenario =
  | "normal"
  | "no-speech"
  | "empty"
  | "no-microphone"
  | "no-model"
  | "download"
  | "ai-error"
  | "save-error"
  | "service-off"
  | "queue"
  | "long-content"
  | "loading"
  | "load-error"
  | "live-paused"
  | "live-backlog"
  | "live-insertion-error";
export interface WorkspaceState {
  pretranscription?: import("./pretranscription").PretranscriptionStatus;
  sttReadiness?: {
    state: "unloaded" | "loading" | "ready" | "failed";
    device?: string;
    message?: string;
  };
  gpuMemory?: GpuMemoryStatus;
  gpuMemoryError?: string;
  pendingDictation?: PendingDictation | null;
  recoveryDictation?: import("./recovery").RecoveryDictation | null;
  wakeSetup?: WakeSetupState;
  wakeCapabilities?: WakeCapabilities;
  live?: LiveDictation | null;
  commandProposal?: string;
  recordingSource?: string;
  accelerations?: { value: string; label: string }[];
  aiChecked?: boolean;
  devices?: { value: string; label: string }[];
  wakePhrases?: string[];
  wakeStatus?: string;
  serviceAddress?: string;
  serviceError?: string;
  countdown?: { remaining_ms: number; timeout_ms: number; speaking: boolean };
  preferences: Preferences;
  history: Dictation[];
  last: LastSession;
  models: SpeechModel[];
  applications: LaunchApp[];
  jobs: ServiceJob[];
  profiles: ConnectionProfile[];
  phase: Phase;
  triggerCaptureActive?: boolean;
  dictationOutcome?: DictationOutcomeKind;
  audioLevel: number;
  elapsed: number;
  error: string;
  pending: Partial<Record<ToggleKey, boolean>>;
  scenario: Scenario;
  microphoneAvailable: boolean;
  aiAvailable: boolean;
  logs: string[];
  onboardingStep: number;
  testSignal: number;
}
export interface SettingsPort {
  processingPromptCatalog(): Promise<ProcessingPromptCatalog>;
  previewProcessing(
    input: ProcessingPreviewInput,
  ): Promise<ProcessingPreviewResult>;
  startProcessingCapture(): Promise<void>;
  finishProcessingCapture(): Promise<string>;
  cancelProcessingCapture(): Promise<void>;
  save(patch: Partial<Preferences>): Promise<void>;
  toggle(key: ToggleKey, value: boolean): Promise<void>;
  downloadModel(id: string): Promise<void>;
  removeModel(id: string): void;
  testMicrophone(device?: string): Promise<void>;
  previewRecordingSounds(volume: number): Promise<void>;
  resetOverlay?(): Promise<void>;
  previewOverlay?(preferences: Preferences): Promise<void>;
  playSample(): Promise<void>;
  listModels?(profileId: string): Promise<string[]>;
  listLocalModels(preset: "ollama" | "lmstudio"): Promise<string[]>;
  testConnection(profileId?: string): Promise<string>;
  saveProfile(profile: ConnectionProfile): Promise<void>;
  removeProfile(id: string): void;
}
export interface DictationPort {
  resolveRecovery?(
    request: import("./recovery").RecoveryRequest,
  ): Promise<void>;
  resolvePending(request: PendingDictationRequest): Promise<void>;
  start(): void;
  finish(): Promise<void>;
  cancel(): void;
  resumeInsertion(): Promise<void>;
  chooseVariant(variant: LastSession["variant"]): void;
  edit(text: string): void;
  improve(): Promise<void>;
  undoImprove(): void;
}
export interface HistoryPort {
  clearApplicationContext(id?: string): Promise<void>;
  setIncluded(id: string, included: boolean): Promise<void>;
  remove(id: string): void;
  clear(): void;
}
export interface TrainerPort {
  retryCoaching(id: string): Promise<void>;
  onDayChange?(handler: () => void): () => void;
  getReport(
    days: import("../../features/trainer/domain/report").TrainerPeriod,
    refresh?: boolean,
    sessionLimit?: import("../../features/trainer/domain/report").TrainerSampleLimit,
  ): Promise<import("../../features/trainer/domain/report").TrainerReport>;
  analyzePeriod(
    input: import("../../features/trainer/domain/report").TrainerPeriodAnalysis,
  ): Promise<import("../../features/trainer/domain/report").TrainerReport>;
  cancelPeriod(): Promise<void>;
  recommend?(id: string): Promise<string>;
  clear(): void;
}
export interface CommandsPort {
  confirm?(): Promise<void>;
  dismiss?(): Promise<void>;
  saveApp(app: LaunchApp): void;
  removeApp(id: string): void;
  test(phrase: string): string;
}
export interface ServicePort {
  copyToken?(): Promise<void>;
  cancel(id: string): void;
  enqueue(): void;
  retry(id: string): void;
}
export interface Workspace {
  recognition?: import("./recognitionSource").RecognitionSourcePort;
  native?: boolean;
  wake?: WakePort;
  wakeSamples: import("../../features/wake-samples/domain/samples").WakeSamplesPort;
  refresh?(): Promise<void>;
  state: WorkspaceState;
  settings: SettingsPort;
  triggerCapture: import("./triggers").TriggerCapturePort;
  selection: import("../../features/selection/domain/selection").SelectionCapturePort;
  dictation: DictationPort;
  history: HistoryPort;
  recoveryAudio: import("../../features/history/domain/recoveryAudio").RecoveryAudioPort;
  historyRewrite: import("../../features/history/domain/rewrite").HistoryRewritePort;
  trainer: TrainerPort;
  commands: CommandsPort;
  service: ServicePort;
  files: import("../../features/files/domain/files").FilesPort;
  snippetTransfer: import("../../features/snippets/domain/snippets").SnippetTransferPort;
  report: DiagnosticReportPort;
  feedback: import("../../features/feedback/domain/channel").FeedbackChannelPort;
  updates: UpdatesPort;
  cudaPackages: import("./cudaPackages").CudaPackagesPort;
  openProjectSite(): Promise<void>;
  copy(text: string): Promise<void>;
  scenario(value: Scenario): void;
  diagnostics(): Diagnostic[];
  resumeOnboarding(step: number): void;
  dispose(): void;
}
