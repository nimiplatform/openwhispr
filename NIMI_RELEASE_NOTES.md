# OpenWhispr 1.12.0 for Nimi

Windows x86_64 candidate synced with upstream OpenWhispr 1.12.0 on published Nimi `@nimiplatform/app-tools` `0.16.0-rc.12`, SDK `0.24.0-rc.10`, Kit `0.24.0-rc.16`, and Electron `45.4.1`.

- Sync upstream OpenWhispr 1.12.0 notes, folders, templates, assistant chat, audio/video upload, and dictionary improvements with Nimi-managed AI capabilities (`audio.transcribe`, `text.generate`, `text.embed`, `audio.speaker.embed`).
- Add complete bilingual (English and Simplified Chinese) Nimi App Storefront metadata, introductions (`NIMI_APP.md` and `NIMI_APP.zh.md`), highlights, and real-UI 16:9 cover and gallery screenshots.
- Fix desktop sign-out policy refresh guards when running under Nimi's release-info adapter, move affiliate state under the canonical local app-data directory so Reset App Data clears it completely, restore the Voice Assistant selection-edit toggle guard, and preserve structured error details in chat turns.
- Package portable native `app-info.json` sidecar, `storefront-media.zip` media archive, and `.candidate.json` metadata alongside the Windows x86_64 `.nimiapp` bundle.

Verification in this release cycle covers clean-checkout frozen dependency installation, full app test suite execution, typecheck/model-registry/i18n checks, Windows x86_64 production build/pack/aggregate verification, and bilingual Nimi Home Developer Mode storefront preview. It does not claim macOS/Linux release builds, Web/Android release publication, or a new live hardware microphone/paste regression run. Optional third-party accounts remain separate from Nimi access.
