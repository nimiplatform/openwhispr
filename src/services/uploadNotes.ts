import { runNimiRequest } from "./nimiClient";
import type { DiarizationSettings } from "./fileTranscription";
import type { NoteItem } from "../types/electron";

export interface UploadSegment {
  text: string;
  start: number;
  end?: number;
  speaker?: string;
}

// Serializes timing segments into the note.transcript JSON format used by the
// meeting path (epoch-ms base + speaker_0, speaker_1, ... ids).
export function buildUploadTranscript(
  segments?: UploadSegment[] | null,
  anchorMs: number = Date.now()
): string | undefined {
  const spoken = segments?.filter((seg) => seg.text?.trim()) ?? [];
  if (!spoken.length || spoken.some((seg) => !Number.isFinite(seg.start))) return undefined;
  const speakerIds = new Map<string, string>();
  const stored = spoken.map((seg) => {
    if (seg.speaker && !speakerIds.has(seg.speaker)) {
      speakerIds.set(seg.speaker, `speaker_${speakerIds.size}`);
    }
    return {
      text: seg.text.trim(),
      timestamp: anchorMs + seg.start * 1000,
      ...(seg.speaker ? { speaker: speakerIds.get(seg.speaker) } : {}),
    };
  });
  return JSON.stringify(stored);
}

export function buildUploadNoteMetadata(
  diarization: DiarizationSettings,
  durationSeconds?: number | null,
  segments?: UploadSegment[] | null,
  anchorMs?: number
) {
  return {
    transcript: buildUploadTranscript(segments, anchorMs),
    noteUpdates: diarization.enabled ? { diarization_enabled: 1 } : null,
    audioDurationSeconds:
      typeof durationSeconds === "number" && Number.isFinite(durationSeconds) && durationSeconds > 0
        ? durationSeconds
        : null,
  };
}

interface SaveUploadNoteParams {
  title: string;
  text: string;
  sourceName: string;
  folderId: number | null;
  diarization: DiarizationSettings;
  durationSeconds?: number | null;
  segments?: UploadSegment[] | null;
  requestId: string;
  signal?: AbortSignal;
}

// The Host commits its captured transcription and timing under this request identity.
export async function saveUploadNote({
  title,
  sourceName,
  folderId,
  requestId,
  signal,
}: SaveUploadNoteParams) {
  signal?.throwIfAborted();
  if (!requestId) throw new Error("Upload work identity is missing");
  const result = await runNimiRequest<{
    success: boolean;
    note?: NoteItem;
  }>(
    "openwhispr.upload.commit-note",
    {
      requestId,
      title,
      sourceName,
      folderId,
    },
    signal
  );
  if (!result.success || !result.note) throw new Error("Imported note was not saved");
  return result;
}

// First words of the transcript, else the file name without its extension.
export function uploadTitleFallback(text: string, fileName: string): string {
  const words = text.trim().split(/\s+/);
  const preview = words.slice(0, 6).join(" ") + (words.length > 6 ? "..." : "");
  const title = preview || fileName.replace(/\.[^.]+$/, "");
  const points = Array.from(title);
  return points.length > 120 ? points.slice(0, 120).join("") + "…" : title;
}
