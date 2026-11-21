# OpenWhispr

Turn speech into clean text, structured meeting notes, and searchable knowledge on your desktop. OpenWhispr connects global dictation, meeting transcription, audio/video file import, and a note-grounded assistant to the local or cloud AI models you configure in Nimi.

## What you can do

- **Global desktop dictation**: Press your hotkey from any application to capture speech, optionally clean up phrasing and punctuation, and keep a searchable dictation history on Home.
- **Meeting notes & multi-speaker transcripts**: Record meetings, organize notes into folders, generate structured AI summaries with decisions and action items, and switch to timestamped multi-speaker transcripts with one click.
- **Note-grounded AI assistant**: Ask follow-up questions across your notes and transcripts, extract remaining tasks, or draft team updates directly from a meeting record.
- **Audio & video file transcription**: Drop MP3, WAV, M4A, MP4, MOV, or other media files (or paste a supported link) to transcribe with optional speaker detection and export to Markdown, TXT, SRT, or JSON.
- **Custom dictionary & snippets**: Teach OpenWhispr your team's acronyms, product names, and domain terms to improve recognition accuracy.

## Getting started

1. Launch **OpenWhispr** from **Nimi Home** and keep Nimi running in the background.
2. Open **Settings → Speech to Text** (or **Language Model**) to choose your Nimi AI models—or apply your device's on-device Nimi models with one click.
3. Grant microphone permission when prompted by your operating system, confirm your dictation shortcut under **Settings → Hotkeys**, and start dictating or recording a meeting note.

## Configuring Nimi AI models

OpenWhispr routes AI requests through four Nimi capability slots, each configurable independently between on-device local models and cloud providers:

- **Audio Transcribe**: Powers voice dictation, meeting recording, and imported audio/video transcription.
- **Text Generate**: Powers optional post-dictation text cleanup, meeting summaries, note actions, and assistant chat. If text cleanup is unavailable or fails, OpenWhispr preserves your original transcript.
- **Text Embed**: Powers local semantic search across your notes and transcripts.
- **Speaker Representations**: Powers multi-speaker differentiation in meetings and uploaded recordings.

Local models process audio and text on your PC. Cloud models send only the required audio or text to the cloud connector you configured in Nimi.

## Data handling & optional accounts

- **Local-first workspace**: Notes, meeting recordings, dictation history, custom dictionaries, and settings are stored in OpenWhispr's local workspace on your PC (`%USERPROFILE%/.openwhispr-nimi/` on Windows; standard application-support directories on macOS and Linux).
- **Export & reset**: Export important notes, transcripts, or subtitles anytime using OpenWhispr's built-in export controls, and clear local data from **Settings → Privacy & Data**.
- **Optional third-party services**: Signing in to an optional OpenWhispr account or connecting external calendars and integrations is separate from Nimi sign-in and is not required for local desktop dictation, notes, or Nimi-powered AI workflows.

## Limitations & licensing

- Always review transcripts and AI summaries before relying on or sharing them—names, numbers, technical terms, and punctuation may require manual correction.
- Recording depends on operating-system permissions and your chosen input device. Only record conversations when you have permission from participants.
- This published Nimi release targets **Windows x86_64** desktop. macOS, Linux, and separate mobile apps are not included in this release.
- Adapted for Nimi from the open-source **OpenWhispr** project under the **MIT License** (Copyright © 2024 OpenWhispr Team).

## Help & support

Report issues or share feedback at [github.com/nimiplatform/openwhispr/issues](https://github.com/nimiplatform/openwhispr/issues). Include the workflow, selected input device, and error details, and remove any private recordings, transcripts, or account credentials before posting.
