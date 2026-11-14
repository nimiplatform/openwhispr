import type { RemoteWorkspace } from "./client";
import { DEFAULT_SYSTEM_AUDIO_ACCESS } from "../utils/systemAudioAccess";

type Capture = {
  id: string;
  sent: number;
  pending: Uint8Array[];
  pendingBytes: number;
  queuedBytes: number;
  chain: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  error?: Error;
  closed: boolean;
};
export function remoteMeetingAPI(binding: RemoteWorkspace) {
  const captures = new Map<string, Capture>();
  let active: string | undefined;
  const fail = (capture: Capture, error: unknown) => {
    if (capture.error) return;
    capture.error = error instanceof Error ? error : new Error(String(error));
    clearTimeout(capture.timer);
    capture.pending = [];
    capture.pendingBytes = 0;
    window.dispatchEvent(
      new CustomEvent("openwhispr-microphone-error", {
        detail: { error: capture.error.message, sessionId: capture.id },
      })
    );
  };
  const flush = (capture: Capture) => {
    clearTimeout(capture.timer);
    capture.timer = undefined;
    if (!capture.pendingBytes || capture.error) return;
    const bytes = new Uint8Array(capture.pendingBytes);
    let position = 0;
    for (const part of capture.pending) {
      bytes.set(part, position);
      position += part.length;
    }
    capture.pending = [];
    capture.pendingBytes = 0;
    capture.chain = capture.chain
      .then(async () => {
        if (capture.error) return;
        try {
          for (let offset = 0; offset < bytes.length; offset += 131072) {
            const chunk = bytes.subarray(offset, offset + 131072);
            const received = await binding.appendMicrophone(capture.id, capture.sent, chunk);
            if (received.received !== capture.sent + chunk.length)
              throw new Error("The microphone frame was not confirmed. It was not sent again.");
            capture.sent += chunk.length;
          }
        } catch (error) {
          fail(capture, error);
        }
      })
      .finally(() => {
        capture.queuedBytes -= bytes.length;
      });
  };
  const finish = async (id: string | undefined, cancel: boolean) => {
    if (!id) throw new Error("Choose the recording to stop.");
    const capture = captures.get(id);
    if (capture) {
      capture.closed = true;
      if (cancel) {
        clearTimeout(capture.timer);
        capture.pending = [];
        capture.pendingBytes = 0;
      } else flush(capture);
      await capture.chain;
      if (capture.error) {
        await binding.execute("meeting.cancel", { captureRequestId: id }).catch(() => undefined);
        throw capture.error;
      }
    }
    try {
      return await binding.execute(cancel ? "meeting.cancel" : "meeting.stop", {
        captureRequestId: id,
      });
    } finally {
      captures.delete(id);
      if (active === id) active = undefined;
    }
  };
  binding.signal.addEventListener(
    "abort",
    () => {
      for (const capture of captures.values()) {
        clearTimeout(capture.timer);
        capture.closed = true;
        capture.pending = [];
      }
      captures.clear();
      active = undefined;
    },
    { once: true }
  );
  return {
    checkSystemAudioAccess: async () => DEFAULT_SYSTEM_AUDIO_ACCESS,
    meetingTranscriptionPrepare: async () => binding.execute("meeting.prepare", {}),
    async meetingTranscriptionStart(options: Record<string, any>) {
      const id = options.sessionId;
      if (typeof id !== "string")
        throw new Error("The microphone recording has no request identity.");
      const capture: Capture = {
        id,
        sent: 0,
        pending: [],
        pendingBytes: 0,
        queuedBytes: 0,
        chain: Promise.resolve(),
        closed: false,
      };
      captures.set(id, capture);
      active = id;
      try {
        const result = await binding.execute<{ success: boolean }>("meeting.start", {
          captureRequestId: id,
          noteId: options.noteId,
          language: options.language || "",
          prompt: options.prompt || "",
          diarization: options.diarization === true,
        });
        if (!result.success) captures.delete(id);
        return result;
      } catch (error) {
        captures.delete(id);
        if (active === id) active = undefined;
        throw error;
      }
    },
    meetingTranscriptionSend(buffer: ArrayBuffer | ArrayBufferView, source: string, id: string) {
      const capture = captures.get(id);
      if (!capture || capture.closed || capture.error) return;
      if (source !== "mic") {
        fail(capture, new Error("This workspace captures only this device's microphone."));
        return;
      }
      const bytes = ArrayBuffer.isView(buffer)
        ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice()
        : new Uint8Array(buffer).slice();
      if (capture.queuedBytes + bytes.length > 2 * 1024 * 1024) {
        fail(
          capture,
          new Error(
            "The connection cannot keep up with microphone input. The PC retains only the part it received."
          )
        );
        return;
      }
      capture.pending.push(bytes);
      capture.pendingBytes += bytes.length;
      capture.queuedBytes += bytes.length;
      if (capture.pendingBytes >= 48000) flush(capture);
      else capture.timer ??= setTimeout(() => flush(capture), 1000);
    },
    meetingTranscriptionStop: (id?: string) => finish(id || active, false),
    meetingTranscriptionCancel: (id?: string) => finish(id || active, true),
    setMeetingSessionSpeakerConfig: (config: {
      sessionId: string;
      enabled: boolean;
      expectedCount?: number | null;
    }) =>
      binding.execute("meeting.configure", {
        captureRequestId: config.sessionId,
        enabled: config.enabled,
        expectedCount: config.expectedCount ?? null,
      }),
    onMeetingTranscriptionSegment: (callback: (value: unknown) => void) =>
      binding.subscribe("meeting-transcription-segment", callback),
    onMeetingTranscriptionFatalError(callback: (value: unknown) => void) {
      const report = (data: any) => {
        if (!data?.sessionId || data.sessionId === active) callback(data);
      };
      const remove = binding.subscribe("meeting-transcription-fatal-error", report);
      const local = (event: Event) => report((event as CustomEvent).detail);
      window.addEventListener("openwhispr-microphone-error", local);
      return () => {
        remove();
        window.removeEventListener("openwhispr-microphone-error", local);
      };
    },
  };
}
