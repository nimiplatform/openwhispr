import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { MeetingStartSource, NoteItem } from "../types/electron";
import {
  revealContainer,
  setActiveContext,
  setActiveNoteId,
  useActiveContext,
} from "../stores/noteStore";
import { startRecording, type StartRecordingResult } from "../stores/meetingRecordingStore";
import { parseSeedSegments } from "../utils/parseTranscriptSegments";
import { isExplicitSpeakerCount, resolveExpectedSpeakerCount } from "../utils/participants";
import { isMeetingAutoEndEligible } from "../helpers/meetingRecordingSession";

/** Start a meeting recording seeded with the note's transcript and speaker setup. */
export function startRecordingForNote(
  note: NoteItem | null,
  recorderName: string | undefined,
  startSource: MeetingStartSource,
  canAutoStart?: () => boolean
): Promise<StartRecordingResult> {
  return startRecording({
    noteId: note?.id ?? null,
    noteTitle: note?.title ?? null,
    folderId: note?.folder_id ?? null,
    seedSegments: parseSeedSegments(note?.transcript),
    recorderName,
    diarizationEnabled: note?.diarization_enabled == null ? null : note.diarization_enabled === 1,
    expectedCount: resolveExpectedSpeakerCount(note),
    expectedCountIsExplicit: isExplicitSpeakerCount(note?.expected_speaker_count),
    autoEndEligible: isMeetingAutoEndEligible(note),
    startSource,
    canAutoStart,
  });
}

/** A blank note uses the private space before the Notes tree has loaded. */
export function useCreateNote() {
  const { t } = useTranslation();
  const activeContext = useActiveContext();

  const createNoteIn = useCallback(
    async (spaceId: number | null, folderId: number | null) => {
      const result = await window.electronAPI.saveNote(
        t("notes.list.untitledNote"),
        "",
        "personal",
        null,
        null,
        folderId,
        spaceId
      );
      if (!result.success || !result.note) return;
      setActiveContext(result.note.space_id, result.note.folder_id);
      revealContainer(result.note.space_id, result.note.folder_id);
      setActiveNoteId(result.note.id);
    },
    [t]
  );

  const createNote = useCallback(
    () => createNoteIn(activeContext?.spaceId ?? null, activeContext?.folderId ?? null),
    [activeContext, createNoteIn]
  );

  return { createNote, createNoteIn };
}
