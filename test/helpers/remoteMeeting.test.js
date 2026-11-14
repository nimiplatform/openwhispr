const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { NimiMeetingAudio } = require("../../src/helpers/nimiMeetingAudio");
let appRoot;
const load = Module._load;
Module._load = function (name, parent, isMain) {
  if (name === "electron") return { BrowserWindow: { getAllWindows: () => [] } };
  if (name === "./appData") return { getAppDataDirectory: () => appRoot };
  return load.call(this, name, parent, isMain);
};
const { RemoteMeetingController } = require("../../src/helpers/remoteMeeting");
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
function fixture(t, options = {}) {
  appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ow-remote-meeting-test-"));
  const directory = appRoot,
    updates = [],
    events = [],
    session = { id: "view-a", requester: {} };
  let active = true,
    cancels = 0,
    time = 1000;
  const check = () => {
    if (!active) throw new Error("PC account replaced");
  };
  const owner = {
    _activeMeetingNoteId: null,
    remoteMeetingNotes: new Set(),
    _resolveNoteExpectedSpeakerCount: () => null,
    notifyVectorChanges() {},
    _asyncMirrorWrite() {},
    databaseManager: {
      getNote: (id) => ({ id, transcript: "[]" }),
      saveMeetingNoteResult(id, segments, recording) {
        if (options.failSave) throw new Error("disk unavailable");
        updates.push({ id, segments, recording });
        return { note: { id, transcript: JSON.stringify(segments) } };
      },
    },
  };
  const controller = new RemoteMeetingController({
    getOwner: () => owner,
    assertSession: check,
    prepare: options.prepare || (async () => {}),
    now: () => time,
    publish: (_session, name, value) => events.push({ name, value }),
    openWork: (_input, callbacks) => {
      const lifetime = new AbortController();
      const work = new NimiMeetingAudio({
        root: directory,
        signal: lifetime.signal,
        assertCurrent: check,
        transcribe:
          options.transcribe ||
          (async () => ({
            transcript: {
              status: "transcribed",
              text: "actual aligned fixture",
              words: [{ text: "actual aligned fixture", startSeconds: 0, endSeconds: 0.001 }],
            },
          })),
        onResult: callbacks.onResult,
        onError: callbacks.onError,
      });
      return {
        work,
        assertCurrent: check,
        close: () => work.close(),
        cancel: async () => {
          cancels++;
          lifetime.abort();
          return { jobs: [{ jobId: "finite-original", stopOutcome: "confirmed" }] };
        },
      };
    },
  });
  t.after(async () => {
    await controller.closeSession(session);
    controller.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return {
    controller,
    session,
    owner,
    updates,
    events,
    directory,
    cancelCount: () => cancels,
    replace: () => {
      active = false;
    },
    advance: (milliseconds) => {
      time += milliseconds;
    },
  };
}
test("remote meeting sends ordered PCM through the original finite scheduler and retains original bytes", async (t) => {
  const f = fixture(t),
    pcm = Buffer.alloc(200, 7);
  const started = await f.controller.start(f.session, { captureRequestId: "capture", noteId: 41 });
  assert.notEqual(started.recordingId, "capture");
  assert.deepEqual(
    f.controller.audio(f.session, {
      captureRequestId: "capture",
      offset: 0,
      data: pcm.toString("base64"),
    }),
    { received: 200 }
  );
  assert.throws(
    () => f.controller.audio(f.session, { captureRequestId: "capture", offset: 0, data: "AAA=" }),
    /frame order/
  );
  assert.throws(
    () =>
      f.controller.audio(
        { id: "view-b" },
        { captureRequestId: "capture", offset: 200, data: "AAA=" }
      ),
    /Unknown/
  );
  const result = await f.controller.stop(f.session, "capture");
  assert.equal(result.success, true);
  assert.equal(result.transcript, "actual aligned fixture");
  assert.equal(result.segments[0].clockBasis, "arrival");
  assert.equal(f.updates.at(-1).recording.status, "completed");
  assert.equal(
    f.updates.every((row) => row.id === 41),
    true
  );
  assert.deepEqual(
    fs.readFileSync(path.join(f.directory, f.updates.at(-1).recording.tracks[0].path)).subarray(44),
    pcm
  );
  assert.equal(f.owner.remoteMeetingNotes.size, 0);
  assert.deepEqual(
    await f.controller.stop(f.session, "capture", true),
    result,
    "late cancel cannot rewrite a published result"
  );
});
test("canceling a queued start prevents preparation completion from opening any recording", async (t) => {
  const ready = deferred(),
    f = fixture(t, { prepare: () => ready.promise });
  const starting = f.controller.start(f.session, { captureRequestId: "queued", noteId: 41 });
  await Promise.resolve();
  const canceled = await f.controller.stop(f.session, "queued", true);
  ready.resolve();
  assert.deepEqual(await starting, canceled);
  assert.equal(f.owner.remoteMeetingNotes.size, 0);
  assert.equal(f.updates.length, 0);
});
test("a failed retained recording write still requests actual finite-job cancellation", async (t) => {
  const f = fixture(t, { failSave: true });
  await f.controller.start(f.session, { captureRequestId: "capture", noteId: 41 });
  f.controller.audio(f.session, {
    captureRequestId: "capture",
    offset: 0,
    data: Buffer.alloc(200).toString("base64"),
  });
  const result = await f.controller.stop(f.session, "capture", true);
  assert.equal(f.cancelCount(), 1);
  assert.equal(result.success, false);
  assert.equal(result.reason, "cancel-incomplete");
  assert.equal(result.jobs[0].stopOutcome, "confirmed");
  assert.match(result.error, /disk unavailable/);
});
test("an expired microphone lease retains partial source audio and ends the original capture", async (t) => {
  const f = fixture(t);
  await f.controller.start(f.session, { captureRequestId: "capture", noteId: 41 });
  f.controller.audio(f.session, {
    captureRequestId: "capture",
    offset: 0,
    data: Buffer.alloc(200).toString("base64"),
  });
  f.advance(31000);
  await f.controller.sweep();
  await f.controller.require(f.session, "capture").stopping;
  assert.equal(f.cancelCount(), 1);
  assert.equal(f.controller.state(f.session, "capture").phase, "canceled");
  assert.equal(f.updates.at(-1).recording.status, "canceled");
  assert.match(f.events.at(-1).value.error, /input stopped/);
});
test("a replaced PC account cannot open a recording after late preparation", async (t) => {
  const ready = deferred(),
    f = fixture(t, { prepare: () => ready.promise });
  const starting = f.controller.start(f.session, { captureRequestId: "capture", noteId: 41 });
  f.replace();
  ready.resolve();
  await assert.rejects(starting, /account replaced/);
  assert.equal(f.updates.length, 0);
});

test("a late finite result cannot write into a replacement PC account", async t => {
  const inference = deferred(), entered = deferred();
  const f = fixture(t, { transcribe: async () => { entered.resolve(); return inference.promise; } });
  await f.controller.start(f.session, { captureRequestId: "capture", noteId: 41 });
  f.controller.audio(f.session, { captureRequestId: "capture", offset: 0, data: Buffer.alloc(200).toString("base64") });
  const stopping = f.controller.stop(f.session, "capture");
  await entered.promise;
  const before = f.updates.length;
  f.replace();
  inference.resolve({ transcript: { status: "transcribed", text: "late fixture", words: [{ text: "late fixture", startSeconds: 0, endSeconds: .001 }] } });
  const result = await stopping;
  assert.equal(result.success, false); assert.equal(f.updates.length, before);
  assert.equal(f.events.some(event => event.name === "meeting-transcription-segment"), false);
});
