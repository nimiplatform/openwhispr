const path = require("node:path");

async function commitMeetingCapture(owner, current, noteId, segments, sessionId, status, onSaved) {
  current.assertCurrent();
  const appRoot = require("./appData").getAppDataDirectory();
  const retained =
    current.retainedMedia ?? (await current.work.retain(path.join(appRoot, "imports")));
  current.retainedMedia = retained;
  let committed = false;
  try {
    current.assertCurrent();
    if (retained.tracks.length) {
      const tracks = retained.tracks.map((track) => ({
        ...track,
        path: path.relative(appRoot, track.path).split(path.sep).join("/"),
      }));
      const saved = owner.databaseManager.saveMeetingNoteResult(noteId, segments, {
        sessionId,
        ...status,
        originalPath: tracks[0].path,
        audioPath: tracks[0].path,
        tracks,
      });
      committed = true;
      current.mediaCommitted = true;
      onSaved(saved.note);
    }
  } finally {
    if (!committed && !current.mediaCommitted) {
      if (current.retainedMedia === retained) current.retainedMedia = undefined;
      require("node:fs").rmSync(retained.directory, { recursive: true, force: true });
    }
  }
}
module.exports = { commitMeetingCapture };
