## Nimi desktop development

Use Node 24.24.0 or later in the 24.x series and pnpm 10.34.9. Run `pnpm install --frozen-lockfile` to install the published SDK, App Shell, Kit, Vercel adapter and App Tools. Run `pnpm run typecheck` and `pnpm test` to check the desktop app.

## OpenWhispr 1.10.6 development record

This iteration adds a Web and embedded Capacitor Android workspace to the existing PC product; it does not publish or replace the released 1.10.5 package. The source baseline is `7221655b` in the MIT-licensed OpenWhispr fork. The original PC data, business account, system integrations and development registration are preserved. User-selected scope is foreground recording, transcription/import, notes and the original assistant; Android IME/background keyboard, global OS shortcuts, automatic insertion and an iOS rewrite are outside this iteration. The original Expo `openwhispr-mobile` is unchanged.

Dependencies use complete local archives with explicit pnpm overrides: SDK 0.24.0-rc.2, Kit 0.24.0-rc.4, native 0.24.0-rc.1, App Tools 0.16.0-rc.2, Nimi Coding 0.7.0 and Vercel adapter 0.8.0-rc.1. The adapter's AI 7/provider 4 peer chain is installed (AI 7.0.173/provider 4.0.38); Electron remains 45. Archives are under `.nimi/local/packages/integration-20261114-android-http-rc.4` and `.nimi/local/packages/integration-20261114-vercel-adapter-rc.1`, with earlier candidates preserved. These local dependency resolutions are not release-registry proof.

Run `pnpm exec nimi-app check` and `pnpm run test:app` for engineering checks. Native builds use `pnpm build:electron`, which restores the Electron SQLite ABI after Node tests. Resume the existing development registration using `pnpm dev -- --list-registrations` followed by its current `--resume` selector; do not create a replacement registration. Resume selectors change after Home restarts; select the original registration from a fresh official list each time. Renderer is 5183, development CDP 9583. Home continues to own Native launch and permission decisions.

For Web, set `NIMI_WEB_TLS_CERT` and `NIMI_WEB_TLS_KEY` to the existing trusted local certificate paths and run `pnpm dev:web -- --realm local`. The declared source is `ai.nimi.openwhispr.web.dev` at `https://127.0.0.1:4493/`; callback is the same URL. Official Nimi login, exact source admission and Home approval for the PC integration are required. With `NIMI_DEV_REALM=local`, `pnpm build:web` builds this entry. The original business UI runs in a trusted, one-binding document inside the Kit account entry; changing Runtime scope or replacing that document retires its captured operations. New views read the original PC records without replaying writes.

The public PC integration is `openwhispr.workspace.v1` with 79 fixed operations. It reuses original notes/history/conversations, finite audio scheduling, speaker matching and persistence owners. It does not expose arbitrary IPC, paths, SDK methods or business credentials. Every object is bound to verified `consumerRef`, viewing session and the captured PC business account generation. Audio uploads are bounded at 1 GiB, JSON payloads at 32 MiB, and transport chunks at 128 KiB. Selected uploads have explicit leases; abandoned transfers retire after five minutes and in-use audio remains pinned. Commands submit once and read their original outcome. Cancellation is an explicit business action with actual job stop facts; preserving a recording cannot silently skip cancellation after a disk failure.

The same canonical App AIConfig is directly configurable from the remote settings surface for `audio.transcribe`, `text.generate`, `text.embed` and `audio.speaker.embed`. The original assistant's AI 7 tool loop directly uses the admitted scoped SDK client. PC-owned ASR, cleanup, semantic search and speaker workflows keep their original execution owners and captured call configuration. Optional business account administration, cloud billing and connected-calendar/OS integration controls remain on the PC.

For Android, set `NIMI_DEV_REALM=local`, run `pnpm sync:android`, then `./gradlew.bat assembleDebug --offline --no-daemon --max-workers=2` from `android` with the existing JDK 21/SDK caches. The candidate embeds the full workspace, uses `createMobileNimiAppSession`, package `ai.nimi.apps.openwhispr.dev`, client `ai.nimi.openwhispr.android.dev`, and callback `ai.nimi.apps.openwhispr.dev:/oauth/callback`. There is no remote `server.url`. A main-frame-only plugin stages completed source/document bytes and uses Android's system Save; every native message is at most 64 KiB of binary data and the total limit is 1 GiB. The identity layer owns the real audio file input, so returning from a system picker can preserve selected files across Runtime scope replacement. Import into a new view is an explicit user action, never a retry by an old client.

Android candidate r1: `.nimi/local/android-candidates/1.10.6-20261114-r1/openwhispr-1.10.6-debug.apk`, 18,464,081 bytes, SHA-256 `374ED664756A01F38751EE5143AF0B0823A6E6BA57667E5DFE1022ED3DF7EE15`. `apksigner verify --print-certs` passed; debug signing certificate SHA-256 is `756e56a08527a94e830921233bc80f31121fd0fe57dccef1535e27e9eb0a6585`. This is an engineering candidate, not device acceptance or a released package.

Current engineering results: App check and renderer/Host type checks pass; changed-file lint has no errors. Twenty-two focused regressions cover the installed AI 7 adapter/tool/cancel chain, large Unicode payloads, caller/account isolation, one-submit commands, upload leases, actual PCM/WAV persistence, preservation/cancellation failures, old-view fencing, identity-scoped navigation and bounded native Save staging. Full Web/mobile builds and offline Android compilation have passed. The complete Node suite ran 6,683 tests: 6,618 passed, 44 skipped, one TODO and 20 initial failures. The failures were confined to shared-export test fixtures, the Native event fixture, the no-DOM settings initialization guard and the original Save-dialog filter labels. The fixtures and guard were corrected; the affected 26 tests were then rerun, with the three remaining filter-label failures fixed and rechecked separately. This is a complete initial run plus targeted repair validation, not a second full-suite pass. These checks use declared fixtures where no model/device is involved. **NOT-VERIFIED for 1.10.6:** live remote microphone/meeting execution, real model tool calls and cancellation (the installed adapter/tool/cancel regressions are engineering evidence), cross-device networks, cloud business-account flows, and packaged release installation. Earlier Native 1.10.5 acceptance remains historical evidence in `NIMI_DEVELOPMENT.md`; it does not prove the new remote carrier. Home reads the App-owned `NIMI_APP.md`.

Real acceptance on November 15 used the sole registration from a fresh official list, with Host PID 146816/CDP 9583 and original Vite 5183. The original dictation history and note titles were read through the supervised Native UI, then the Web UI. A real build omission was repaired: the Host main imported a provider module the build script had not emitted. The script now emits that module, and the package includes its two source contract files. Earlier Native starts returned `runtime-service-unavailable`; their cause is still unconfirmed. The subsequent single supervised resume reached the public ready callback in 1,165 ms, registered all 79 operations and completed its first provider poll. No repeated launch loop was used as proof of a root-cause repair.

The Web completed official Halliday login, exact 4493 Home source confirmation and permission to `openwhispr.workspace.v1` target `iap_c17532fb6e5ddcf8cfeac530fb31234f`. It read 10 original history entries and the original note titles. Nimi identity remains separate from OpenWhispr's business identity: the existing PC business workspace stayed guest. A new synthetic note, **Web 验收 OW-6142**, exercised edit/save and the original note assistant. The first request failed before dispatch because an iframe's plain objects did not pass the parent SDK's strict realm check. Fixed data inputs now pass through the once-bound parent's `structuredClone`; the actual scoped client, streams and cancellation references remain unchanged, and unknown fields remain rejected. This boundary also covers AIConfig input and the adapter's image upload input. The installed-SDK/vm regression reproduces the refusal and the repair without a model call.

A new explicit local Gemma request then completed with **OW-6142 TOTAL=30**. After normal **Disconnect → Connect**, a new business document read the saved note and the three-message conversation including that exact terminal answer. Developer HMR had separately required the normal official sign-in journey; no rejected business request was replayed automatically.

The original upload flow selected the existing **6.88-second synthetic WAV** through the browser file chooser, then explicitly imported it into the current workspace. The input was 330,406 bytes (SHA-256 `722A6C483F33FBCFD27EEB9BB2D320EDFA3505CA6FDD6AE93BA92CB166C94C35`). With speaker detection off, one local Whisper task reached **1/1 completed** and saved a separate note. Its real text was **A quiet morning brings a new story, and every voice deserves to be heard.** The resulting note and source-download control were read again after a new workspace document. No environment microphone, cloud resource or system Save dialog was used.

Real 390 px Web review found the desktop sidebar compressed the workspace and that native window controls remained visible. The remote workspace now uses a compact drawer that closes after navigation, retains the desktop preference outside narrow mode, and omits native window buttons. Drawer navigation, the upload page and the new audio note passed repeat UI review at 390 px with no document horizontal overflow. The viewport was restored to 1864 px. Screenshots containing only synthetic content are in `.nimi/local/acceptance-1.10.6/02-web-synthetic-assistant.jpg`, `05-web-whisper-note.jpg`, `06-web-upload-narrow-after.jpg` and `07-web-note-narrow-after.jpg`.

Android **r2** includes these consumption and responsive fixes: `.nimi/local/android-candidates/1.10.6-20261115-r2/openwhispr-1.10.6-debug.apk`, 18,464,082 bytes, SHA-256 `28FB254BBA28B51838C94543CA5EB07D9CE0AABC08E859635710084C0E9714BF`. Signature verification passed with the same admitted debug certificate and package/version as r1. The mobile renderer, Cap sync, offline Gradle build, renderer typecheck and affected-file lint passed. The Web production build and six affected SDK/adapter/view/export regressions also passed. r1 remains preserved; it does not contain the iframe input fix.

Android r2 was installed on the existing API 36 emulator and opened through its system icon. Official Halliday login returned through the admitted development callback. The first source request expired before Home confirmation; a coordinated explicit Connect then completed source admission and the existing target's 79 permissions. The guest PC business account remained unchanged. Android read the Web synthetic note, its saved answer `OW-6142 TOTAL=30`, and the earlier synthetic Whisper sentence.

A new independent **Android synthetic OW-6153** note saved its synthetic 22/14 data. One local Gemma request completed with `OW-6153 TOTAL=36`. After explicit Disconnect → Connect, the new document read that note's two-message conversation (one user, one assistant), while the Web note still had its original three messages and result 30. No request was automatically replayed. The result screenshot is `.nimi/local/acceptance-1.10.6/08-android-assistant.png`.

Android's system Files selected the existing 330,406-byte synthetic WAV. The picker retired the old business document; the identity layer kept the selected file and required explicit **Import selected audio** into the new document. One local Whisper workflow, with speaker detection off, reached **1/1 completed** and saved a separate note with the same correct synthetic sentence. Real system Save exported the new text note as 149 bytes (SHA-256 `77E42BA785017B8CBB41166CE3337838058C1709700D7FAABAD7D746A87A93EC`) and its audio source as `OW-6153-source.wav`, 330,406 bytes with the exact original WAV hash. The original input was not overwritten. Saved artifacts are in `.nimi/local/acceptance-1.10.6/`.

Both system Save and a normal Home-key/background return restored a connected workspace, but r2 reset navigation to Home because the replacement document had only in-memory selection. The follow-up navigation fix retains only view/note identifiers in the signed-in parent document, partitioned by the verified PC workspace and business generation. A new scope re-reads the selected note through its normal PC permissions; unavailable records fail visibly and clear the retained navigation. Old document callbacks cannot change the new selection. No note body, task or client is retained across documents, and nothing is persisted across process restarts. Three targeted navigation regressions plus the four existing client/Save/iframe regressions pass.

Navigation candidate **r3** is `.nimi/local/android-candidates/1.10.6-20261115-r3/openwhispr-1.10.6-debug.apk`, 18,464,081 bytes, SHA-256 `A0A4E05CE5A2011A8FB0FE8F17C4128AD81E2B4CF9EC95EEDD18258D20CF243F`. It passed signature verification with the same debug certificate, renderer typecheck, affected-file lint (zero errors), Web/mobile production builds, Cap sync and offline Gradle compilation. Earlier candidates remain intact. The archived r3 was then installed on the same emulator and opened through its system icon. Formal Continue returned as Halliday with the existing source and permissions. With **Android synthetic OW-6153** selected, real system Save wrote a separate `OW-6153-r3.txt` (149 bytes, the same hash as the previous text export). Returning from Save retired the old business document and automatically opened that same note in a new document with its saved body. Explicit Disconnect removed the iframe; the first Connect restored the same selected note. Its original two-message conversation and the separate Web note's original three messages/results 36 and 30 were read back without new AI or business submission. The synthetic-only Save-return screenshot is `.nimi/local/acceptance-1.10.6/09-android-r3-save-return.png`.

Review of the r3 Save-return screenshot found that the success message still used the suggested filename after the user renamed it in Android's Save screen. The actual `OW-6153-r3.txt` and its verified bytes were correct; screenshot `09` establishes navigation retention, not filename-feedback accuracy. r4 queries the returned document URI's system display name, and uses a generic saved-file confirmation if that metadata is unavailable. Its focused byte-transfer tests preserve a system-chosen name independently of the suggestion; no AI workflow is rerun for this correction.

Filename-feedback candidate **r4** is `.nimi/local/android-candidates/1.10.6-20261115-r4/openwhispr-1.10.6-debug.apk`, 18,464,081 bytes, SHA-256 `6D867FB2411750935B3FB3FB6C2142E4A5AB20F51EA979CFAAA7C28C31DCA591`. Signature verification, renderer typecheck, both affected mobile export tests, mobile build, Cap sync and offline Android compilation passed. The archived r4 was installed and launched through its system icon. After formal Continue, the existing synthetic Android note was exported once through system Save with the explicit name `OW-6153-r4-renamed.txt`. The returned confirmation displayed that exact name and 149 bytes; the actual saved file had the same 149 bytes and SHA-256 as the earlier text export. The account gate briefly showed Waiting for your PC after Save, then the original pending connection recovered to My PC and the same selected note without another Connect, retry or business submission. During that wait, Home's existing Refresh control was used to reread account-security status: the source remained allowed with no pending source request. No permission, synchronization or Runtime restart action was taken; this was not an isolated run without Home observation. The final synthetic-only screenshot is `.nimi/local/acceptance-1.10.6/10-android-r4-renamed-save.png`; use it for corrected filename feedback. Earlier navigation, AI and transcription results retain their recorded scope and were not rerun for this correction.

[App introduction and usage](NIMI_APP.md)

<p align="center">
  <img src="src/assets/logo.svg" alt="OpenWhispr" width="120" />
</p>

<h1 align="center">OpenWhispr</h1>

<p align="center">
  <a href="https://github.com/OpenWhispr/openwhispr/blob/main/LICENSE"><img src="https://img.shields.io/github/license/OpenWhispr/openwhispr?style=flat" alt="License" /></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey?style=flat" alt="Platform" />
  <a href="https://github.com/OpenWhispr/openwhispr/releases/latest"><img src="https://img.shields.io/github/v/release/OpenWhispr/openwhispr?style=flat&sort=semver" alt="GitHub release" /></a>
  <a href="https://github.com/OpenWhispr/openwhispr/releases"><img src="https://img.shields.io/github/downloads/OpenWhispr/openwhispr/total?style=flat&color=blue" alt="Downloads" /></a>
  <a href="https://github.com/OpenWhispr/openwhispr/stargazers"><img src="https://img.shields.io/github/stars/OpenWhispr/openwhispr?style=flat" alt="GitHub stars" /></a>
</p>

<p align="center">
  The open-source and free alternative to WisprFlow and Granola.<br/>
  Privacy-first voice-to-text dictation with AI agents, meeting transcription, and notes. Cross-platform for macOS, Windows, and Linux.
</p>

<p align="center">
  <a href="https://openwhispr.com">Website</a> &middot;
  <a href="https://docs.openwhispr.com">Docs</a> &middot;
  <a href="https://github.com/OpenWhispr/openwhispr/releases/latest">Download</a> &middot;
  <a href="https://docs.openwhispr.com/api/overview">API</a> &middot;
  <a href="https://github.com/OpenWhispr/openwhispr/blob/main/CHANGELOG.md">Changelog</a>
</p>

---

OpenWhispr turns your voice into text, notes, and actions from your desktop. Press a hotkey, speak, and your words appear at your cursor. Choose between fully private offline transcription with local speech-to-text models like Orukeet, Whisper, NVIDIA Parakeet, and Cohere Transcribe — where your audio never leaves your device — or cloud processing for speed. No data collection, no telemetry, fully open source.

## Download

| Platform              | Download                                                                                                                                                                                                                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS (Apple Silicon) | [`.dmg`](https://github.com/OpenWhispr/openwhispr/releases/latest)                                                                                                                                                                                                                        |
| macOS (Intel) \*      | [`.dmg`](https://github.com/OpenWhispr/openwhispr/releases/latest)                                                                                                                                                                                                                        |
| Windows               | [`.exe`](https://github.com/OpenWhispr/openwhispr/releases/latest)                                                                                                                                                                                                                        |
| Linux                 | [`.AppImage`](https://github.com/OpenWhispr/openwhispr/releases/latest) / [`.deb`](https://github.com/OpenWhispr/openwhispr/releases/latest) / [`.rpm`](https://github.com/OpenWhispr/openwhispr/releases/latest) / [`.tar.gz`](https://github.com/OpenWhispr/openwhispr/releases/latest) |

\* On Intel Macs, live speaker identification and voice fingerprinting are unavailable: they depend on ONNX Runtime, which [stopped shipping macOS x86_64 binaries in 1.24](https://github.com/microsoft/onnxruntime/releases/tag/v1.24.1). Meetings still record and transcribe normally, and notes search falls back to keyword matching instead of semantic search.

On macOS or x86_64 Linux, you can also install the community-maintained [Homebrew cask](https://formulae.brew.sh/cask/openwhispr):

```bash
brew install --cask openwhispr
```

## Features

- **Voice dictation** — global hotkey to dictate into any app with automatic pasting
- **Dictation translation** — dedicated hotkey to dictate in one language and paste the text in another
- **AI agent** — talk to GPT-5, Claude, Gemini, Groq, Tinfoil, OpenRouter, or local models with a named voice assistant
- **Voice Assistant hotkey** — dedicated hotkey that sends what you say straight to your AI assistant as a command, no wake word needed and no cleanup pass; highlighted text is edited in place. With auto-paste enabled, answers paste at a focused text cursor or stream into a floating panel and copy to the clipboard when no writable cursor is available. You can also opt in to sending a screenshot of your current screen as context
- **Meeting transcription** — auto-detect Zoom, Teams, and FaceTime calls with live speaker diarization, voice fingerprinting, and Google, Microsoft, or Apple Calendar integration
- **Local speaker diarization** — on-device speaker labelling with voice fingerprint recognition across meetings, no cloud required
- **Notes** — create, organize, and search notes with folders, semantic search, cloud sync, and AI actions
- **Team spaces & sharing** — free for signed-in users; share notes on the web with link, domain, or invite-only visibility, and collaborate in team spaces with roles, invitations, and server-enforced membership
- **Audio import** — transcribe existing audio and video: drag in files, batch-upload, or paste a YouTube/audio URL, with optional speaker detection
- **Local or cloud — your choice** — all core features (transcription, AI reasoning, speaker diarization, semantic search) work with local models or cloud providers — including GPU-accelerated local Whisper on Metal, CUDA, and Vulkan (AMD/Intel)
- **Enterprise controls** — enforce organization policy, company SSO and SCIM, and centrally managed Amazon Bedrock or Azure OpenAI access without distributing cloud keys
- **Public API & MCP** — manage notes and transcriptions programmatically or connect your AI assistant via the [MCP server](https://docs.openwhispr.com/integrations/mcp)

## Free vs. paid

OpenWhispr is MIT-licensed. Everything that runs on your device is free, with no account and no word limit:

| Free from OpenWhispr (on-device or your own keys) | Free OpenWhispr Cloud | Paid Cloud plans |
| --- | --- | --- |
| Local transcription (Whisper, Parakeet, Cohere, Orukeet) | 2,000 hosted words/week | Unlimited cloud transcription |
| Local AI models and the local AI agent | 5 hours of meeting recordings/month | 20 hours/month (Pro) or unlimited (Business) meeting recordings |
| Local speaker diarization | Teamspaces for signed-in users | Sync across devices |
| Local notes, folders, and semantic search\* | | Public note links |
| Custom dictionary and 100+ languages | | Personal API access and MCP integration |
| Cloud transcription with your own API keys (provider charges and limits apply) | | Mobile app, workspace roles, and SSO |

The free Cloud allowance is 2,000 words/week and 5 hours of meeting recordings/month; the remaining Cloud features in the third column require a paid plan. Teamspaces are free for signed-in users; creating a team inside a workspace requires the Business plan. See **Settings → Plans** in the app for current pricing.

\* On Intel Macs, notes search falls back to keyword matching instead of semantic search.

## Quick start

```bash
git clone https://github.com/OpenWhispr/openwhispr.git
cd openwhispr
npm install
npm run dev
```

Requires Node.js 24+. See the [full documentation](https://docs.openwhispr.com/quickstart) for setup guides, platform-specific instructions, and build details.

The list of models the desktop app offers lives in [`model-registry`](model-registry/); see its [`CONTRIBUTING.md`](model-registry/CONTRIBUTING.md) to add or correct a model.

The commands above run the desktop application, which remains at the repository root. The Expo mobile application lives in [`openwhispr-mobile`](openwhispr-mobile/) with its own dependencies, lockfile, build configuration, and release process. See the [mobile README](openwhispr-mobile/README.md) for its setup instructions.

## Documentation

Visit **[docs.openwhispr.com](https://docs.openwhispr.com)** for:

- [Getting started](https://docs.openwhispr.com/quickstart)
- [Platform guides](https://docs.openwhispr.com/platform/macos) (macOS, Windows, Linux)
- [API reference](https://docs.openwhispr.com/api/overview)
- [MCP server setup](https://docs.openwhispr.com/integrations/mcp)
- [Troubleshooting](https://docs.openwhispr.com/troubleshooting)

Repo examples:

- [Custom ASR shim](examples/custom-asr-shim/) for Self-Hosted transcription against non-OpenAI-compatible ASR APIs

## Tech stack

React 19, TypeScript, Tailwind CSS v4, Electron 41, better-sqlite3, whisper.cpp, sherpa-onnx, shadcn/ui

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=OpenWhispr/openwhispr&type=date&legend=top-left)](https://www.star-history.com/#OpenWhispr/openwhispr&type=date&legend=top-left)

## Sponsors

<p align="center">
  <a href="https://console.neon.tech/app/?promo=openwhispr">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://neon.com/brand/neon-logo-dark-color.svg">
      <source media="(prefers-color-scheme: light)" srcset="https://neon.com/brand/neon-logo-light-color.svg">
      <img width="250" alt="Neon" src="https://neon.com/brand/neon-logo-light-color.svg">
    </picture>
  </a>
</p>

<p align="center"><a href="https://console.neon.tech/app/?promo=openwhispr">Neon</a> is the serverless Postgres platform powering OpenWhispr Cloud.</p>

## Contributing

We welcome contributions. Fork the repo, create a feature branch, and open a pull request. See the [contributing guide](https://docs.openwhispr.com/contributing) for development setup and guidelines.

## License

[MIT](LICENSE) — free for personal and commercial use.

## Acknowledgments

- **[OpenAI Whisper](https://github.com/openai/whisper)** — speech recognition model powering local and cloud transcription
- **[whisper.cpp](https://github.com/ggerganov/whisper.cpp)** — high-performance C++ implementation for local processing
- **[NVIDIA Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)** — fast multilingual ASR model
- **[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)** — cross-platform ONNX runtime for Parakeet inference
- **[Hugging Face](https://huggingface.co/)** — model hub hosting Whisper, Parakeet, and embedding model weights
- **[llama.cpp](https://github.com/ggerganov/llama.cpp)** — local LLM inference for AI text processing
- **[Electron](https://www.electronjs.org/)** — cross-platform desktop framework
- **[React](https://react.dev/)** — UI component library
- **[shadcn/ui](https://ui.shadcn.com/)** — accessible components built on Radix primitives
- **[Neon](https://console.neon.tech/app/?promo=openwhispr)** — serverless Postgres powering OpenWhispr Cloud
