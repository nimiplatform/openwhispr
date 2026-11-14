import { workspace } from "./context";
import type { WorkspaceMedia } from "./client";

export async function saveDocument(document: { name: string; mimeType: string; text: string }) {
  const binding = workspace();
  if (!binding.host) throw new Error("This document has no file-saving owner.");
  const bytes = new TextEncoder().encode(document.text);
  async function* chunks() {
    for (let offset = 0; offset < bytes.length; offset += 131072)
      yield bytes.slice(offset, offset + 131072);
  }
  await binding.host.saveFile(
    { name: document.name, mimeType: document.mimeType, size: bytes.length },
    chunks()
  );
}

export async function saveNoteMedia(
  noteId: number,
  selection: { sessionId?: string; source?: "mic" | "system" }
) {
  const binding = workspace();
  if (!binding.host) throw new Error("This document has no file-saving owner.");
  const media = await binding.execute<WorkspaceMedia>("media.note.open", {
    noteId,
    ...(selection.sessionId === undefined ? {} : { recordingSessionId: selection.sessionId }),
    ...(selection.source === undefined ? {} : { source: selection.source }),
  });
  await binding.host.saveFile(media, binding.mediaChunks(media));
}
