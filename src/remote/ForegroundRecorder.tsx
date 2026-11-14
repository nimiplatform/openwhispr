import { useEffect, useRef, useState } from "react";
import AudioManager from "../helpers/audioManager";
import { prepareNimiAIWork } from "../services/nimiClient";
import { useSettingsStore } from "../stores/settingsStore";
import { recordCleanupFailure } from "../stores/cleanupFailureStore";
import { workspace } from "./context";
import { Button } from "../components/ui/button";

export function ForegroundRecorder() {
  const manager = useRef<AudioManager | null>(null);
  const alive = useRef(false);
  const [state, setState] = useState({ isRecording: false, isProcessing: false });
  const [preparing, setPreparing] = useState(false);
  const [text, setText] = useState("");
  const [preview, setPreview] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    alive.current = true;
    const binding = workspace(),
      audio = new AudioManager();
    manager.current = audio;
    audio.setCallbacks({
      onStateChange: (next: Partial<typeof state>) => {
        if (alive.current) setState((current) => ({ ...current, ...next }));
      },
      onError: (failure: any) => {
        if (alive.current)
          setError(failure.description || failure.message || failure.title || "Recording failed.");
      },
      onNoAudio: () => {
        if (alive.current) setMessage("No usable audio was captured.");
      },
      onPartialTranscript: (value: string) => {
        if (alive.current) setPreview(value);
      },
      onPreviewUnavailable: () => {
        if (alive.current)
          setMessage(
            "Live preview is unavailable; the recording can still be transcribed when you stop."
          );
      },
      onStreamingCommit: (value: string) => {
        if (alive.current && typeof value === "string") setPreview(value);
      },
      onTranslationFallback: () => {
        if (alive.current)
          setMessage("Translation was unavailable. The original transcript is retained.");
      },
      onTranscriptionComplete: async (result: any) => {
        if (!alive.current) return;
        setPreview("");
        setText(result.text || "");
        if (!result.text) {
          setMessage("No speech was transcribed.");
          return;
        }
        if (result.cleanupFailure) recordCleanupFailure(result.cleanupFailure);
        try {
          const current = await binding.inspect();
          if (!alive.current) return;
          useSettingsStore.setState({
            dataRetentionEnabled: current.retention.ready && current.retention.dataRetentionEnabled,
            audioRetentionDays: current.retention.audioRetentionDays,
          });
          if (!current.retention.ready) {
            setMessage(
              "Text is ready. PC history settings are not yet available, so it was not saved."
            );
            return;
          }
          const saved = await audio.saveTranscription(result.text, result.rawText ?? result.text, {
            clientTranscriptionId: result.clientTranscriptionId,
            ...(result.analyticsOccurredAt
              ? { analyticsOccurredAt: result.analyticsOccurredAt }
              : {}),
            ...(result.transcription
              ? { recognition: { transcript: result.transcription, chunks: result.chunks } }
              : {}),
          });
          if (alive.current)
            setMessage(
              !saved
                ? "Text is ready, but history could not be saved. Copy it before leaving."
                : current.retention.dataRetentionEnabled
                  ? "Saved in the original PC history."
                  : "Text is ready. History retention is off on the PC."
            );
        } catch (failure) {
          if (alive.current)
            setMessage(
              `Text is ready but was not confirmed saved. ${failure instanceof Error ? failure.message : String(failure)}`
            );
        }
      },
    });
    const stop = () => {
      alive.current = false;
      audio.cleanup();
    };
    binding.signal.addEventListener("abort", stop, { once: true });
    return () => {
      binding.signal.removeEventListener("abort", stop);
      stop();
      if (manager.current === audio) manager.current = null;
    };
  }, []);
  const start = async () => {
    const audio = manager.current;
    if (!audio || preparing || state.isRecording || state.isProcessing) return;
    setPreparing(true);
    setError("");
    setMessage("");
    setPreview("");
    try {
      await prepareNimiAIWork(workspace().signal);
      if (!alive.current) return;
      await audio.startRecording();
      if (!alive.current || manager.current !== audio) {
        audio.cancelRecording();
        audio.cleanup();
      }
    } catch (failure) {
      if (alive.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (alive.current) setPreparing(false);
    }
  };
  const cancel = () => {
    if (state.isRecording) manager.current?.cancelRecording();
    else manager.current?.cancelProcessing();
  };
  return (
    <section
      className="mb-5 space-y-3 rounded-xl border border-border p-4"
      aria-label="Foreground recording"
    >
      <div>
        <h2 className="font-semibold">Record on this device</h2>
        <p className="text-sm text-muted-foreground">
          Keep this workspace open while recording. Speech is processed on your connected PC using
          this App’s Nimi configuration; copying the result does not type into another app.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={preparing || state.isRecording || state.isProcessing}
          onClick={() => void start()}
        >
          {preparing ? "Preparing…" : "Record"}
        </Button>
        {state.isRecording && (
          <Button onClick={() => manager.current?.stopRecording()}>Stop and transcribe</Button>
        )}
        {(state.isRecording || state.isProcessing) && (
          <Button variant="outline" onClick={cancel}>
            Cancel
          </Button>
        )}
        {text && (
          <Button
            variant="outline"
            onClick={() =>
              void navigator.clipboard.writeText(text).then(
                () => setMessage("Copied to this device’s clipboard."),
                (failure) => setError(String(failure))
              )
            }
          >
            Copy text
          </Button>
        )}
      </div>
      {(state.isRecording || state.isProcessing) && (
        <p role="status" className="text-sm">
          {state.isRecording
            ? "Recording from this device’s microphone…"
            : "Transcribing and applying your text settings…"}
        </p>
      )}
      {preview && <p className="text-sm text-muted-foreground">{preview}</p>}
      {text && (
        <textarea
          className="min-h-24 w-full rounded-lg border border-border bg-background p-3"
          aria-label="Recorded text"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      )}
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
