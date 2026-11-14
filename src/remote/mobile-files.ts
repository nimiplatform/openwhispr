import type { WorkspaceFile } from "./client";
export interface MobileFiles {
  beginExport(input: WorkspaceFile): Promise<{ id: string }>;
  appendExport(input: { id: string; offset: number; data: string }): Promise<{ received: number }>;
  saveExport(input: { id: string }): Promise<{ name?: string; bytesWritten: number }>;
  abortExport(input: { id: string }): Promise<void>;
}
// Source recordings share the PC's 1 GiB bound. Completed device staging,
// not a live Runtime scope, owns the subsequent system Save journey.
export async function saveMobileFile(
  files: MobileFiles,
  file: WorkspaceFile,
  chunks: AsyncIterable<Uint8Array>
) {
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > 1024 * 1024 * 1024)
    throw new Error("The source exceeds the 1 GiB export limit.");
  const { id } = await files.beginExport(file);
  try {
    let offset = 0;
    for await (const packet of chunks)
      for (let position = 0; position < packet.length; position += 65536) {
        const bytes = packet.subarray(position, position + 65536);
        if (offset + bytes.length > file.size)
          throw new Error("The source transfer exceeded its declared size.");
        let binary = "";
        for (let cursor = 0; cursor < bytes.length; cursor += 8192)
          binary += String.fromCharCode(...bytes.subarray(cursor, cursor + 8192));
        const result = await files.appendExport({ id, offset, data: btoa(binary) });
        offset += bytes.length;
        if (result.received !== offset) throw new Error("The source transfer was incomplete.");
      }
    if (offset !== file.size) throw new Error("The source transfer was incomplete.");
    const saved = await files.saveExport({ id });
    if (saved.bytesWritten !== file.size)
      throw new Error("The file was not completely saved. Check the selected destination.");
    return saved;
  } finally {
    await files.abortExport({ id }).catch(() => undefined);
  }
}
