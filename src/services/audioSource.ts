import type { TranscriptionFile } from "./fileTranscription";

export type DownloadedAudio =
  | {
      success: true;
      source: TranscriptionFile;
      title: string;
      sizeBytes: number;
      durationSeconds: number | null;
    }
  | { success: false; error: string; code?: string };

export async function downloadAudio(url: string, downloadId: string): Promise<DownloadedAudio> {
  const result = await window.electronAPI.downloadUrlAudio(url, downloadId);
  if (result.success === false) return result;
  return { ...result, source: result.tempPath };
}

export async function releaseAudioSource(source: TranscriptionFile) {
  await window.electronAPI.deleteTempFile(source);
}
