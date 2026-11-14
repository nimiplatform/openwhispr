const { randomUUID } = require("node:crypto");
const { projectMeetingTranscript } = require("./nimiMeetingTranscript");
const { commitMeetingCapture } = require("./meetingCapturePersistence");
const { ipcErrorFields } = require("./ipcErrorFields");
const { broadcastToWindows } = require("./windowBroadcast");
const { cancelRecordingInference } = require("./cancelRecordingInference");

// The remote device supplies microphone PCM. The original PC finite-audio
// scheduler, inference, speaker tracking and note/media commit remain owners.
class RemoteMeetingController {
  constructor({ getOwner, openWork, publish, assertSession, prepare, now = Date.now }) {
    this.getOwner = getOwner;
    this.openWork = openWork;
    this.publish = publish;
    this.assertSession = assertSession;
    this.prepare = prepare;
    this.now = now;
    this.records = new Map();
    this.startTail = Promise.resolve();
    this.timer = setInterval(() => {
      void this.sweep();
    }, 1000);
    this.timer.unref?.();
  }
  key(session, requestId) {
    return session.id + ":" + requestId;
  }
  require(session, requestId) {
    const record = this.records.get(this.key(session, requestId));
    if (!record) throw new Error("Unknown microphone recording.");
    return record;
  }
  notify(owner, note) {
    broadcastToWindows("note-updated", note);
    owner.notifyVectorChanges();
    owner._asyncMirrorWrite(note);
  }
  start(session, input) {
    const key = this.key(session, input.captureRequestId);
    if (this.records.has(key))
      return Promise.reject(
        new Error("This recording was already started. Read its original outcome.")
      );
    const record = {
      session,
      requestId: input.captureRequestId,
      id: randomUUID(),
      noteId: input.noteId,
      phase: "queued",
      lastInput: this.now(),
      received: 0,
      segments: [],
      enabled: input.diarization === true,
      canceled: false,
    };
    this.records.set(key, record);
    const pending = this.startTail
      .then(() => this.startCurrent(record, input))
      .catch((error) => {
        if (record.canceled) return record.result;
        record.phase = "failed";
        record.result = { success: false, ...ipcErrorFields(error) };
        record.finishedAt = this.now();
        throw error;
      });
    this.startTail = pending.then(
      () => undefined,
      () => undefined
    );
    return pending;
  }
  async startCurrent(record, input) {
    const session = record.session;
    if (record.canceled) return record.result;
    await this.prepare(session);
    if (record.canceled) return record.result;
    for (const existing of this.records.values()) {
      if (existing === record) continue;
      if (["capturing", "starting"].includes(existing.phase)) {
        if (existing.session !== session)
          throw new Error("Another workspace is already recording a meeting.");
        await this.stop(
          existing.session,
          existing.requestId,
          true,
          "The previous recording view was replaced."
        );
      } else if (existing.phase === "processing") await existing.stopping;
    }
    this.assertSession(session);
    if (record.canceled) return record.result;
    const owner = this.getOwner();
    if (owner._activeMeetingNoteId != null)
      throw new Error("A meeting is already recording in the PC App.");
    const note = owner.databaseManager.getNote(input.noteId);
    if (!note || note.deleted_at) throw new Error("The recording note is unavailable.");
    if (note.transcript && !note.transcript.startsWith("["))
      throw new Error("Convert the existing legacy transcript on the PC before recording again.");
    if (Buffer.byteLength(input.prompt || "", "utf8") > 4096)
      throw new Error("The transcription dictionary prompt exceeds 4 KiB.");
    Object.assign(record, {
      owner,
      noteId: note.id,
      phase: "starting",
      lastInput: this.now(),
      expectedCount: input.numSpeakers ?? owner._resolveNoteExpectedSpeakerCount(note),
    });
    owner.remoteMeetingNotes ??= new Set();
    owner.remoteMeetingNotes.add(note.id);
    try {
      record.current = this.openWork(
        {
          requester: session.requester,
          payload: {
            requestId: record.id,
            language: input.language || "",
            prompt: input.prompt || "",
            diarization: record.enabled,
          },
        },
        {
          getDiarization: () => record.enabled,
          getMaxSpeakers: () => record.expectedCount,
          onResult: (chunk) => {
            if (record.canceled || ["completed", "failed", "canceled"].includes(record.phase))
              return;
            const segments = projectMeetingTranscript(chunk, record.id);
            if (segments.length) {
              const saved = owner.databaseManager.saveMeetingNoteResult(
                record.noteId,
                segments,
                null,
                chunk.speakerRepresentations
              );
              const persisted = new Map(
                JSON.parse(saved.note.transcript).map((segment) => [segment.id, segment])
              );
              for (let index = 0; index < segments.length; index++)
                segments[index] = persisted.get(segments[index].id);
              this.notify(owner, saved.note);
            }
            record.segments.push(...segments);
            for (const segment of segments)
              this.publish(session, "meeting-transcription-segment", {
                ...segment,
                type: "final",
                sessionId: record.requestId,
              });
          },
          onError: (error) => {
            this.publish(session, "meeting-transcription-fatal-error", {
              ...ipcErrorFields(error),
              sessionId: record.requestId,
            });
            void this.stop(session, record.requestId).catch(() => {});
          },
          onAbort: () => {
            if (!record.stopping) void this.stop(session, record.requestId, true).catch(() => {});
          },
        }
      );
      record.phase = "capturing";
      return {
        success: true,
        sessionId: record.requestId,
        recordingId: record.id,
        systemAudioMode: "unsupported",
        systemAudioStrategy: "unsupported",
      };
    } catch (error) {
      record.phase = "failed";
      record.result = { success: false, ...ipcErrorFields(error) };
      owner.remoteMeetingNotes.delete(note.id);
      throw error;
    }
  }
  audio(session, input) {
    const record = this.require(session, input.captureRequestId);
    if (record.phase !== "capturing")
      throw new Error("The original microphone recording has ended.");
    const bytes = Buffer.from(input.data, "base64");
    if (
      !bytes.length ||
      bytes.length > 131072 ||
      bytes.length % 2 ||
      bytes.toString("base64") !== input.data ||
      input.offset !== record.received ||
      record.received + bytes.length > 1024 * 1024 * 1024
    )
      throw new Error("Invalid microphone frame order or size.");
    record.current.work.push("mic", bytes);
    record.received += bytes.length;
    record.lastInput = this.now();
    return { received: record.received };
  }
  configure(session, input) {
    const record = this.require(session, input.captureRequestId);
    if (!["capturing", "processing"].includes(record.phase))
      throw new Error("The recording has ended.");
    record.enabled = input.enabled;
    record.expectedCount = input.expectedCount ?? null;
    return {
      success: true,
      sessionId: record.requestId,
      enabled: record.enabled,
      expectedCount: record.expectedCount,
    };
  }
  state(session, requestId) {
    const record = this.require(session, requestId);
    return {
      phase: record.phase,
      received: record.received,
      noteId: record.noteId,
      sessionId: record.requestId,
      ...(record.result || {}),
    };
  }
  async commit(record, status) {
    return commitMeetingCapture(
      record.owner,
      record.current,
      record.noteId,
      record.segments,
      record.id,
      status,
      (note) => this.notify(record.owner, note)
    );
  }
  cancelWork(record) {
    record.cancelTask ??= (async () => {
      try {
        record.cancellation = await cancelRecordingInference({
          preserve: async () => {
            await record.captureSaved;
            await this.commit(record, {
              status: "canceled",
              ...(record.cancelReason ? { error: record.cancelReason } : {}),
            });
          },
          cancel: () => record.current.cancel(),
        });
      } catch (error) {
        record.cancellation = { jobs: error.details?.jobs || [] };
        throw error;
      }
    })();
    return record.cancelTask;
  }
  async stop(session, requestId, cancel = false, reason = undefined) {
    const record = this.require(session, requestId);
    if (record.phase === "queued") {
      record.canceled = true;
      record.phase = "canceled";
      record.finishedAt = this.now();
      record.result = { success: false, reason: "canceled" };
      return record.result;
    }
    if (record.publicationStarted) return record.stopping;
    if (cancel && !record.canceled) {
      record.canceled = true;
      record.cancelReason = reason;
      if (record.current && record.phase === "processing")
        void this.cancelWork(record).catch(() => {});
    }
    if (record.stopping) return record.stopping;
    if (["completed", "canceled", "failed"].includes(record.phase)) return record.result;
    record.phase = "processing";
    record.stopping = (async () => {
      try {
        record.captureSaved = this.commit(record, { status: "processing" });
        await record.captureSaved;
        if (record.canceled) {
          await this.cancelWork(record);
          record.phase = "canceled";
          record.result = {
            success: false,
            reason: "canceled",
            mediaRetained: record.current.mediaCommitted === true,
            jobs: record.cancellation.jobs,
          };
          return record.result;
        }
        const recognition = await record.current.work.finish();
        if (record.canceled) {
          await this.cancelWork(record);
          record.phase = "canceled";
          record.result = {
            success: false,
            reason: "canceled",
            mediaRetained: record.current.mediaCommitted === true,
            jobs: record.cancellation?.jobs || [],
          };
          return record.result;
        }
        record.current.assertCurrent();
        record.segments.sort((a, b) => a.timestamp - b.timestamp);
        record.publicationStarted = true;
        await this.commit(record, { status: "completed" });
        record.phase = "completed";
        record.result = {
          success: true,
          sessionId: record.requestId,
          transcript: recognition
            .filter((chunk) => chunk.transcript.status === "transcribed")
            .map((chunk) => chunk.transcript.text)
            .join("\n"),
          segments: record.segments,
          recognition,
        };
        return record.result;
      } catch (error) {
        if (record.canceled) {
          try {
            await this.cancelWork(record);
          } catch (cancelError) {
            error = cancelError;
          }
          record.phase = "failed";
          record.result = {
            success: false,
            reason: "cancel-incomplete",
            ...ipcErrorFields(error),
            jobs: record.cancellation?.jobs || [],
          };
        } else {
          try {
            await this.commit(record, { status: "failed", error: error.message });
          } catch {
            /* An ended account cannot receive a late write. */
          }
          record.phase = "failed";
          record.result = { success: false, ...ipcErrorFields(error) };
        }
        return record.result;
      } finally {
        await record.current.close();
        record.owner.remoteMeetingNotes.delete(record.noteId);
        record.finishedAt = this.now();
      }
    })();
    return record.stopping;
  }
  async sweep() {
    for (const [key, record] of this.records)
      if (record.finishedAt && this.now() - record.finishedAt > 30 * 60 * 1000)
        this.records.delete(key);
    for (const record of this.records.values()) {
      const limit = record.received ? 30000 : 120000;
      if (record.phase === "capturing" && this.now() - record.lastInput > limit) {
        this.publish(record.session, "meeting-transcription-fatal-error", {
          error:
            "Microphone input stopped arriving. The captured part is being retained; start a new recording after reconnecting.",
          sessionId: record.requestId,
        });
        void this.stop(
          record.session,
          record.requestId,
          true,
          "Microphone input connection ended."
        ).catch(() => {});
      }
    }
  }
  async closeSession(session) {
    for (const record of this.records.values())
      if (
        record.session === session &&
        ["queued", "capturing", "starting", "processing"].includes(record.phase)
      )
        await this.stop(session, record.requestId, true);
    for (const [key, record] of this.records)
      if (record.session === session) this.records.delete(key);
  }
  close() {
    clearInterval(this.timer);
  }
}

module.exports = { RemoteMeetingController };
