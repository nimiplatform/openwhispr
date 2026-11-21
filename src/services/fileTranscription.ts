import { runNimiRequest } from "./nimiClient";

export interface FileTranscriptionConfig {
  language: string;
}
export type TranscriptionFile = string | { fileId: string };
export interface DiarizationSettings {
  enabled: boolean;
  numSpeakers: number | null;
}
export interface FileTranscriptionResult {
  success: boolean;
  status?: "transcribed" | "no-speech";
  text?: string;
  error?: string;
  code?: string;
  messageKey?: string;
  diarized?: boolean;
  diarizationWarning?: boolean;
  speakerMatchingWarning?: boolean;
  warning?: string;
  failedChunks?: number;
  totalChunks?: number;
  durationSeconds?: number | null;
  segments?: Array<{ text: string; start: number; end: number; speaker?: string }>;
}

export async function transcribeFile(
  filePath: TranscriptionFile,
  config: FileTranscriptionConfig,
  diarize: boolean,
  options: {
    requestId?: string;
    timestamps?: boolean;
    signal?: AbortSignal;
    isCancelled?: () => boolean;
    retainForNote?: boolean;
    numSpeakers?: number | null;
  } = {}
): Promise<FileTranscriptionResult> {
  if (options.isCancelled?.()) {
    return { success: false, error: "Cancelled", code: "TRANSCRIPTION_CANCELLED" };
  }
  return runNimiRequest<FileTranscriptionResult>(
    "openwhispr.ai.transcribe-file",
    {
      requestId: options.requestId ?? crypto.randomUUID(),
      ...(typeof filePath === "string" ? { filePath } : { fileId: filePath.fileId }),
      language: config.language,
      timestamps: diarize || Boolean(options.timestamps),
      diarization: diarize,
      numSpeakers: options.numSpeakers ?? null,
      retainForNote: Boolean(options.retainForNote),
    },
    options.signal
  );
}

export async function transcribeFileWithSpeakers(
  filePath: TranscriptionFile,
  config: FileTranscriptionConfig,
  diarization: DiarizationSettings,
  _durationSeconds?: number | null,
  options: {
    requestId?: string;
    timestamps?: boolean;
    signal?: AbortSignal;
    isCancelled?: () => boolean;
  } = {}
): Promise<FileTranscriptionResult> {
  return transcribeFile(filePath, config, diarization.enabled, {
    ...options,
    numSpeakers: diarization.numSpeakers,
    retainForNote: true,
  });
}

export interface TranscriptionApiKeys {
  openaiApiKey: string;
  groqApiKey: string;
  xaiApiKey: string;
  mistralApiKey: string;
  geminiApiKey: string;
  tinfoilApiKey: string;
  deepgramApiKey: string;
  assemblyaiApiKey: string;
  elevenlabsApiKey: string;
  openrouterApiKey: string;
  customTranscriptionApiKey?: string;
}

export function getTranscriptionApiKey(provider: string, keys: TranscriptionApiKeys): string {
  switch (provider) {
    case "openai":
      return keys.openaiApiKey;
    case "groq":
      return keys.groqApiKey;
    case "xai":
      return keys.xaiApiKey;
    case "mistral":
      return keys.mistralApiKey;
    case "gemini":
      return keys.geminiApiKey;
    case "tinfoil":
      return keys.tinfoilApiKey;
    case "deepgram":
      return keys.deepgramApiKey;
    case "assemblyai":
      return keys.assemblyaiApiKey;
    case "elevenlabs":
      return keys.elevenlabsApiKey;
    case "openrouter":
      return keys.openrouterApiKey;
    case "custom":
      return keys.customTranscriptionApiKey || "";
    default:
      return "";
  }
}
