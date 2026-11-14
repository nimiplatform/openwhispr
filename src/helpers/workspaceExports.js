function filename(title) {
  return (title || "Untitled").replace(/[\x00-\x1f/\\?%*:|"<>]/g, "-").slice(0, 160);
}

async function noteExport(owner, noteId, format) {
  const note = owner.databaseManager.getNote(noteId);
  if (!note) throw new Error("Note not found");
  if (!["txt", "md"].includes(format)) throw new Error("Invalid note export format");
  const text =
    format === "txt"
      ? (await import("./markdownToPlainText.ts")).markdownToPlainText(note.content || "")
      : note.enhanced_content || note.content || "";
  return {
    name: `${filename(note.title)}.${format}`,
    mimeType: format === "md" ? "text/markdown" : "text/plain",
    text,
  };
}

function transcriptExport(owner, noteId, format, source) {
  const note = owner.databaseManager.getNote(noteId);
  if (!note) throw new Error("Note not found");
  const segments = JSON.parse(note.transcript || "[]");
  if (!segments.length) throw new Error("No transcript available");
  if (!["txt", "srt", "md", "json"].includes(format))
    throw new Error("Invalid transcript export format");
  if (source !== undefined && format !== "srt")
    throw new Error("Source selection is only valid for subtitle export");
  const speakers = owner._buildSpeakerMappings(noteId);
  const formatter = require("./transcriptFormatter");
  const text =
    format === "txt"
      ? formatter.formatTxt(note, segments, speakers)
      : format === "srt"
        ? formatter.formatSrt(segments, speakers, note, source)
        : format === "md"
          ? formatter.formatMd(note, segments, speakers)
          : formatter.formatJson(note, segments, speakers);
  let name = filename(note.title);
  if (source) {
    const selected = require("../utils/transcriptMedia.mjs").selectTranscriptSource(
      segments,
      note.source_media,
      source
    ).source;
    name +=
      selected.kind === "original"
        ? "-original"
        : `-recording-${selected.recordingNumber}-${selected.source}`;
  }
  return {
    name: `${name}.${format}`,
    mimeType: {
      txt: "text/plain",
      md: "text/markdown",
      srt: "application/x-subrip",
      json: "application/json",
    }[format],
    text,
  };
}

module.exports = { noteExport, transcriptExport };
