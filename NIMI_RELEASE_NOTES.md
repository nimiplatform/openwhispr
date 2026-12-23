# OpenWhispr 1.12.10 for Nimi

- Create and switch notes without starting a recording, even with microphone permission. Recordings you start continue in their original note until stopped.
- Finish the Notes introduction before starting a meeting recording. Recording actions now identify when audio will be captured.
- OpenWhispr checks the transcription model before meeting capture and before sending each audio segment. If unavailable, check the Nimi connection and choose a model before trying again.
- Meeting audio is saved locally with the note, including some failed transcriptions. Dictation retention settings do not delete meeting audio. Existing notes and recordings are unchanged.

# OpenWhispr 1.12.9 for Nimi

- Dictation follows the current Nimi session and stops using a connection after access is withdrawn.

# OpenWhispr 1.12.8 for Nimi

- Choose models for dictation, meetings, uploads and notes in Nimi Center from the control panel.
- Open the relevant setting when a transcription cannot start. For recordings without speaker labels, you can retry without timestamps.
- Keep recording and transcription errors visible across windows.
- Recheck edited skill instructions even when a quick edit keeps the same size and file timestamp.
- Use the SQLite module shipped for Windows and verify the database inside the packaged app.
