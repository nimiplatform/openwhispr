import { randomUUID, createHash } from "node:crypto";
import {
  mkdir,
  writeFile,
  appendFile,
  readFile,
  rm,
  rmdir,
  open,
  stat,
  copyFile,
} from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  INTEGRATION_ID,
  operations,
  catalog,
  businessSchemas,
  workflowSchemas,
  workflowCommands,
  mediaSchemas,
  meetingSchemas,
  CHUNK_BYTES,
  PAYLOAD_BYTES,
  AUDIO_BYTES,
} from "../src/remote/workspace-contract.mjs";
import audioFormats from "../src/constants/uploadAudioFormats.json" with { type: "json" };
import { ipcErrorFields } from "../src/helpers/ipcErrorFields.js";

const EVENT_NAMES = new Set([
  "note-added",
  "note-updated",
  "note-deleted",
  "note-synced",
  "folder-synced",
  "folder-deleted",
  "space-synced",
  "space-purged",
  "action-created",
  "action-updated",
  "action-deleted",
  "transcription-added",
  "transcription-updated",
  "transcription-deleted",
  "transcriptions-cleared",
  "dictionary-updated",
  "snippets-updated",
  "analytics-changed",
  "workspace-policy-changed",
  "workspace-retention-changed",
]);
const RETENTION_MS = 30 * 60 * 1000;
const UPLOAD_IDLE_MS = 5 * 60 * 1000;
const identityKey = (identity) => JSON.stringify([identity.accountId, identity.authGeneration]);

// @nimi-authority: rule.nimi.runtime.integration.fixed-operations
export class OpenWhisprWorkspaceProvider {
  constructor(services, options) {
    this.services = services;
    this.options = options;
    this.sessions = new Map();
    this.uploads = new Map();
    this.responses = new Map();
    this.requests = new Map();
    this.pending = new Set();
    this.stopped = false;
    this.unsubscribe = options.subscribeEvents((name, data) => {
      if (!EVENT_NAMES.has(name)) return;
      for (const session of this.sessions.values()) {
        try {
          this.assertSession(session);
          this.publish(session, name, data);
        } catch {
          /* A retired business scope cannot receive another account's event. */
        }
      }
    });
    this.loop = this.run();
  }
  async run() {
    try {
      await mkdir(this.options.directory, { recursive: true });
      this.options.diagnose?.("provider-register-start");
      const target = await this.services.integration.registerProvider({
        integrationId: INTEGRATION_ID,
        displayName: "OpenWhispr PC workspace",
        operations,
        skill:
          "Use the original PC OpenWhispr notes, folders, conversations, recordings and finite transcription workflows. Nimi identity is not an OpenWhispr business login. Never request a PC filesystem path, arbitrary IPC command or SDK method. Observe original command IDs and use explicit workflow cancellation; never replay an uncertain write. Desktop shortcuts, selection capture and automatic insertion remain on the PC.",
      });
      this.targetRef = target.targetRef;
      this.options.diagnose?.("provider-register-completed");
      if (this.stopped) {
        await this.services.integration.unregisterProvider({ targetRef: this.targetRef });
        return;
      }
      while (!this.stopped) {
        await this.prune();
        this.options.diagnose?.("provider-poll-start");
        const batch = await this.services.integration.pollProvider({ waitMs: 25000 });
        this.options.diagnose?.("provider-poll-completed");
        for (const call of batch.calls) {
          if (this.stopped) return;
          let reply;
          try {
            reply = {
              ok: true,
              value: await this.dispatch(
                call.consumerRef,
                call.operation,
                JSON.parse(call.inputJson)
              ),
            };
          } catch (error) {
            reply = {
              ok: false,
              ...ipcErrorFields(error),
              code: error.code || "OPENWHISPR_WORKSPACE_FAILED",
            };
          }
          if (!this.stopped) {
            try {
              await this.services.integration.completeProvider({
                callId: call.callId,
                resultJson: JSON.stringify(reply),
                errorCode: "",
              });
            } catch (error) {
              if (!this.stopped)
                console.warn(
                  "[openwhispr-workspace] Delivery unconfirmed:",
                  error.message || String(error)
                );
            }
          }
        }
      }
    } catch (error) {
      if (!this.stopped) {
        this.options.diagnose?.("provider-failed", { reason: error.reasonCode || error.code || "unknown" });
        this.error = error.message || String(error);
        console.error("[openwhispr-workspace]", this.error);
      }
    }
  }
  owner() {
    const owner = this.options.getOwner();
    if (!owner) throw new Error("OpenWhispr is still preparing the original PC workspace.");
    return owner;
  }
  meeting() {
    this.meetings ??= this.options.createMeetings({
      getOwner: () => this.owner(),
      publish: (session, name, data) => this.publish(session, name, data),
      assertSession: (session) => this.assertSession(session),
      prepare: (session) => this.prepareMeeting(session),
    });
    return this.meetings;
  }
  async prepareMeeting(session) {
    await this.options.workflows["openwhispr.business.ai-access"]({
      payload: {},
      requester: session.requester,
    });
    const configured = await this.services.aiConfig.get();
    if (
      !configured.effectiveSelections.some(
        (selection) =>
          selection.capabilityContract === "audio.transcribe" && selection.state === "ready"
      )
    )
      throw new Error("Configure speech transcription for this App in Nimi before recording.");
    this.assertSession(session);
  }
  assertSession(session) {
    if (
      this.stopped ||
      session.closed ||
      session.closing ||
      identityKey(this.owner().getWorkspaceIdentity()) !== session.identity
    )
      throw new Error(
        "The original PC business workspace ended. Reconnect before starting new work."
      );
  }
  session(consumer, id) {
    const session = this.sessions.get(id);
    if (!consumer || !session || session.consumer !== consumer)
      throw new Error("Unknown workspace session.");
    this.assertSession(session);
    session.touched = Date.now();
    return session;
  }
  owned(map, id, session) {
    const value = map.get(id);
    if (!value || value.session !== session.id) throw new Error("Unknown workspace transfer.");
    return value;
  }
  publish(session, name, value) {
    if (session.closed) return;
    const data = JSON.parse(JSON.stringify(value ?? null));
    const bytes = Buffer.byteLength(JSON.stringify(data));
    session.cursor++;
    session.events.push({ cursor: session.cursor, name, data, bytes });
    session.eventBytes += bytes;
    while (session.events.length > 128 || session.eventBytes > 8 * 1024 * 1024) {
      const removed = session.events.shift();
      session.eventBytes -= removed.bytes;
      session.evicted = removed.cursor;
    }
  }
  async storeResponse(session, value) {
    this.assertSession(session);
    const bytes = Buffer.from(JSON.stringify(value ?? null));
    if (bytes.length < 128 * 1024) return { result: value ?? null };
    if (
      this.responses.size >= 128 ||
      bytes.length > 128 * 1024 * 1024 ||
      [...this.responses.values()].reduce((sum, value) => sum + value.size, 0) + bytes.length >
        512 * 1024 * 1024
    )
      throw new Error("Release previous workspace results before reading more data.");
    const id = randomUUID(),
      file = path.join(this.options.directory, `result-${id}.json`);
    await writeFile(file, bytes);
    try {
      this.assertSession(session);
    } catch (error) {
      await rm(file, { force: true });
      throw error;
    }
    this.responses.set(id, { session: session.id, file, size: bytes.length, touched: Date.now() });
    return { response: { id, size: bytes.length } };
  }
  async upload(session, input) {
    if (input.action === "keep") {
      if (!Array.isArray(input.ids) || input.ids.length > 64)
        throw new Error("Invalid upload lease list.");
      const kept = [],
        missing = [];
      for (const id of input.ids) {
        const upload = this.uploads.get(id);
        if (upload?.session === session.id) {
          upload.touched = Date.now();
          kept.push(id);
        } else missing.push(id);
      }
      return { kept, missing };
    }
    if (input.action === "begin") {
      const limit = input.kind === "payload" ? PAYLOAD_BYTES : AUDIO_BYTES;
      if (
        !["payload", "audio"].includes(input.kind) ||
        !Number.isSafeInteger(input.size) ||
        input.size < 1 ||
        input.size > limit ||
        this.uploads.size >= 64 ||
        [...this.uploads.values()].reduce((sum, value) => sum + value.size, 0) + input.size >
          2 * AUDIO_BYTES
      )
        throw new Error("The workspace upload limit was exceeded.");
      const name = input.kind === "payload" ? "payload.json" : input.name;
      if (typeof name !== "string" || !name || name.length > 1024 || /[\\/\x00-\x1f]/.test(name))
        throw new Error("Invalid upload filename.");
      const extension = path.extname(name).toLowerCase();
      if (
        input.kind === "audio" &&
        !audioFormats.UPLOAD_AUDIO_EXTENSIONS.includes(extension.slice(1))
      )
        throw new Error("Choose a supported audio or video file.");
      const id = randomUUID(),
        directory = path.join(this.options.directory, `upload-${id}`),
        file = path.join(directory, input.kind === "audio" ? "input" + extension : "payload.json");
      await mkdir(directory);
      await writeFile(file, Buffer.alloc(0));
      this.uploads.set(id, {
        session: session.id,
        kind: input.kind,
        directory,
        file,
        name,
        size: input.size,
        received: 0,
        finished: false,
        inUse: false,
        touched: Date.now(),
      });
      return { id };
    }
    const upload = this.owned(this.uploads, input.id, session);
    if (input.action === "release") {
      if (upload.inUse) {
        upload.releaseRequested = true;
        return { released: false, pending: true };
      }
      await this.removeUpload(input.id, upload);
      return { released: true };
    }
    if (input.action === "finish") {
      if (upload.received !== upload.size) throw new Error("The upload is incomplete.");
      upload.finished = true;
      upload.touched = Date.now();
      return { id: input.id, name: upload.name, size: upload.size };
    }
    const bytes = Buffer.from(input.data || "", "base64");
    if (
      input.action !== "append" ||
      upload.finished ||
      upload.inUse ||
      input.offset !== upload.received ||
      !bytes.length ||
      bytes.length > CHUNK_BYTES ||
      bytes.toString("base64") !== input.data ||
      upload.received + bytes.length > upload.size
    )
      throw new Error("Invalid upload offset or bytes.");
    await appendFile(upload.file, bytes);
    upload.received += bytes.length;
    upload.touched = Date.now();
    return { received: upload.received };
  }
  async mediaSnapshot(session, selected) {
    const info = await stat(selected.file);
    if (
      !info.isFile() ||
      info.size > AUDIO_BYTES ||
      this.responses.size >= 128 ||
      [...this.responses.values()].reduce((sum, record) => sum + record.size, 0) + info.size >
        2 * AUDIO_BYTES
    )
      throw new Error("The media export exceeds the available workspace transfer capacity.");
    const id = randomUUID(),
      file = path.join(this.options.directory, `media-${id}.bin`);
    try {
      await copyFile(selected.file, file);
      this.assertSession(session);
      const copied = await stat(file);
      if (copied.size !== info.size)
        throw new Error("The source media changed while preparing the export.");
      this.responses.set(id, { session: session.id, file, size: info.size, touched: Date.now() });
      return { id, size: info.size, name: selected.name, mimeType: selected.mimeType };
    } catch (error) {
      await rm(file, { force: true });
      throw error;
    }
  }
  async mediaCommand(session, operation, payload) {
    const owner = this.owner();
    if (operation === "notes.export")
      return this.options.exports.noteExport(owner, payload.noteId, payload.format);
    if (operation === "transcripts.export")
      return this.options.exports.transcriptExport(
        owner,
        payload.noteId,
        payload.format,
        payload.source
      );
    if (operation === "media.history.open")
      return this.mediaSnapshot(session, this.options.media.historyMedia(owner, payload.id));
    if (operation === "media.note.open")
      return this.mediaSnapshot(session, this.options.media.noteMedia(owner, payload));
    if (operation === "media.history.attach") {
      owner.assertRemoteHistoryWrite(true);
      const upload = this.owned(this.uploads, payload.fileId, session);
      if (upload.kind !== "audio" || !upload.finished || upload.inUse)
        throw new Error("Finish the recording upload first.");
      upload.inUse = true;
      try {
        const bytes = await readFile(upload.file);
        this.assertSession(session);
        if (!owner.databaseManager.getTranscriptionById(payload.id))
          throw new Error("The original history entry is unavailable.");
        const result = owner.saveRecordingAudio(payload.id, bytes, payload.metadata);
        return { success: result.success };
      } finally {
        upload.inUse = false;
        await this.removeUpload(payload.fileId, upload);
      }
    }
    if (operation === "media.url-cancel") {
      const entries = payload.downloadId
        ? [[payload.downloadId, session.downloads.get(payload.downloadId)]]
        : [...session.downloads];
      let requested = 0;
      for (const [, controller] of entries)
        if (controller) {
          controller.abort();
          requested++;
        }
      return { success: requested > 0 };
    }
    if (operation === "media.url-import") {
      if (session.downloads.has(payload.downloadId))
        throw new Error("Observe the original URL download instead of submitting it again.");
      const controller = new AbortController();
      session.downloads.set(payload.downloadId, controller);
      let original;
      try {
        original = await this.options.downloadAudio(
          payload.url,
          (progress) =>
            this.publish(session, "url-download-progress", {
              ...progress,
              downloadId: payload.downloadId,
            }),
          controller.signal
        );
        this.assertSession(session);
        controller.signal.throwIfAborted();
        const info = await stat(original.tempPath);
        if (
          !info.isFile() ||
          info.size < 1 ||
          info.size > AUDIO_BYTES ||
          [...this.uploads.values()].reduce((sum, upload) => sum + upload.size, 0) + info.size >
            2 * AUDIO_BYTES
        )
          throw new Error("The downloaded audio exceeds the workspace transfer limit.");
        const id = randomUUID(),
          directory = path.join(this.options.directory, `upload-${id}`),
          file = path.join(directory, "input" + path.extname(original.tempPath));
        await mkdir(directory);
        try {
          await copyFile(original.tempPath, file);
          this.assertSession(session);
          controller.signal.throwIfAborted();
          this.uploads.set(id, {
            session: session.id,
            kind: "audio",
            directory,
            file,
            name: path.basename(original.tempPath),
            size: info.size,
            received: info.size,
            finished: true,
            inUse: false,
            touched: Date.now(),
          });
        } catch (error) {
          await rm(file, { force: true });
          await rmdir(directory);
          throw error;
        }
        return {
          success: true,
          fileId: id,
          title: original.title,
          sizeBytes: info.size,
          durationSeconds: original.durationSeconds,
        };
      } finally {
        session.downloads.delete(payload.downloadId);
        if (original) await rm(original.tempPath, { force: true });
      }
    }
    throw new Error("Unsupported media operation.");
  }
  dispatch(consumer, operation, input) {
    const pending = this.dispatchCurrent(consumer, operation, input);
    this.pending.add(pending);
    void pending.then(
      () => this.pending.delete(pending),
      () => this.pending.delete(pending)
    );
    return pending;
  }
  async dispatchCurrent(consumer, operation, input) {
    if (this.stopped || !consumer) throw new Error("OpenWhispr's PC session ended.");
    if (operation === "workspace.open") {
      await this.prune();
      if (this.sessions.size >= 64) throw new Error("Close unused OpenWhispr workspace sessions.");
      const context = await this.owner().getWorkspaceContext(),
        id = randomUUID(),
        events = new EventEmitter();
      const session = {
        id,
        consumer,
        identity: identityKey(context),
        closed: false,
        touched: Date.now(),
        events: [],
        eventBytes: 0,
        cursor: 0,
        evicted: 0,
        emitter: events,
        workflows: new Set(),
        downloads: new Map(),
      };
      session.namespace = createHash("sha256")
        .update(JSON.stringify([this.targetRef, consumer, context.accountId]))
        .digest("hex");
      session.requester = {
        id: `remote:${consumer}:${id}`,
        onClose: (callback) => {
          events.once("closed", callback);
          return () => events.removeListener("closed", callback);
        },
        isClosed: () => session.closed,
        publish: (name, data) => this.publish(session, name, data),
      };
      this.sessions.set(id, session);
      return { id, namespace: session.namespace, context };
    }
    const session = this.session(consumer, input.sessionId);
    if (operation === "workspace.inspect")
      return this.storeResponse(session, await this.owner().getWorkspaceContext());
    if (operation === "workspace.close") {
      await this.closeSession(session);
      return { closed: true };
    }
    if (operation === "workspace.events")
      return this.storeResponse(session, {
        cursor: session.cursor,
        missed: input.cursor < session.evicted,
        events: session.events
          .filter((event) => event.cursor > input.cursor)
          .map(({ bytes: _bytes, ...event }) => event),
      });
    if (operation === "upload") return this.upload(session, input);
    if (operation === "meeting.audio") return this.meeting().audio(session, input);
    if (operation === "meeting.state")
      return this.storeResponse(session, this.meeting().state(session, input.captureRequestId));
    if (operation === "response.release") {
      const record = this.owned(this.responses, input.id, session);
      await rm(record.file, { force: true });
      this.responses.delete(input.id);
      return { released: true };
    }
    if (operation === "response.read") {
      const record = this.owned(this.responses, input.id, session);
      if (!Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset >= record.size)
        throw new Error("Invalid response offset.");
      record.touched = Date.now();
      const file = await open(record.file, "r");
      try {
        const bytes = Buffer.alloc(Math.min(CHUNK_BYTES, record.size - input.offset));
        const result = await file.read(bytes, 0, bytes.length, input.offset);
        this.assertSession(session);
        return {
          offset: input.offset,
          nextOffset: input.offset + result.bytesRead,
          size: record.size,
          data: bytes.subarray(0, result.bytesRead).toString("base64"),
        };
      } finally {
        await file.close();
      }
    }
    const requestKey = `${session.id}:${input.commandId}`;
    if (operation === "request.read") {
      const request = this.requests.get(requestKey);
      return request ? { phase: request.phase, ...(request.outcome || {}) } : { phase: "unknown" };
    }
    const schema =
      businessSchemas[operation] ||
      workflowSchemas[operation] ||
      mediaSchemas[operation] ||
      meetingSchemas[operation];
    if (!schema) throw new Error("This operation is not available in the remote workspace.");
    if (this.requests.has(requestKey))
      throw new Error("Observe the original command; it must not be resubmitted.");
    if (this.requests.size >= 512) {
      for (const [key, previous] of this.requests) {
        if (previous.phase !== "running") this.requests.delete(key);
        if (this.requests.size < 512) break;
      }
      if (this.requests.size >= 512)
        throw new Error("Wait for running workspace commands to finish before starting more work.");
    }
    if ((input.payload !== undefined) === (input.payloadId !== undefined))
      throw new Error("Choose one command payload source.");
    let payload = input.payload;
    if (input.payloadId) {
      const upload = this.owned(this.uploads, input.payloadId, session);
      if (!upload.finished || upload.inUse || upload.kind !== "payload")
        throw new Error("Finish the command payload first.");
      upload.inUse = true;
      try {
        payload = schema.parse(JSON.parse(await readFile(upload.file, "utf8")));
      } finally {
        await this.removeUpload(input.payloadId, upload);
      }
    }
    this.assertSession(session);
    const request = { session: session.id, phase: "running", touched: Date.now() };
    this.requests.set(requestKey, request);
    request.work = (async () => {
      try {
        let result;
        const row = catalog.find((item) => item.operation === operation);
        if (row) {
          if (operation === "history.save" || operation === "analytics.record")
            this.owner().assertRemoteHistoryWrite();
          result = await this.owner().invokeWorkspace(
            operation,
            row.parameters.map((name) => payload[name])
          );
        } else if (mediaSchemas[operation])
          result = await this.mediaCommand(session, operation, payload);
        else if (meetingSchemas[operation]) {
          if (operation === "meeting.prepare") {
            await this.prepareMeeting(session);
            result = {
              success: true,
              systemAudioMode: "unsupported",
              systemAudioStrategy: "unsupported",
            };
          } else if (operation === "meeting.start")
            result = await this.meeting().start(session, payload);
          else if (operation === "meeting.stop")
            result = await this.meeting().stop(session, payload.captureRequestId);
          else if (operation === "meeting.cancel")
            result = await this.meeting().stop(session, payload.captureRequestId, true);
          else result = this.meeting().configure(session, payload);
        } else {
          let audio;
          const body =
            operation === "workflow.ai-access" ? {} : { ...payload, requestId: input.requestId };
          const control = operation === "workflow.cancel" || operation === "workflow.detach";
          if (control && !session.workflows.has(input.requestId)) {
            result =
              operation === "workflow.cancel"
                ? { requested: false, jobs: [] }
                : { detached: false };
            request.outcome = await this.storeResponse(session, result);
            request.phase = "completed";
            return;
          }
          if (operation !== "workflow.ai-access" && !control)
            session.workflows.add(input.requestId);
          if (operation === "workflow.recording-append" || operation === "workflow.transcribe") {
            const bytes = Buffer.from(payload.data, "base64");
            const limit = operation === "workflow.recording-append" ? CHUNK_BYTES : PAYLOAD_BYTES;
            if (
              !bytes.length ||
              bytes.length > limit ||
              bytes.toString("base64") !== payload.data ||
              (operation === "workflow.recording-append" &&
                payload.offset + bytes.length > AUDIO_BYTES)
            )
              throw new Error("Invalid captured audio bytes or recording size.");
            delete body.data;
            body.audio = bytes;
          }
          if (operation === "workflow.transcribe-file") {
            audio = this.owned(this.uploads, payload.fileId, session);
            if (audio.kind !== "audio" || !audio.finished || audio.inUse)
              throw new Error("Finish a new audio upload first.");
            audio.inUse = true;
            delete body.fileId;
            body.filePath = audio.file;
            body.originalName = audio.name;
          }
          try {
            result = await this.options.workflows[workflowCommands[operation]]({
              payload: body,
              requester: session.requester,
            });
          } finally {
            if (audio) {
              audio.inUse = false;
              if (audio.releaseRequested || session.closed)
                await this.removeUpload(payload.fileId, audio);
            }
          }
        }
        request.outcome = await this.storeResponse(session, result);
        request.phase = "completed";
      } catch (error) {
        request.phase = "failed";
        request.outcome = {
          ...ipcErrorFields(error),
          code: error.code || error.reasonCode || "OPENWHISPR_COMMAND_FAILED",
        };
      }
      request.touched = Date.now();
    })();
    return { commandId: input.commandId };
  }
  async removeUpload(id, upload) {
    this.uploads.delete(id);
    await rm(upload.file, { force: true });
    await rmdir(upload.directory).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  async closeSession(session) {
    if (session.closed || session.closing) return;
    // Refuse new commands first. The captured recording owner can still retain
    // received audio and request cancellation before its requester is retired.
    session.closing = true;
    await this.meetings?.closeSession(session);
    session.closed = true;
    session.emitter.emit("closed");
    for (const controller of session.downloads.values()) controller.abort();
    for (const requestId of session.workflows)
      await this.options.workflows["openwhispr.ai.detach"]({
        payload: { requestId },
        requester: session.requester,
      });
    for (const [id, record] of this.uploads)
      if (record.session === session.id) {
        if (record.inUse) record.releaseRequested = true;
        else await this.removeUpload(id, record);
      }
    for (const [id, record] of this.responses)
      if (record.session === session.id) {
        this.responses.delete(id);
        await rm(record.file, { force: true });
      }
    for (const [id, record] of this.requests)
      if (record.session === session.id && record.phase !== "running") this.requests.delete(id);
    this.sessions.delete(session.id);
  }
  async prune() {
    const cutoff = Date.now() - RETENTION_MS;
    for (const session of this.sessions.values())
      if (session.touched < cutoff) await this.closeSession(session);
    for (const [id, record] of this.requests)
      if (record.phase !== "running" && record.touched < cutoff) this.requests.delete(id);
    for (const [id, record] of this.responses)
      if (record.touched < cutoff) {
        this.responses.delete(id);
        await rm(record.file, { force: true });
      }
    for (const [id, upload] of this.uploads)
      if (!upload.inUse && upload.touched < Date.now() - UPLOAD_IDLE_MS)
        await this.removeUpload(id, upload);
  }
  async close() {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe();
    this.meetings?.close();
    await Promise.allSettled([...this.pending]);
    await Promise.all([...this.sessions.values()].map((session) => this.closeSession(session)));
    if (this.targetRef)
      await this.services.integration
        .unregisterProvider({ targetRef: this.targetRef })
        .catch(() => undefined);
  }
}
