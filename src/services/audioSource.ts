import type { TranscriptionFile } from "./fileTranscription";
import { isRemoteWorkspace, workspace } from "../remote/context";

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
  if (isRemoteWorkspace) {
    try {
      const result = await workspace().execute<{
        success: true;
        fileId: string;
        title: string;
        sizeBytes: number;
        durationSeconds: number | null;
      }>("media.url-import", { url, downloadId });
      workspace().retainUpload(result.fileId);
      return { ...result, source: { fileId: result.fileId } };
    } catch (failure) {
      const error = failure as { message?: string; code?: string };
      return { success: false, error: error.message || String(failure), code: error.code };
    }
  }
  const result = await window.electronAPI.downloadUrlAudio(url, downloadId);
  if (result.success === false) return result;
  return { ...result, source: result.tempPath };
}
export async function releaseAudioSource(source: TranscriptionFile) {
  if (typeof source === "string") await window.electronAPI.deleteTempFile(source);
  else await workspace().releaseUpload(source.fileId);
}
