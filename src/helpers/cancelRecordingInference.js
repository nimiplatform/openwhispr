const { ipcErrorFields } = require("./ipcErrorFields");

// Saving the capture and stopping inference are independent obligations. A
// disk/SQLite failure must never turn explicit Cancel into observation detach.
async function cancelRecordingInference({ preserve, cancel }) {
  let preservationError, cancellationError, cancellation;
  try {
    await preserve();
  } catch (error) {
    preservationError = error;
  }
  try {
    cancellation = await cancel();
    if (cancellation.jobs?.some((job) => job.stopOutcome === "unconfirmed"))
      throw Object.assign(
        new Error("Cancellation was requested, but the model has not confirmed it stopped."),
        { code: "NIMI_AUDIO_CANCEL_UNCONFIRMED" }
      );
  } catch (error) {
    cancellationError = error;
  }
  if (preservationError || cancellationError) {
    const message = [preservationError?.message, cancellationError?.message]
      .filter(Boolean)
      .join(" ");
    throw Object.assign(new Error(message), {
      code:
        cancellationError?.code || preservationError?.code || "OPENWHISPR_RECORDING_SAVE_FAILED",
      details: {
        ...(preservationError ? { preservation: ipcErrorFields(preservationError) } : {}),
        ...(cancellationError ? { cancellation: ipcErrorFields(cancellationError) } : {}),
        jobs: cancellation?.jobs || [],
      },
    });
  }
  return cancellation;
}

module.exports = { cancelRecordingInference };
