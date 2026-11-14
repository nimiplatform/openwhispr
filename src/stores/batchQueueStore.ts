import { invokeNimiBusiness } from "../services/nimiClient";
import { NIMI_USER_CANCEL } from "../services/nimiRequest";
import { create } from "zustand";
import i18n from "../i18n";
import { transcribeFileWithSpeakers } from "../services/fileTranscription";
import type { FileTranscriptionConfig, DiarizationSettings } from "../services/fileTranscription";
import { DOWNLOAD_ERROR_KEYS, transcriptionErrorKey } from "../components/notes/shared";
import { saveUploadNote, uploadTitleFallback } from "../services/uploadNotes";
import { getSettings } from "./settingsStore";
import { isNimiBusinessAIAllowed } from "./policyRules";
import { usePolicyStore } from "./policyStore";
import { describeProviderError } from "../utils/describeProviderError";
import { workspace, isRemoteWorkspace } from "../remote/context";
import { downloadAudio, releaseAudioSource } from "../services/audioSource";
import type { TranscriptionFile } from "../services/fileTranscription";

export type QueueItemStatus = "queued" | "downloading" | "transcribing" | "done" | "error";

export interface QueueItem {
  id: string;
  source: "file" | "url";
  name: string;
  path: string;
  fileId?: string;
  url?: string;
  sizeBytes: number;
  status: QueueItemStatus;
  progress: number;
  error?: string;
  // Transcription completed but parts of the audio failed (e.g. failed chunks).
  warning?: boolean;
  // Transcription completed, but requested speaker labels could not be applied.
  diarizationWarning?: boolean;
  speakerMatchingWarning?: boolean;
  noteId?: number;
  tempSource?: TranscriptionFile;
}

export interface TranscribeOptions {
  transcription: FileTranscriptionConfig;
  folderId: number | null;
  // Returns an i18n key under notes.upload.* when the file exceeds the
  // mode-aware size limit, null when acceptable.
  validateSize?: (sizeBytes: number) => string | null;
  generateTitle?: (text: string, signal?: AbortSignal) => Promise<string | null>;
}

interface BatchQueueStoreState {
  queue: QueueItem[];
  isProcessing: boolean;
}

export const useBatchQueueStore = create<BatchQueueStoreState>()(() => ({
  queue: [],
  isProcessing: false,
}));

// Bumping the run id soft-cancels the drain loop; cloud and local uploads
// additionally get a true backend abort via cancel-upload-transcription
// (BYOK providers' in-flight IPC still can't be aborted). Either way the
// orphaned run's late results are discarded on arrival while the UI unlocks
// immediately.
let runId = 0;
let activeUploadRequestId: string | null = null;
let activeUploadController: AbortController | null = null;

function updateQueue(updater: (prev: QueueItem[]) => QueueItem[]) {
  useBatchQueueStore.setState((s) => ({ queue: updater(s.queue) }));
}

export function addFiles(
  files: Array<{ name: string; path: string; fileId?: string; sizeBytes: number }>
) {
  const items: QueueItem[] = files.map((f) => ({
    id: crypto.randomUUID(),
    source: "file" as const,
    name: f.name,
    path: f.path,
    fileId: f.fileId,
    sizeBytes: f.sizeBytes,
    status: "queued" as const,
    progress: 0,
  }));
  updateQueue((prev) => [...prev, ...items]);
  return items;
}

export function addUrls(urls: string[]) {
  const items: QueueItem[] = urls.map((url) => ({
    id: crypto.randomUUID(),
    source: "url" as const,
    name: url,
    path: "",
    url,
    sizeBytes: 0,
    status: "queued" as const,
    progress: 0,
  }));
  updateQueue((prev) => [...prev, ...items]);
  return items;
}

function releaseItem(item: QueueItem) {
  if (item.fileId) {
    try {
      const captured = workspace();
      void captured.releaseUpload(item.fileId).catch(() => {});
    } catch {
      /* A retired view cannot use its old grant. PC object leases reclaim it. */
    }
  }
}
export function removeQueueItem(id: string) {
  const item = useBatchQueueStore.getState().queue.find((item) => item.id === id);
  if (item) releaseItem(item);
  updateQueue((prev) => prev.filter((item) => item.id !== id));
}

export function cancelBatch() {
  runId++;
  activeUploadController?.abort(NIMI_USER_CANCEL);
  activeUploadRequestId = null;
  window.electronAPI.cancelUrlDownload();
  useBatchQueueStore.setState((s) => ({
    isProcessing: false,
    queue: s.queue.map((item) =>
      item.status === "done" || item.status === "error"
        ? item
        : { ...item, status: "error" as const, error: "batchCancelled" }
    ),
  }));
}

export function clearBatchQueue() {
  for (const item of useBatchQueueStore.getState().queue) releaseItem(item);
  runId++;
  activeUploadController?.abort(NIMI_USER_CANCEL);
  useBatchQueueStore.setState({ queue: [], isProcessing: false });
}

/**
 * Drain the queue in the background. Runs detached from React — survives
 * component unmounts and navigation so the user can browse notes mid-batch.
 */
export function processBatchQueue(
  transcribeOpts: TranscribeOptions,
  diarization: DiarizationSettings
): void {
  if (useBatchQueueStore.getState().isProcessing) return;
  if (!isNimiBusinessAIAllowed(usePolicyStore.getState())) return;
  const run = ++runId;
  const view = isRemoteWorkspace ? workspace() : undefined;
  useBatchQueueStore.setState({ isProcessing: true });

  const transcription = { ...transcribeOpts.transcription };
  // Run-scoped writer: a cancelled run's late IPC results must not touch items.
  const updateItem = (id: string, updates: Partial<QueueItem>) => {
    if (run !== runId) return;
    updateQueue((prev) => prev.map((item) => (item.id === id ? { ...item, ...updates } : item)));
  };

  const processItem = async (item: QueueItem) => {
    const requestId = crypto.randomUUID();
    const controller = new AbortController();
    const retire = () => controller.abort(view?.signal.reason);
    view?.signal.addEventListener("abort", retire, { once: true });
    let source: TranscriptionFile = item.fileId ? { fileId: item.fileId } : item.path;
    let tempSource: TranscriptionFile | undefined;
    let noteName = item.name;
    let sizeBytes = item.sizeBytes;
    let durationSeconds: number | null = null;

    try {
      if (item.source === "url" && item.url) {
        updateItem(item.id, { status: "downloading", progress: 0 });

        const cleanupProgress = window.electronAPI.onUrlDownloadProgress?.((data) => {
          if (data.downloadId && data.downloadId !== item.id) return;
          updateItem(item.id, {
            progress: data.percent,
            name: data.title || item.name,
          });
        });

        try {
          const res = await downloadAudio(item.url, item.id);
          if (!res.success) {
            const fail = res as { success: false; error: string; code?: string };
            const key =
              fail.code === "DOWNLOAD_CANCELLED"
                ? "batchCancelled"
                : DOWNLOAD_ERROR_KEYS[fail.code || ""];
            updateItem(item.id, { status: "error", error: key || fail.error });
            return;
          }
          source = res.source;
          tempSource = res.source;
          noteName = res.title || item.name;
          sizeBytes = res.sizeBytes;
          durationSeconds = res.durationSeconds;
          updateItem(item.id, {
            path: typeof source === "string" ? source : "",
            ...(typeof source === "string" ? {} : { fileId: source.fileId }),
            tempSource: source,
            name: noteName,
            sizeBytes: res.sizeBytes,
          });
        } finally {
          cleanupProgress?.();
        }
      }

      if (run !== runId) return;

      const sizeError = transcribeOpts.validateSize?.(sizeBytes) ?? null;
      if (sizeError) {
        updateItem(item.id, { status: "error", error: sizeError });
        return;
      }

      updateItem(item.id, { status: "transcribing", progress: 0 });

      activeUploadRequestId = requestId;
      activeUploadController = controller;
      const transcriptionResult = await transcribeFileWithSpeakers(
        source,
        transcription,
        diarization,
        durationSeconds,
        { requestId, timestamps: true, signal: controller.signal }
      );

      if (run !== runId) return;

      if (!transcriptionResult.success || !transcriptionResult.text) {
        updateItem(item.id, {
          status: "error",
          error:
            transcriptionErrorKey(transcriptionResult) ||
            (transcriptionResult.messageKey
              ? describeProviderError(
                  { ...transcriptionResult, message: transcriptionResult.error },
                  i18n.t
                ).description
              : undefined) ||
            transcriptionResult.error ||
            "batchTranscriptionFailed",
        });
        return;
      }

      const finalText = transcriptionResult.text;

      // URL notes keep the video title; file notes get the same generated
      // titles as the single-file flow.
      let noteTitle = noteName;
      if (item.source === "file") {
        noteTitle =
          (await transcribeOpts.generateTitle?.(finalText, controller.signal)) ||
          uploadTitleFallback(finalText, noteName);
        if (run !== runId) return;
      }

      const noteRes = await saveUploadNote({
        title: noteTitle,
        requestId,
        signal: controller.signal,
        text: finalText,
        sourceName: noteName,
        folderId: transcribeOpts.folderId,
        diarization,
        durationSeconds: transcriptionResult.durationSeconds,
        segments: transcriptionResult.segments,
      });

      controller.signal.throwIfAborted();
      if (run !== runId) return;
      if (noteRes.success && noteRes.note) {
        updateItem(item.id, {
          status: "done",
          progress: 100,
          warning: !!transcriptionResult.warning,
          diarizationWarning: !!transcriptionResult.diarizationWarning,
          speakerMatchingWarning: !!transcriptionResult.speakerMatchingWarning,
          noteId: noteRes.note.id,
        });
      } else {
        updateItem(item.id, { status: "error", error: "batchSaveFailed" });
      }
    } catch (err) {
      if ((err as { audioCancellationFailed?: boolean })?.audioCancellationFailed && run !== runId)
        updateQueue((queue) =>
          queue.map((entry) =>
            entry.id === item.id
              ? { ...entry, status: "error", error: (err as Error).message }
              : entry
          )
        );
      updateItem(item.id, {
        status: "error",
        error:
          transcriptionErrorKey(err) || (err instanceof Error ? err.message : "batchUnknownError"),
      });
    } finally {
      view?.signal.removeEventListener("abort", retire);
      void invokeNimiBusiness("openwhispr.ai.detach", { requestId }).catch(() => {});
      if (activeUploadRequestId === requestId) activeUploadRequestId = null;
      if (activeUploadController === controller) activeUploadController = null;
      // Nothing else owns the temp file, so delete it even for a stale run.
      if (tempSource) void releaseAudioSource(tempSource).catch(() => {});
      if (
        item.fileId &&
        useBatchQueueStore.getState().queue.find((row) => row.id === item.id)?.status === "done"
      )
        releaseItem(item);
    }
  };

  (async () => {
    const processed = new Set<string>();
    let next: QueueItem | undefined;
    while (
      run === runId &&
      (next = useBatchQueueStore
        .getState()
        .queue.find((i) => i.status === "queued" && !processed.has(i.id)))
    ) {
      processed.add(next.id);
      await processItem(next);
    }
    if (run === runId) {
      useBatchQueueStore.setState({ isProcessing: false });
    }
  })();
}

// Same composed shape the queue UI consumed when this lived in a hook.
export function useBatchQueue() {
  const { queue, isProcessing } = useBatchQueueStore();

  return {
    queue,
    isProcessing,
    hasQueue: queue.length > 0,
    completedCount: queue.filter((i) => i.status === "done").length,
    failedCount: queue.filter((i) => i.status === "error").length,
    totalCount: queue.length,
    addFiles,
    addUrls,
    removeItem: removeQueueItem,
    cancelAll: cancelBatch,
    clearQueue: clearBatchQueue,
    processQueue: processBatchQueue,
  };
}
