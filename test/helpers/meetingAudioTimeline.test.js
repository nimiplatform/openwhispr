const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  vm = require("node:vm");
const { createRequire } = require("node:module");
const createWatchdog = require("../../src/helpers/meetingSystemAudioWatchdog");
const createHandover = require("../../src/helpers/meetingSystemAudioHandover");
const micGate = require("../../src/helpers/meetingMicGate");
const ipcPath = path.join(__dirname, "../../src/helpers/ipcHandlers.js");
const source = fs.readFileSync(ipcPath, "utf8");
const watchdogs = new Set();
test.afterEach(() => {
  for (const watchdog of watchdogs) watchdog.stop();
  watchdogs.clear();
});
function section(from, to) {
  return source.slice(source.indexOf(from), source.indexOf(to));
}
function harness({ native = true } = {}) {
  let now = 0,
    onChunk;
  const ipc = {},
    buffers = [],
    capturedAt = [],
    observed = [],
    echo = [],
    aec = [],
    watchdogChunks = [];
  const capture = {
    start: async (callbacks) => {
      onChunk = callbacks.onChunk;
    },
    stop: async () => {},
  };
  const watchdog = createWatchdog({ now: () => now });
  watchdogs.add(watchdog);
  const recordChunk = watchdog.recordChunk;
  watchdog.recordChunk = (audible) => {
    watchdogChunks.push(audible);
    recordChunk(audible);
  };
  const context = {
    effectivePolicyManager: { getCurrent: () => ({ success: true, managed: false }) },
    app: { getVersion: () => "1.11.1" },
    productOperationAllowed: require("../../src/helpers/productPolicy").productOperationAllowed,
    meetingConnectionOptions: null,
    require: (specifier) => {
      const imported = createRequire(ipcPath)(specifier);
      return specifier === "./meetingAudioTimeline"
        ? () => imported({ now: () => now, wallNow: () => now })
        : imported;
    },
    Buffer,
    _audioFeaturePolicy: { failure: () => null, activeFailure: () => null },
    appVersion: "1.12.0",
    path,
    Date: { now: () => now },
    performance: { now: () => now },
    BrowserWindow: { fromWebContents: () => null },
    debugLogger: { warn() {}, debug() {}, error() {}, info() {} },
    meetingDetectionEngine: { recordMeetingAudioChunk: (_, buffer) => observed.push(buffer) },
    audioTapManager: native ? capture : {},
    meetingAecManager: {
      processSystemBuffer: (buffer) => {
        aec.push(buffer);
        return true;
      },
    },
    meetingSystemAudioWatchdog: watchdog,
    meetingSystemAudioHandover: createHandover(),
    meetingEchoLeakDetector: {
      recordSystemChunk: (buffer) => echo.push(buffer),
      isSystemSpeaking: () => false,
    },
    meetingAecEnabled: true,
    flushPendingMeetingMicChunks() {},
    meetingSystemAudioHeard: false,
    meetingNimi: {
      work: {
        push: (_source, buffer, at) => {
          buffers.push(buffer);
          capturedAt.push(at);
        },
      },
    },
    ...micGate,
    MEETING_MIC_BLEED_LOOKBACK_MS: 0,
    meetingMicStatsLogCount: 0,
    MEETING_MIC_STATS_LOG_LIMIT: 0,
    ipcMain: { on: (channel, handler) => (ipc[channel] = handler) },
    capture,
  };
  vm.createContext(context);
  vm.runInContext(
    `
    ${section("const dispatchMeetingAudioBuffer =", "const stopMeetingAec =")}
    ${section("const sendMeetingAudio =", "// The Windows helper reports capture_silent")}
    ${section("const startManagedMeetingSystemAudio =", "const fallBackToMicOnly =")}
    globalThis.dispatchMicAudio = (buffer, capturedAt) =>
      dispatchMeetingAudioBuffer(buffer, "mic", false, capturedAt);
    globalThis.startCapture = () => startManagedMeetingSystemAudio({ sender: {} }, capture, "warning");
  `,
    context
  );
  return {
    context,
    watchdog,
    watchdogChunks,
    buffers,
    capturedAt,
    observed,
    echo,
    aec,
    at: (value) => {
      now = value;
    },
    start: context.startCapture,
    chunk: (durationMs = 100, silent = false) =>
      onChunk(Buffer.alloc(durationMs * 48, silent ? 0 : 1)),
    restart: async () => {
      watchdog.reportDeviceInvalidated();
      await new Promise(setImmediate);
    },
  };
}
const bytes = (buffers) => buffers.reduce((total, buffer) => total + buffer.length, 0);

test("real watchdog recovery preserves the missing seconds for the Nimi meeting input", async () => {
  const run = harness();
  await run.start();
  run.watchdog.start({ systemAudioStrategy: "native", watchesDelivery: true });
  run.chunk();
  run.watchdog.tick();
  for (const at of [2000, 4000, 6000, 8000]) {
    run.at(at);
    run.watchdog.tick();
  }
  await new Promise(setImmediate);
  run.at(8250);
  run.chunk();
  // Chunk starts at 8.25s: 0.1s recorded + 8.15s missing + 0.1s recovered.
  for (const buffers of [run.buffers]) {
    assert.equal(bytes(buffers), 400800);
    assert.ok(buffers.slice(1, -1).every((buffer) => buffer.every((value) => value === 0)));
    assert.ok(buffers.every((buffer) => buffer.length <= 48000));
  }
  assert.equal(run.observed.length, 2);
  assert.equal(run.watchdogChunks.length, 2);
  assert.equal(run.echo.length, 2);
  assert.equal(run.aec.length, 2);
  run.watchdog.stop();
});

test("normal jitter, buffered bursts and actual silence never insert synthetic audio", async () => {
  const run = harness();
  await run.start();
  run.chunk();
  run.at(2500);
  run.chunk(1000, true);
  run.chunk(1500);
  assert.equal(bytes(run.buffers), 124800);
  assert.equal(run.buffers.length, 3);
});

test("repeated recovery pads only the remaining deficit and a new capture resets the timeline", async () => {
  const run = harness();
  await run.start();
  run.watchdog.start({ systemAudioStrategy: "native", watchesDelivery: true });
  run.chunk();
  run.at(2000);
  await run.restart();
  run.at(2200);
  run.chunk(100, true);
  run.at(3000);
  await run.restart();
  run.at(3500);
  run.chunk();
  assert.equal(bytes(run.buffers), 172800);
  run.watchdog.stop();
  await run.start();
  run.at(100000);
  run.chunk();
  assert.equal(bytes(run.buffers), 177600);
});

test("a restart before the first packet does not move the first-packet anchor", async () => {
  const run = harness();
  await run.start();
  run.watchdog.start({ systemAudioStrategy: "native", watchesDelivery: true });
  run.at(2000);
  await run.restart();
  run.at(3000);
  run.chunk();
  assert.equal(bytes(run.buffers), 4800);
  assert.equal(run.capturedAt[0], 3000);
});

test("other native platform helpers keep their existing idle-gap behavior", async () => {
  const run = harness({ native: false });
  await run.start();
  run.watchdog.start({ systemAudioStrategy: "wasapi-loopback" });
  run.chunk();
  run.at(10000);
  await run.restart();
  run.chunk();
  assert.equal(bytes(run.buffers), 9600);
});

test("restarts without packets are padded only once when audio finally arrives", async () => {
  const run = harness();
  await run.start();
  run.watchdog.start({ systemAudioStrategy: "native", watchesDelivery: true });
  run.chunk();
  run.at(2000);
  await run.restart();
  run.at(12000);
  await run.restart();
  run.at(15000);
  run.chunk();
  run.chunk();
  assert.equal(bytes(run.buffers), 729600);
  assert.equal(run.observed.length, 3);
});

test("a long recovery uses bounded reusable silence rather than a gap-sized allocation", async () => {
  const run = harness();
  await run.start();
  run.watchdog.start({ systemAudioStrategy: "native", watchesDelivery: true });
  run.chunk();
  run.at(2000);
  await run.restart();
  run.at(3600000);
  run.chunk();
  assert.equal(bytes(run.buffers), 172804800);
  const silence = run.buffers.slice(1, -1);
  assert.ok(silence.every((buffer) => buffer.length <= 48000));
  assert.equal(new Set(silence.map((buffer) => buffer.buffer)).size, 1);
});

test("a meeting restriction drops native audio before transcription, speaker analysis or disk capture", async () => {
  const h = harness();
  await h.start();
  h.context._audioFeaturePolicy.activeFailure = () => ({
    code: "POLICY_MEETING_RECORDING_DISABLED",
  });
  h.chunk();
  assert.equal(bytes(h.buffers), 0);
  assert.equal(bytes(h.observed), 0);
});
