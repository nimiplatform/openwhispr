import catalog from "./workspace-catalog.json";
import { workspace } from "./context";
import type { WorkspaceMedia } from "./client";
import { saveDocument } from "./downloads";
import { remoteMeetingAPI } from "./meeting";

const eventMethods: Record<string, string> = {
  onNoteAdded: "note-added",
  onNoteUpdated: "note-updated",
  onNoteDeleted: "note-deleted",
  onNoteSynced: "note-synced",
  onFolderSynced: "folder-synced",
  onFolderDeleted: "folder-deleted",
  onSpaceSynced: "space-synced",
  onSpacePurged: "space-purged",
  onTranscriptionAdded: "transcription-added",
  onTranscriptionUpdated: "transcription-updated",
  onTranscriptionDeleted: "transcription-deleted",
  onTranscriptionsCleared: "transcriptions-cleared",
  onActionCreated: "action-created",
  onActionUpdated: "action-updated",
  onActionDeleted: "action-deleted",
  onDictionaryUpdated: "dictionary-updated",
  onSnippetsUpdated: "snippets-updated",
  onAnalyticsChanged: "analytics-changed",
  onUploadTranscriptionProgress: "upload-transcription-progress",
  onWorkspacePolicyChanged: "workspace-policy-changed",
  onUrlDownloadProgress: "url-download-progress",
};

export function createWorkspaceBusinessAPI() {
  const captured = workspace();
  const api: Record<string, unknown> = {};
  for (const row of catalog) {
    api[row.method] = async (...args: unknown[]) => {
      captured.signal.throwIfAborted();
      const payload = Object.fromEntries(
        row.parameters.flatMap((name, index) => {
          if (row.operation === "notes.create" && name === "sourceFile") {
            if (args[index] != null)
              throw new Error("Import audio through the workspace's file controls.");
            return [];
          }
          return args[index] === undefined ? [] : [[name, args[index]]];
        })
      );
      return captured.execute(row.operation, payload);
    };
  }
  for (const [method, name] of Object.entries(eventMethods))
    api[method] = (callback: (data: unknown) => void) => captured.subscribe(name, callback);
  Object.assign(api, {
    getPlatform: () => captured.context.platform,
    getAppVersion: async () => ({ version: captured.context.version }),
    getActiveAccountScope: async () =>
      captured.context.accountId
        ? { accountId: captured.context.accountId, authGeneration: captured.context.authGeneration }
        : null,
    getWorkspacePolicy: async () => (await captured.inspect()).policy,
    async writeClipboard(text: string) {
      await navigator.clipboard.writeText(text);
      return { success: true };
    },
    async readClipboard() {
      return navigator.clipboard.readText();
    },
    async exportNote(noteId: number, format: string) {
      await saveDocument(await captured.execute("notes.export", { noteId, format }));
      return { success: true };
    },
    async exportTranscript(noteId: number, format: string, source?: unknown) {
      await saveDocument(
        await captured.execute("transcripts.export", {
          noteId,
          format,
          ...(source === undefined ? {} : { source }),
        })
      );
      return { success: true };
    },
    async getAudioBuffer(id: number) {
      const file = await captured.execute<WorkspaceMedia>("media.history.open", { id });
      const bytes = new Uint8Array(file.size);
      let offset = 0;
      for await (const chunk of captured.mediaChunks(file)) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return bytes;
    },
    async saveTranscriptionAudio(id: number, buffer: ArrayBuffer, metadata: unknown) {
      const staged = await captured.upload(
        new Blob([buffer], { type: "audio/webm" }),
        "recording.webm"
      );
      try {
        return await captured.execute("media.history.attach", {
          id,
          fileId: staged.id,
          ...(metadata == null ? {} : { metadata }),
        });
      } finally {
        await captured.releaseUpload(staged.id).catch(() => undefined);
      }
    },
    async cancelUrlDownload(downloadId?: string) {
      return captured.execute("media.url-cancel", downloadId ? { downloadId } : {});
    },
  });
  Object.assign(api, remoteMeetingAPI(captured));
  return Object.freeze(api);
}
