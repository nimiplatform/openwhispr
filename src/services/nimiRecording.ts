import { invokeNimiBusiness, runNimiRequest } from "./nimiClient";
import i18n from "../i18n";
import { isRemoteWorkspace } from "../remote/context";

export async function transcribeNimiRecording<T>(
  audio: Blob,
  language: string,
  signal: AbortSignal,
  prompt = ""
): Promise<T> {
  signal.throwIfAborted();
  if (new TextEncoder().encode(prompt).byteLength > 4 * 1024)
    throw new Error(i18n.t("hooks.audioRecording.dictionaryPromptTooLong"));
  const requestId = crypto.randomUUID();
  try {
    await runNimiRequest(
      "openwhispr.recording.begin",
      { requestId, mimeType: audio.type.split(";")[0] },
      signal
    );
    const chunkBytes = isRemoteWorkspace ? 131072 : 2 * 1024 * 1024;
    for (let offset = 0; offset < audio.size; offset += chunkBytes) {
      signal.throwIfAborted();
      const bytes = new Uint8Array(await audio.slice(offset, offset + chunkBytes).arrayBuffer());
      await runNimiRequest(
        "openwhispr.recording.append",
        { requestId, offset, audio: bytes },
        signal
      );
    }
    return await runNimiRequest<T>(
      "openwhispr.recording.transcribe",
      { requestId, language, prompt },
      signal
    );
  } finally {
    await invokeNimiBusiness("openwhispr.ai.detach", { requestId }).catch(() => {});
  }
}
