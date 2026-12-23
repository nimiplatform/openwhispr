import NIMI_SLOTS from "../constants/nimiSlots.json" with { type: "json" };

// Check the current selection before capture and again when a meeting chunk
// is about to leave the App. The model can change during a long recording.
export async function requireNimiTranscriptionModel(aiConfig, signal) {
  signal?.throwIfAborted();
  let snapshot;
  try {
    snapshot = await aiConfig.get({ slotId: NIMI_SLOTS.transcribe });
  } catch (cause) {
    signal?.throwIfAborted();
    throw transcriptionUnavailable(cause);
  }
  signal?.throwIfAborted();
  if (
    !snapshot.effectiveSelections.some(
      (value) => value.capabilityContract === "audio.transcribe" && value.state === "ready"
    )
  )
    throw transcriptionUnavailable();
}

function transcriptionUnavailable(cause) {
  return Object.assign(new Error("Transcription model unavailable", { cause }), {
    messageKey: "notes.meeting.noProviderSelected",
    settingsTarget: "speechToText",
  });
}
