const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function load(t, result = { success: true, note: { id: 7 } }) {
  installBrowserGlobals(t);
  const calls = [];
  globalThis.__commitUpload = async (...args) => {
    calls.push(args);
    return result;
  };
  t.after(() => {
    delete globalThis.__commitUpload;
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-upload-commit-",
    mockModules: {
      "/nimiClient": "export const runNimiRequest=(...args)=>globalThis.__commitUpload(...args);",
    },
  });
  return { calls, ...(await vite.ssrLoadModule("/services/uploadNotes.ts")) };
}

test("upload commit sends identity and business labels, never renderer-authored transcript facts", async (t) => {
  const h = await load(t);
  const signal = new AbortController().signal;
  const result = await h.saveUploadNote({
    requestId: "upload-1",
    title: "Meeting",
    sourceName: "meeting.mp4",
    folderId: 3,
    text: "renderer text",
    segments: [{ text: "renderer text", start: 0, end: 2 }],
    durationSeconds: 999,
    diarization: { enabled: true, numSpeakers: 2 },
    signal,
  });
  assert.deepEqual(result, { success: true, note: { id: 7 } });
  assert.deepEqual(h.calls, [
    [
      "openwhispr.upload.commit-note",
      { requestId: "upload-1", title: "Meeting", sourceName: "meeting.mp4", folderId: 3 },
      signal,
    ],
  ]);
});

test("missing identity or cancellation refuses commit", async (t) => {
  const h = await load(t);
  await assert.rejects(h.saveUploadNote({ title: "Meeting" }), /identity/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(h.saveUploadNote({ requestId: "upload-1", signal: controller.signal }), {
    name: "AbortError",
  });
  assert.deepEqual(h.calls, []);
});

for (const result of [{ success: false }, { success: true }])
  test(`incomplete Host commit is not success: ${JSON.stringify(result)}`, async (t) => {
    const h = await load(t, result);
    await assert.rejects(h.saveUploadNote({ requestId: "upload-1" }), /not saved/);
  });

test("buildUploadTranscript anchors timestamps in epoch milliseconds and normalizes speaker ids", async (t) => {
  const { buildUploadTranscript } = await load(t);
  const anchorMs = 1_700_000_000_000;
  const transcript = buildUploadTranscript(
    [
      { text: "  Hello world.  ", start: 0, end: 4 },
      { text: "Named part.", start: 4.2, speaker: "Speaker 1" },
    ],
    anchorMs
  );

  assert.deepEqual(JSON.parse(transcript), [
    { text: "Hello world.", timestamp: anchorMs },
    { text: "Named part.", timestamp: anchorMs + 4200, speaker: "speaker_0" },
  ]);
});

test("the default anchor is the current epoch so later meeting appends share one base", async (t) => {
  const { buildUploadTranscript } = await load(t);

  const before = Date.now();
  const stored = JSON.parse(buildUploadTranscript([{ text: "Hi.", start: 1.5 }]));
  const after = Date.now();

  assert.ok(
    stored[0].timestamp >= before + 1500 && stored[0].timestamp <= after + 1500,
    `expected ${stored[0].timestamp} to sit 1.5s after an epoch-ms anchor in [${before}, ${after}]`
  );
});

test("unusable segments produce no transcript at all", async (t) => {
  const { buildUploadTranscript } = await load(t);

  assert.equal(buildUploadTranscript(undefined), undefined);
  assert.equal(buildUploadTranscript(null), undefined);
  assert.equal(buildUploadTranscript([]), undefined);
  assert.equal(
    buildUploadTranscript([
      { text: "   ", start: 0 },
      { text: "no start", start: NaN },
    ]),
    undefined
  );
});

test("segments persist the transcript even when diarization is off", async (t) => {
  const { buildUploadNoteMetadata } = await load(t);

  const anchorMs = 1_700_000_000_000;
  const { transcript, noteUpdates } = buildUploadNoteMetadata(
    { enabled: false, localModelsReady: false, numSpeakers: null },
    60,
    [{ text: "Hello.", start: 0, end: 2 }],
    anchorMs
  );

  assert.equal(transcript, JSON.stringify([{ text: "Hello.", timestamp: anchorMs }]));
  assert.equal(noteUpdates, null);
});

test("diarization metadata follows the insert separately from the transcript", async (t) => {
  const { buildUploadNoteMetadata } = await load(t);

  const anchorMs = 1_700_000_000_000;
  const { transcript, noteUpdates } = buildUploadNoteMetadata(
    { enabled: true, localModelsReady: true, numSpeakers: 2 },
    60,
    [{ text: "Hi.", start: 1, speaker: "Speaker 1" }],
    anchorMs
  );

  assert.equal(
    transcript,
    JSON.stringify([{ text: "Hi.", timestamp: anchorMs + 1000, speaker: "speaker_0" }])
  );
  assert.deepEqual(noteUpdates, { diarization_enabled: 1 });
});

test("provider speaker labels become meeting speaker ids", async (t) => {
  const { buildUploadTranscript } = await load(t);

  const stored = JSON.parse(
    buildUploadTranscript(
      [
        { text: "One.", start: 0, speaker: "B" },
        { text: "Two.", start: 1, speaker: "A" },
        { text: "Three.", start: 2, speaker: "B" },
        { text: "Four.", start: 3 },
      ],
      1_700_000_000_000
    )
  );
  assert.deepEqual(
    stored.map((segment) => segment.speaker),
    ["speaker_0", "speaker_1", "speaker_0", undefined]
  );
  assert.ok(stored.every((segment) => !("speakerName" in segment)));
});

test("a spoken segment without a start gives no timed transcript", async (t) => {
  const { buildUploadTranscript } = await load(t);

  assert.equal(
    buildUploadTranscript([
      { text: "First sentence.", start: 0 },
      { text: "Second sentence.", start: NaN },
    ]),
    undefined
  );
  assert.equal(
    JSON.parse(
      buildUploadTranscript(
        [
          { text: "  ", start: NaN },
          { text: "Kept.", start: 2 },
        ],
        1_700_000_000_000
      )
    ).length,
    1,
    "a blank segment carries no words, so its missing start loses nothing"
  );
});

test("upload titles fall back to the transcript, then the file name", async (t) => {
  const { uploadTitleFallback } = await load(t);

  assert.equal(uploadTitleFallback("one two three", "board.m4a"), "one two three");
  assert.equal(
    uploadTitleFallback("one two three four five six seven", "board.m4a"),
    "one two three four five six..."
  );
  assert.equal(uploadTitleFallback("   ", "board-meeting.m4a"), "board-meeting");
});
