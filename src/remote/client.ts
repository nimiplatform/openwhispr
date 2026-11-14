import type { NimiAppScope } from "@nimiplatform/kit/auth/app";
import catalog from "./workspace-catalog.json";
import { errorFromIpcResult } from "../helpers/ipcErrorFields.js";
import type { WorkspaceNavigation } from "./navigation";

const integrationId = "openwhispr.workspace.v1";
const encode = (bytes: Uint8Array) => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
};
const pause = (signal: AbortSignal, delayMs = 150) =>
  new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delayMs);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
export interface WorkspaceContext {
  accountId: string | null;
  authGeneration: number;
  version: string;
  platform: string;
  policy: Record<string, unknown> | null;
  retention: {
    ready: boolean;
    dataRetentionEnabled: boolean;
    audioRetentionDays: number;
    transcriptRetentionDays: number;
  };
}
export interface RemoteWorkspace {
  readonly scope: NimiAppScope;
  readonly signal: AbortSignal;
  readonly id: string;
  readonly namespace: string;
  readonly context: WorkspaceContext;
  readonly host?: WorkspaceHost;
  readonly navigation?: WorkspaceNavigation;
  sdkInput<T>(value: T): T;
  close(): Promise<void>;
  inspect(): Promise<WorkspaceContext>;
  execute<T>(operation: string, payload: Record<string, unknown>, requestId?: string): Promise<T>;
  upload(audio: Blob, name: string): Promise<{ id: string; name: string; size: number }>;
  releaseUpload(id: string): Promise<void>;
  retainUpload(id: string): void;
  mediaChunks(file: WorkspaceMedia): AsyncGenerator<Uint8Array>;
  appendMicrophone(
    captureRequestId: string,
    offset: number,
    bytes: Uint8Array
  ): Promise<{ received: number }>;
  subscribe(name: string, listener: (data: any) => void): () => void;
  startEvents(onFailure: (error: Error) => void): () => void;
}
export interface WorkspaceMedia {
  id: string;
  size: number;
  name: string;
  mimeType: string;
}
export interface WorkspaceFile {
  name: string;
  size: number;
  mimeType: string;
}
export interface WorkspaceHost {
  saveFile(file: WorkspaceFile, chunks: AsyncIterable<Uint8Array>): Promise<void>;
  chooseAudio?(): void;
}
export const mediaOperations = [
  "notes.export",
  "transcripts.export",
  "media.history.open",
  "media.note.open",
  "media.history.attach",
  "media.url-import",
  "media.url-cancel",
];
export const meetingOperations = [
  "meeting.prepare",
  "meeting.start",
  "meeting.stop",
  "meeting.cancel",
  "meeting.configure",
];
export const workflowOperations: Record<string, string> = {
  "openwhispr.business.ai-access": "workflow.ai-access",
  "openwhispr.ai.transcribe": "workflow.transcribe",
  "openwhispr.ai.edit-text": "workflow.edit-text",
  "openwhispr.notes.search": "workflow.notes-search",
  "openwhispr.conversations.search": "workflow.conversations-search",
  "openwhispr.history.retry": "workflow.history-retry",
  "openwhispr.recording.begin": "workflow.recording-begin",
  "openwhispr.recording.append": "workflow.recording-append",
  "openwhispr.recording.transcribe": "workflow.recording-transcribe",
  "openwhispr.ai.transcribe-file": "workflow.transcribe-file",
  "openwhispr.upload.commit-note": "workflow.commit-note",
  "openwhispr.ai.cancel": "workflow.cancel",
  "openwhispr.ai.detach": "workflow.detach",
};

export async function openWorkspace(
  scope: NimiAppScope,
  viewSignal: AbortSignal
): Promise<RemoteWorkspace> {
  const signal = AbortSignal.any([scope.signal, viewSignal]);
  signal.throwIfAborted();
  const api = scope.client.integration;
  const targets = (await api.listCatalog()).filter(
    (row) =>
      row.integrationId === integrationId &&
      row.available &&
      row.permittedOperations.includes("workspace.open")
  );
  if (targets.length !== 1)
    throw new Error(
      "Open the original OpenWhispr App on your PC and allow this source to use its PC workspace in Nimi Home → Integrations."
    );
  const targetRef = targets[0]!.targetRef;
  async function invoke(operation: string, input: Record<string, unknown>) {
    signal.throwIfAborted();
    let outcome = await api.invoke({ targetRef, operation, inputJson: JSON.stringify(input) });
    while (outcome.status === "accepted") {
      await pause(signal);
      outcome = await api.getCall({ callId: outcome.callId });
    }
    signal.throwIfAborted();
    if (outcome.status !== "completed")
      throw new Error(
        `The PC action is ${outcome.errorCode || outcome.status}. Inspect its original result before trying again.`
      );
    const result = JSON.parse(outcome.resultJson);
    if (result.ok !== true) throw errorFromIpcResult(result);
    return result.value;
  }
  const opened = await invoke("workspace.open", {});
  if (typeof opened.id !== "string" || !/^[a-f0-9]{64}$/.test(opened.namespace))
    throw new Error("Invalid PC workspace identity.");
  const id: string = opened.id;
  const leasedUploads = new Set<string>();
  const scoped = (operation: string, input: Record<string, unknown>) =>
    invoke(operation, { ...input, sessionId: id });
  async function resultValue(value: any) {
    if (!value.response) return value.result;
    const { id: responseId, size } = value.response;
    if (
      typeof responseId !== "string" ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 128 * 1024 * 1024
    )
      throw new Error("Invalid PC response size.");
    try {
      const bytes = new Uint8Array(size);
      let offset = 0;
      while (offset < size) {
        const part = await scoped("response.read", { id: responseId, offset });
        const chunk = Uint8Array.from(atob(part.data), (character) => character.charCodeAt(0));
        if (
          !chunk.length ||
          chunk.length > 131072 ||
          part.offset !== offset ||
          part.nextOffset !== offset + chunk.length ||
          part.size !== size ||
          part.nextOffset > size
        )
          throw new Error("The PC response was incomplete.");
        bytes.set(chunk, offset);
        offset = part.nextOffset;
      }
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } finally {
      await scoped("response.release", { id: responseId }).catch(() => undefined);
    }
  }
  async function upload(blob: Blob, name: string, kind: "audio" | "payload") {
    const openedUpload = await scoped("upload", { action: "begin", kind, name, size: blob.size });
    leasedUploads.add(openedUpload.id);
    try {
      for (let offset = 0; offset < blob.size; offset += 131072) {
        const bytes = new Uint8Array(await blob.slice(offset, offset + 131072).arrayBuffer());
        await scoped("upload", {
          action: "append",
          id: openedUpload.id,
          offset,
          data: encode(bytes),
        });
      }
      return await scoped("upload", { action: "finish", id: openedUpload.id });
    } catch (error) {
      leasedUploads.delete(openedUpload.id);
      await scoped("upload", { action: "release", id: openedUpload.id }).catch(() => undefined);
      throw error;
    }
  }
  const allowed = new Set([
    ...catalog.map((row) => row.operation),
    ...Object.values(workflowOperations),
    ...mediaOperations,
    ...meetingOperations,
  ]);
  const listeners = new Map<string, Set<(data: any) => void>>();
  return Object.freeze({
    scope,
    signal,
    id,
    namespace: opened.namespace,
    context: opened.context,
    sdkInput<T>(value: T): T {
      signal.throwIfAborted();
      return structuredClone(value);
    },
    async close() {
      // Retirement addresses only this captured PC viewing session, never a new view.
      scope.signal.throwIfAborted();
      await api.invoke({
        targetRef,
        operation: "workspace.close",
        inputJson: JSON.stringify({ sessionId: id }),
      });
    },
    inspect: async () => resultValue(await scoped("workspace.inspect", {})),
    async execute<T>(
      operation: string,
      payload: Record<string, unknown>,
      requestId = crypto.randomUUID()
    ): Promise<T> {
      if (!allowed.has(operation)) throw new Error("This operation is managed on the PC.");
      const commandId = crypto.randomUUID();
      const encoded = JSON.stringify(payload);
      const bytes = new TextEncoder().encode(encoded);
      const source =
        bytes.length > 220 * 1024
          ? { payloadId: (await upload(new Blob([bytes]), "payload.json", "payload")).id }
          : { payload };
      let submitted;
      try {
        submitted = await scoped(operation, { commandId, requestId, ...source });
      } catch (error) {
        if ("payloadId" in source)
          await scoped("upload", { action: "release", id: source.payloadId }).catch(
            () => undefined
          );
        throw error;
      } finally {
        if ("payloadId" in source) leasedUploads.delete(source.payloadId);
      }
      if (submitted.commandId !== commandId)
        throw new Error(
          "The PC did not confirm the submitted command identity. It was not submitted again."
        );
      while (true) {
        const outcome = await scoped("request.read", { commandId });
        if (outcome.phase === "completed") return resultValue(outcome);
        if (outcome.phase === "failed") throw errorFromIpcResult(outcome);
        if (outcome.phase !== "running")
          throw new Error(
            "The original PC command outcome is unknown. Inspect saved work before deciding what to do."
          );
        await pause(signal);
      }
    },
    upload: (audio: Blob, name: string) => upload(audio, name, "audio"),
    async releaseUpload(uploadId: string) {
      leasedUploads.delete(uploadId);
      await scoped("upload", { action: "release", id: uploadId });
    },
    retainUpload(uploadId: string) {
      signal.throwIfAborted();
      leasedUploads.add(uploadId);
    },
    appendMicrophone: (captureRequestId: string, offset: number, bytes: Uint8Array) =>
      scoped("meeting.audio", { captureRequestId, offset, data: encode(bytes) }),
    async *mediaChunks(file: WorkspaceMedia) {
      if (
        typeof file.id !== "string" ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > 1024 * 1024 * 1024
      )
        throw new Error("Invalid source media size.");
      try {
        let offset = 0;
        while (offset < file.size) {
          const part = await scoped("response.read", { id: file.id, offset });
          const bytes = Uint8Array.from(atob(part.data), (character) => character.charCodeAt(0));
          if (
            !bytes.length ||
            bytes.length > 131072 ||
            part.offset !== offset ||
            part.nextOffset !== offset + bytes.length ||
            part.size !== file.size ||
            part.nextOffset > file.size
          )
            throw new Error("The source media transfer was incomplete.");
          offset = part.nextOffset;
          yield bytes;
        }
      } finally {
        await scoped("response.release", { id: file.id }).catch(() => undefined);
      }
    },
    subscribe(name: string, listener: (data: any) => void) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(listener);
      return () => {
        listeners.get(name)?.delete(listener);
      };
    },
    startEvents(onFailure: (error: Error) => void) {
      let stopped = false;
      void (async () => {
        let cursor = 0;
        try {
          while (!stopped) {
            if (leasedUploads.size) {
              const lease = await scoped("upload", { action: "keep", ids: [...leasedUploads] });
              for (const missing of lease.missing) leasedUploads.delete(missing);
            }
            const events = await resultValue(await scoped("workspace.events", { cursor }));
            if (stopped) return;
            if (events.missed)
              throw new Error(
                "The PC workspace changed while this view was away. Reopen the workspace to read its current records."
              );
            cursor = events.cursor;
            for (const event of events.events)
              for (const listener of listeners.get(event.name) || []) listener(event.data);
            await pause(signal, 750);
          }
        } catch (error) {
          if (!stopped && !signal.aborted)
            onFailure(error instanceof Error ? error : new Error(String(error)));
        }
      })();
      return () => {
        stopped = true;
        listeners.clear();
      };
    },
  });
}
