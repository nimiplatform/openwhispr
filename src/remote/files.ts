import { UPLOAD_AUDIO_EXTENSIONS } from "../constants/uploadAudioFormats.json";
import { workspace } from "./context";

export interface RemoteAudioFile {
  fileId: string;
  name: string;
  sizeBytes: number;
  path: "";
}
export async function stageAudioFiles(files: Iterable<File>): Promise<RemoteAudioFile[]> {
  const captured = workspace();
  const result: RemoteAudioFile[] = [];
  try {
    for (const file of files) {
      const extension = file.name.split(".").at(-1)?.toLowerCase();
      if (!extension || !UPLOAD_AUDIO_EXTENSIONS.includes(extension))
        throw new Error(`Unsupported audio or video file: ${file.name}`);
      const staged = await captured.upload(file, file.name);
      result.push({ fileId: staged.id, name: staged.name, sizeBytes: staged.size, path: "" });
    }
  } catch (error) {
    await Promise.allSettled(result.map((file) => captured.releaseUpload(file.fileId)));
    throw error;
  }
  return result;
}
export async function chooseAudioFiles(): Promise<RemoteAudioFile[]> {
  const captured = workspace();
  if (!captured.host?.chooseAudio) throw new Error("Audio selection is unavailable in this view.");
  captured.host.chooseAudio();
  return [];
}
