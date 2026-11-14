const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { cancelRecordingInference } = require("../../src/helpers/cancelRecordingInference");
const { NimiMeetingAudio } = require("../../src/helpers/nimiMeetingAudio");

test("failed capture preservation cannot skip the actual inference cancellation request", async () => {
  let canceled = 0;
  await assert.rejects(
    cancelRecordingInference({
      preserve: async () => {
        throw new Error("disk save failed");
      },
      cancel: async () => {
        canceled++;
        return { jobs: [{ jobId: "original-job", stopOutcome: "confirmed" }] };
      },
    }),
    (error) => {
      assert.match(error.message, /disk save failed/);
      assert.deepEqual(error.details.jobs, [{ jobId: "original-job", stopOutcome: "confirmed" }]);
      return true;
    }
  );
  assert.equal(canceled, 1);
});

test("preservation failure and an unconfirmed cancellation both remain visible", async () => {
  await assert.rejects(
    cancelRecordingInference({
      preserve: async () => {
        throw new Error("SQLite busy");
      },
      cancel: async () => ({ jobs: [{ jobId: "original-job", stopOutcome: "unconfirmed" }] }),
    }),
    (error) => {
      assert.match(error.message, /SQLite busy/);
      assert.match(error.message, /not confirmed/);
      assert.equal(error.code, "NIMI_AUDIO_CANCEL_UNCONFIRMED");
      assert.equal(error.details.jobs[0].stopOutcome, "unconfirmed");
      return true;
    }
  );
});

test("a failed first note commit cannot cache paths that its cleanup removed", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ow-retention-cache-test-"));
  const previous = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "./appData") return { getAppDataDirectory: () => directory };
    return previous.call(this, request, parent, isMain);
  };
  const { commitMeetingCapture } = require("../../src/helpers/meetingCapturePersistence");
  const work = new NimiMeetingAudio({
    root: directory,
    transcribe: async () => {
      throw new Error("No inference belongs to this preservation test");
    },
    assertCurrent() {},
    signal: new AbortController().signal,
    onResult() {},
    onError() {},
  });
  const pcm = Buffer.alloc(200, 7);
  work.push("mic", pcm, 123000);
  const current = { work, assertCurrent() {} };
  let attempts = 0,
    first,
    saved;
  const owner = {
    databaseManager: {
      saveMeetingNoteResult(_id, _segments, recording) {
        if (++attempts === 1) {
          first = recording;
          throw new Error("temporary write failure");
        }
        saved = recording;
        return { note: { id: 1 } };
      },
    },
  };
  try {
    await assert.rejects(
      commitMeetingCapture(owner, current, 1, [], "recording", { status: "processing" }, () => {}),
      /temporary write failure/
    );
    assert.equal(current.retainedMedia, undefined);
    assert.equal(fs.existsSync(path.join(directory, first.tracks[0].path)), false);
    await commitMeetingCapture(owner, current, 1, [], "recording", { status: "failed" }, () => {});
    const audio = fs.readFileSync(path.join(directory, saved.tracks[0].path));
    assert.notEqual(saved.tracks[0].path, first.tracks[0].path);
    assert.equal(audio.length, pcm.length + 44);
    assert.deepEqual(audio.subarray(44), pcm);
    assert.equal(current.mediaCommitted, true);
  } finally {
    Module._load = previous;
    await work.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
