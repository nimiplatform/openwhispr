const fs = require("node:fs");
const path = require("node:path");
const { getAppDataDirectory } = require("./appData");
const { resolveNoteMediaPath } = require("./noteMediaAccess");

function historyMedia(owner, id) {
  if (!owner.databaseManager.getTranscriptionById(id)) throw new Error("Recording not found");
  const selected = owner.audioStorageManager.getAudioPath(id);
  if (!selected) throw new Error("The retained recording is unavailable");
  const directory = fs.realpathSync(owner.audioStorageManager.audioDir);
  const file = fs.realpathSync(selected);
  const relative = path.relative(directory, file);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
  )
    throw new Error("The recording is outside the App's audio storage");
  return { file, name: path.basename(file), mimeType: "audio/webm" };
}

function noteMedia(owner, input) {
  const selected = {
    noteId: input.noteId,
    ...(input.recordingSessionId === undefined ? {} : { sessionId: input.recordingSessionId }),
    ...(input.source === undefined ? {} : { source: input.source }),
  };
  const file = resolveNoteMediaPath(owner.databaseManager, getAppDataDirectory(), selected);
  const note = owner.databaseManager.getNote(input.noteId);
  const name =
    !input.recordingSessionId && note.source_media?.originalName
      ? path.basename(note.source_media.originalName)
      : path.basename(file);
  return { file, name, mimeType: "application/octet-stream" };
}

module.exports = { historyMedia, noteMedia };
