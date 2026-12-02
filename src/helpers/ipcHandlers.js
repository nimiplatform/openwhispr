const { version: appVersion } = require("./appIdentity");
const { approveAudioPath, resolveAllowedAudioPath } = require("./audioFileAccess");
const { getAppDataDirectory } = require("./appData");

const {
  ipcMain,
  app,
  shell,
  BrowserWindow,
  systemPreferences,
  net,
  session,
  powerMonitor,
} = require("electron");
const path = require("path");
const fs = require("fs");
const microphoneAccess = require("./microphoneAccess");
const os = require("node:os");

const { isRestorablePasteTarget } = require("./windowsPasteTarget");
const crypto = require("crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const debugLogger = require("./debugLogger");
const { ipcErrorFields } = require("./ipcErrorFields");
const { ANALYTICS_HISTORY_BACKFILL_VERSION } = require("./analytics");

const { broadcastToWindows } = require("./windowBroadcast");
const { isFromWindow } = require("./ipcSender");
const { openExternalUrl } = require("./externalUrlOpener");
const { PRIVACY_SETTINGS_URL, usesAppControlPicker } = require("./macAppControl");
const { dictionaryWordKey } = require("../utils/dictionaryWordKey");
const tokenStore = require("./tokenStore");
const accountScopeBinding = require("./accountScopeBinding");
const affiliateLinks = require("./affiliateLinks");
const { createNoteFilesSync } = require("./noteFilesSync");
const { registerProductHelpIpc, remoteHelpPolicyState } = require("./productHelp");
const { captureAuthFence, createCloudApiRequestHandler } = require("./cloudApiRequest");
const { MetaActivation } = require("./metaActivation");
const { ProductEvents, createFileStore: createProductEventsStore } = require("./productEvents");
const { decodeLeaderboardPngDataUrl, leaderboardImageFilename } = require("./leaderboardImage");
const { withPolicyRequestHeaders } = require("./policyRequestHeaders");
const {
  createWorkspacePolicyManager,
  isScreenContextBlocked,
} = require("./workspacePolicyManager");
const {
  createEnterpriseIdentityManager,
  CONFIG_REFRESH_MS,
} = require("./enterpriseIdentityManager");
const { createMeetingRecordingAdmission } = require("./meetingRecordingAdmission");
const { createEffectivePolicyManager } = require("./effectivePolicyManager");
const { devicePolicyNetworkAllowed } = require("./devicePolicyNetwork");
const {
  policyRefusalKey,
  productOperationAllowed,
  productPolicyState,
  realtimeSelection,
  runningOperationAllowed,
} = require("./productPolicy");
const {
  createPolicyResponseError,
  readPolicyResponseError,
  toPolicyFailure,
} = require("./policyResponseError");
const { classifyAndLog } = require("./networkErrors");
const { resolveSystemDefaultMicrophone } = require("./systemDefaultMicrophone");
const { isProviderSettingsTarget } = require("./providerHttpErrors");
const { isSettingsTarget, isPlansBillingTarget } = require("./settingsTargets");
const {
  registerConnectorIpc,
  createConnectorPolicyResolver,
  createConnectorAuthLookup,
  POLICY_TIMEOUT_MS,
} = require("./connectors/connectorIpc");
const { createNoteAttendeesLookup, searchContacts } = require("./connectors/contactSearch");
// Classified errors show the provider's display name; routes only carry its id.
// ipcMain.handle keeps only the message when a promise rejects, dropping custom
// props — proxy handlers return the classified fields so the renderer can
// rebuild the error.

// Analytics uploads cross two asynchronous boundaries: renderer -> main and
// main -> cloud. Pin every local queue operation to the same authenticated
// account generation so a delayed pass cannot adopt a replacement session.
function assertAnalyticsSyncContext(context) {
  if (context == null) return null;
  const state = tokenStore.getState();
  if (
    typeof context !== "object" ||
    typeof context.accountId !== "string" ||
    context.accountId.length === 0 ||
    !Number.isInteger(context.authGeneration) ||
    !state.token ||
    state.generation !== context.authGeneration
  ) {
    throw Object.assign(new Error("Authentication context changed during analytics sync"), {
      code: "AUTH_CONTEXT_CHANGED",
    });
  }
  return context.accountId;
}
const STALE_SYNC_ACK = { success: false, changes: 0, stale: true };
// The account each sign-in (token generation) was scoped to. A chat ack names
// the account it was sent as, and main accepts that only when it is the one
// the push's sign-in was scoped to, so a window left over from another sign-in
// can't move a row. A renderer can only name an account it has scoped to.
const scopedAccountByGeneration = new Map();
function syncSenderAccount(accountId, authGeneration) {
  return typeof accountId === "string" &&
    accountId &&
    scopedAccountByGeneration.get(authGeneration) === accountId
    ? accountId
    : null;
}
// A workspace id from the renderer: a non-empty string, or null for none.
// The note queues a sync pass reads (DatabaseManager.getPendingNotes).
const SYNC_NOTE_QUEUES = new Set([null, undefined, "private", "team", "syncable"]);

function isWorkspaceIdArgument(value) {
  return value === null || (typeof value === "string" && value.trim().length > 0);
}
// A local row id from the renderer.
function isRowIdArgument(value) {
  return Number.isInteger(value) && value > 0;
}
// The spaces a search may read: null when the caller names none, and nothing
// when it names them in any other shape than a list of row ids.
function spaceIdsArgument(value) {
  if (value == null) return null;
  return Array.isArray(value) && value.every(isRowIdArgument) ? value : [];
}
// Workspace calls may name the account they were made for. One that arrives
// after another account signed in is refused rather than applied to it.
function isForOtherAccount(accountId, activeAccountId) {
  return accountId !== undefined && accountId !== activeAccountId;
}
const INVALID_DEVICE_NOTES_REQUEST = {
  success: false,
  code: "invalid_request",
  error: "The request is malformed",
};
const ACCOUNT_CHANGED_RESULT = {
  success: false,
  code: "ACCOUNT_CHANGED",
  error: "The account changed before the workspace call arrived",
};
// Local engines resolve a failed decode instead of throwing. Retry turns that
// into a coded error so the toast says what went wrong rather than blaming a
// missing engine.
function localTranscriptionFailure(result) {
  const error = new Error(result.message || result.error || "Local transcription failed");
  if (result.code === "NO_SPEECH_DETECTED" || result.message === "No audio detected") {
    error.code = "NO_SPEECH_DETECTED";
  } else if (result.error === "invalid_response") {
    error.code = "INVALID_RESPONSE";
    error.messageKey = "controlPanel.history.retryErrors.invalidResponse";
  }
  return error;
}
// The answer product work gets when the policy refuses or retires it.
const policyBlockedMessage = (snapshot) => i18nMain.t(policyRefusalKey(snapshot));
const policyBlockedFailure = (snapshot) => ({
  success: false,
  code: "DEVICE_POLICY_BLOCKED",
  error: policyBlockedMessage(snapshot),
});
// Which diarization dialect a resolved endpoint speaks, for Custom endpoints
// that front a known provider. Null when the host offers no known dialect.
const { i18nMain, changeLanguage } = require("./i18nMain");
const { ONBOARDING_DEMO_KINDS, ONBOARDING_DEMO_STATUSES } = require("./onboardingInputPolicy");
const { focusWindowsHotkeyCaptureWindow } = require("./hotkeyCaptureFocus");
const AudioStorageManager = require("./audioStorage");
const { SkillLibrary } = require("./skills/skillLibrary");
const { registerSkillsIpc } = require("./skills/skillsIpc");
const AgentStreamRequestRegistry = require("./agentStreamRequestRegistry");
const createMeetingTranscriptionLifecycle = require("./meetingTranscriptionLifecycle");

const MeetingEchoLeakDetector = require("./meetingEchoLeakDetector");
const createMeetingSystemAudioWatchdog = require("./meetingSystemAudioWatchdog");
const createMeetingSystemAudioHandover = require("./meetingSystemAudioHandover");
const {
  computeChunkStats,

  MEETING_MIC_SILENCE_RMS,
  MEETING_MIC_SILENCE_PEAK,
} = require("./meetingMicGate");
const { deriveDetectorPreferences } = require("./meetingDetectionPreferencePolicy");

const { applySmartSpacing } = require("./smartSpacing");
const { applyAutoLearnSetting } = require("./autoLearnSetting");
const {
  DEFAULT_RETENTION_SETTINGS,
  createRetentionSettingsHandler,
} = require("./retentionSettings");
const {
  applyConfirmedSpeaker,
  applySuggestedSpeaker,
  canAutoRelabelSpeaker,
} = require("./speakerAssignmentPolicy");
const { normalizeStoredSpeakerCount } = require("./speakerCount");
const postMigrationDetector = require("./postMigrationDetector");
const screenContextCapture = require("./screenContextCapture");
const { classifyToneAppCategory } = require("./toneAppCategories");
const {
  DEFAULT_EXPECTED_SPEAKER_COUNT,
  EMBEDDING_VERSION,
  MAX_SPEAKER_COUNT,
} = require("../constants/speakerDetection.json");
const { UPLOAD_AUDIO_EXTENSIONS } = require("../constants/uploadAudioFormats.json");

const { getCalendarAvailability } = require("./calendarAvailabilityService");
const { CALENDAR_LOOKBACK_MS } = require("./calendarCacheWindow");

// Meeting capture runs at 24 kHz (see meetingRecordingStore AudioContext); cloud
// streaming providers must be told the true PCM rate or they misread the audio.

// The realtime clients default to a 0.6 server-VAD threshold, raised in #630 to
// keep mic ambient noise from opening turns. The system loopback channel's noise
// floor is digital silence, so it keeps the original, more sensitive threshold —
// at 0.6 quiet remote speech may never trip the VAD and the whole channel
// transcribes to nothing.

// Debounce delay: wait for user to stop typing before processing corrections
const AUTO_LEARN_DEBOUNCE_MS = 1500;
// Suggestions the invite dialog shows under its field.
const INVITE_SUGGESTION_LIMIT = 5;

// Route caps vary by provider (Gemini's inline-base64 limit is the lowest), so
// the message reports the cap that actually applied.

// The enterprise "Test Connection" probe only needs one word back, but the
// Azure Responses API rejects max_output_tokens below 16.

const { createAbortError } = require("./abortError");
const productEventsFile = () => path.join(getAppDataDirectory(), "product-events.json");
const { createUploadCancelRegistry } = require("./uploadCancelRegistry");

// Chunk retries need their own connection pool: recovering a wedged chunk pool
// must not abort an unrelated inline upload that has no collateral retry path.

// Counts initiated pool drops so a chunk can tell whether its failure was
// collateral from a teardown that happened while its body was on the wire.

// Canonicalize allowed dirs so realpath'd inputs match on macOS (/var -> /private/var).
// Deliberately narrow: user-picked paths anywhere else are approved individually via
// approvedAudioPaths, so a compromised renderer can't read arbitrary files.
// __Secure-openwhispr.session_token in production, and the names older builds used.
const SESSION_COOKIE_PATTERN = /(?:^|;\s*)[^=;]*session_token=/;
// Recordings save-temp-audio wrote for the chat voice draft, until deleted.
const voiceDraftAudioPaths = new Set();

// Cleanup toast wording for replies the main-process providers reject; mirror
// TRUNCATED_/EMPTY_OUTPUT_MESSAGE_KEY in services/ai/chatRequestBody.ts (#2091).

const {
  isMeetingFolderRef,
  resolveMeetingDestination,
  rememberMeetingDestination,
  meetingDestinationContext,
} = require("./meetingNotificationDestination");

// A replaced or revoked session must go quiet and drop what it holds: a commit
// would send its audio on, and a late final or socket error would land in the
// renderer as if it came from the live session.
function retireStreaming(streaming) {
  if (!streaming) return;
  streaming.onPartialTranscript = null;
  streaming.onFinalTranscript = null;
  streaming.onError = null;
  streaming.onSessionEnd = null;
  if (streaming.cleanupAll) streaming.cleanupAll();
  else streaming.cleanupWarmConnection?.();
  streaming.disconnect({ commit: false }).catch(() => {});
}

// The dictation's renderer hears of the revocation at once and falls back,
// rather than streaming into a closed session behind a frozen preview.
function retireProductStream(handlers, property) {
  handlers[property]?.onError?.(new Error(i18nMain.t("common.policyTranscriptionRestricted")));
  retireStreaming(handlers[property]);
  handlers[property] = null;
  handlers._remoteStreamPolicies.delete(property);
}

function cancelWindowRequests(registry) {
  for (const win of BrowserWindow.getAllWindows()) registry.cancelSender(win.webContents.id);
}

// What both policy retirements end: a disallowed preview, product request or
// cloud request. `remoteStopped` also ends every request that leaves the device.
function abortDisallowedRequests(handlers, snapshot, remoteStopped = false) {
  const allowed = (channel, args, accountId = snapshot.accountId) =>
    runningOperationAllowed(snapshot, accountId, appVersion, channel, args);
  if (!allowed("start-dictation-preview")) handlers._stopLocalDictationPreview?.();
  for (const [controller, operation] of handlers._productRequests ?? []) {
    if (
      (remoteStopped && operation.remote) ||
      !allowed(operation.channel, operation.args, operation.accountId)
    )
      controller.abort();
  }
  for (const [channel, registry] of [
    ["cloud-agent-stream-start", handlers._agentStreamRequests],
    ["cloud-reason", handlers._cloudReasonRequests],
    ["cloud-transcribe", handlers._cloudTranscriptionRequests],
  ]) {
    if (remoteStopped || !allowed(channel)) cancelWindowRequests(registry);
  }
}

class IPCHandlers {
  constructor(managers) {
    this.workspaceHandlers = new Map();
    this.remoteMeetingNotes = new Set();
    this.environmentManager = managers.environmentManager;
    this.databaseManager = managers.databaseManager;
    this.clipboardManager = managers.clipboardManager;
    this.windowManager = managers.windowManager;
    this.parakeetManager = managers.parakeetManager || null;
    this.updateManager = managers.updateManager;
    this.windowsKeyManager = managers.windowsKeyManager;
    this.linuxKeyManager = managers.linuxKeyManager;
    this.textEditMonitor = managers.textEditMonitor;
    this.selectionManager = managers.selectionManager;
    this.getTrayManager = managers.getTrayManager;
    this.requestHostRestart = managers.requestHostRestart;
    this.googleCalendarManager = managers.googleCalendarManager;
    this.connectorManager = managers.connectorManager;
    this.microsoftCalendarManager = managers.microsoftCalendarManager;
    this.appleCalendarManager = managers.appleCalendarManager;
    this.meetingDetectionEngine = managers.meetingDetectionEngine;
    this.managedMeetingPolicy = managers.managedMeetingPolicy;
    this.managedDevicePolicy = managers.managedDevicePolicy;
    this.meetingAuditLog = managers.meetingAuditLog;
    this._remoteProductRetirement = new AbortController();
    this.audioTapManager = managers.audioTapManager;
    this.linuxPortalAudioManager = managers.linuxPortalAudioManager;
    this.windowsLoopbackAudioManager = managers.windowsLoopbackAudioManager;
    this.meetingAecManager = managers.meetingAecManager;
    this.getSemanticSearch = managers.getSemanticSearch;
    this.oauthProtocolRegistered = managers.oauthProtocolRegistered === true;
    this.oauthProtocol = managers.oauthProtocol || "openwhispr";
    this.sessionId = crypto.randomUUID();
    // requestId -> AbortControllers for in-flight audio-upload work (cloud
    // upload, bring-your-own-key upload, or local transcription + diarization
    // sharing one id), so a cancel can abort the exact job.
    this._uploadCancelRegistry = createUploadCancelRegistry();
    this._agentStreamRequests = new AgentStreamRequestRegistry();
    this._cloudReasonRequests = new AgentStreamRequestRegistry();
    this._cloudTranscriptionRequests = new AgentStreamRequestRegistry();
    this._enterpriseReasoningRequests = new AgentStreamRequestRegistry();
    this._calendarAuthorizationRequests = new AgentStreamRequestRegistry();
    // webContents id -> its release listener, for renderers holding the mic open.
    this._micHoldSenders = new Map();
    this.assemblyAiStreaming = null;
    this.deepgramStreaming = null;
    this.geminiStreaming = null;
    this.cortiStreaming = null;
    this._dictationStreaming = null;
    this._dictationConnectPromise = null;
    this._dictationIdleTimer = null;
    this._dictationPreviewEnabled = false;
    this._hotkeyCaptureMode = false;
    this._autoLearnEnabled = true; // Default on, synced from renderer
    this._autoLearnDebounceTimer = null;
    this._autoLearnLatestData = null;
    this._sharedDictionaryHints = { space: [], workspace: [] };
    this._dictionaryHotwordHints = null;
    this.parakeetManager?.setDictionaryProvider(() => this._getDictionaryHotwords());
    this._textEditHandler = null;
    this._onboardingDemoSession = null;
    this.audioStorageManager = new AudioStorageManager();
    this.skillLibrary = new SkillLibrary({
      userDataDir: getAppDataDirectory(),
      database: this.databaseManager,
      recommendedDir: path.join(__dirname, "skills", "recommended"),
    });
    this._retentionCleanupInterval = null;
    this._retentionSettings = { ...DEFAULT_RETENTION_SETTINGS }; // Synced from renderer
    this._retentionSettingsSynced = false;
    this._granolaImportPending = null;
    this._analyticsHistoryBackfillPromise = null;
    this.speakerDiarizationEnabled = true;
    // Default for the saved process-detection toggle. The engine keeps both detectors
    // off until the renderer syncs (see meetingDetectionPreferencePolicy.js).
    this.meetingProcessDetection = true;
    this.activeMeetingSpeakerConfig = null;
    this._setupTextEditMonitor();
    this._setupRetentionCleanup();
    this._logDetectedGpus();
    // Warm the OS default mic answer before the first hotkey press (~2s on Windows).
    resolveSystemDefaultMicrophone();
    this.setupHandlers();
    // Lives for the app's lifetime; IPCHandlers has no teardown path.
    tokenStore.subscribe((state) => this._handleAuthTokenChange(state));
  }

  registerWorkspaceHandler(channel, handler) {
    const operation = require("./workspaceCommands").channels[channel];
    if (!(this.workspaceHandlers instanceof Map)) this.workspaceHandlers = new Map();
    if (!operation || this.workspaceHandlers.has(operation))
      throw new Error("Invalid workspace operation registration");
    this.workspaceHandlers.set(operation, handler);
    ipcMain.handle(channel, (_event, ...args) => handler(...args));
  }

  invokeWorkspace(operation, args) {
    const handler = this.workspaceHandlers.get(operation);
    if (!handler) throw new Error("This operation is unavailable in the remote workspace");
    return handler(...args);
  }

  saveRecordingAudio(id, audioBuffer, metadata) {
    const transcription = this.databaseManager.getTranscriptionById(id);
    const timestamp = transcription?.timestamp || null;
    const result = this.audioStorageManager.saveAudio(id, Buffer.from(audioBuffer), timestamp);
    if (result.success) {
      this.databaseManager.updateTranscriptionAudio(id, {
        hasAudio: 1,
        audioDurationMs: metadata?.durationMs || null,
        provider: metadata?.provider || null,
        model: metadata?.model || null,
      });
      const updated = this.databaseManager.getTranscriptionById(id);
      if (updated) broadcastToWindows("transcription-updated", updated);
    }
    return result;
  }

  getWorkspaceIdentity() {
    const state = tokenStore.getState();
    const scope = accountScopeBinding.resolveActiveAccountScope({
      ...state,
      binding: accountScopeBinding.read(),
    });
    const accountId = this.databaseManager.activeAccountId;
    if (
      (state.token && (!scope || scope.accountId !== accountId)) ||
      (!state.token && accountId != null)
    )
      throw new Error("Finish verifying the OpenWhispr business account on the PC.");
    return { accountId: accountId ?? null, authGeneration: state.generation };
  }

  async getWorkspaceContext() {
    const identity = this.getWorkspaceIdentity();
    const policy = await this.readWorkspacePolicy();
    const current = this.getWorkspaceIdentity();
    if (
      current.accountId !== identity.accountId ||
      current.authGeneration !== identity.authGeneration
    )
      throw new Error("The PC business account changed. Reconnect to its current workspace.");
    const retention = {
      ...this._retentionSettings,
      ready:
        this._retentionSettingsSynced &&
        (identity.accountId == null || this._retentionSettings.localHistoryPolicyResolved),
    };
    return { ...identity, policy, retention, version: appVersion, platform: process.platform };
  }

  assertRemoteHistoryWrite(audio = false) {
    const account = this.getWorkspaceIdentity();
    if (
      !this._retentionSettingsSynced ||
      (account.accountId != null && !this._retentionSettings.localHistoryPolicyResolved)
    )
      throw new Error("Wait for the PC App to load its history and privacy settings.");
    if (
      !this._retentionSettings.dataRetentionEnabled ||
      (audio && this._retentionSettings.audioRetentionDays === 0)
    )
      throw new Error("This history retention is disabled in the PC App.");
  }

  createFolderWithEffects(name, spaceId, parentFolderId) {
    const result = this.databaseManager.createFolder(name, spaceId, parentFolderId);
    if (result?.success && result?.folder) {
      setImmediate(() => {
        broadcastToWindows("folder-created", result.folder);
        this.noteFiles.ensureFolder(result.folder.id);
      });
    }
    return result;
  }

  getMeetingNotificationDestination(owner) {
    if (!this.windowManager.isMeetingNotificationOwner(owner))
      return { success: false, code: "STALE_NOTIFICATION" };
    try {
      const context = meetingDestinationContext(
        this.databaseManager,
        owner,
        this.windowManager.meetingRecentDestinations
      );
      this.windowManager.meetingRecentDestinations = context.recentDestinations;
      return { success: true, value: context };
    } catch (error) {
      return {
        success: false,
        code: error.code === "NOTE_UNAVAILABLE" ? error.code : "FOLDERS_UNAVAILABLE",
      };
    }
  }

  selectMeetingNotificationFolder(owner, ref) {
    const result = this.getMeetingNotificationDestination(owner);
    if (!result.success) return result;
    if (result.value.existingNote)
      return { success: false, code: "LINKED_NOTE_CHANGED", context: result.value };
    if (!isMeetingFolderRef(ref)) return { success: false, code: "INVALID_REQUEST" };
    const folder = result.value.folders.find(
      (f) => f.id === ref.folderId && f.space_id === ref.spaceId
    );
    if (!folder) return { success: false, code: "FOLDER_UNAVAILABLE" };
    owner.selectedDestination = { folderId: folder.id, spaceId: folder.space_id };
    this.windowManager.meetingRecentDestinations = rememberMeetingDestination(
      this.windowManager.meetingRecentDestinations,
      owner.selectedDestination
    );
    return {
      success: true,
      value: {
        ...result.value,
        selectedDestination: owner.selectedDestination,
        recentDestinations: this.windowManager.meetingRecentDestinations,
      },
    };
  }

  createMeetingNotificationFolder(owner, request) {
    if (!this.windowManager.isMeetingNotificationOwner(owner))
      return { success: false, code: "STALE_NOTIFICATION" };
    if (
      !request ||
      typeof request.requestId !== "string" ||
      !request.requestId.trim() ||
      request.requestId.length > 128 ||
      typeof request.name !== "string" ||
      !Number.isSafeInteger(request.spaceId) ||
      request.spaceId <= 0
    )
      return { success: false, code: "INVALID_REQUEST" };
    const name = request.name.trim();
    if (!name) return { success: false, code: "FOLDER_NAME_REQUIRED" };
    const cached = owner.createRequests.get(request.requestId);
    if (cached && (cached.name !== name || cached.spaceId !== request.spaceId))
      return { success: false, code: "INVALID_REQUEST" };
    // Bound per-prompt retry bookkeeping. Successful IDs stay stable for the prompt's lifetime.
    if (!cached && owner.createRequests.size >= 32)
      return { success: false, code: "INVALID_REQUEST" };
    const contextResult = this.getMeetingNotificationDestination(owner);
    if (!contextResult.success) return contextResult;
    if (contextResult.value.existingNote)
      return { success: false, code: "LINKED_NOTE_CHANGED", context: contextResult.value };
    if (!contextResult.value.spaces.some((space) => space.id === request.spaceId))
      return { success: false, code: "SPACE_UNAVAILABLE" };
    try {
      let ref = cached?.ref;
      if (ref) {
        if (!resolveMeetingDestination(this.databaseManager, ref))
          return { success: false, code: "FOLDER_UNAVAILABLE" };
      } else {
        const result = this.createFolderWithEffects(name, request.spaceId);
        if (!result?.success || !result.folder)
          return {
            success: false,
            code:
              result?.error === "A folder with that name already exists"
                ? "FOLDER_NAME_TAKEN"
                : result?.error === "Space not found"
                  ? "SPACE_UNAVAILABLE"
                  : "CREATE_FAILED",
          };
        ref = { folderId: result.folder.id, spaceId: result.folder.space_id };
        owner.createRequests.set(request.requestId, { name, spaceId: request.spaceId, ref });
        this.windowManager.sendToControlPanel("meeting-notification-folder-created", {
          folderId: ref.folderId,
        });
      }
      const refreshed = this.getMeetingNotificationDestination(owner);
      return refreshed.success
        ? { success: true, value: { ...refreshed.value, createdFolder: ref } }
        : refreshed;
    } catch {
      return { success: false, code: "CREATE_FAILED" };
    }
  }

  // Every window caches the dictionary and snippets in its store and in
  // localStorage, and a whole-list save writes that cache back. After an
  // account switch the cache must hold the new account's lists, or the next
  // save would copy the previous account's words into this one.
  // The account the database scopes rows by, and whose rows are in view. The
  // credential scope broadcast says neither: it stays quiet on a token rotation,
  // and it is null on any sign-out, even when the device's only account stays
  // in view.
  _broadcastDatabaseAccountScope() {
    broadcastToWindows("database-account-scope-changed", this.databaseManager.getAccountScope());
  }

  _broadcastAccountScopedSettings() {
    try {
      broadcastToWindows("dictionary-updated", this.databaseManager.getDictionary());
      broadcastToWindows("snippets-updated", this.databaseManager.getSnippets());
    } catch (error) {
      debugLogger.error(
        "Failed to broadcast account-scoped dictionary and snippets",
        { error: error.message },
        "database"
      );
    }
  }

  // Called once a cookie session has had its bearer migration: before that, a
  // session with no bearer would read as a proven guest.
  loadLocalModelPolicy() {
    void this._localModelPolicy?.resolve().catch(() => {});
  }

  _handleAuthTokenChange({ generation, token }) {
    this._meetingAdmission?.cancelPending();
    this._cancelCalendarAuthorizations();
    // A new bearer may belong to another account, so its policy is fetched
    // before new work; only a sign-out ends the work already running. A real
    // account switch is cancelled once set-active-account-scope learns it.
    // Clearing a session that never existed changes no one's identity, so a
    // guest's running work carries on.
    const provenGuest =
      this._authTokenHeld === false && typeof this.databaseManager.activeAccountId !== "string";
    this._authTokenHeld = Boolean(token);
    if (token) {
      this._localModelPolicy?.invalidate();
      this._audioFeaturePolicy?.invalidate();
    } else {
      if (!provenGuest) this._localModelPolicy?.cancelJobs();
      this._audioFeaturePolicy?.invalidate();
      if (!provenGuest) {
        this._audioFeaturePolicy?.cancelJobs();
        this._stopMeetingForPolicy?.("accountChanged");
      }
    }
    this.windowManager.retireMeetingNotificationScope();
    // Like the jobs above, enterprise audio outlives a token rotation; a
    // different account or workspace retires it once it is learned.
    if (!token) {
      if (!provenGuest) this._retireAccountProductStreams?.(this.databaseManager.activeAccountId);
      this._retireEnterpriseAudio?.(false, "accountChanged");
      this._enterpriseAudioOwner = null;
    }
    this._enterpriseAudioBinding = null;
    this._enterpriseAudioScope = null;
    this._enterpriseAudioScopeRevision = (this._enterpriseAudioScopeRevision ?? 0) + 1;
    this.enterpriseIdentityManager?.clear();
    if (!token) {
      const scopeChanged = this.databaseManager.activeAccountId !== null;
      this._noteFilesSync?.flushSync();
      this.databaseManager.setActiveAccountId(null);
      this.databaseManager.ensureAccountDefaultFolders();
      this._flushAccountRepairMirrors();
      if (scopeChanged) this._noteFilesSync?.accountChanged();
      this._clearDictionaryHotwordHints();
      accountScopeBinding.clear();
      broadcastToWindows("active-account-scope-changed", null);
      this._broadcastDatabaseAccountScope();
      if (scopeChanged) this._broadcastAccountScopedSettings();
      // As set-active-account-scope does: a connect can't outlive its account.
      this.connectorManager?.accountChanged();
    }
    this.updateManager?.invalidatePolicy?.();
    const effectivePolicy = this.effectivePolicyManager?.invalidate();
    // Signed out is a guest, whose verdict (the device's policy, if any) is known.
    if (!token) this._localModelPolicy?.invalidate(effectivePolicy);
    void this.updateManager?.refreshPolicy?.();
    void this.refreshEffectivePolicy?.();
    broadcastToWindows("auth-token-state-changed", {
      generation,
      hasToken: Boolean(token),
    });
    // A sign-out or another account changes whose login shows.
    void this.connectorManager?.notifyStatusChanged();
  }

  // A failed claim leaves the notes where they were, visible signed out, and
  // must not stop the sign-in that runs it.
  _claimSignedOutPrivateNotes() {
    try {
      const claimed = this.databaseManager.claimSignedOutPrivateNotes();
      if (claimed.notes > 0 || claimed.folders > 0) this.notifyVectorChanges();
      if (claimed.notes > 0) {
        this.noteFiles.notesMoved();
        broadcastToWindows("device-notes-changed");
      }
      return true;
    } catch (error) {
      debugLogger.error(
        "Claiming signed-out private notes at sign-in failed",
        { error: error.message },
        "database"
      );
      return false;
    }
  }

  _cancelCalendarAuthorizations() {
    for (const senderId of this._calendarAuthorizationRequests?.requestsBySender.keys() ?? []) {
      this._calendarAuthorizationRequests.cancelSender(senderId);
    }
  }

  // Reconstructing counters from the transcripts already on disk records exactly
  // what "keep local history" turns off, so it answers to the same switch the
  // live path checks in audioManager.saveTranscription. The main process boots
  // with defaults rather than the user's choice, so an unsynced setting is not
  // consent either -- the renderer's first sync is what starts this (#1370).
  _canReconstructAnalyticsHistory() {
    return this._retentionSettingsSynced && this._retentionSettings.dataRetentionEnabled;
  }

  /** Whether a signed-in account is bound to this install. */
  _hasActiveAccountScope() {
    return Boolean(accountScopeBinding.read());
  }

  // The switch alone is not enough to start: a managed workspace can force local
  // history off, and that policy arrives over the network while this scan takes
  // milliseconds, so the renderer reports the permissive personal default until
  // it lands. Waiting for the real answer is only possible where there is one --
  // signed out the policy store stays idle forever and the user's own preference
  // is the only authority there is. Mid-scan arrival needs no separate check:
  // a policy that resolves "always_off" flips the switch, which the loop reads.
  _mayStartAnalyticsHistoryReconstruction() {
    if (!this._canReconstructAnalyticsHistory()) return false;
    if (this._retentionSettings.localHistoryPolicyResolved === true) return true;
    return !this._hasActiveAccountScope();
  }

  // Reconciliation is best-effort. Analytics reads await it so later-eligible
  // history shows up before the numbers are read, which means a failure here
  // must never fail the read itself: a broken scan would otherwise blank an
  // Insights summary that SQLite could have answered perfectly well.
  async _ensureAnalyticsHistoryBackfilled() {
    if (!this._mayStartAnalyticsHistoryReconstruction()) return { inserted: 0, scanned: 0 };
    if (this._analyticsHistoryBackfillPromise) return this._analyticsHistoryBackfillPromise;
    // The failure is absorbed inside this promise rather than around the
    // creator's await, because callers that join an in-flight pass are handed
    // this promise directly and would otherwise receive the raw rejection --
    // which is every analytics read that arrives while the startup pass is
    // still scanning.
    const backfillPromise = (async () => {
      let inserted = 0;
      let scanned = 0;
      let skipped = 0;
      let stoppedEarly = false;
      const state = this.databaseManager.getAnalyticsHistoryBackfillState(
        ANALYTICS_HISTORY_BACKFILL_VERSION
      );
      if (state.scannedThroughId >= state.targetId) return { inserted, scanned };
      while (true) {
        // The database reads its persisted cursor again for every batch. An
        // older row made eligible while this pass yields can move that cursor
        // backward without being overwritten by stale in-memory progress.
        const batch = this.databaseManager.backfillAnalyticsHistoryBatch({
          throughId: state.targetId,
          checkpointVersion: ANALYTICS_HISTORY_BACKFILL_VERSION,
        });
        inserted += batch.inserted;
        scanned += batch.scanned;
        skipped += batch.skipped;
        if (batch.complete) break;
        await new Promise((resolve) => setImmediate(resolve));
        // The switch can be turned off while this pass yields -- by the user, or
        // by a managed policy that resolved after the renderer's first sync sent
        // the personal default. Re-reading it here stops the scan at the next
        // batch boundary instead of mining the rest of a history the user has
        // just opted out of.
        if (!this._canReconstructAnalyticsHistory()) {
          stoppedEarly = true;
          break;
        }
      }
      if (inserted > 0) broadcastToWindows("analytics-changed");
      if (scanned > 0) {
        debugLogger.info(
          stoppedEarly
            ? "Analytics history backfill stopped: local history was turned off mid-scan"
            : "Analytics history backfill complete",
          { inserted, skipped, scanned },
          "analytics"
        );
      }
      return { inserted, scanned };
    })().catch((error) => {
      debugLogger.error("Analytics history backfill failed", { error: error.message }, "analytics");
      return { inserted: 0, scanned: 0 };
    });
    this._analyticsHistoryBackfillPromise = backfillPromise;
    // Cleared after the assignment above, never inside the pass: a scan that
    // finishes without ever awaiting would otherwise strand its own resolved
    // promise here and every later read would join a pass that already ended.
    void backfillPromise.then(() => {
      if (this._analyticsHistoryBackfillPromise === backfillPromise) {
        this._analyticsHistoryBackfillPromise = null;
      }
    });
    return backfillPromise;
  }

  // The dictation slot reports its own changes from the renderer. Slots
  // registered through IPC have to announce theirs here so macOS can re-derive
  // which keys the native Globe listener owns.
  _notifyHotkeyChanged(hotkey) {
    ipcMain.emit("hotkey-changed", null, hotkey);
  }

  _releaseMicHold(sender) {
    const release = this._micHoldSenders.get(sender.id);
    if (!release) return;
    this._micHoldSenders.delete(sender.id);
    sender.off("destroyed", release);
    sender.off("did-finish-load", release);
    this.meetingDetectionEngine?.setMicWarmHold(this._micHoldSenders.size > 0);
  }

  // Shared by the upload IPC handler and the CLI bridge. `filePath` must
  // already have passed resolveAllowedAudioPath (or approveAudioPath).

  approveAudioPath(filePath) {
    approveAudioPath(filePath);
  }

  // Note writes are journaled by SQLite triggers (pending_vector_changes); this
  // only wakes an active semantic index to drain them.
  notifyVectorChanges() {
    this.getSemanticSearch?.()?.notifyChanges();
  }

  get noteFiles() {
    this._noteFilesSync ??= createNoteFilesSync({
      getDatabase: () => this.databaseManager,
      // Mirrors include inactive accounts; their speaker names need the same scope.
      getSpeakerMappings: (noteId) =>
        Object.fromEntries(
          this.databaseManager.db
            .prepare("SELECT speaker_id, display_name FROM speaker_mappings WHERE note_id = ?")
            .all(noteId)
            .map((mapping) => [mapping.speaker_id, mapping.display_name])
        ),
    });
    return this._noteFilesSync;
  }

  _asyncMirrorWrite(note) {
    this.noteFiles.writeNote(note);
  }

  _flushAccountRepairMirrors() {
    const { noteFiles } = this;
    if (!noteFiles.enabled) return;
    noteFiles.queueAccountRepairNotes();
    noteFiles.containersChanged();
  }

  _captureMirrorDeletionNotes(filter) {
    if (!this.noteFiles.enabled) return new Map();
    const notes =
      filter.id !== undefined
        ? this.databaseManager.getNotesForMirror([filter.id])
        : this.databaseManager.getNotesForMirrorDeletion(filter);
    return new Map(
      notes.map((note) => [
        note.id,
        {
          note,
          speakerMappings: this._buildSpeakerMappings(note.id),
        },
      ])
    );
  }

  _asyncMirrorDelete(noteId, snapshots) {
    const snapshot = snapshots?.get(noteId);
    this.noteFiles.deleteNote(noteId, snapshot?.note, snapshot?.speakerMappings);
  }

  // A deleted folder's files go by note id, not with its directory: another
  // account's folder can share that directory, and so can files of the user's.
  // Other accounts' notes were released to the space root, so they're rewritten.
  _mirrorRemovedFolder({ noteIds = [], relocatedNotes = [] }, snapshots) {
    const removedIds = new Set(noteIds);
    // Local folder deletes also erase tombstones omitted from the live-note result.
    const otherIds = [...(snapshots?.keys() ?? [])].filter((noteId) => !removedIds.has(noteId));
    if (otherIds.length > 0) {
      const existingIds = new Set(this.databaseManager.getExistingNoteIds(otherIds));
      for (const noteId of otherIds) if (!existingIds.has(noteId)) removedIds.add(noteId);
    }
    for (const noteId of removedIds) this._asyncMirrorDelete(noteId, snapshots);
    for (const note of relocatedNotes) {
      if (!note.deleted_at) this._asyncMirrorWrite(note);
    }
    this.noteFiles.containersChanged();
  }

  // Deleting a folder deletes its subfolders, and their notes, with it.
  _captureSubfolderDeletionNotes(folderId, snapshots) {
    if (!this.noteFiles.enabled) return;
    for (const subfolder of this.databaseManager.getSubfolders(folderId)) {
      const subfolderSnapshots = this._captureMirrorDeletionNotes({ folder_id: subfolder.id });
      for (const [noteId, snapshot] of subfolderSnapshots) snapshots.set(noteId, snapshot);
    }
  }

  _buildSpeakerMappings(noteId) {
    const arr = this.databaseManager.getSpeakerMappings(noteId);
    const map = {};
    for (const m of arr) {
      map[m.speaker_id] = m.display_name;
    }
    return map;
  }

  _parseNonSelfParticipants(participantsJson) {
    if (!participantsJson) return [];
    let participants;
    try {
      participants = JSON.parse(participantsJson);
    } catch (_) {
      return [];
    }
    if (!Array.isArray(participants) || participants.length === 0) return [];
    const googleEmails = new Set(
      this.databaseManager.getGoogleAccounts().map((a) => a.email.toLowerCase())
    );
    // Rooms aren't speakers; notes linked before rooms were left out may hold them.
    return participants.filter(
      (p) =>
        p &&
        p.self !== true &&
        p.resource !== true &&
        !googleEmails.has((p.email || "").toLowerCase())
    );
  }

  _getNoteNonSelfParticipants(noteId) {
    if (!noteId) return [];
    try {
      const note = this.databaseManager.getNote(noteId);
      return this._parseNonSelfParticipants(note?.participants);
    } catch (_) {
      return [];
    }
  }

  _resolveOneOnOneOtherParticipant(participantsJson) {
    const others = this._parseNonSelfParticipants(participantsJson);
    if (others.length !== 1) return null;
    const displayName = others[0].displayName || others[0].email;
    if (!displayName) return null;
    const email = (others[0].email || "").toLowerCase().trim() || null;
    return { displayName, email };
  }

  _noteExpectedSpeakerCountOrNull(note) {
    const stored = normalizeStoredSpeakerCount(note?.expected_speaker_count);
    if (stored != null) {
      return stored;
    }
    const others = this._parseNonSelfParticipants(note?.participants).length;
    if (others > 0) {
      return Math.min(others + 1, MAX_SPEAKER_COUNT);
    }
    return null;
  }

  _resolveNoteExpectedSpeakerCount(note) {
    return this._noteExpectedSpeakerCountOrNull(note) ?? DEFAULT_EXPECTED_SPEAKER_COUNT;
  }

  _resolveInitialMeetingSpeakerConfig(noteId) {
    let note = null;
    if (noteId != null) {
      try {
        note = this.databaseManager.getNote(noteId);
      } catch (_) {
        note = null;
      }
    }
    const enabled =
      (note?.diarization_enabled == null
        ? this.speakerDiarizationEnabled
        : note.diarization_enabled !== 0) !== false;
    return { enabled, expectedCount: this._resolveNoteExpectedSpeakerCount(note) };
  }

  // Participants added mid-meeting must raise the speaker cap that was derived
  // from the note at recording start. A count the user set via the stepper
  // (explicit) is never overridden.
  //
  // Raise-only: lowering the cap below the clusters already discovered would make
  // _assignOrForceCluster fold every later voice onto an existing speaker — the
  // exact identity collapse this refresh exists to prevent. A roster that shrinks
  // (or empties) mid-meeting therefore leaves the cap where it is.
  _refreshMeetingSpeakerConfigFromNote(noteId, note) {
    const config = this.activeMeetingSpeakerConfig;
    if (!config || config.explicit) return;
    if (noteId == null || this._activeMeetingNoteId !== noteId) return;

    const expectedCount = this._noteExpectedSpeakerCountOrNull(note);
    if (expectedCount == null || expectedCount <= config.expectedCount) return;

    this.activeMeetingSpeakerConfig = { ...config, expectedCount };
    broadcastToWindows("meeting-session-speaker-config-updated", {
      enabled: config.enabled,
      expectedCount,
    });
    debugLogger.info(
      "Meeting speaker config refreshed from participants",
      { noteId, expectedCount },
      "speaker"
    );
  }

  _getPersonalDictionarySafe() {
    try {
      return this.databaseManager.getDictionary();
    } catch {
      return [];
    }
  }

  // Auto-learn excludes the personal dictionary and shared words that already
  // reach the prompt. A shared word cut by the prompt budget can still be learned.
  _getDictionarySafe() {
    const { space, workspace } = this._sharedDictionaryHints;
    return [...this._getPersonalDictionarySafe(), ...space, ...workspace];
  }

  _getDictionaryHotwords() {
    const personal = this._getPersonalDictionarySafe();
    const hints = this._dictionaryHotwordHints;
    if (!hints || hints.accountId !== this.databaseManager.activeAccountId) return personal;
    const { space, workspace, suppressedPersonal } = hints;
    return [
      ...personal.filter((word) => !suppressedPersonal.has(dictionaryWordKey(word))),
      ...space,
      ...workspace,
    ];
  }

  _clearDictionaryHotwordHints() {
    this._dictionaryHotwordHints = null;
    this.parakeetManager?.refreshHotwordsSoon();
  }

  _cleanupTextEditMonitor() {
    if (this._autoLearnDebounceTimer) {
      clearTimeout(this._autoLearnDebounceTimer);
      this._autoLearnDebounceTimer = null;
    }
    this._autoLearnLatestData = null;
    if (this.textEditMonitor && this._textEditHandler) {
      this.textEditMonitor.removeListener("text-edited", this._textEditHandler);
      this._textEditHandler = null;
    }
  }

  async _logDetectedGpus() {
    const { listNvidiaGpus } = require("../utils/gpuDetection");
    const gpus = await listNvidiaGpus();
    if (gpus.length > 0) {
      debugLogger.info(
        "NVIDIA GPUs detected",
        {
          count: gpus.length,
          devices: gpus.map((g) => `[${g.index}] ${g.name} (${g.vramMb}MB) ${g.uuid}`),
        },
        "gpu"
      );
    } else {
      debugLogger.debug("No NVIDIA GPUs detected", {}, "gpu");
    }
  }

  _setupRetentionCleanup() {
    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
    // No sweep at startup: _retentionSettings still holds the 30-day default
    // until the renderer syncs, so sweeping here deletes audio a user set to
    // keep for 60/90 days or forever (#1370). The first sync runs the first
    // sweep instead.
    this._retentionCleanupInterval = setInterval(() => {
      if (this._retentionSettingsSynced) this._runRetentionCleanup();
    }, SIX_HOURS_MS);
  }

  _runRetentionCleanup() {
    const { audioRetentionDays, transcriptRetentionDays } = this._retentionSettings;
    try {
      if (transcriptRetentionDays > 0) {
        const { ids, analyticsPurged } =
          this.databaseManager.deleteTranscriptionsExpiredBefore(transcriptRetentionDays);
        for (const id of ids) {
          this.audioStorageManager.deleteAudio(id);
          broadcastToWindows("transcription-deleted", { id });
        }
        if (analyticsPurged > 0) broadcastToWindows("analytics-changed");
      }
      if (audioRetentionDays > 0) {
        this.audioStorageManager.cleanupExpiredAudio(audioRetentionDays, this.databaseManager);
      }
    } catch (error) {
      debugLogger.error("Retention cleanup failed", { error: error.message }, "audio-storage");
    }
  }

  _setupTextEditMonitor() {
    if (!this.textEditMonitor) return;

    this._textEditHandler = (data) => {
      if (
        !data ||
        typeof data.originalText !== "string" ||
        typeof data.newFieldValue !== "string"
      ) {
        debugLogger.debug("[AutoLearn] Invalid event payload, skipping");
        return;
      }

      const { originalText, newFieldValue } = data;

      debugLogger.debug("[AutoLearn] text-edited event", {
        originalPreview: originalText.substring(0, 80),
        newValuePreview: newFieldValue.substring(0, 80),
      });

      this._autoLearnLatestData = { originalText, newFieldValue };

      if (this._autoLearnDebounceTimer) {
        clearTimeout(this._autoLearnDebounceTimer);
      }

      this._autoLearnDebounceTimer = setTimeout(() => {
        this._processCorrections();
      }, AUTO_LEARN_DEBOUNCE_MS);
    };

    this.textEditMonitor.on("text-edited", this._textEditHandler);
  }

  _processCorrections() {
    this._autoLearnDebounceTimer = null;
    if (!this._autoLearnLatestData) return;
    if (!this._autoLearnEnabled) {
      debugLogger.debug("[AutoLearn] Disabled, skipping correction processing");
      this._autoLearnLatestData = null;
      return;
    }

    const { originalText, newFieldValue } = this._autoLearnLatestData;
    this._autoLearnLatestData = null;

    try {
      const { extractCorrections } = require("../utils/correctionLearner");
      const currentDict = this._getDictionarySafe();
      const corrections = extractCorrections(originalText, newFieldValue, currentDict);
      debugLogger.debug("[AutoLearn] Corrections result", {
        corrections,
        dictSize: currentDict.length,
      });

      if (corrections.length > 0) {
        const saveResult = this.databaseManager.applyDictionaryChanges(
          { add: corrections },
          "learned"
        );

        if (saveResult?.success === false) {
          debugLogger.debug("[AutoLearn] Failed to save dictionary", { error: saveResult.error });
          return;
        }

        // Broadcast the post-save normalized list, not the raw input (which
        // still has case-variant dupes), so renderers don't flash ghost rows.
        broadcastToWindows("dictionary-updated", this.databaseManager.getDictionary());
        this.parakeetManager?.refreshHotwordsSoon();

        // Show the overlay so the toast is visible (it may have been hidden after dictation)
        this.windowManager.showDictationPanel();
        broadcastToWindows("corrections-learned", corrections);
        debugLogger.debug("[AutoLearn] Saved corrections", { corrections });
      }
    } catch (error) {
      debugLogger.debug("[AutoLearn] Error processing corrections", { error: error.message });
    }
  }

  // Remember the failed backend, and the error line that explains it, so the
  // backend isn't re-attempted (and its model reload re-paid) on every launch
  // and the settings card can say why (#1736). Cleared by retry, re-download,
  // delete, and the once-per-upgrade reset. The reason is written in the same
  // .env write as the flag. A failure with no readable reason clears the older
  // one, so a stale cause is never shown.

  // Captured before a handler stops the server to touch pack files (stopServer
  // clears currentServerModel); tells _applyWhisperGpuPreference what to reload.

  // Apply a GPU pack change to the loaded server without blocking the caller's
  // IPC reply (a Vulkan cold start can take minutes); the renderer follows
  // progress by polling whisper-server-status. Returns whether a reload was
  // kicked off so the UI shows "activating" only when one is coming.

  // Mints a Corti access token from stored BYOK credentials. Shared by the
  // dictation streaming handlers and the meeting realtime-token resolver.

  _stopRemoteProductWork() {
    this._remoteProductRetirement?.abort();
    this._remoteProductRetirement = new AbortController();
    for (const controller of this.enterpriseStreamAborts?.values() ?? []) controller.abort();
    for (const controller of this.activeUrlDownloads?.values() ?? []) controller.abort();
    this._remoteCalendarsStarted = false;
    abortDisallowedRequests(this, this.effectivePolicyManager.getCurrent(), true);
    cancelWindowRequests(this._enterpriseReasoningRequests);
    if (this._meetingMicStreaming || this._meetingSystemStreaming)
      this._stopMeetingForPolicy?.("policyRestricted");
    for (const key of [
      "assemblyAiStreaming",
      "deepgramStreaming",
      "geminiStreaming",
      "cortiStreaming",
      "_dictationStreaming",
    ])
      retireProductStream(this, key);
    // The meeting stop above already told the meeting's renderer.
    for (const key of ["_meetingMicStreaming", "_meetingSystemStreaming"]) {
      retireStreaming(this[key]);
      this[key] = null;
    }
    this.googleCalendarManager?.stop();
    this.microsoftCalendarManager?.stop();
  }

  _retireDisallowedProductWork(snapshot) {
    abortDisallowedRequests(this, snapshot);
    const allowed = (channel, args, accountId = snapshot.accountId) =>
      runningOperationAllowed(snapshot, accountId, appVersion, channel, args);
    for (const [property, operation] of this._remoteStreamPolicies) {
      if (!allowed(operation.channel, operation.args, operation.accountId))
        retireProductStream(this, property);
    }
    for (const [streamId, provider] of this._enterpriseStreamProviders) {
      if (!allowed("enterprise-stream-start", [{ provider }]))
        this.enterpriseStreamAborts.get(streamId)?.abort();
    }
    const meetingOptions = this.getMeetingTranscriptionOptions?.();
    if (meetingOptions && !allowed("meeting-transcription", [meetingOptions]))
      this._stopMeetingForPolicy?.("policyRestricted");
    if (!allowed("gcal-start-oauth")) {
      this.googleCalendarManager?.stop();
      this.microsoftCalendarManager?.stop();
      this._remoteCalendarsStarted = false;
    }
  }

  _startRemoteProductWork() {
    if (!this._remoteCalendarsReady || this._remoteCalendarsStarted) return;
    if (
      !productOperationAllowed(
        this.effectivePolicyManager.getCurrent(),
        appVersion,
        "gcal-start-oauth"
      )
    )
      return;
    this._remoteCalendarsStarted = true;
    this.googleCalendarManager?.start();
    this.microsoftCalendarManager?.start();
  }

  startPolicyCalendars() {
    this._remoteCalendarsReady = true;
    const snapshot = this.effectivePolicyManager.getCurrent();
    if (snapshot.success && !snapshot.localOnly) this._startRemoteProductWork();
  }

  setupHandlers() {
    this._remoteStreamPolicies = new Map();
    this._retireAccountProductStreams = (accountId) => {
      this.googleCalendarManager?.stop();
      this.microsoftCalendarManager?.stop();
      this._remoteCalendarsStarted = false;
      for (const [property, operation] of this._remoteStreamPolicies) {
        if (operation.accountId !== accountId) continue;
        if (operation.pending) {
          // Drop held audio before a late handshake can flush it. The pending
          // marker stays until its owners finish and check their own clients.
          retireStreaming(operation.streaming);
          if (this[property] === operation.streaming) this[property] = null;
        } else retireProductStream(this, property);
      }
      for (const [controller, operation] of this._productRequests) {
        if (operation.accountId === accountId) controller.abort();
      }
    };
    this._productRequests = new Map();
    this._productRequestContext = new AsyncLocalStorage();
    this._enterpriseStreamProviders = new Map();
    // Work that leaves the device doesn't start on a verdict still on its way,
    // and waits for one: a held verdict answers at once, the network only as
    // long as a policy decision may take.
    const awaitVerdict = async (event) => {
      await this.refreshEffectivePolicy(event, { held: true });
      if (this.effectivePolicyManager.getCurrent().status !== "loading") return;
      let timer;
      await Promise.race([
        this.refreshEffectivePolicy(event),
        new Promise((resolve) => {
          timer = setTimeout(resolve, POLICY_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
    };
    const mayStart = (operation) => {
      const policy = this.effectivePolicyManager.getCurrent();
      return (
        (!operation.remote || (!policy.localOnly && policy.status !== "loading")) &&
        productOperationAllowed(policy, appVersion, operation.channel, operation.args)
      );
    };
    const createProductHandler = (channel, handler, remote = false) => {
      return async (event, ...args) => {
        const startedPolicy = this.effectivePolicyManager.getCurrent();
        const operation = { channel, args, remote, accountId: startedPolicy.accountId };
        // Only the pill's live request belongs to its Cancel button. History and file
        // uploads can later use the same provider through their own IPC channels.
        if (
          channel === "proxy-assemblyai-transcription" ||
          channel === "proxy-elevenlabs-transcription"
        )
          operation.liveDictationSenderId = event.sender.id;
        // Retry and file routing can select a different provider. Capture the
        // owner before dispatch waits, then enforce it only on the AssemblyAI route.
        if (
          channel === "proxy-assemblyai-transcription" ||
          (channel === "retry-transcription" &&
            args[1]?.cloudTranscriptionProvider === "assemblyai") ||
          (channel === "transcribe-audio-file-byok" && args[0]?.provider === "assemblyai")
        )
          operation.dictationWorkspaceAtDispatch = captureDictationWorkspace();
        if (channel === "cloud-api-request")
          operation.args = [
            args[0],
            {
              resolvingShareVisibility:
                args[0]?.method?.toUpperCase() === "POST" &&
                /^\/api\/notes\/[^/?#]+\/share\/rotate-token\/?(?:[?#]|$)/.test(args[0]?.path),
            },
          ];
        operation.guestLocalDictation =
          startedPolicy.workspaceRequired === false &&
          operation.accountId === null &&
          ["transcribe-local-whisper", "transcribe-local-parakeet"].includes(channel);
        operation.preserveCreateReceipt =
          channel === "cloud-api-request" &&
          !args[0]?.public &&
          args[0]?.method?.toUpperCase() === "POST" &&
          args[0]?.path === "/api/conversations/create";
        const streamProperty = channel.startsWith("dictation-realtime-")
          ? "_dictationStreaming"
          : /^(assemblyai|deepgram|gemini|corti)-streaming-(start|warmup)$/.test(channel)
            ? {
                assemblyai: "assemblyAiStreaming",
                deepgram: "deepgramStreaming",
                gemini: "geminiStreaming",
                corti: "cortiStreaming",
              }[channel.split("-")[0]]
            : null;
        let streamPolicy;
        const controller = new AbortController();
        operation.signal = controller.signal;
        const interrupted = () =>
          controller.signal.reason?.code === "TRANSCRIPTION_CANCELLED"
            ? { success: false, error: "Cancelled", code: "TRANSCRIPTION_CANCELLED" }
            : policyBlockedFailure(this.effectivePolicyManager.getCurrent());
        this._productRequests.set(controller, operation);
        try {
          void this.refreshEffectivePolicy(event);
          if (operation.remote && this.effectivePolicyManager.getCurrent().status === "loading")
            await awaitVerdict(event);
          if (
            controller.signal.aborted ||
            this.effectivePolicyManager.getCurrent().accountId !== operation.accountId ||
            !mayStart(operation)
          )
            return interrupted();
          if (streamProperty) {
            const previousStreamPolicy = this._remoteStreamPolicies.get(streamProperty);
            if (
              previousStreamPolicy?.pending &&
              previousStreamPolicy.accountId !== operation.accountId
            )
              return { success: false, error: "Operation in progress" };
            streamPolicy = previousStreamPolicy?.pending
              ? previousStreamPolicy
              : { channel, args, accountId: operation.accountId, pending: 0 };
            streamPolicy.pending += 1;
            this._remoteStreamPolicies.set(streamProperty, streamPolicy);
            operation.streamPolicy = streamPolicy;
          }
          const result = await this._productRequestContext.run(operation, () =>
            handler(event, ...args)
          );
          // The sender-bound acknowledgement must learn which cloud copy now exists.
          if (operation.preserveCreateReceipt && result?.success) return result;
          let snapshot = this.effectivePolicyManager.getCurrent();
          if (
            !controller.signal.aborted &&
            snapshot.status === "loading" &&
            snapshot.deviceReady &&
            snapshot.accountId === operation.accountId &&
            snapshot.authGeneration !== startedPolicy.authGeneration
          ) {
            await this.refreshEffectivePolicy(event);
            snapshot = this.effectivePolicyManager.getCurrent();
          }
          if (snapshot.accountId !== operation.accountId) {
            return {
              success: false,
              code: "AUTH_CONTEXT_CHANGED",
              error: "Authentication context changed during the request",
            };
          }
          if (controller.signal.aborted) return interrupted();
          if (operation.dictationCleanupSignal?.aborted)
            return { success: false, ...ipcErrorFields(operation.dictationCleanupSignal.reason) };
          if (
            (!operation.remote || !snapshot.localOnly) &&
            runningOperationAllowed(
              snapshot,
              operation.accountId,
              appVersion,
              operation.channel,
              operation.args
            )
          )
            return result;
          if ((!snapshot.success && snapshot.status !== "loading") || snapshot.localOnly)
            this._stopRemoteProductWork();
          else if (snapshot.success) this._retireDisallowedProductWork(snapshot);
          return policyBlockedFailure(this.effectivePolicyManager.getCurrent());
        } finally {
          this._productRequests.delete(controller);
          if (streamPolicy) {
            streamPolicy.pending -= 1;
            const snapshot = this.effectivePolicyManager.getCurrent();
            if (
              operation.streaming &&
              (controller.signal.aborted ||
                !runningOperationAllowed(
                  snapshot,
                  operation.accountId,
                  appVersion,
                  channel,
                  args
                ))
            ) {
              retireStreaming(operation.streaming);
              if (this[streamProperty] === operation.streaming) this[streamProperty] = null;
            }
            if (
              this._remoteStreamPolicies.get(streamProperty) === streamPolicy &&
              !streamPolicy.pending &&
              (!this[streamProperty] || !streamPolicy.streaming)
            )
              this._remoteStreamPolicies.delete(streamProperty);
          }
        }
      };
    };
    const handleProduct = (channel, handler, remote = false) =>
      ipcMain.handle(channel, createProductHandler(channel, handler, remote));
    const handleRemoteProduct = (channel, handler) => handleProduct(channel, handler, true);
    // Register file work before the product gate can await an effective policy.
    const handleRemoteFile = (channel, handler) =>
      ipcMain.handle(channel, (event, ...args) => {
        const options = channel === "transcribe-audio-file-cloud" ? args[1] : args[0];
        const { signal, release } = this._uploadCancelRegistry.register(options?.requestId);
        const guarded = createProductHandler(
          channel,
          () => handler({ signal }, event, ...args),
          true
        );
        return guarded(event, ...args).finally(release);
      });
    const ownProductStream = (streaming) => {
      const operation = this._productRequestContext.getStore();
      if (!operation?.streamPolicy) return streaming;
      if (this.effectivePolicyManager.getCurrent().accountId !== operation.accountId)
        throw Object.assign(new Error("Authentication context changed during the request"), {
          code: "AUTH_CONTEXT_CHANGED",
        });
      operation.signal.throwIfAborted();
      if (!streaming) return streaming;
      operation.streaming = streaming;
      operation.streamPolicy.streaming = streaming;
      if (
        operation.channel.endsWith("-start") ||
        !operation.streamPolicy.channel.endsWith("-start")
      ) {
        operation.streamPolicy.channel = operation.channel;
        operation.streamPolicy.args = operation.args;
      }
      return streaming;
    };
    // Work that turns remote here starts remote work, under new remote work's rules.
    const trackTranscriptionRoute = async (route, selectedMode) => {
      const operation = this._productRequestContext.getStore();
      if (route.transport === "error") return operation.signal;
      const mode =
        route.transport === "local"
          ? "local"
          : route.transport === "managed"
            ? "enterprise"
            : route.transport === "cloud"
              ? "openwhispr"
              : route.provider === "self-hosted" || selectedMode === "self-hosted"
                ? "self-hosted"
                : "providers";
      const turnsRemote = !operation.remote && mode !== "local";
      operation.channel =
        route.transport === "proxied" && route.provider === "assemblyai"
          ? "proxy-assemblyai-transcription"
          : "batch-transcription";
      operation.args = [{ mode, provider: route.provider ?? "" }];
      operation.remote = mode !== "local";
      if (turnsRemote) {
        if (this.effectivePolicyManager.getCurrent().status === "loading") await awaitVerdict();
        if (!mayStart(operation)) {
          throw Object.assign(
            new Error(policyBlockedMessage(this.effectivePolicyManager.getCurrent())),
            { code: "DEVICE_POLICY_BLOCKED" }
          );
        }
      }
      return operation.signal;
    };
    const handleProviderTranscription = (channel, handler) =>
      handleRemoteProduct(channel, (event, options) =>
        handler(event, options, this._productRequestContext.getStore().signal)
      );
    // A push is acked only under the sign-in that sent it. After an account switch
    // the ack would hand an unattributed row to the new account although the cloud
    // copy is the old one's, so it is dropped and the row stays pending. A pulled
    // row is written only under the sign-in that fetched it, for the same reason.
    // The account counts as well as the token: a session revoked under the same
    // token drops the scope to signed out, and a row still arriving from that
    // sign-in's pull would be stored with no owner.
    const isStaleSyncAck = (expectedAuthGeneration) =>
      tokenStore.getState().generation !== expectedAuthGeneration ||
      scopedAccountByGeneration.get(expectedAuthGeneration) !==
        this.databaseManager.activeAccountId;
    const isStaleNoteWrite = (guard) =>
      guard !== undefined &&
      (!guard ||
        !(guard.accountId === null || typeof guard.accountId === "string") ||
        !Number.isSafeInteger(guard.authGeneration) ||
        guard.accountId !== this.databaseManager.activeAccountId ||
        guard.authGeneration !== tokenStore.getState().generation);
    // Each handler takes at most one renderer argument, so the job's signal
    // always lands after it and can't be supplied by the renderer. onRefused
    // hears a refusal of work that did not go ahead, with that argument.
    const handleAudioFeature = (channel, purpose, handler, onRefused) =>
      ipcMain.handle(channel, (event, options) =>
        this._audioFeaturePolicy.run(event, purpose, (signal) => handler(event, options, signal), {
          onRefused: onRefused && ((failure) => onRefused(failure, options)),
        })
      );
    const auditMeetingRefusal = ({ code }, trigger, noteId) =>
      this.meetingAuditLog?.recordingRefused({ noteId, trigger, reason: code });
    // Runs a job under the audio policy and the caller's own cancellation
    // ({ signal, release }); the handler gets one signal for both.
    const runAudioJob = (event, purpose, { signal, release }, handler) =>
      this._audioFeaturePolicy
        .run(event, purpose, handler, {
          signal: this._productRequestContext.getStore()?.signal
            ? AbortSignal.any(
                [signal, this._productRequestContext.getStore().signal].filter(Boolean)
              )
            : signal,
        })
        .finally(release);
    ipcMain.handle("onboarding-set-window-mode", (_event, mode) =>
      this.windowManager.setOnboardingWindowMode(mode)
    );

    ipcMain.handle("permission-guide-open", (event, state) =>
      this.windowManager.permissionGuide.open(event, state)
    );
    ipcMain.handle("permission-guide-close", (event) =>
      this.windowManager.permissionGuide.closeFromOwner(event)
    );
    ipcMain.handle("permission-guide-state", (event) =>
      this.windowManager.permissionGuide.stateFor(event)
    );
    ipcMain.on("permission-guide-action", (event, action) =>
      this.windowManager.permissionGuide.handleAction(event, action)
    );
    ipcMain.on("permission-guide-drag", (event, target) =>
      this.windowManager.permissionGuide.startDrag(event, target)
    );

    // The agent window's own channels; each checks that it is the sender.
    ipcMain.on("agent-window-ready", (event) => this.windowManager.agentWindow?.markReady(event));
    ipcMain.on("agent-window-drag", (event, dragging) =>
      this.windowManager.agentWindow?.setDragging(event, dragging)
    );
    ipcMain.handle(
      "agent-window-set-layout",
      (event, request) => this.windowManager.agentWindow?.setLayout(event, request) ?? false
    );
    ipcMain.handle("agent-window-hide", (event) =>
      Boolean(this.windowManager.agentWindow?.hide(event))
    );
    ipcMain.handle(
      "agent-window-voice-state",
      (event, state, attempt) =>
        this.windowManager.agentWindow?.setVoiceState(event, state, attempt) ?? false
    );
    // The dictation window's ways into the assistant: its pill menu's Ask
    // assistant, and a conversational wake-word command it transcribed.
    ipcMain.handle("open-agent-window", (event) => {
      if (!isFromWindow(event, this.windowManager.mainWindow)) return false;
      this.windowManager.openAgentWindow();
      return true;
    });
    ipcMain.handle("agent-window-submit-command", (event, command) => {
      if (!isFromWindow(event, this.windowManager.mainWindow)) return false;
      // The renderer checked the account before sending, but it can change
      // between that check and this delivery, or while the command waits for
      // the agent window to load.
      const isCurrent = () => !this.databaseManager.accountChangedSince(command?.spokenAt);
      if (!isCurrent()) return false;
      return this.windowManager.agentWindow?.deliverCommand(command, { isCurrent }) ?? false;
    });

    // WindowManager owns every teardown path for a demo (id-matched end,
    // onboarding-set-active(false), control panel closed); without this hook a
    // renderer crash mid-demo would leave the session set and broadcast every
    // later dictation's transcripts on onboarding-demo-event forever.
    this.windowManager.onOnboardingDemoTeardown = () => {
      this._onboardingDemoSession = null;
    };

    ipcMain.handle("onboarding-set-active", (_event, active) => {
      if (typeof active !== "boolean") return false;
      const result = this.windowManager.setOnboardingActive(active);
      // The dictation panel can show the GPU pack notice only once the normal
      // app is up: until then it stays hidden.
      const noticeWindow = this._gpuPackNoticeWindow?.();
      if (!active && noticeWindow && noticeWindow === this.windowManager.mainWindow) {
        noticeWindow.webContents.send("gpu-pack-migration-notice-ready");
      }
      return result;
    });

    ipcMain.handle("onboarding-demo-begin", (_event, session) => {
      if (
        !session ||
        typeof session.id !== "string" ||
        session.id.length > 128 ||
        !ONBOARDING_DEMO_KINDS.has(session.kind)
      ) {
        return false;
      }
      this._onboardingDemoSession = {
        id: session.id,
        kind: session.kind,
        startedAt: Date.now(),
      };
      return this.windowManager.beginOnboardingDemo(session.kind);
    });

    ipcMain.handle("onboarding-demo-end", (_event, id) => {
      if (this._onboardingDemoSession?.id === id) {
        // Session cleanup rides on the teardown hook above.
        this.windowManager.endOnboardingDemo();
      }
      return true;
    });

    ipcMain.handle("onboarding-demo-stop", (_event, id) => {
      if (this._onboardingDemoSession?.id !== id) return false;
      return this.windowManager.stopOnboardingDemoRecording();
    });

    ipcMain.handle("onboarding-demo-publish", (_event, event) => {
      const session = this._onboardingDemoSession;
      if (!session || !event || event.kind !== session.kind) return false;
      if (!ONBOARDING_DEMO_STATUSES.has(event.status)) return false;
      const text = typeof event.text === "string" ? event.text.slice(0, 20000) : undefined;
      const message = typeof event.message === "string" ? event.message.slice(0, 500) : undefined;
      const tool = typeof event.tool === "string" ? event.tool.slice(0, 64) : undefined;
      const level = Number.isFinite(event.level)
        ? Math.min(1, Math.max(0, event.level))
        : undefined;
      broadcastToWindows("onboarding-demo-event", {
        demoId: session.id,
        kind: session.kind,
        status: event.status,
        text,
        message,
        tool,
        level,
      });
      return true;
    });

    ipcMain.handle("window-minimize", () => {
      if (this.windowManager.controlPanelWindow) {
        this.windowManager.controlPanelWindow.minimize();
      }
    });

    ipcMain.handle("window-maximize", () => {
      if (this.windowManager.controlPanelWindow) {
        if (this.windowManager.controlPanelWindow.isMaximized()) {
          this.windowManager.controlPanelWindow.unmaximize();
        } else {
          this.windowManager.controlPanelWindow.maximize();
        }
      }
    });

    ipcMain.handle("window-close", () => {
      if (this.windowManager.controlPanelWindow) {
        this.windowManager.controlPanelWindow.close();
      }
    });

    ipcMain.handle("window-is-maximized", () => {
      if (this.windowManager.controlPanelWindow) {
        return this.windowManager.controlPanelWindow.isMaximized();
      }
      return false;
    });

    ipcMain.handle("snap-to-meeting-mode", () => {
      this.windowManager.snapControlPanelToMeetingMode();
    });

    ipcMain.handle("restore-from-meeting-mode", () => {
      this.windowManager.restoreControlPanelFromMeetingMode();
      this.meetingDetectionEngine?.setMeetingModeActive(false);
    });

    ipcMain.handle("hide-window", () => {
      this.windowManager.hideDictationPanel();
    });

    ipcMain.handle("show-dictation-panel", () => {
      this.windowManager.showDictationPanel({ reposition: true });
    });

    ipcMain.handle("open-settings-section", async (_event, section) => {
      if (
        !isSettingsTarget(section) &&
        !isProviderSettingsTarget(section) &&
        !isPlansBillingTarget(section)
      ) {
        return { success: false };
      }
      await this.windowManager.openSettings(section);
      return { success: true };
    });

    ipcMain.handle("capture-dictation-target", async () => {
      // Recording start awaits this handler, so the Linux/Windows window probe
      // runs in the background: a stalled AT-SPI peer would otherwise hold the
      // microphone for seconds (#1944). Its consumers wait for it themselves.
      void this.selectionManager?.captureTarget?.();
      const pid = (await this.textEditMonitor?.captureTargetPid?.()) ?? null;
      return { success: true, pid };
    });

    // Tone & Style: which kind of app the dictation is going into. Runs while
    // the user speaks; only the category reaches the renderer.
    ipcMain.handle("capture-dictation-app-category", async () => {
      const context = await this.selectionManager?.getTargetAppContext?.();
      const category = classifyToneAppCategory(context);
      debugLogger.debug("Dictation app category", {
        category,
        hasWindowTitle: !!context?.windowTitle,
        hasUrlHost: !!context?.urlHost,
      });
      return category;
    });

    ipcMain.handle("force-stop-dictation", () => {
      if (this.windowManager?.forceStopMacCompoundPush) {
        this.windowManager.forceStopMacCompoundPush("manual");
      }
      return { success: true };
    });

    ipcMain.handle("set-main-window-interactivity", (event, shouldCapture) => {
      this.windowManager.setMainWindowInteractivity(Boolean(shouldCapture));
      return { success: true };
    });

    ipcMain.handle("set-main-window-input-region", (event, region) => {
      if (event.sender !== this.windowManager.mainWindow?.webContents) return null;
      return this.windowManager.setMainWindowInputRegion(region);
    });

    ipcMain.handle("get-main-window-horizontal-direction", () => {
      return this.windowManager.getMainWindowHorizontalDirection();
    });

    ipcMain.handle("set-notification-interactivity", (event, interactive) => {
      this.windowManager.setNotificationInteractivity(event.sender, Boolean(interactive));
      return { success: true };
    });

    ipcMain.handle("resize-main-window", (event, sizeKey) => {
      return this.windowManager.resizeMainWindow(sizeKey);
    });

    ipcMain.handle("resize-assistant-window-to-content", (event, surfaceHeight) => {
      return this.windowManager.resizeAssistantWindowToContent(surfaceHeight);
    });

    ipcMain.handle("resize-dictation-error-window-to-content", (event, surfaceHeight) => {
      return this.windowManager.resizeDictationErrorWindowToContent(surfaceHeight);
    });

    let credentialGeneration = 0;

    this.registerWorkspaceHandler("db-save-transcription", async (text, rawText, options) => {
      const result = this.databaseManager.saveTranscription(text, rawText, options);
      if (result?.success && result?.transcription) {
        setImmediate(() => {
          const transcription = this.databaseManager.getTranscriptionById(result.transcription.id);
          if (transcription) broadcastToWindows("transcription-added", transcription);
        });
      }
      return result;
    });

    ipcMain.handle("db-account-changed-since", (_event, occurredAt) =>
      this.databaseManager.accountChangedSince(occurredAt)
    );

    this.registerWorkspaceHandler("db-get-transcriptions", async (limit = 50, options = {}) => {
      return this.databaseManager.getTranscriptions(limit, options);
    });

    this.registerWorkspaceHandler("analytics-record-event", async (input) => {
      // The renderer only warns when this write fails, then saves the
      // transcription as completed anyway -- leaving a row the backfill is
      // the only thing that will ever reconcile.
      const result = this.databaseManager.recordAnalyticsEvent(input);
      // Dictation and the control panel are separate renderers, so the
      // Insights view can only learn about a new event through the main process.
      if (result?.success && !result.ignored) {
        setImmediate(() => {
          broadcastToWindows("analytics-changed");
        });
      }
      return result;
    });

    this.registerWorkspaceHandler("analytics-get-summary", async () => {
      await this._ensureAnalyticsHistoryBackfilled();
      return this.databaseManager.getAnalyticsSummary();
    });

    ipcMain.handle("analytics-get-pending", async (_event, limit, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      await this._ensureAnalyticsHistoryBackfilled();
      return this.databaseManager.getPendingAnalyticsEvents(limit, accountId);
    });

    ipcMain.handle("analytics-mark-synced", async (_event, eventIds, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      return this.databaseManager.markAnalyticsEventsSynced(eventIds, accountId);
    });

    ipcMain.handle("analytics-get-pending-deletes", async (_event, limit, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      return this.databaseManager.getPendingAnalyticsDeletes(limit, accountId);
    });

    ipcMain.handle("analytics-hard-delete", async (_event, eventIds, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      return this.databaseManager.hardDeleteAnalyticsEvents(eventIds, accountId);
    });

    ipcMain.handle("analytics-get-pending-clear", async (_event, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      return this.databaseManager.getPendingAnalyticsClear(accountId);
    });

    ipcMain.handle("analytics-complete-clear", async (_event, clearedThrough, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      return this.databaseManager.completeAnalyticsClear(clearedThrough, accountId);
    });

    ipcMain.handle("analytics-count-unclaimed", async (_event, context) => {
      assertAnalyticsSyncContext(context);
      await this._ensureAnalyticsHistoryBackfilled();
      return this.databaseManager.countUnclaimedAnalyticsEvents();
    });

    ipcMain.handle("analytics-count-awaiting-upload", async (_event, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      await this._ensureAnalyticsHistoryBackfilled();
      return this.databaseManager.countAnalyticsEventsAwaitingUpload(accountId);
    });

    ipcMain.handle(
      "analytics-claim-anonymous",
      async (_event, accountId, expectedAuthGeneration) => {
        const state = tokenStore.getState();
        if (!state.token || state.generation !== expectedAuthGeneration) {
          return { success: false, claimed: 0, code: "AUTH_CONTEXT_CHANGED" };
        }
        const result = this.databaseManager.claimAnonymousAnalyticsEvents(accountId);
        // Claimed rows are only pushed by the Insights view's reload, and the
        // claim itself changes nothing it renders, so tell it to reload.
        if (result?.claimed > 0) {
          setImmediate(() => {
            broadcastToWindows("analytics-changed");
          });
        }
        return result;
      }
    );

    this.registerWorkspaceHandler("db-clear-transcriptions", async () => {
      const result = this.databaseManager.clearTranscriptions();
      if (result?.success) {
        // Only the cleared history's recordings: another account's stay.
        this.audioStorageManager.deleteAudioForTranscriptions(result.ids);
        setImmediate(() => {
          broadcastToWindows("transcriptions-cleared", {
            cleared: result.cleared,
          });
          broadcastToWindows("analytics-changed");
        });
      }
      return { success: result.success, cleared: result.cleared };
    });

    this.registerWorkspaceHandler("db-delete-transcription", async (id) => {
      return this.deleteTranscriptionInternal(id);
    });

    // Audio storage handlers
    ipcMain.handle("save-transcription-audio", (_event, id, audioBuffer, metadata) =>
      this.saveRecordingAudio(id, audioBuffer, metadata)
    );

    ipcMain.handle("merge-audio-segments", async (_event, segments) => {
      try {
        if (!Array.isArray(segments) || segments.length < 2 || segments.length > 100) {
          throw new Error("Invalid audio segment count");
        }
        const normalized = segments.map((segment) => {
          if (!segment?.buffer || typeof segment.mimeType !== "string") {
            throw new Error("Invalid audio segment");
          }
          return { buffer: Buffer.from(segment.buffer), mimeType: segment.mimeType };
        });
        const { mergeAudioSegments } = require("./ffmpegUtils");
        const buffer = await mergeAudioSegments(normalized);
        // Slice to a real ArrayBuffer: Buffers sent over IPC arrive as Uint8Array,
        // and pooled Buffers share a larger underlying allocation.
        return {
          success: true,
          buffer: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
          mimeType: "audio/webm",
        };
      } catch (error) {
        debugLogger.error("Failed to merge recovered audio segments", { error: error.message });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-audio-path", async (event, id) => {
      if (!this.databaseManager.getTranscriptionById(id)) return null;
      return this.audioStorageManager.getAudioPath(id);
    });

    ipcMain.handle("show-audio-in-folder", async (event, id) => {
      if (!this.databaseManager.getTranscriptionById(id)) return { success: false };
      const filePath = this.audioStorageManager.getAudioPath(id);
      if (!filePath) return { success: false };
      shell.showItemInFolder(filePath);
      return { success: true };
    });

    ipcMain.handle("get-audio-buffer", async (event, id) => {
      if (!this.databaseManager.getTranscriptionById(id)) return null;
      const buffer = this.audioStorageManager.getAudioBuffer(id);
      return buffer ? buffer.buffer : null;
    });

    ipcMain.handle("delete-transcription-audio", async (event, id) => {
      // Only a recording of a dictation the active account can see.
      if (!this.databaseManager.getTranscriptionById(id)) return { success: false };
      const result = this.audioStorageManager.deleteAudio(id);
      if (result.success) {
        this.databaseManager.updateTranscriptionAudio(id, {
          hasAudio: 0,
          audioDurationMs: null,
          provider: null,
          model: null,
        });
      }
      return result;
    });

    ipcMain.handle("get-audio-storage-usage", async () => {
      return this.audioStorageManager.getStorageUsage({
        exceptTranscriptionIds: this.databaseManager.getOtherAccountTranscriptionIds(),
      });
    });

    ipcMain.on(
      "retention-settings-changed",
      createRetentionSettingsHandler({
        getCurrentSettings: () => this._retentionSettings,
        getOwner: () => this.windowManager.mainWindow?.webContents,
        hasSynced: () => this._retentionSettingsSynced,
        onSettingsChanged: (settings) => {
          this._retentionSettings = settings;
          this._retentionSettingsSynced = true;
          broadcastToWindows("workspace-retention-changed", {
            ...settings,
            ready: !this.databaseManager.activeAccountId || settings.localHistoryPolicyResolved,
          });
          this._runRetentionCleanup();
          // First point at which the local-history switch is known to be real.
          // After the sweep, so expired transcripts are gone before they can be
          // reconstructed into counters the sweep would only have to purge.
          void this._ensureAnalyticsHistoryBackfilled();
        },
      })
    );

    ipcMain.handle("delete-all-audio", async () => {
      // Another account's recordings stay, as with Clear history.
      const result = this.audioStorageManager.deleteAllAudio({
        exceptTranscriptionIds: this.databaseManager.getOtherAccountTranscriptionIds(),
      });
      try {
        this.databaseManager.clearAudioFlags(this.databaseManager.getTranscriptionIdsWithAudio());
      } catch (error) {
        debugLogger.error(
          "Failed to clear audio flags after delete-all",
          { error: error.message },
          "audio-storage"
        );
      }
      return result;
    });

    this.registerWorkspaceHandler("get-transcription-by-id", async (id) => {
      return this.databaseManager.getTranscriptionById(id);
    });

    ipcMain.handle("update-transcription-text", async (_event, id, text, rawText) => {
      try {
        if (!this.databaseManager.getTranscriptionById(id)) {
          return { success: false, error: "Transcription not found" };
        }
        this.databaseManager.updateTranscriptionText(id, text, rawText);
        const updated = this.databaseManager.getTranscriptionById(id);
        return { success: true, transcription: updated };
      } catch (error) {
        debugLogger.error(
          "Failed to update transcription text",
          { id, error: error.message },
          "audio-storage"
        );
        return { success: false, error: error.message };
      }
    });

    // Every window's AudioManager can hold the mic open outside a recording, so
    // gate the audio-evidence meeting detector until they all release. A
    // renderer that reloads or goes away releases implicitly — otherwise a
    // crash mid-hold would gate detection for the rest of the session.
    ipcMain.on("mic-warm-hold-changed", (event, active) => {
      if (!active) {
        this._releaseMicHold(event.sender);
        return;
      }
      if (this._micHoldSenders.has(event.sender.id)) return;
      const release = () => this._releaseMicHold(event.sender);
      this._micHoldSenders.set(event.sender.id, release);
      event.sender.on("destroyed", release);
      event.sender.on("did-finish-load", release);
      this.meetingDetectionEngine?.setMicWarmHold(true);
    });

    // Hotkey handlers run in main, while AudioManager owns the real lifecycle
    // in the dictation renderer. Only confirmed renderer state may change the
    // main-process recording gate. Preparing reserves it before the renderer
    // opens the mic; an older attempt cannot release a newer reservation.
    ipcMain.handle(
      "dictation-lifecycle-state-changed",
      (event, state, attempt, voiceAgentRequested) => {
        const dictationWindow = this.windowManager.mainWindow;
        if (!isFromWindow(event, dictationWindow) || typeof attempt !== "string" || !attempt) {
          return false;
        }
        return this.windowManager.setDictationLifecycleState(
          state,
          attempt,
          voiceAgentRequested === true
        );
      }
    );

    // Dictionary handlers
    ipcMain.on("auto-learn-changed", (_event, enabled) => {
      // Both renderer windows re-sync this on mount — ignore same-value updates (#1080).
      const { changed, enabled: next } = applyAutoLearnSetting(this._autoLearnEnabled, enabled);
      if (!changed) return;
      this._autoLearnEnabled = next;
      if (!this._autoLearnEnabled) {
        if (this._autoLearnDebounceTimer) {
          clearTimeout(this._autoLearnDebounceTimer);
          this._autoLearnDebounceTimer = null;
        }
        this._autoLearnLatestData = null;
      }
      debugLogger.debug("[AutoLearn] Setting changed", { enabled: this._autoLearnEnabled });
    });

    this.registerWorkspaceHandler("db-get-dictionary", async () => {
      return this.databaseManager.getDictionary();
    });

    // `listsAccountId`: whose list the sending window shows. Until the account
    // change reaches it, saving would copy the last account's list into this one.
    const isListFromOtherAccount = (listsAccountId) =>
      listsAccountId !== undefined && listsAccountId !== this.databaseManager.activeAccountId;

    this.registerWorkspaceHandler("db-set-dictionary", async (words, listsAccountId) => {
      if (!Array.isArray(words)) {
        throw new Error("words must be an array");
      }
      if (isListFromOtherAccount(listsAccountId)) return { success: false, stale: true };
      const result = this.databaseManager.setDictionary(words);
      this.parakeetManager?.refreshHotwordsSoon();
      return result;
    });

    ipcMain.handle("db-seed-dictionary", async (_event, words) => {
      if (!Array.isArray(words)) {
        throw new Error("words must be an array");
      }
      const result = this.databaseManager.seedDictionary(words);
      if (result.seeded) this.parakeetManager?.refreshHotwordsSoon();
      return result;
    });

    this.registerWorkspaceHandler("db-apply-dictionary-changes", async (changes, listsAccountId) => {
      const { add, remove } = changes ?? {};
      if (add !== undefined && !Array.isArray(add)) {
        throw new Error("add must be an array");
      }
      if (remove !== undefined && !Array.isArray(remove)) {
        throw new Error("remove must be an array");
      }
      if (isListFromOtherAccount(listsAccountId)) {
        return { success: false, added: 0, removed: 0, stale: true };
      }
      const result = this.databaseManager.applyDictionaryChanges({ add, remove });
      this.parakeetManager?.refreshHotwordsSoon();
      return result;
    });

    ipcMain.handle("db-get-pending-dictionary", async () => {
      return this.databaseManager.getPendingDictionary();
    });

    ipcMain.handle("db-get-pending-dictionary-deletes", async () => {
      return this.databaseManager.getPendingDictionaryDeletes();
    });

    ipcMain.handle("db-get-dictionary-by-client-id", async (_event, clientDictId) => {
      return this.databaseManager.getDictionaryEntryByClientId(clientDictId);
    });

    ipcMain.handle(
      "db-upsert-dictionary-from-cloud",
      async (_event, cloudEntry, expectedAuthGeneration) => {
        if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
        return this.databaseManager.upsertDictionaryFromCloud(cloudEntry);
      }
    );

    ipcMain.handle(
      "db-mark-dictionary-synced",
      async (
        _event,
        id,
        cloudId,
        serverUpdatedAt,
        expectedWord,
        expectedSource,
        serverSource,
        pushed,
        expectedAuthGeneration
      ) => {
        if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
        return this.databaseManager.markDictionaryEntrySynced(
          id,
          cloudId,
          serverUpdatedAt,
          expectedWord,
          expectedSource,
          serverSource,
          pushed
        );
      }
    );

    ipcMain.handle("db-hard-delete-dictionary", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      return this.databaseManager.hardDeleteDictionaryEntry(id);
    });

    ipcMain.handle("db-clear-dictionary-cloud-id", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return { success: false, stale: true };
      return this.databaseManager.clearDictionaryCloudId(id);
    });

    ipcMain.handle("db-keep-newer-dictionary-edit", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      return this.databaseManager.keepNewerDictionaryEdit(id);
    });

    ipcMain.handle("db-get-dictionary-entries-by-words", async (_event, words) => {
      if (!Array.isArray(words)) throw new Error("words must be an array");
      return this.databaseManager.getDictionaryEntriesByWords(words);
    });

    ipcMain.handle("db-mark-dictionary-words-shared", async (_event, words, sharedAt, options) => {
      if (!Array.isArray(words)) throw new Error("words must be an array");
      const pendingWords = options?.pendingWords ?? [];
      if (!Array.isArray(pendingWords)) throw new Error("pendingWords must be an array");
      if (isStaleSyncAck(options?.expectedAuthGeneration)) return { marked: [], stale: true };
      return this.databaseManager.markDictionaryWordsShared(words, sharedAt, { pendingWords });
    });

    ipcMain.handle("db-retire-moved-dictionary-words", async (_event, words, options) => {
      if (!Array.isArray(words)) throw new Error("words must be an array");
      if (isStaleSyncAck(options?.expectedAuthGeneration)) return { retired: [], stale: true };
      return this.databaseManager.retireMovedDictionaryWords(words, {
        includeSynced: options?.includeSynced !== false,
      });
    });

    ipcMain.handle("db-revive-retired-dictionary-words", async (_event, words, options) => {
      if (!Array.isArray(words)) throw new Error("words must be an array");
      if (isStaleSyncAck(options?.expectedAuthGeneration)) return { revived: [], stale: true };
      return this.databaseManager.reviveRetiredDictionaryWords(words);
    });

    ipcMain.handle("db-get-moved-dictionary-words", async () => {
      return this.databaseManager.getMovedDictionaryWords();
    });

    const requireWorkspaceId = (workspaceId) => {
      if (typeof workspaceId !== "string" || !workspaceId) {
        throw new Error("workspaceId must be a non-empty string");
      }
    };

    ipcMain.handle("db-shared-dictionary-get", async (_event, workspaceId) => {
      requireWorkspaceId(workspaceId);
      return this.databaseManager.getSharedDictionary(workspaceId);
    });

    ipcMain.handle("db-shared-dictionary-apply-pull", async (_event, workspaceId, change) => {
      requireWorkspaceId(workspaceId);
      const { upserts = [], deletedIds = [], meta } = change ?? {};
      if (!Array.isArray(upserts) || !Array.isArray(deletedIds)) {
        throw new Error("upserts and deletedIds must be arrays");
      }
      return this.databaseManager.applySharedDictionaryPull(workspaceId, {
        upserts,
        deletedIds,
        meta,
      });
    });

    ipcMain.handle("db-shared-dictionary-replace", async (_event, workspaceId, full) => {
      requireWorkspaceId(workspaceId);
      if (!Array.isArray(full?.entries)) throw new Error("entries must be an array");
      return this.databaseManager.replaceSharedDictionary(workspaceId, {
        entries: full.entries,
        meta: full.meta,
      });
    });

    ipcMain.handle("db-shared-dictionary-apply-hides", async (_event, workspaceId, change) => {
      requireWorkspaceId(workspaceId);
      const { hidden = [], unhidden = [] } = change ?? {};
      if (!Array.isArray(hidden) || !Array.isArray(unhidden)) {
        throw new Error("hidden and unhidden must be arrays");
      }
      return this.databaseManager.applySharedDictionaryHides(workspaceId, { hidden, unhidden });
    });

    ipcMain.handle("db-shared-dictionary-replace-hides", async (_event, workspaceId, hidden) => {
      requireWorkspaceId(workspaceId);
      if (!Array.isArray(hidden)) throw new Error("hidden must be an array");
      return this.databaseManager.replaceSharedDictionaryHides(workspaceId, hidden);
    });

    ipcMain.handle("db-shared-dictionary-clear", async (_event, workspaceId) => {
      if (workspaceId != null) requireWorkspaceId(workspaceId);
      return this.databaseManager.clearSharedDictionary(workspaceId);
    });

    ipcMain.handle("db-shared-dictionary-prune", async (_event, keepWorkspaceIds) => {
      if (!Array.isArray(keepWorkspaceIds)) throw new Error("keepWorkspaceIds must be an array");
      keepWorkspaceIds.forEach(requireWorkspaceId);
      return this.databaseManager.pruneSharedDictionary(keepWorkspaceIds);
    });

    ipcMain.handle("dictionary-set-shared-hints", async (_event, promptHints, hotwordHints) => {
      const isWordList = (value) =>
        Array.isArray(value) && value.every((word) => typeof word === "string");
      const isHints = (value) => isWordList(value?.space) && isWordList(value?.workspace);
      if (!isHints(promptHints)) return;
      this._sharedDictionaryHints = {
        space: [...promptHints.space],
        workspace: [...promptHints.workspace],
      };

      const suppressed = hotwordHints?.suppressedPersonal;
      const accountId = hotwordHints?.accountId ?? null;
      if (
        !isHints(hotwordHints) ||
        (suppressed !== undefined && !isWordList(suppressed)) ||
        (accountId !== null && (typeof accountId !== "string" || !accountId))
      ) {
        this._clearDictionaryHotwordHints();
        return;
      }
      const activeAccountId = this.databaseManager.activeAccountId;
      // A saved snapshot can arrive before startup validates its owner. Once
      // bound, ignore late snapshots from another account.
      if (!accountId || (activeAccountId !== null && accountId !== activeAccountId)) return;
      this._dictionaryHotwordHints = {
        accountId,
        space: [...hotwordHints.space],
        workspace: [...hotwordHints.workspace],
        suppressedPersonal: new Set((suppressed ?? []).map(dictionaryWordKey)),
      };
      this.parakeetManager?.refreshHotwordsSoon();
    });

    ipcMain.handle("db-broadcast-dictionary-updated", async () => {
      // Emit the normalized list straight from SQLite so renderers see the
      // post-dedupe truth, never a caller-supplied payload.
      const words = this.databaseManager.getDictionary();
      broadcastToWindows("dictionary-updated", words);
      this.parakeetManager?.refreshHotwordsSoon();
      return { success: true };
    });

    this.registerWorkspaceHandler("db-get-snippets", async () => {
      return this.databaseManager.getSnippets();
    });

    this.registerWorkspaceHandler("db-set-snippets", async (snippets, listsAccountId) => {
      if (!Array.isArray(snippets)) {
        throw new Error("snippets must be an array");
      }
      if (isListFromOtherAccount(listsAccountId)) return { success: false, stale: true };
      return this.databaseManager.setSnippets(snippets);
    });

    ipcMain.handle("db-seed-snippets", async (_event, snippets) => {
      if (!Array.isArray(snippets)) {
        throw new Error("snippets must be an array");
      }
      return this.databaseManager.seedSnippets(snippets);
    });

    ipcMain.handle("db-get-pending-snippets", async () => {
      return this.databaseManager.getPendingSnippets();
    });

    ipcMain.handle("db-get-pending-snippet-deletes", async () => {
      return this.databaseManager.getPendingSnippetDeletes();
    });

    ipcMain.handle(
      "db-get-snippet-for-cloud-merge",
      async (_event, cloudEntry, expectedAuthGeneration) => {
        if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
        return this.databaseManager.getSnippetForCloudMerge(cloudEntry);
      }
    );

    ipcMain.handle(
      "db-upsert-snippet-from-cloud",
      async (_event, cloudEntry, expectedAuthGeneration) => {
        if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
        return this.databaseManager.upsertSnippetFromCloud(cloudEntry);
      }
    );

    ipcMain.handle(
      "db-mark-snippet-synced",
      async (
        _event,
        id,
        cloudId,
        serverUpdatedAt,
        expectedTrigger,
        expectedReplacement,
        expectedAuthGeneration
      ) => {
        if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
        return this.databaseManager.markSnippetSynced(
          id,
          cloudId,
          serverUpdatedAt,
          expectedTrigger,
          expectedReplacement
        );
      }
    );

    ipcMain.handle("db-hard-delete-snippet", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      return this.databaseManager.hardDeleteSnippet(id);
    });

    ipcMain.handle("db-clear-snippet-cloud-id", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return { success: false, stale: true };
      return this.databaseManager.clearSnippetCloudId(id);
    });

    ipcMain.handle("db-keep-newer-snippet-edit", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      return this.databaseManager.keepNewerSnippetEdit(id);
    });

    ipcMain.handle("db-broadcast-snippets-updated", async () => {
      const snippets = this.databaseManager.getSnippets();
      broadcastToWindows("snippets-updated", snippets);
      return { success: true };
    });

    ipcMain.handle("undo-learned-corrections", async (_event, words) => {
      try {
        if (!Array.isArray(words) || words.length === 0) {
          return { success: false };
        }
        const validWords = words.filter((w) => typeof w === "string" && w.trim().length > 0);
        if (validWords.length === 0) {
          return { success: false };
        }
        const saveResult = this.databaseManager.applyDictionaryChanges({ remove: validWords });
        if (saveResult?.success === false) {
          debugLogger.debug("[AutoLearn] Undo failed to save dictionary", {
            error: saveResult.error,
          });
          return { success: false };
        }
        broadcastToWindows("dictionary-updated", this.databaseManager.getDictionary());
        this.parakeetManager?.refreshHotwordsSoon();
        debugLogger.debug("[AutoLearn] Undo: removed words", { words: validWords });
        return { success: true };
      } catch (err) {
        debugLogger.debug("[AutoLearn] Undo failed", { error: err.message });
        return { success: false };
      }
    });

    this.registerWorkspaceHandler(
      "db-save-note",
      async (
        title,
        content,
        noteType,
        sourceFile,
        audioDuration,
        folderId,
        spaceId,
        transcript,
        writeGuard
      ) => {
        if (isStaleNoteWrite(writeGuard)) return { success: false, error: "Account changed" };
        const result = this.databaseManager.saveNote(
          title,
          content,
          noteType,
          sourceFile,
          audioDuration,
          folderId,
          spaceId,
          transcript
        );
        if (result?.success && result?.note) {
          setImmediate(() => broadcastToWindows("note-added", result.note));
          this.notifyVectorChanges();
          this._asyncMirrorWrite(result.note);
        }
        return result;
      }
    );

    this.registerWorkspaceHandler("db-get-note", async (id) => {
      return this.databaseManager.getNote(id);
    });

    this.registerWorkspaceHandler("db-get-notes", async (noteType, limit, folderId, spaceId, spaceIds) => {
      return this.databaseManager.getNotes(noteType, limit, folderId, spaceId, spaceIds);
    });

    this.registerWorkspaceHandler("db-get-space-notes", async (spaceId, limit) => {
      return this.databaseManager.getNotesForSpace(spaceId, limit);
    });

    ipcMain.handle("db-get-note-undos", () => this.databaseManager.getNoteUndos());
    ipcMain.handle("db-claim-note-undo", (_event, token) =>
      this.databaseManager.claimNoteUndo(token)
    );
    ipcMain.handle("db-discard-note-undo", (_event, id, token) =>
      this.databaseManager.discardNoteUndo(id, token)
    );
    ipcMain.handle("db-undo-note-update", (_event, token) => {
      const result = this.databaseManager.undoNoteUpdate(token);
      if (result?.success && result?.note) {
        setImmediate(() => broadcastToWindows("note-updated", result.note));
        this.notifyVectorChanges();
        this._asyncMirrorWrite(result.note);
      }
      return result;
    });

    this.registerWorkspaceHandler("db-update-note", async (id, updates, options) => {
      if (isStaleNoteWrite(options?.writeGuard))
        return { success: false, error: "Account changed" };
      // A delayed renderer save must not remove a newer finite Job's already
      // committed words while this main-process recording still owns the note.
      if (
        (id === meetingNoteId || this.remoteMeetingNotes?.has(id)) &&
        typeof updates.transcript === "string" &&
        updates.transcript.startsWith("[")
      ) {
        const current = this.databaseManager.getNote(id);
        const saved = current?.transcript?.startsWith("[") ? JSON.parse(current.transcript) : [];
        const incoming = JSON.parse(updates.transcript);
        const byId = new Map(
          saved.filter((segment) => segment.id).map((segment) => [segment.id, segment])
        );
        for (const segment of incoming)
          if (segment.id) byId.set(segment.id, { ...byId.get(segment.id), ...segment });
        const unkeyed = incoming.filter((segment) => !segment.id);
        updates = {
          ...updates,
          transcript: JSON.stringify(
            [...byId.values(), ...unkeyed].sort(
              (a, b) => (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity)
            )
          ),
        };
      }
      const result = this.databaseManager.updateNote(id, updates, options);
      if (result?.success && result?.note) {
        setImmediate(() => broadcastToWindows("note-updated", result.note));
        this.notifyVectorChanges();
        this._asyncMirrorWrite(result.note);
        if (updates.participants) {
          this._tryAutoLabelOneOnOne(id);
          this._refreshMeetingSpeakerConfigFromNote(id, result.note);
        }
      }
      return result;
    });

    this.registerWorkspaceHandler("db-delete-note", async (id) => {
      return this.deleteNoteInternal(id);
    });

    this.registerWorkspaceHandler("db-search-notes", async (query, limit, spaceId, folderId, spaceIds) => {
      return this.databaseManager.searchNotes(
        query,
        limit,
        spaceId,
        folderId,
        spaceIdsArgument(spaceIds)
      );
    });

    ipcMain.handle("db-update-note-cloud-id", async (event, id, cloudId) => {
      return this.databaseManager.updateNoteCloudId(id, cloudId);
    });

    ipcMain.handle("db-update-note-share-state", async (event, id, state) => {
      const note = this.databaseManager.updateNoteShareState(id, state);
      if (note) {
        setImmediate(() => broadcastToWindows("note-updated", note));
      }
      return note;
    });

    this.registerWorkspaceHandler("db-get-folders", async (spaceId) => {
      return this.databaseManager.getFolders(spaceId);
    });

    // Notes that left the device-only list are filed, indexed and visible in
    // every window, and the list itself changed.
    const publishDeviceNoteChange = (movedNotes) => {
      this.notifyVectorChanges();
      this.noteFiles.notesMoved();
      setImmediate(() => {
        // A claimed tombstone syncs but must not appear in the renderer's list.
        for (const note of movedNotes) {
          if (!note.deleted_at) broadcastToWindows("note-updated", note);
        }
        broadcastToWindows("device-notes-changed");
      });
    };

    ipcMain.handle("db-get-device-notes", async () => this.databaseManager.getDeviceNotes());

    ipcMain.handle("db-get-device-note", async (_event, id) =>
      isRowIdArgument(id) ? this.databaseManager.getDeviceNote(id) : null
    );

    ipcMain.handle("db-move-device-notes", async (_event, request) => {
      const { noteIds, folderId, workspaceId = null, targetFolderId, accountId } = request ?? {};
      const namesNotes = Array.isArray(noteIds) && noteIds.length > 0;
      // The database reads a request naming neither as "move everything".
      if (
        !(namesNotes || isRowIdArgument(folderId)) ||
        (noteIds !== undefined && !(namesNotes && noteIds.every(isRowIdArgument))) ||
        (folderId !== undefined && !isRowIdArgument(folderId)) ||
        (targetFolderId !== undefined && !isRowIdArgument(targetFolderId)) ||
        !isWorkspaceIdArgument(workspaceId)
      ) {
        return INVALID_DEVICE_NOTES_REQUEST;
      }
      if (isForOtherAccount(accountId, this.databaseManager.activeAccountId)) {
        return ACCOUNT_CHANGED_RESULT;
      }
      const { moved, skipped, code } = this.databaseManager.moveDeviceNotesToPrivate({
        noteIds,
        folderId,
        workspaceId,
        targetFolderId,
      });
      if (code) return { success: false, code, error: "The folder is no longer available" };
      if (moved.length > 0) publishDeviceNoteChange(moved);
      return { success: true, moved, skipped };
    });

    ipcMain.handle("db-get-stand-in-ownership-candidates", async () =>
      this.databaseManager.getStandInOwnershipCandidates()
    );

    ipcMain.handle("db-resolve-stand-in-ownership", async (_event, request) => {
      const { noteId, cloudId, owned, accountId } = request ?? {};
      if (
        !isRowIdArgument(noteId) ||
        typeof cloudId !== "string" ||
        !cloudId ||
        typeof owned !== "boolean"
      ) {
        return INVALID_DEVICE_NOTES_REQUEST;
      }
      if (isForOtherAccount(accountId, this.databaseManager.activeAccountId)) {
        return ACCOUNT_CHANGED_RESULT;
      }
      const { claimed, note } = this.databaseManager.resolveStandInOwnership(
        noteId,
        cloudId,
        owned
      );
      if (claimed) publishDeviceNoteChange(note ? [note] : []);
      return { claimed };
    });

    this.registerWorkspaceHandler("db-create-folder", (name, spaceId, writeGuard, parentFolderId) =>
      isStaleNoteWrite(writeGuard)
        ? { success: false, error: "Account changed" }
        : this.createFolderWithEffects(name, spaceId, parentFolderId)
    );

    this.registerWorkspaceHandler("db-delete-folder", async (id) => {
      const snapshots = this._captureMirrorDeletionNotes({ folder_id: id });
      this._captureSubfolderDeletionNotes(id, snapshots);
      const result = this.databaseManager.deleteFolder(id);
      if (result?.success) {
        this.notifyVectorChanges();
        this._mirrorRemovedFolder(result, snapshots);
        // Subfolders first, as the database deleted them. Each event names every
        // note the delete took, so a recording in one of them hears of it.
        const noteIds = result.noteIds ?? [];
        setImmediate(() => {
          for (const folderId of result.folderIds ?? [id]) {
            broadcastToWindows("folder-deleted", { id: folderId, noteIds });
          }
        });
      }
      return result;
    });

    this.registerWorkspaceHandler("db-rename-folder", async (id, name) => {
      const result = this.databaseManager.renameFolder(id, name);
      if (result?.success && result?.folder) {
        this.noteFiles.containersChanged();
        setImmediate(() => broadcastToWindows("folder-renamed", result.folder));
      }
      return result;
    });

    this.registerWorkspaceHandler("db-move-folder-to-space", async (id, spaceId) => {
      const result = this.databaseManager.moveFolderToSpace(id, spaceId);
      if (result?.success) {
        // Qdrant payloads carry space_id — the triggers journaled the moved notes.
        this.notifyVectorChanges();
        this.noteFiles.containersChanged();
        if (result.folder) {
          setImmediate(() => broadcastToWindows("folder-synced", result.folder));
        }
      }
      return result;
    });

    ipcMain.handle("db-set-folder-parent", async (_event, id, parentFolderId, writeGuard) => {
      if (isStaleNoteWrite(writeGuard)) return { success: false, error: "Account changed" };
      const result = this.databaseManager.setFolderParent(id, parentFolderId ?? null);
      if (result?.success && result?.folder) {
        this.noteFiles.containersChanged();
        setImmediate(() => broadcastToWindows("folder-synced", result.folder));
      }
      return result;
    });

    this.registerWorkspaceHandler("db-get-folder-note-counts", async () => {
      return this.databaseManager.getFolderNoteCounts();
    });

    this.registerWorkspaceHandler("db-get-spaces", async () => {
      return this.databaseManager.getSpaces();
    });

    ipcMain.handle("db-has-other-account-rows", () => this.databaseManager.hasOtherAccountRows());
    ipcMain.handle("db-has-unclaimed-legacy-rows", () =>
      this.databaseManager.hasUnclaimedLegacyRows()
    );

    ipcMain.handle("set-active-workspace-scope", (_event, scope) => {
      if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
        return { success: false, error: "Invalid workspace scope" };
      }
      const { activeWorkspaceId = null, defaultWorkspaceId = null, accountId } = scope;
      if (!isWorkspaceIdArgument(activeWorkspaceId) || !isWorkspaceIdArgument(defaultWorkspaceId)) {
        return { success: false, error: "Invalid workspace scope" };
      }
      if (isForOtherAccount(accountId, this.databaseManager.activeAccountId)) {
        return ACCOUNT_CHANGED_RESULT;
      }
      this.databaseManager.setActiveWorkspaceScope({ activeWorkspaceId, defaultWorkspaceId });
      observeDictationWorkspace({
        accountId: getScope().accountId,
        workspaceId: activeWorkspaceId,
      });
      return { success: true };
    });

    ipcMain.handle("get-private-space-id", (_event, workspaceId = null, expectedAuthGeneration) => {
      if (!isWorkspaceIdArgument(workspaceId)) return null;
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
        return null;
      return this.databaseManager.getPrivateSpaceId(workspaceId);
    });

    // Personal cloud rows without recorded placement fall back to the account's
    // default Private, never the active workspace's.
    ipcMain.handle("get-default-private-space-id", (_event, expectedAuthGeneration) => {
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
        return null;
      return this.databaseManager.getDefaultPrivateSpaceId();
    });

    ipcMain.handle("bind-default-private-space", (_event, defaultWorkspaceId, accountId) => {
      if (typeof defaultWorkspaceId !== "string" || !defaultWorkspaceId.trim()) {
        return { success: false, error: "Invalid workspace" };
      }
      if (isForOtherAccount(accountId, this.databaseManager.activeAccountId)) {
        return ACCOUNT_CHANGED_RESULT;
      }
      if (!this.databaseManager.activeAccountId) {
        return { success: false, code: "SIGNED_OUT", error: "No account is signed in" };
      }
      this.databaseManager.bindDefaultPrivateSpace(defaultWorkspaceId);
      this.noteFiles.containersChanged();
      broadcastToWindows(
        "space-synced",
        this.databaseManager.getSpace(this.databaseManager.getDefaultPrivateSpaceId())
      );
      // Moved notes carry their space in Qdrant payloads; the triggers journaled them.
      this.notifyVectorChanges();
      return { success: true };
    });

    ipcMain.handle("copy-note-to-space", (_event, noteId, targetSpaceId, folderId = null) => {
      if (
        !isRowIdArgument(noteId) ||
        !isRowIdArgument(targetSpaceId) ||
        (folderId !== null && !isRowIdArgument(folderId))
      ) {
        return null;
      }
      const note = this.databaseManager.copyNoteToSpace(noteId, targetSpaceId, folderId);
      if (note) {
        setImmediate(() => broadcastToWindows("note-added", note));
        this.notifyVectorChanges();
        this._asyncMirrorWrite(note);
      }
      return note;
    });

    ipcMain.handle(
      "relocate-private-space",
      (_event, fromWorkspaceId, toWorkspaceId = null, accountId) => {
        if (
          typeof fromWorkspaceId !== "string" ||
          !fromWorkspaceId.trim() ||
          !isWorkspaceIdArgument(toWorkspaceId)
        ) {
          return { success: false, error: "Invalid workspace" };
        }
        if (isForOtherAccount(accountId, this.databaseManager.activeAccountId)) {
          return ACCOUNT_CHANGED_RESULT;
        }
        if (!this.databaseManager.activeAccountId) {
          return { success: false, code: "SIGNED_OUT", error: "No account is signed in" };
        }
        const moved = this.databaseManager.relocatePrivateSpace(fromWorkspaceId, toWorkspaceId);
        this.noteFiles.containersChanged();
        if (moved.notes > 0 || moved.folders > 0) {
          const targetId =
            toWorkspaceId == null
              ? this.databaseManager.getDefaultPrivateSpaceId()
              : this.databaseManager.getPrivateSpaceId(toWorkspaceId);
          broadcastToWindows("space-synced", this.databaseManager.getSpace(targetId));
        }
        // Moved notes carry their space in Qdrant payloads; the triggers journaled them.
        if (moved.notes > 0) this.notifyVectorChanges();
        return { success: true, ...moved };
      }
    );

    ipcMain.handle("set-active-account-scope", async (_event, accountId, expectedGeneration) => {
      const state = tokenStore.getState();
      const verdict = accountScopeBinding.evaluateScopeRequest({
        accountId,
        expectedGeneration,
        token: state.token,
        generation: state.generation,
      });
      if (!verdict.ok) {
        return {
          success: false,
          code: verdict.code,
          error:
            verdict.code === "INVALID_ACCOUNT"
              ? "Invalid account scope"
              : "Authentication context changed before account scoping",
        };
      }
      const previousScope = accountScopeBinding.resolveActiveAccountScope({
        ...state,
        binding: accountScopeBinding.read(),
      });
      affiliateLinks.setAccountScope(accountId, state.generation);
      const accountChanged = this.databaseManager.activeAccountId !== accountId;
      // Every window asks again whenever its auth state moves, so most calls repeat the scope
      // this process last applied. A repeat changes nothing below: the claims only find rows
      // written signed out, which can't appear while an account is active (see saveTranscription
      // for the one that can), and the flushes ran for this scope already. Nor does it broadcast:
      // every window reacts to the broadcast, and those reactions led back here.
      if (
        !accountChanged &&
        this._appliedAccountScope?.accountId === accountId &&
        this._appliedAccountScope.generation === state.generation &&
        (accountId === null
          ? previousScope === null
          : accountScopeBinding.matchesActiveAccountScope(previousScope, {
              accountId,
              authGeneration: state.generation,
            }))
      ) {
        return { success: true };
      }
      const guest = accountId === null && !state.token;
      const scopeChanged =
        accountChanged || (accountId !== null && previousScope?.accountId !== accountId);
      // Work a guest started needs no account's leave to go on: the new verdict
      // decides it when it lands. Leaving an account does end its work.
      const leftAccount =
        accountChanged && typeof this.databaseManager.activeAccountId === "string";
      if (accountChanged) this._meetingAdmission?.cancelPending();
      if (accountChanged && !leftAccount && accountId !== null) {
        for (const operation of this._productRequests.values()) {
          if (operation.guestLocalDictation && operation.accountId === null)
            operation.accountId = accountId;
        }
      }
      if (leftAccount) this._localModelPolicy?.cancelJobs();
      if (leftAccount) this._retireAccountProductStreams?.(this.databaseManager.activeAccountId);
      // A rotated bearer no longer matches the stored binding, so this also
      // holds for the same account: that only re-scopes the policy, and only a
      // different account ends the work and meeting already running.
      if (scopeChanged) {
        this.updateManager?.invalidatePolicy?.();
        this._audioFeaturePolicy?.invalidate();
        if (leftAccount) {
          this._audioFeaturePolicy?.cancelJobs();
          this._stopMeetingForPolicy?.("accountChanged");
        }
        if (accountChanged) {
          this._retireEnterpriseAudio?.(false, "accountChanged");
          this._enterpriseAudioOwner = null;
        }
        this.windowManager.retireMeetingNotificationScope();
        this._cancelCalendarAuthorizations();
      }
      if (accountChanged) this._noteFilesSync?.flushSync();
      this.databaseManager.setActiveAccountId(accountId);
      this.databaseManager.claimSignedOutLocalRows();
      this.databaseManager.claimLegacyRowsOfOnlyAccount();
      // After those two: they give the account the signed-out chats this moves
      // out of the stand-in along with the notes.
      const privateNotesClaimed = this._claimSignedOutPrivateNotes();
      this.databaseManager.ensureAccountDefaultFolders();
      this._flushAccountRepairMirrors();
      // After the claims, so the new account's notes include the ones it took over.
      if (accountChanged) this.noteFiles.accountChanged();
      if (accountChanged) {
        if (this._dictionaryHotwordHints?.accountId === accountId) {
          this.parakeetManager?.refreshHotwordsSoon();
        } else {
          this._clearDictionaryHotwordHints();
        }
      }
      if (accountId !== null) {
        accountScopeBinding.persist(accountId, state.token);
        scopedAccountByGeneration.set(state.generation, accountId);
      } else accountScopeBinding.clear();
      // After the scope moved: the verdict this fetches is stamped with the
      // account and cached under the binding, so neither may still be the old one.
      if (scopeChanged) {
        this._localModelPolicy?.invalidate(
          guest ? this.effectivePolicyManager.getCurrent() : undefined
        );
        this.effectivePolicyManager.invalidate();
      } else if (guest) this._localModelPolicy?.update(this.effectivePolicyManager.getCurrent());
      void this.updateManager?.refreshPolicy?.();
      void this.refreshEffectivePolicy();
      // A failed best-effort claim must remain eligible for the next scope request.
      this._appliedAccountScope = privateNotesClaimed
        ? { accountId, generation: state.generation }
        : null;
      broadcastToWindows(
        "active-account-scope-changed",
        accountId !== null ? { accountId, authGeneration: state.generation } : null
      );
      this._broadcastDatabaseAccountScope();
      if (accountChanged) this._broadcastAccountScopedSettings();
      this.connectorManager?.accountChanged();
      void this.connectorManager?.notifyStatusChanged();
      void this.metaActivation?.flush();
      void this.productEvents?.flush();
      return { success: true };
    });

    ipcMain.handle("get-active-account-scope", () =>
      accountScopeBinding.resolveActiveAccountScope({
        ...tokenStore.getState(),
        binding: accountScopeBinding.read(),
      })
    );

    // A tool can wait on folder lookup or a lock before writing; keep its original account.
    ipcMain.handle("get-note-write-guard", () => ({
      accountId: this.databaseManager.activeAccountId,
      authGeneration: tokenStore.getState().generation,
    }));

    // The binding above stops matching as soon as the token rotates, while the
    // database keeps the account until the renderer re-scopes it, so a window
    // taking its baseline from the binding reads that re-scope as a change.
    ipcMain.handle("get-database-account-scope", () => this.databaseManager.getAccountScope());

    ipcMain.handle(
      "delete-account-data",
      async (_event, accountId, expectedGeneration, options) => {
        const state = tokenStore.getState();
        if (
          typeof accountId !== "string" ||
          accountId.trim().length === 0 ||
          !state.token ||
          state.generation !== expectedGeneration
        ) {
          return {
            success: false,
            code: "AUTH_CONTEXT_CHANGED",
            error: "Authentication context changed before local account cleanup",
          };
        }
        try {
          // Best effort; each revoke has a 5s deadline (connectorManager.js).
          // Erasing the device takes the calendar logins with it, so a grant
          // Gmail shares with a calendar is revoked too: cleanup-app runs
          // after this and finds no Gmail login left to revoke.
          await this.connectorManager?.disconnectAll({
            erasingDevice: options?.erasingDevice === true,
          });
          const snapshots = this._captureMirrorDeletionNotes({ account_id: accountId });
          const result = this.databaseManager.deleteAccountData(accountId);
          let productEventsFailure;
          try {
            this.productEvents?.purge(accountId);
          } catch (error) {
            productEventsFailure = error;
          }
          this.audioStorageManager.deleteAudioForTranscriptions(result.deletedTranscriptionIds);
          this.metaActivation?.purge(accountId);
          this.notifyVectorChanges();
          for (const noteId of result.deletedNoteIds) {
            this._asyncMirrorDelete(noteId, snapshots);
          }
          for (const note of result.relocatedNotes) {
            if (!note.deleted_at) this._asyncMirrorWrite(note);
          }
          this.noteFiles.containersChanged();
          // The account's rows are already gone, so a vault that won't delete
          // must not report the deletion as failed; a later deletion retries it.
          try {
            await this.enterpriseAudioCredentials?.removeAccount(accountId);
          } catch (error) {
            debugLogger.warn("Enterprise audio credential removal failed", {
              error: error.message,
            });
          }
          if (productEventsFailure) throw productEventsFailure;
          return { success: true, ...result };
        } catch (error) {
          return { success: false, code: "LOCAL_ACCOUNT_CLEANUP_FAILED", error: error.message };
        }
      }
    );

    ipcMain.handle("db-update-space", async (event, id, updates) => {
      const result = this.databaseManager.updateSpace(id, updates);
      if (result?.success && result.space) {
        this.noteFiles.containersChanged();
        setImmediate(() => broadcastToWindows("space-synced", result.space));
      }
      return result;
    });

    ipcMain.handle("db-purge-space", async (event, id, options) => {
      if (options?.expectedAuthGeneration !== undefined) {
        const state = tokenStore.getState();
        if (!state.token || state.generation !== options.expectedAuthGeneration) {
          return {
            success: false,
            error: "Authentication context changed before account cleanup",
            code: "AUTH_CONTEXT_CHANGED",
          };
        }
      }
      const snapshots = this._captureMirrorDeletionNotes({ space_id: id });
      const result = this.databaseManager.purgeSpace(id, options);
      if (result?.success) {
        if (!result.preservedForOtherAccounts) {
          // The purge row and the relocated notes' trigger rows drain together.
          this.databaseManager.addPendingVectorPurge(result.spaceId);
          this.notifyVectorChanges();
          for (const note of result.relocatedNotes ?? []) {
            this._asyncMirrorWrite(note);
          }
          for (const noteId of result.noteIds ?? []) {
            this._asyncMirrorDelete(noteId, snapshots);
          }
        }
        this.noteFiles.containersChanged();
        setImmediate(() => broadcastToWindows("space-purged", { spaceId: result.spaceId }));
      }
      return result;
    });

    this.registerWorkspaceHandler("db-get-actions", async () => {
      return this.databaseManager.getActions();
    });

    this.registerWorkspaceHandler("db-get-action", async (id) => {
      return this.databaseManager.getAction(id);
    });

    this.registerWorkspaceHandler(
      "db-create-action",
      async (name, description, prompt, icon, fields) => {
        const result = this.databaseManager.createAction(name, description, prompt, icon, fields);
        if (result?.success && result?.action) {
          setImmediate(() => {
            broadcastToWindows("action-created", result.action);
          });
        }
        return result;
      }
    );

    this.registerWorkspaceHandler("db-update-action", async (id, updates) => {
      const result = this.databaseManager.updateAction(id, updates);
      if (result?.success && result?.action) {
        setImmediate(() => {
          broadcastToWindows("action-updated", result.action);
        });
      }
      return result;
    });

    this.registerWorkspaceHandler("db-delete-action", async (id) => {
      const result = this.databaseManager.deleteAction(id);
      if (result?.success) {
        setImmediate(() => {
          broadcastToWindows("action-deleted", { id });
        });
      }
      return result;
    });

    // One renderer owns a running turn or a recoverable question. Process lifecycle
    // events release it even when the renderer cannot run its effect cleanup.
    const conversationOwners = new Map();
    const conversationScope = () =>
      `${this.databaseManager.activeAccountId ?? ""}:${tokenStore.getState().generation}`;
    ipcMain.handle("claim-agent-conversation", (event, id, ownerId) => {
      if (
        !Number.isSafeInteger(id) ||
        typeof ownerId !== "string" ||
        !ownerId ||
        ownerId.length > 128
      ) {
        return { owned: false, conversation: null };
      }
      const conversation = this.databaseManager.getAgentConversation(id);
      if (!conversation) return { owned: false, conversation: null };
      const scope = conversationScope();
      let owner = conversationOwners.get(id);
      if (owner && owner.scope !== scope) {
        owner.release();
        owner = undefined;
      }
      if (owner) {
        return { owned: owner.sender === event.sender && owner.id === ownerId, conversation };
      }
      const sender = event.sender;
      const release = () => {
        if (conversationOwners.get(id) !== entry) return;
        conversationOwners.delete(id);
        sender.removeListener("destroyed", release);
        sender.removeListener("render-process-gone", release);
        sender.removeListener("did-navigate", release);
        broadcastToWindows("agent-conversation-released", { conversationId: id });
      };
      const entry = { sender, id: ownerId, scope, release };
      conversationOwners.set(id, entry);
      sender.once("destroyed", release);
      sender.once("render-process-gone", release);
      sender.on("did-navigate", release);
      return { owned: true, conversation };
    });
    ipcMain.handle("release-agent-conversation", (event, id, ownerId) => {
      const owner = conversationOwners.get(id);
      if (owner?.sender === event.sender && owner.id === ownerId) owner.release();
    });

    // Agent conversation handlers
    this.registerWorkspaceHandler(
      "db-create-agent-conversation",
      async (title, noteId, spaceId, folderId) => {
        return this.databaseManager.createAgentConversation(title, noteId, spaceId, folderId);
      }
    );

    this.registerWorkspaceHandler("db-get-conversations-for-note", async (noteId, limit) => {
      return this.databaseManager.getConversationsForNote(noteId, limit);
    });

    this.registerWorkspaceHandler(
      "db-get-conversations-for-container",
      async (spaceId, folderId, limit) => {
        return this.databaseManager.getConversationsForContainer(spaceId, folderId, limit);
      }
    );

    ipcMain.handle("db-protect-conversation", (_, id, notes, deviceOnly, expectedAccountId) =>
      this.databaseManager.protectConversation(id, notes, deviceOnly, expectedAccountId)
    );

    this.registerWorkspaceHandler("db-get-agent-conversations", async (limit) => {
      return this.databaseManager.getAgentConversations(limit);
    });

    this.registerWorkspaceHandler("db-get-agent-conversation", async (id) => {
      const conversation = this.databaseManager.getAgentConversation(id);
      return conversation
        ? {
            ...conversation,
            has_active_turn: conversationOwners.get(id)?.scope === conversationScope(),
          }
        : null;
    });

    this.registerWorkspaceHandler("db-delete-agent-conversation", async (id) => {
      const result = this.databaseManager.deleteAgentConversation(id);
      this.getSemanticSearch?.()?.notifyConversationChanges();
      return result;
    });

    this.registerWorkspaceHandler("db-update-agent-conversation-title", async (id, title) => {
      const result = this.databaseManager.updateAgentConversationTitle(id, title);
      this.getSemanticSearch?.()?.notifyConversationChanges();
      return result;
    });

    this.registerWorkspaceHandler(
      "db-add-agent-message",
      async (conversationId, role, content, metadata) => {
        const result = this.databaseManager.addAgentMessage(
          conversationId,
          role,
          content,
          metadata
        );
        if (result) this.getSemanticSearch?.()?.notifyConversationChanges();
        return result;
      }
    );

    ipcMain.handle("db-update-agent-message", async (_event, id, content, metadata) => {
      return this.databaseManager.updateAgentMessage(id, content, metadata);
    });

    ipcMain.handle(
      "db-fork-agent-conversation",
      async (_event, conversationId, throughMessageId, forkContext) => {
        return this.databaseManager.forkAgentConversation(
          conversationId,
          throughMessageId,
          forkContext
        );
      }
    );

    this.registerWorkspaceHandler("db-get-agent-messages", async (conversationId) => {
      return this.databaseManager.getAgentMessages(conversationId);
    });

    this.registerWorkspaceHandler(
      "db-get-agent-conversations-with-preview",
      async (limit, offset, includeArchived, spaceIds = null) => {
        return this.databaseManager.getAgentConversationsWithPreview(
          limit,
          offset,
          includeArchived,
          spaceIdsArgument(spaceIds)
        );
      }
    );

    this.registerWorkspaceHandler(
      "db-search-agent-conversations",
      async (query, limit, spaceIds = null) => {
        return this.databaseManager.searchAgentConversations(
          query,
          limit,
          spaceIdsArgument(spaceIds)
        );
      }
    );

    this.registerWorkspaceHandler("db-archive-agent-conversation", async (id) => {
      return this.databaseManager.archiveAgentConversation(id);
    });

    this.registerWorkspaceHandler("db-unarchive-agent-conversation", async (id) => {
      return this.databaseManager.unarchiveAgentConversation(id);
    });

    ipcMain.handle("db-update-agent-conversation-cloud-id", async (event, id, cloudId) => {
      return this.databaseManager.updateAgentConversationCloudId(id, cloudId);
    });

    // Notes sync
    // Full Backup reads personal rows too; SyncService applies the current consent.
    ipcMain.handle("db-get-pending-notes", (_, scope) =>
      SYNC_NOTE_QUEUES.has(scope) ? this.databaseManager.getPendingNotes(scope) : []
    );
    ipcMain.handle("db-get-pending-note-deletes", () =>
      this.databaseManager.getPendingNoteDeletes()
    );
    ipcMain.handle("db-get-note-by-client-id", (_, clientNoteId) =>
      this.databaseManager.getNoteByClientId(clientNoteId)
    );
    ipcMain.handle("db-get-note-for-cloud-row", (_, clientNoteId, cloudId) =>
      this.databaseManager.getNoteForCloudRow(clientNoteId, cloudId)
    );
    // A pull passes its sign-in generation so replacement accounts cannot accept its rows.
    ipcMain.handle(
      "db-upsert-note-from-cloud",
      (_, cloudNote, localFolderId, localSpaceId, expectedAuthGeneration, options) => {
        if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration)) {
          return STALE_SYNC_ACK;
        }
        const note = this.databaseManager.upsertNoteFromCloud(
          cloudNote,
          localFolderId,
          localSpaceId,
          { newKeyIfTaken: options?.newKeyIfTaken === true }
        );
        if (note) {
          setImmediate(() => broadcastToWindows("note-synced", note));
          this.notifyVectorChanges();
          this.noteFiles.queueNote(note.id);
        }
        return note;
      }
    );
    ipcMain.handle("db-mark-note-creates-attempted", (_, clientNoteIds, expectedAuthGeneration) => {
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration)) return [];
      return this.databaseManager.markNoteCreatesAttempted(clientNoteIds);
    });
    ipcMain.handle(
      "db-renew-note-cloud-identity",
      (_, id, clientNoteId, cloudId, spaceId, expectedAuthGeneration) => {
        if (
          !Number.isSafeInteger(expectedAuthGeneration) ||
          isStaleSyncAck(expectedAuthGeneration)
        ) {
          return STALE_SYNC_ACK;
        }
        const result = this.databaseManager.renewNoteCloudIdentity(
          id,
          clientNoteId,
          cloudId,
          spaceId
        );
        if (result.note) setImmediate(() => broadcastToWindows("note-synced", result.note));
        return result;
      }
    );
    ipcMain.handle("db-get-private-placement-backup-candidates", (_, expectedAuthGeneration) => {
      if (!Number.isSafeInteger(expectedAuthGeneration) || isStaleSyncAck(expectedAuthGeneration)) {
        return STALE_SYNC_ACK;
      }
      return this.databaseManager.getPrivatePlacementBackupCandidates();
    });
    ipcMain.handle(
      "db-get-private-placement-backup-rows",
      (_, expectedAuthGeneration, candidates) => {
        if (
          !Number.isSafeInteger(expectedAuthGeneration) ||
          isStaleSyncAck(expectedAuthGeneration)
        ) {
          return STALE_SYNC_ACK;
        }
        return this.databaseManager.getPrivatePlacementBackupRows(candidates);
      }
    );
    ipcMain.handle("db-queue-unlinked-private-folders", (_, expectedAuthGeneration) => {
      if (!Number.isSafeInteger(expectedAuthGeneration) || isStaleSyncAck(expectedAuthGeneration)) {
        return STALE_SYNC_ACK;
      }
      return this.databaseManager.queueUnlinkedPrivateFolders();
    });
    // Scope changes run before useAuth waits for the sync lock. Cloud ownership
    // evidence must still belong to the active account when its queued IPC lands.
    const assertSyncAccountScope = (expectedScope) => {
      const activeScope = accountScopeBinding.resolveActiveAccountScope({
        ...tokenStore.getState(),
        binding: accountScopeBinding.read(),
      });
      if (
        !accountScopeBinding.matchesActiveAccountScope(expectedScope, activeScope) ||
        this.databaseManager.activeAccountId !== expectedScope.accountId
      ) {
        throw new Error("Authentication context changed during sync acknowledgement");
      }
    };
    ipcMain.handle(
      "db-acknowledge-note-create",
      (_, id, snapshot, cloudId, cloudUpdatedAt, ownerUserId, options) => {
        if (
          options?.expectedAuthGeneration !== undefined &&
          isStaleSyncAck(options.expectedAuthGeneration)
        )
          return STALE_SYNC_ACK;
        const result = this.databaseManager.acknowledgeNoteCreate(
          id,
          snapshot,
          cloudId,
          cloudUpdatedAt,
          ownerUserId,
          options
        );
        if (result.note) {
          setImmediate(() => broadcastToWindows("note-synced", result.note));
          this.notifyVectorChanges();
          this.noteFiles.queueNote(result.note.id);
        }
        return result;
      }
    );
    ipcMain.handle(
      "db-mark-note-synced-if-unchanged",
      (
        _,
        id,
        snapshot,
        expectedCloudId,
        cloudUpdatedAt,
        ownerUserId,
        cloudRevision,
        cloudNote,
        expectedAuthGeneration
      ) => {
        if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
          return STALE_SYNC_ACK;
        const result = this.databaseManager.markNoteSyncedIfUnchanged(
          id,
          snapshot,
          expectedCloudId,
          cloudUpdatedAt,
          ownerUserId,
          cloudRevision,
          cloudNote
        );
        // The ack took the server's copy of a field: refresh open editors.
        if (result.note) {
          setImmediate(() => broadcastToWindows("note-synced", result.note));
          this.notifyVectorChanges();
          this.noteFiles.queueNote(result.note.id);
        }
        return result;
      }
    );
    ipcMain.handle("db-set-note-cloud-base", (_, id, cloudUpdatedAt, cloudRevision, options) =>
      this.databaseManager.setNoteCloudBase(id, cloudUpdatedAt, cloudRevision, options)
    );
    ipcMain.handle("db-set-note-owner-from-cloud", (_, id, ownerUserId) =>
      this.databaseManager.setNoteOwnerFromCloud(id, ownerUserId)
    );
    ipcMain.handle("db-count-notes-missing-revision", (_, spaceKind) =>
      this.databaseManager.countNotesMissingRevision(spaceKind)
    );
    ipcMain.handle("db-count-team-notes-missing-owner", () =>
      this.databaseManager.countTeamNotesMissingOwner()
    );
    ipcMain.handle("db-mark-note-sync-error", (_, id) =>
      this.databaseManager.markNoteSyncError(id)
    );
    // No broadcast or mirror write: the note stays deleted until its delete is answered.
    ipcMain.handle("db-keep-deleted-note-transcript", (_, id, transcript, writeGuard) => {
      if (writeGuard === undefined || isStaleNoteWrite(writeGuard)) {
        return { success: false, error: "Account changed" };
      }
      return this.databaseManager.keepTranscriptOnDeletedNote(id, transcript);
    });
    ipcMain.handle("db-restore-note-after-denied-delete", (_, id) => {
      const result = this.databaseManager.restoreNoteAfterDeniedDelete(id);
      // Its files went when the delete was made locally.
      if (result?.success) this.noteFiles.queueNote(id);
      // A synced restore reaches its windows with the snapshot pull that replaces
      // it. A pending one keeps its own text, which that pull leaves alone.
      const restored = result?.pending ? this.databaseManager.getNote(id) : null;
      if (restored) setImmediate(() => broadcastToWindows("note-synced", restored));
      return result;
    });
    // A pulled delete names the copy it decided from (options.expected); main
    // leaves a row written since, so its text is decided again, not deleted.
    ipcMain.handle("db-hard-delete-note", (_, id, expectedAuthGeneration, options) => {
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
        return STALE_SYNC_ACK;
      const expected =
        options?.expected && typeof options.expected === "object" ? options.expected : undefined;
      const snapshots = this._captureMirrorDeletionNotes({ id });
      const result = this.databaseManager.hardDeleteNote(id, { expected });
      if (result?.success) {
        this.notifyVectorChanges();
        this._asyncMirrorDelete(id, snapshots);
        setImmediate(() => broadcastToWindows("note-deleted", { id }));
      }
      return result;
    });

    // Folders sync
    ipcMain.handle("db-get-pending-folders", (_, scope) =>
      scope == null || scope === "private" || scope === "team"
        ? this.databaseManager.getPendingFolders(scope)
        : []
    );
    ipcMain.handle("db-get-folder-by-client-id", (_, clientFolderId) =>
      this.databaseManager.getFolderByClientId(clientFolderId)
    );
    ipcMain.handle("db-get-folder-by-cloud-id", (_, cloudId) =>
      typeof cloudId === "string" && cloudId
        ? this.databaseManager.getFolderByCloudId(cloudId)
        : null
    );
    // Pinned, and keyed afresh on request, like db-upsert-note-from-cloud.
    ipcMain.handle(
      "db-upsert-folder-from-cloud",
      (_, cloudFolder, localSpaceId, expectedAuthGeneration, options) => {
        if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration)) {
          return STALE_SYNC_ACK;
        }
        const folder = this.databaseManager.upsertFolderFromCloud(cloudFolder, localSpaceId, {
          newKeyIfTaken: options?.newKeyIfTaken === true,
        });
        if (folder) {
          this.noteFiles.containersChanged();
          setImmediate(() => broadcastToWindows("folder-synced", folder));
        }
        return folder;
      }
    );
    ipcMain.handle(
      "db-acknowledge-folder-create",
      (
        _,
        id,
        snapshot,
        expectedCloudId,
        responseClientFolderId,
        cloudId,
        cloudUpdatedAt,
        expectedAuthGeneration
      ) => {
        if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration)) {
          return STALE_SYNC_ACK;
        }
        return this.databaseManager.acknowledgeFolderCreate(
          id,
          snapshot,
          expectedCloudId,
          responseClientFolderId,
          cloudId,
          cloudUpdatedAt
        );
      }
    );
    ipcMain.handle(
      "db-mark-folder-synced-if-unchanged",
      (_, id, snapshot, expectedCloudId, expectedAuthGeneration) => {
        if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
          return STALE_SYNC_ACK;
        return this.databaseManager.markFolderSyncedIfUnchanged(id, snapshot, expectedCloudId);
      }
    );
    ipcMain.handle("db-ensure-account-default-folders", (_, foreignCloudIds, expectedScope) => {
      assertSyncAccountScope(expectedScope);
      const before = this.databaseManager.getFolders();
      this.databaseManager.ensureAccountDefaultFolders(
        Array.isArray(foreignCloudIds)
          ? foreignCloudIds.filter((cloudId) => typeof cloudId === "string")
          : []
      );
      this._flushAccountRepairMirrors();
      // A folder proved to be another account's is gone from this scope.
      const kept = new Set(this.databaseManager.getFolders().map((folder) => folder.id));
      setImmediate(() => {
        for (const { id } of before) {
          if (!kept.has(id)) broadcastToWindows("folder-deleted", { id });
        }
      });
    });
    ipcMain.handle("db-get-folder-id-map", () => this.databaseManager.getFolderIdMap());
    ipcMain.handle("db-apply-cloud-folder-parents", (_, links, expectedAuthGeneration) => {
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
        return STALE_SYNC_ACK;
      const changed = this.databaseManager.applyCloudFolderParents(links);
      if (changed.length > 0) this.noteFiles.containersChanged();
      setImmediate(() => {
        for (const folder of changed) {
          broadcastToWindows("folder-synced", folder);
        }
      });
    });
    ipcMain.handle("db-get-pending-folder-deletes", () =>
      this.databaseManager.getPendingFolderDeletes()
    );
    ipcMain.handle("db-restore-folder-after-denied-delete", (_, id) => {
      const result = this.databaseManager.restoreFolderAfterDeniedDelete(id);
      if (!result?.success) return result;
      this.notifyVectorChanges();
      this.noteFiles.containersChanged();
      for (const note of result.notes ?? []) {
        this._asyncMirrorWrite(note);
      }
      // A stand-in folder also brings back the signed-out notes it holds; only
      // the account's own reach its windows.
      const notes = (result.notes ?? []).filter((note) => this.databaseManager.getNote(note.id));
      setImmediate(() => {
        if (result.folder) broadcastToWindows("folder-synced", result.folder);
        for (const subfolder of result.subfolders ?? []) {
          broadcastToWindows("folder-synced", subfolder);
        }
        for (const note of notes) {
          broadcastToWindows("note-synced", note);
        }
      });
      return { ...result, notes };
    });
    ipcMain.handle("db-hard-delete-folder", (_, id, expectedAuthGeneration, options) => {
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
        return STALE_SYNC_ACK;
      const snapshots = this._captureMirrorDeletionNotes({ folder_id: id });
      const result = this.databaseManager.hardDeleteFolder(id, options);
      if (result?.success) {
        this.notifyVectorChanges();
        // Notes a pulled delete unfiled to their space's top level are among the
        // relocated notes, so _mirrorRemovedFolder writes them.
        this._mirrorRemovedFolder(result, snapshots);
        setImmediate(() => {
          // Before the folder goes, so a window showing one of them keeps it open.
          for (const note of [...(result.preservedNotes ?? []), ...(result.unfiledNotes ?? [])]) {
            broadcastToWindows("note-updated", note);
          }
          broadcastToWindows("folder-deleted", { id, noteIds: result.noteIds ?? [] });
        });
      }
      return result;
    });
    // A private folder that left a team keeps the team's cloud identity until
    // sync detaches it, so the team's row stays the team's (D8).
    ipcMain.handle("db-fork-folder-identity", (_, id) =>
      this.databaseManager.forkFolderIdentity(id)
    );
    ipcMain.handle("db-relocate-revoked-folder", (_, id, privateSpaceId, preserveFolder) => {
      const snapshots = this._captureMirrorDeletionNotes({ folder_id: id });
      const result = this.databaseManager.relocateRevokedFolder(id, privateSpaceId, preserveFolder);
      if (result?.success) {
        // The triggers journaled the relocated and deleted notes. Mirror files live by
        // folder, so rewrite the relocated notes and drop the server-owned ones.
        this.notifyVectorChanges();
        this.noteFiles.containersChanged();
        const movedNotes = [...(result.relocatedNotes ?? []), ...(result.unfiledNotes ?? [])];
        for (const note of movedNotes) {
          this._asyncMirrorWrite(note);
        }
        for (const noteId of result.deletedNoteIds ?? []) {
          this._asyncMirrorDelete(noteId, snapshots);
        }
        setImmediate(() => {
          if (result.folder) broadcastToWindows("folder-synced", result.folder);
          else broadcastToWindows("folder-deleted", { id });
          for (const note of movedNotes) {
            broadcastToWindows("note-updated", note);
          }
          for (const noteId of result.deletedNoteIds ?? []) {
            broadcastToWindows("note-deleted", { id: noteId });
          }
        });
      }
      return result;
    });

    // Renderer-side sync events (conflicts, revocation toasts, …) happen in
    // whichever window ran the pass — rebroadcast them to ALL windows.
    ipcMain.handle("broadcast-sync-event", (_, name, payload) => {
      broadcastToWindows("sync-event", { name, payload });
      return { success: true };
    });

    // Spaces sync
    ipcMain.handle("db-upsert-space-from-cloud", (_, cloudSpace) => {
      const space = this.databaseManager.upsertSpaceFromCloud(cloudSpace);
      if (space) {
        this.noteFiles.containersChanged();
        setImmediate(() => broadcastToWindows("space-synced", space));
      }
      return space;
    });
    ipcMain.handle("db-set-space-sync-status", (_, id, status) => {
      const result = this.databaseManager.setSpaceSyncStatus(id, status);
      if (result?.success && result.space) {
        // Live skeleton toggling: the tree keys pending/synced off this flag.
        setImmediate(() => broadcastToWindows("space-synced", result.space));
      }
      return result;
    });

    // Conversations sync
    ipcMain.handle("db-get-pending-conversations", () =>
      this.databaseManager.getPendingConversations()
    );
    ipcMain.handle("db-get-pending-conversation-deletes", () =>
      this.databaseManager.getPendingConversationDeletes()
    );
    ipcMain.handle("db-get-conversation-by-client-id", (_, clientId) =>
      this.databaseManager.getConversationByClientId(clientId)
    );
    ipcMain.handle("db-claim-conversation-from-cloud", (_, cloudConv, expectedAuthGeneration) =>
      isStaleSyncAck(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : this.databaseManager.claimConversationFromCloud(cloudConv)
    );
    ipcMain.handle(
      "db-upsert-conversation-from-cloud",
      (_, cloudConv, messages, snapshot, expectedAuthGeneration) =>
        isStaleSyncAck(expectedAuthGeneration)
          ? STALE_SYNC_ACK
          : this.databaseManager.upsertConversationFromCloud(cloudConv, messages, snapshot)
    );
    ipcMain.handle("db-mark-conversation-create-attempted", (_, id, expectedAuthGeneration) =>
      isStaleSyncAck(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : this.databaseManager.markConversationCreateAttempted(id)
    );
    ipcMain.handle("db-mark-conversation-pending", (_, id, expectedAuthGeneration) =>
      isStaleSyncAck(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : this.databaseManager.markConversationPending(id)
    );
    ipcMain.handle("db-get-synced-linked-conversations", (_, expectedAuthGeneration) =>
      isStaleSyncAck(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : this.databaseManager.getSyncedLinkedConversations()
    );
    ipcMain.handle("db-clear-conversation-create-attempted", (_, id) =>
      this.databaseManager.clearConversationCreateAttempted(id)
    );
    // Unlike the other tables' acks, a chat's is never dropped: its copy now
    // exists in the sender's cloud, and an unattributed chat left unlinked would
    // go up again under whichever account syncs next. It is recorded for the
    // account that sent it, which may no longer be the active one.
    ipcMain.handle(
      "db-acknowledge-conversation-create",
      (_, id, snapshot, cloudId, accountId, authGeneration) => {
        const sender = syncSenderAccount(accountId, authGeneration);
        if (!sender) return { success: false, outcome: "unresolved", cloud_id: null };
        return this.databaseManager.acknowledgeConversationCreate(id, snapshot, cloudId, sender);
      }
    );
    ipcMain.handle(
      "db-mark-conversation-synced",
      (_, id, cloudId, snapshot, cloudUpdatedAt, accountId, authGeneration) => {
        const sender = syncSenderAccount(accountId, authGeneration);
        if (!sender) return { success: false };
        return this.databaseManager.markConversationSynced(
          id,
          cloudId,
          snapshot,
          cloudUpdatedAt,
          sender
        );
      }
    );
    // As the create ack: the tombstone it answers is in the sender's cloud.
    ipcMain.handle(
      "db-replace-conversation-client-id",
      (_, id, expectedClientId, accountId, authGeneration) => {
        const sender = syncSenderAccount(accountId, authGeneration);
        if (!sender) return { success: false };
        return this.databaseManager.replaceConversationClientId(id, expectedClientId, sender);
      }
    );
    ipcMain.handle("db-hard-delete-conversation", (_, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      const result = this.databaseManager.hardDeleteConversation(id, true);
      if (result?.success) {
        setImmediate(() => broadcastToWindows("conversation-deleted", { id }));
      }
      return result;
    });

    // Transcriptions sync
    ipcMain.handle("db-get-pending-transcriptions", () =>
      this.databaseManager.getPendingTranscriptions()
    );
    ipcMain.handle("db-get-transcription-by-client-id", (_, clientId) =>
      this.databaseManager.getTranscriptionByClientId(clientId)
    );
    ipcMain.handle(
      "db-upsert-transcription-from-cloud",
      (_, cloudTranscription, expectedAuthGeneration) =>
        isStaleSyncAck(expectedAuthGeneration)
          ? STALE_SYNC_ACK
          : this.databaseManager.upsertTranscriptionFromCloud(cloudTranscription)
    );
    ipcMain.handle("db-mark-transcription-synced", (_, id, cloudId, expectedAuthGeneration) =>
      isStaleSyncAck(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : this.databaseManager.markTranscriptionSynced(id, cloudId)
    );
    ipcMain.handle("db-get-pending-transcription-deletes", () =>
      this.databaseManager.getPendingTranscriptionDeletes()
    );
    ipcMain.handle("db-hard-delete-transcription", (_, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      const result = this.databaseManager.hardDeleteTranscription(id);
      if (result?.success) {
        this.audioStorageManager.deleteAudio(id);
        setImmediate(() => broadcastToWindows("transcription-deleted", { id }));
      }
      return result;
    });

    ipcMain.handle("export-note", async (_event, noteId, format) => {
      try {
        const exported = await require("./workspaceExports").noteExport(this, noteId, format);
        const { dialog } = require("electron");
        const extension = exported.name.split(".").at(-1);
        const result = await dialog.showSaveDialog({
          defaultPath: exported.name,
          filters: [
            {
              name: { txt: "Text", md: "Markdown", srt: "SubRip Subtitles", json: "JSON" }[
                extension
              ],
              extensions: [extension],
            },
          ],
        });
        if (result.canceled || !result.filePath) return { success: false };
        fs.writeFileSync(result.filePath, exported.text, "utf8");
        return { success: true };
      } catch (error) {
        debugLogger.error("Error exporting note", { error: error.message }, "notes");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("export-transcript", async (_event, noteId, format, source) => {
      try {
        const exported = await require("./workspaceExports").transcriptExport(
          this,
          noteId,
          format,
          source
        );
        const { dialog } = require("electron");
        const extension = exported.name.split(".").at(-1);
        const result = await dialog.showSaveDialog({
          defaultPath: exported.name,
          filters: [
            {
              name: { txt: "Text", md: "Markdown", srt: "SubRip Subtitles", json: "JSON" }[
                extension
              ],
              extensions: [extension],
            },
          ],
        });
        if (result.canceled || !result.filePath) return { success: false };
        fs.writeFileSync(result.filePath, exported.text, "utf8");
        return { success: true };
      } catch (error) {
        debugLogger.error("Error exporting transcript", { error: error.message }, "notes");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("export-dictionary", async (event, words) => {
      try {
        const { dialog } = require("electron");
        const fs = require("fs");

        const result = await dialog.showSaveDialog({
          defaultPath: "dictionary.txt",
          filters: [{ name: "Text", extensions: ["txt"] }],
        });

        if (result.canceled || !result.filePath) return { success: false };

        fs.writeFileSync(result.filePath, words.join("\n"), "utf-8");
        return { success: true };
      } catch (error) {
        debugLogger.error("Error exporting dictionary", { error: error.message }, "dictionary");
        return { success: false, error: error.message };
      }
    });

    handleAudioFeature("select-audio-file", "upload", async (event, options = {}) => {
      const { dialog } = require("electron");
      const properties = ["openFile"];
      if (options.multiple === true) properties.push("multiSelections");
      const result = await dialog.showOpenDialog({
        properties,
        filters: [{ name: "Audio and Video Files", extensions: UPLOAD_AUDIO_EXTENSIONS }],
      });
      if (result.canceled || !result.filePaths.length) {
        return { canceled: true };
      }
      result.filePaths.forEach(approveAudioPath);
      if (options.multiple === true) {
        return { canceled: false, filePaths: result.filePaths };
      }
      return { canceled: false, filePath: result.filePaths[0] };
    });

    // Fired by the preload's getPathForFile for real drag-dropped files; a
    // renderer-constructed File yields "" there, so this can't be forged.
    ipcMain.on("approve-audio-path", (_event, filePath) => {
      approveAudioPath(filePath);
    });

    ipcMain.handle("get-file-size", async (_event, filePath) => {
      const fs = require("fs");
      try {
        if (typeof filePath !== "string") return 0;
        const real = resolveAllowedAudioPath(filePath);
        if (!real) return 0;
        const stats = fs.statSync(real);
        return stats.size;
      } catch {
        return 0;
      }
    });

    const activeUrlDownloads = new Map();
    this.activeUrlDownloads = activeUrlDownloads;
    let urlDownloadSeq = 0;

    // Sweep ow-url-*/ow-diarize-* orphans from crashes or windows closed mid-download.
    require("./urlAudioDownloader").sweepStaleTempArtifacts();

    handleRemoteProduct("download-url-audio", async (event, url, downloadId) => {
      const id =
        typeof downloadId === "string" && downloadId ? downloadId : `dl-${++urlDownloadSeq}`;
      const abortController = new AbortController();
      activeUrlDownloads.set(id, abortController);

      const cancel = {
        signal: abortController.signal,
        release: () => {
          if (activeUrlDownloads.get(id) === abortController) {
            activeUrlDownloads.delete(id);
          }
        },
      };
      return runAudioJob(event, "upload", cancel, async (signal) => {
        try {
          signal.throwIfAborted();
          if (typeof url !== "string" || url.length > 2048) {
            return { success: false, error: "Invalid URL", code: "INVALID_URL" };
          }
          const { download } = require("./urlAudioDownloader");
          const result = await download(
            url,
            (progress) => {
              if (!event.sender.isDestroyed()) {
                event.sender.send("url-download-progress", { ...progress, downloadId: id });
              }
            },
            signal
          );
          return { success: true, ...result };
        } catch (error) {
          if (signal.aborted) {
            return {
              success: false,
              error: i18nMain.t("notes.upload.batchCancelled"),
              code: "DOWNLOAD_CANCELLED",
            };
          }
          debugLogger.error("URL audio download error", {
            error: error.message,
            code: error.code,
          });
          return { success: false, error: error.message, code: error.code || "DOWNLOAD_FAILED" };
        }
      });
    });

    // With an id, cancels that download; without, cancels all (unmount cleanup).
    ipcMain.handle("cancel-url-download", async (_event, downloadId) => {
      if (typeof downloadId === "string" && downloadId) {
        const controller = activeUrlDownloads.get(downloadId);
        if (!controller) return { success: false };
        controller.abort();
        activeUrlDownloads.delete(downloadId);
        return { success: true };
      }
      if (activeUrlDownloads.size === 0) return { success: false };
      for (const controller of activeUrlDownloads.values()) controller.abort();
      activeUrlDownloads.clear();
      return { success: true };
    });

    ipcMain.handle("delete-temp-file", async (event, filePath) => {
      try {
        if (typeof filePath !== "string") {
          return { success: false, error: "Invalid file path" };
        }
        const { getSafeTempDir } = require("./safeTempDir");
        const resolved = path.resolve(filePath);
        const basename = path.basename(resolved);
        if (!basename.startsWith("ow-url-") && !basename.startsWith("ow-diarize-")) {
          return { success: false, error: "Not an OpenWhispr temp file" };
        }
        const real = fs.realpathSync(resolved);
        let tempDir = getSafeTempDir();
        try {
          tempDir = fs.realpathSync(tempDir);
        } catch {}
        const rel = path.relative(tempDir, real);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          return { success: false, error: "Not an OpenWhispr temp file" };
        }
        fs.unlinkSync(real);
        return { success: true };
      } catch (error) {
        debugLogger.warn("Failed to delete temp file", { error: error.message });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("capture-selected-text", async (event, options = {}) => {
      if (!this.selectionManager) {
        return { status: "unavailable", code: "selection_manager_unavailable" };
      }
      return this.selectionManager.captureSelectedText({
        probeEditable: options.probeEditable === true,
      });
    });

    ipcMain.handle("cancel-selection-edit", (_event, sessionId) => {
      this.selectionManager?.cancelSelectionEdit(sessionId);
    });

    ipcMain.handle("replace-selected-text", async (event, sessionId, text, options = {}) => {
      if (!this.selectionManager) {
        return { success: false, code: "selection_manager_unavailable" };
      }
      return this.selectionManager.replaceSelectedText(sessionId, text, {
        restoreClipboard: options.restoreClipboard !== false,
        allowClipboardFallback: options.allowClipboardFallback === true,
        webContents: event.sender,
      });
    });

    ipcMain.handle("paste-at-captured-target", async (event, sessionId, text) => {
      if (!this.selectionManager) {
        return { success: false, code: "selection_manager_unavailable" };
      }
      return this.selectionManager.pasteAtCapturedTarget(sessionId, text, {
        webContents: event.sender,
      });
    });

    ipcMain.handle("paste-text", async (event, text, options) => {
      // An onboarding demo already puts the transcript in its own textarea from
      // the demo event, and that textarea is what has focus — pasting on top of
      // it appends the same sentence a second time. This is a successful no-op,
      // not a completed paste, so callers can avoid reporting paste-dependent
      // fallbacks as if text reached another application.
      if (this.windowManager?.isOnboardingDemoActive()) {
        return { success: true, pasted: false, reason: "onboarding-demo" };
      }

      // A raw paste lands exactly as given: no smart space, and no AutoLearn watching edits.
      const { raw, ...pasteOptions } = options ?? {};

      const mainWindow = this.windowManager?.mainWindow;
      const targetPid = this.textEditMonitor?.lastTargetPid || null;

      // Activating the target by PID is more reliable than hide()'s implicit
      // focus hand-off for Chromium apps like Claude desktop and Brave (#668).
      let activated = false;
      if (process.platform === "darwin" && this.textEditMonitor) {
        activated = await this.textEditMonitor.activateTargetPid();
      }

      if (!activated && mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) {
        if (process.platform === "darwin") {
          mainWindow.hide();
          await new Promise((resolve) => setTimeout(resolve, 120));
          mainWindow.showInactive();
        } else {
          mainWindow.blur();
          // On Linux blur() leaves X focus on the pill, so the paste would land
          // in the pill.
          if (process.platform === "linux") this.windowManager.returnLinuxKeyboardFocus();
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
      }

      // Smart spacing (#856): append a trailing space so the next paste's leading
      // space self-corrects the gap. Reading the char before the cursor to space
      // the front instead would take a macOS Accessibility read costing hundreds
      // of ms — too slow for the paste hot path.
      const textToPaste = raw === true ? text : applySmartSpacing(text);

      // Windows: restore the foreground window captured at record start so the
      // paste lands in the field the user was dictating into, not wherever focus
      // drifted during transcription (#859). macOS handles this via
      // activateTargetPid above; Linux re-detects the target inside pasteLinux.
      const winTarget =
        process.platform === "win32"
          ? ((await this.selectionManager?.getWinTarget?.()) ?? null)
          : null;
      const targetWindow =
        winTarget &&
        isRestorablePasteTarget({
          target: winTarget,
          ownExeName: path.basename(process.execPath),
          ownWindowHandles: BrowserWindow.getAllWindows()
            .filter((win) => !win.isDestroyed())
            .map((win) => win.getNativeWindowHandle()),
        })
          ? winTarget.id
          : null;

      let pasteResult;
      try {
        pasteResult = await this.clipboardManager.pasteText(textToPaste, {
          ...pasteOptions,
          webContents: event.sender,
          targetWindow,
          targetProcessId: targetWindow ? winTarget.processId : null,
          targetProcessStarted: targetWindow ? winTarget.processStarted : null,
          silentAccessibilityCheck: true,
        });
      } catch (error) {
        if (error?.code !== "ACCESSIBILITY_PERMISSION_REQUIRED" || error.clipboardCopied !== true) {
          throw error;
        }
        return {
          success: false,
          pasted: false,
          code: "ACCESSIBILITY_PERMISSION_REQUIRED",
          clipboardCopied: true,
        };
      }
      const pasted =
        process.platform === "win32" ? pasteResult?.pasted === true : pasteResult?.pasted !== false;
      debugLogger.debug("[AutoLearn] Paste completed", {
        autoLearnEnabled: this._autoLearnEnabled,
        hasMonitor: !!this.textEditMonitor,
        targetPid,
        pasted,
      });
      if (raw !== true && pasted && this.textEditMonitor && this._autoLearnEnabled) {
        setTimeout(() => {
          try {
            debugLogger.debug("[AutoLearn] Starting monitoring", {
              textPreview: text.substring(0, 80),
            });
            this.textEditMonitor.startMonitoring(text, 30000, { targetPid });
          } catch (err) {
            debugLogger.debug("[AutoLearn] Failed to start monitoring", { error: err.message });
          }
        }, 500);
      }
      // ClipboardManager returns `restoreComplete` so main-process callers can
      // serialize subsequent clipboard work behind its delayed restore. A
      // Promise cannot cross Electron's IPC boundary, though, and renderer
      // callers need to know whether text was pasted, but not the delayed
      // clipboard restoration promise. Successful platform paths predate the
      // explicit `pasted` outcome; only the clipboard-only fallback and a held-back paste
      // (held modifiers or a missing or failed wl-copy) set false, each with a `reason`.
      return {
        success: pasted,
        pasted,
        ...(pasteResult?.reason ? { reason: pasteResult.reason } : {}),
      };
    });

    ipcMain.handle("check-accessibility-permission", async (_event, silent = false) => {
      return this.clipboardManager.checkAccessibilityPermissions(silent);
    });

    // Passes `true` to isTrustedAccessibilityClient to trigger the macOS system prompt
    ipcMain.handle("prompt-accessibility-permission", async () => {
      if (process.platform !== "darwin") return true;
      return systemPreferences.isTrustedAccessibilityClient(true);
    });

    ipcMain.handle("read-clipboard", async (event) => {
      return this.clipboardManager.readClipboard();
    });

    ipcMain.handle("write-clipboard", async (event, text) => {
      return this.clipboardManager.writeClipboard(text, event.sender);
    });

    ipcMain.handle("leaderboard-copy-image", async (_event, dataUrl) => {
      try {
        const { clipboard, ClipboardItem, nativeImage } = require("electron");
        const image = nativeImage.createFromBuffer(decodeLeaderboardPngDataUrl(dataUrl));
        if (image.isEmpty()) throw new Error("Leaderboard image could not be decoded");
        await clipboard.write([
          new ClipboardItem({ "image/png": new Blob([image.toPNG()], { type: "image/png" }) }),
        ]);
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Failed to copy leaderboard image",
          { error: error.message },
          "analytics"
        );
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("leaderboard-save-image", async (event, dataUrl, suggestedName) => {
      try {
        const { dialog } = require("electron");
        const parentWindow = BrowserWindow.fromWebContents(event.sender);
        const options = {
          defaultPath: leaderboardImageFilename(suggestedName),
          filters: [{ name: "PNG image", extensions: ["png"] }],
        };
        const result = parentWindow
          ? await dialog.showSaveDialog(parentWindow, options)
          : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) return { success: true, canceled: true };
        await fs.promises.writeFile(result.filePath, decodeLeaderboardPngDataUrl(dataUrl));
        return { success: true, canceled: false };
      } catch (error) {
        debugLogger.error(
          "Failed to save leaderboard image",
          { error: error.message },
          "analytics"
        );
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("check-paste-tools", async () => {
      return this.clipboardManager.checkPasteTools();
    });

    // Voice drafts (chat input): persist a recorded buffer so the file-based
    // transcription pipeline (all providers) can consume it, then delete it.
    ipcMain.handle("save-temp-audio", async (_event, buffer) => {
      const tempPath = path.join(
        os.tmpdir(),
        `ow-voice-draft-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.webm`
      );
      fs.writeFileSync(tempPath, Buffer.from(buffer));
      voiceDraftAudioPaths.add(tempPath);
      return { success: true, path: tempPath };
    });

    ipcMain.handle("delete-temp-audio", async (_event, tempPath) => {
      // Only files this handler family created are deletable.
      const resolved = path.resolve(tempPath);
      const validPrefix = path.join(os.tmpdir(), "ow-voice-draft-");
      if (!resolved.startsWith(validPrefix)) {
        return { success: false, error: "Invalid temp path" };
      }
      voiceDraftAudioPaths.delete(resolved);
      try {
        fs.unlinkSync(resolved);
      } catch {
        // Already gone — fine.
      }
      return { success: true };
    });

    ipcMain.handle("detect-gpu", async () => {
      const { detectNvidiaGpu } = require("../utils/gpuDetection");
      return detectNvidiaGpu();
    });

    ipcMain.handle("list-gpus", async () => {
      const { listNvidiaGpus } = require("../utils/gpuDetection");
      return listNvidiaGpus();
    });

    ipcMain.handle("get-gpu-device-index", async (_event, purpose) => {
      if (purpose !== "transcription" && purpose !== "intelligence") {
        return "";
      }
      const key = purpose === "intelligence" ? "INTELLIGENCE_GPU_UUID" : "TRANSCRIPTION_GPU_UUID";
      return process.env[key] || "";
    });

    ipcMain.handle("take-gpu-pack-migration-notice", () => null);

    // Clears the remembered GPU failure and reloads the server with the GPU
    // backend re-enabled (Retry on the "GPU could not be activated" state)

    ipcMain.handle("check-ffmpeg-availability", async (event) => {
      const ffmpegPath = require("./ffmpegUtils").getFFmpegPath();
      return ffmpegPath
        ? { available: true, path: ffmpegPath }
        : { available: false, error: "FFmpeg not found" };
    });

    // The current supervised child requests replacement; Desktop owns launch.
    ipcMain.handle("relaunch-app", async () => {
      if (
        this._activeRecordingPipeline ||
        this._activeMeetingNoteId ||
        this.windowManager._dictationLifecycleState !== "idle"
      ) {
        throw new Error(i18nMain.t("nimi.restartBusy"));
      }
      if (process.env.NODE_ENV === "development") {
        return app.quit();
      }
      this.requestHostRestart();
    });

    ipcMain.handle("cleanup-app", async (event) => {
      const fs = require("fs");

      const errors = [];
      const mainWindow = this.windowManager.mainWindow;

      // Stop services before deleting files they hold open
      try {
        this.googleCalendarManager?.stop();
      } catch (e) {
        errors.push(`GCal stop: ${e.message}`);
      }
      try {
        this.microsoftCalendarManager?.stop();
      } catch (e) {
        errors.push(`MCal stop: ${e.message}`);
      }
      try {
        this.appleCalendarManager?.stop();
      } catch (e) {
        errors.push(`ACal stop: ${e.message}`);
      }
      try {
        await this.getSemanticSearch?.()?.stop();
      } catch (e) {
        errors.push(`Vector index stop: ${e.message}`);
      }

      // Revoke Google OAuth tokens before DB is closed
      try {
        await this.googleCalendarManager?.revokeAllTokens();
      } catch (e) {
        errors.push(`GCal revoke: ${e.message}`);
      }

      // Revoke every connector login stored on this device (Slack, Gmail) at
      // its provider, for every account: Settings signs out before this
      // runs, so there may be no signed-in account left. It must run before
      // the connectors directory is deleted below. Best effort: the revokes
      // run in parallel under a 5 s deadline and never block the reset.
      try {
        await this.connectorManager?.revokeAllStored();
      } catch (e) {
        const { describeError } = require("./connectors/errorSummary");
        const { errorName, errorCode } = describeError(e);
        errors.push(`Connector revoke: ${errorCode ?? errorName}`);
      }

      try {
        this.metaActivation?.dispose();
        this.metaActivation = null;
        const activationPath = path.join(getAppDataDirectory(), "meta-activation.db");
        for (const suffix of ["", "-wal", "-shm"])
          fs.rmSync(activationPath + suffix, { force: true });
      } catch (e) {
        errors.push(`Activation data cleanup: ${e.message}`);
      }
      try {
        this.productEvents?.dispose();
        this.productEvents = null;
        createProductEventsStore(productEventsFile()).erase();
      } catch (e) {
        errors.push(`Product events cleanup: ${e.message}`);
      }

      // Close DB connection before deleting the file
      try {
        this.databaseManager?.db?.close();
      } catch (e) {
        errors.push(`DB close: ${e.message}`);
      }

      // Delete audio files
      try {
        this.audioStorageManager.deleteAllAudio();
      } catch (e) {
        errors.push(`Audio delete: ${e.message}`);
      }

      // Delete downloaded models
      // Explicit device erasure owns this fork's imported media, not upstream caches.
      try {
        require("./appData").eraseAppOwnedImports();
      } catch (error) {
        errors.push("Imported media: " + error.message);
      }
      try {
        require("./appData").eraseAppOwnedSearchIndexes();
      } catch (error) {
        errors.push("Semantic indexes: " + error.message);
      }

      // Delete database file + WAL/SHM
      try {
        const dbPath = path.join(
          getAppDataDirectory(),
          process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db"
        );
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
        if (fs.existsSync(dbPath + "-wal")) fs.unlinkSync(dbPath + "-wal");
        if (fs.existsSync(dbPath + "-shm")) fs.unlinkSync(dbPath + "-shm");
      } catch (e) {
        errors.push(`DB file: ${e.message}`);
      }

      // Delete device-wide settings and encrypted credentials.
      try {
        await this.environmentManager?.clearAllPersistedData();
      } catch (e) {
        errors.push(`Environment settings: ${e.message}`);
      }
      try {
        const tokenCleanup = tokenStore.clear();
        if (!tokenCleanup.success) throw new Error("Could not clear the stored bearer token");
      } catch (e) {
        errors.push(`Authentication token: ${e.message}`);
      }
      try {
        this.enterpriseIdentityManager?.clear();
      } catch (e) {
        errors.push(`Enterprise settings: ${e.message}`);
      }
      try {
        for (const fileName of [
          "workspace-policy.json",
          "managed-enterprise-config.json",
          "globe-preference-state.json",
          ".system-audio-permission",
          "account-scope-binding.json",
          "affiliate-candidate.json",
          "affiliate-candidate.json.tmp",
          "installed-models.json",
          "model-registry.json",
          "model-registry.json.backup",
        ]) {
          fs.rmSync(path.join(getAppDataDirectory(), fileName), { force: true });
        }
      } catch (e) {
        errors.push(`Device setting files: ${e.message}`);
      }
      // "connectors" holds encrypted connector logins (Slack, Gmail), all
      // revoked above. "skills" holds the user's assistant skills, and
      // "skill-versions" the copies Undo restores.
      for (const directoryName of ["connectors", "skills", "skill-versions"]) {
        try {
          fs.rmSync(path.join(getAppDataDirectory(), directoryName), {
            recursive: true,
            force: true,
          });
        } catch (e) {
          errors.push(`${directoryName} runtime: ${e.message}`);
        }
      }

      // Clear browser-held account/session state, including cookies, IndexedDB,
      // Cache Storage and localStorage persisted by any app window.
      try {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
          await win.webContents.session.clearStorageData();
          await win.webContents.session.clearCache();
        }
      } catch (e) {
        errors.push(`Browser data: ${e.message}`);
      }

      // Clear localStorage
      if (mainWindow?.webContents) {
        try {
          await mainWindow.webContents.executeJavaScript("localStorage.clear()");
        } catch (e) {
          errors.push(`localStorage: ${e.message}`);
        }
      }

      if (errors.length > 0) {
        debugLogger.warn("Cleanup completed with errors", { errors }, "cleanup");
      }

      return { success: errors.length === 0, message: "Cleanup completed", errors };
    });

    ipcMain.handle("update-hotkey", async (event, hotkey) => {
      return await this.windowManager.updateHotkey(hotkey);
    });

    ipcMain.handle("set-hotkey-listening-mode", async (event, enabled) => {
      if (enabled) {
        const captureWindow = BrowserWindow.fromWebContents(event.sender);
        // Only the control panel owns editable hotkey fields. Refocusing the
        // sender before the idempotence check also repairs a stale capture-mode
        // flag after Windows has moved foreground focus to another window.
        if (captureWindow === this.windowManager.controlPanelWindow) {
          focusWindowsHotkeyCaptureWindow(captureWindow);
        }
      }
      if (this._hotkeyCaptureMode === enabled) return { success: true, skipped: true };
      this._hotkeyCaptureMode = enabled;
      if (enabled && (process.platform === "win32" || process.platform === "linux")) {
        // Retired listeners cannot release an active Hold. End it before capture
        // mode blocks the stop event sent to the recording renderer.
        this.windowManager.resetWindowsPushState();
      }
      this.windowManager.setHotkeyListeningMode(enabled);
      ipcMain.emit("hotkey-listening-mode-changed", null, enabled);
      const hotkeyManager = this.windowManager.hotkeyManager;

      // Restore from slot state only. A freshly captured hotkey is registered by
      // its own update IPC (invoked before this one); re-binding it here would
      // overwrite the primary on DE backends or leak untracked registrations.
      const effectiveHotkey = hotkeyManager.getCurrentHotkey();

      const {
        isGlobeLikeHotkey,
        isModifierOnlyHotkey,
        isRightSideModifier,
        isMouseButtonHotkey,
      } = require("./hotkeyManager");
      const usesNativeListener = (hotkey) =>
        !hotkey ||
        isGlobeLikeHotkey(hotkey) ||
        isMouseButtonHotkey(hotkey) ||
        isModifierOnlyHotkey(hotkey) ||
        isRightSideModifier(hotkey);

      if (enabled) {
        // Entering capture mode — unregister ALL slots so none intercept keypresses.
        // Dictation is always active; meeting and agent may or may not be set.
        const allSlots = hotkeyManager.slots;
        for (const [slot, info] of allSlots) {
          // Native-listener entries (null accelerator) are handled by stopping
          // the key listeners below.
          for (const accel of info?.accelerators || []) {
            if (!accel) continue;
            debugLogger.log(
              `[IPC] Unregistering globalShortcut "${accel}" (slot "${slot}") for capture mode`
            );
            const { globalShortcut } = require("electron");
            try {
              globalShortcut.unregister(accel);
            } catch {}
          }
        }

        // On Windows, stop the Windows key listener
        if (process.platform === "win32" && this.windowsKeyManager) {
          debugLogger.log("[IPC] Stopping Windows key listener for hotkey capture mode");
          this.windowsKeyManager.stop();
        }

        // On Linux, stop the Linux key listener
        if (process.platform === "linux" && this.linuxKeyManager) {
          debugLogger.log("[IPC] Stopping Linux key listener for hotkey capture mode");
          this.linuxKeyManager.stop();
        }

        // On GNOME, unregister all native keybindings during capture
        if (hotkeyManager.isUsingGnome() && hotkeyManager.gnomeManager) {
          await hotkeyManager.gnomeManager.unregisterPushToTalk();
          for (const slot of [...hotkeyManager.gnomeManager.registeredSlots]) {
            debugLogger.log(
              `[IPC] Unregistering GNOME keybinding (slot "${slot}") for capture mode`
            );
            await hotkeyManager.gnomeManager.unregisterKeybinding(slot).catch((err) => {
              debugLogger.warn(`[IPC] Failed to unregister GNOME slot "${slot}":`, err.message);
            });
          }
        }

        // On Hyprland Wayland, unregister the keybinding during capture
        if (hotkeyManager.isUsingHyprland() && hotkeyManager.hyprlandManager) {
          debugLogger.log("[IPC] Unregistering Hyprland keybinding for hotkey capture mode");
          const unregistered = await hotkeyManager.hyprlandManager
            .unregisterKeybinding()
            .catch((err) => {
              debugLogger.warn("[IPC] Failed to unregister Hyprland keybinding:", err.message);
              return false;
            });
          if (!unregistered) {
            debugLogger.warn("[IPC] Hyprland keybinding remained active during capture");
          }
        }
      } else {
        // Exiting capture mode - re-register globalShortcut if not already registered
        // Skip for KDE/GNOME/Hyprland — updateHotkey handles re-registration via native path
        const usesNativePath =
          hotkeyManager.isUsingKDE() ||
          hotkeyManager.isUsingGnome() ||
          hotkeyManager.isUsingHyprland();
        if (!usesNativePath) {
          const { globalShortcut } = require("electron");
          // Re-register every globalShortcut-backed dictation hotkey (the slot
          // may hold several).
          for (const hk of hotkeyManager.getSlotHotkeys("dictation")) {
            if (!hk || usesNativeListener(hk)) continue;
            const accelerator = hk;
            if (!globalShortcut.isRegistered(accelerator)) {
              debugLogger.log(
                `[IPC] Re-registering globalShortcut "${accelerator}" after capture mode`
              );
              const callback = this.windowManager.createHotkeyCallback();
              const registered = hotkeyManager.registerGlobalShortcut(accelerator, hk, callback);
              if (!registered) {
                debugLogger.warn(
                  `[IPC] Failed to re-register globalShortcut "${accelerator}" after capture mode`
                );
              }
            }
          }
        }

        // Re-sync native key listeners (Windows/Linux) across all hotkey slots now
        // that capture is done. Idempotent — reads the current slot hotkeys.
        this.windowManager.reconcileNativeKeyListeners();

        // On GNOME, re-register the keybinding with the effective hotkey
        if (hotkeyManager.isUsingGnome() && hotkeyManager.gnomeManager && effectiveHotkey) {
          debugLogger.log(
            `[IPC] Re-registering GNOME keybinding "${effectiveHotkey}" after capture mode`
          );
          await hotkeyManager.registerGnomeDictationHotkey(
            effectiveHotkey,
            this.windowManager.createHotkeyCallback()
          );
        }

        // On Hyprland Wayland, re-register the keybinding with the effective hotkey
        if (hotkeyManager.isUsingHyprland() && hotkeyManager.hyprlandManager && effectiveHotkey) {
          debugLogger.log(
            `[IPC] Re-registering Hyprland keybinding "${effectiveHotkey}" after capture mode`
          );
          await hotkeyManager.hyprlandManager.registerKeybinding(
            effectiveHotkey,
            this.windowManager.getActivationMode() === "push"
          );
        }

        // On KDE (X11 or Wayland), re-register the keybinding with the effective hotkey
        if (hotkeyManager.isUsingKDE() && hotkeyManager.kdeManager && effectiveHotkey) {
          debugLogger.log(
            `[IPC] Re-registering KDE keybinding "${effectiveHotkey}" after capture mode`
          );
          const callback = this.windowManager.createHotkeyCallback();
          const result = await hotkeyManager.kdeManager.registerKeybinding(
            effectiveHotkey,
            "dictation",
            callback,
            this.windowManager.getActivationMode() === "push"
          );
          if (result !== true) {
            debugLogger.warn(
              `[IPC] Failed to re-register KDE keybinding "${effectiveHotkey}" after capture mode`,
              { result }
            );
          }
        }

        // Re-register non-dictation slots (meeting, agent) that were unregistered on capture enter
        for (const [slot, info] of hotkeyManager.slots) {
          const hotkeys = info?.hotkeys || [];
          if (slot === "dictation" || slot === "cancel" || hotkeys.length === 0 || !info?.callback)
            continue;
          debugLogger.log(
            `[IPC] Re-registering slot "${slot}" ("${hotkeys.join(", ")}") after capture mode`
          );
          const result = await hotkeyManager
            .registerSlot(slot, hotkeys, info.callback)
            .catch((err) => {
              debugLogger.warn(`[IPC] Failed to re-register slot "${slot}":`, err.message);
              return { success: false };
            });
          if (!result.success) {
            debugLogger.warn(`[IPC] Slot "${slot}" was not restored after capture`);
          }
        }
      }

      return { success: true };
    });

    ipcMain.handle("get-hotkey-mode-info", async (_event, requestedHotkey) => {
      const hotkeyManager = this.windowManager.hotkeyManager;
      const hotkey =
        typeof requestedHotkey === "string" && requestedHotkey.trim()
          ? requestedHotkey.split(",")[0].trim()
          : hotkeyManager.getCurrentHotkey();
      const isUsingNativeShortcut = this.windowManager.isUsingNativeShortcutHotkeys();
      const supportsPushToTalk = hotkeyManager.supportsPushToTalk(hotkey);

      return {
        isUsingGnome: this.windowManager.isUsingGnomeHotkeys(),
        isUsingHyprland: this.windowManager.isUsingHyprlandHotkeys(),
        isUsingKDE: this.windowManager.isUsingKDEHotkeys(),
        isUsingNativeShortcut,
        supportsPushToTalk,
        pushToTalkUnavailableReason: supportsPushToTalk
          ? null
          : hotkeyManager.getPushToTalkUnavailableReason(hotkey),
        // Lets the renderer show the setup box outside push mode, where the
        // disabled-Hold tooltip is the only other place this surfaces. Desktop
        // backends see their own hotkeys, so access matters only without one.
        linuxInputAccessDenied:
          hotkeyManager.reliesOnLinuxKeyListener() &&
          hotkeyManager.nativeListenerProbe().reason === "input_access_denied",
      };
    });

    ipcMain.handle("get-hyprland-config-status", async () => {
      if (!this.windowManager.isUsingHyprlandHotkeys()) return null;
      return this.windowManager.getHyprlandConfigStatus();
    });

    // Esc goes to the window that is recording (dictation or the agent
    // window), and only that window may take it back. A renderer that
    // reloads, crashes or closes can't, so it gives Esc back by going.
    const releaseCancelHotkey = () => {
      this._cancelHotkeyOwner = null;
      this.windowManager.hotkeyManager.unregisterSlot("cancel");
    };
    const watchedCancelOwners = new WeakSet();
    const watchCancelOwner = (owner) => {
      if (watchedCancelOwners.has(owner)) return;
      watchedCancelOwners.add(owner);
      const releaseIfOwner = () => {
        if (this._cancelHotkeyOwner === owner) releaseCancelHotkey();
      };
      // A committed main-frame navigation only: one will-navigate blocks keeps the renderer.
      owner.on("did-navigate", releaseIfOwner);
      owner.on("render-process-gone", releaseIfOwner);
      owner.once("destroyed", releaseIfOwner);
    };

    ipcMain.handle("register-cancel-hotkey", async (event, key) => {
      const hotkeyManager = this.windowManager.hotkeyManager;
      const owner = event.sender;
      this._cancelHotkeyOwner = owner;
      watchCancelOwner(owner);
      return hotkeyManager.registerSlot("cancel", key, () => {
        if (!owner.isDestroyed()) owner.send("cancel-hotkey-pressed");
      });
    });

    ipcMain.handle("unregister-cancel-hotkey", async (event) => {
      const owner = this._cancelHotkeyOwner;
      if (owner && !owner.isDestroyed() && owner !== event.sender) return { success: false };
      releaseCancelHotkey();
      return { success: true };
    });

    ipcMain.handle("start-window-drag", async (event) => {
      return await this.windowManager.startWindowDrag();
    });

    ipcMain.handle("stop-window-drag", async (event) => {
      return await this.windowManager.stopWindowDrag();
    });

    ipcMain.handle("start-control-panel-drag", async () => {
      return await this.windowManager.startControlPanelDrag();
    });

    ipcMain.handle("stop-control-panel-drag", async () => {
      return await this.windowManager.stopControlPanelDrag();
    });

    ipcMain.handle("open-external", async (event, url) => {
      try {
        const { protocol } = new URL(url);
        if (!["http:", "https:", "mailto:"].includes(protocol)) {
          return { success: false, error: `Blocked URL scheme: ${protocol}` };
        }
        await openExternalUrl(url);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    // Enclave attestation is Node-only, so batch transcription is proxied through main.

    // Gemini's Interactions API takes JSON with inline base64 audio, not
    // OpenAI-compatible multipart, so batch transcription is proxied through main.

    // Enterprise provider key handlers

    // Enterprise provider test connection

    // Runs doStream for the renderer's enterprise chat model shim; parts are
    // relayed verbatim over enterprise-stream-part, ending with {done}/{error}.
    this.enterpriseStreamAborts = new Map();

    // Lists the text models the account serves in the selected region,
    // resolved to invocable IDs (bare on-demand or geo-scoped profile IDs).

    ipcMain.handle("get-dictation-key", async () => {
      return this.environmentManager.getDictationKey();
    });

    ipcMain.handle("save-dictation-key", async (event, key) => {
      return this.environmentManager.saveDictationKey(key);
    });

    ipcMain.handle("get-active-dictation-key", async () => {
      const hotkeys = this.windowManager?.hotkeyManager?.getSlotHotkeys?.("dictation") ?? [];
      return hotkeys.length > 0 ? hotkeys.join(",") : null;
    });

    ipcMain.handle("get-effective-default-hotkey", async () => {
      return this.windowManager?.hotkeyManager?.getEffectiveDefaultHotkey() ?? null;
    });

    // The mode in effect: startup can fall back to Tap for this session while
    // the saved preference stays Hold for the next launch.
    ipcMain.handle("get-activation-mode", async () => {
      return this.windowManager.getActivationMode();
    });

    ipcMain.handle("save-activation-mode", async (event, mode) => {
      return this.environmentManager.saveActivationMode(mode);
    });

    ipcMain.handle("get-ui-language", async () => {
      return this.environmentManager.getUiLanguage();
    });

    ipcMain.handle("save-ui-language", async (event, language) => {
      return this.environmentManager.saveUiLanguage(language);
    });

    ipcMain.handle("set-ui-language", async (event, language) => {
      const result = this.environmentManager.saveUiLanguage(language);
      process.env.UI_LANGUAGE = result.language;
      changeLanguage(result.language);
      this.windowManager?.refreshLocalizedUi?.();
      this.getTrayManager?.()?.updateTrayMenu?.();
      return { success: true, language: result.language };
    });

    ipcMain.handle("save-all-keys-to-env", async () => {
      return this.environmentManager.saveAllKeysToEnvFile();
    });

    // After a local refusal, the renderer plans a note's parts against this
    // number (#2142 part 3). It is the same ceiling runInference sizes against,
    // so a part the renderer judges to fit is one the main process will accept
    // without a restart it cannot afford.

    ipcMain.handle("detect-vulkan-gpu", async () => {
      try {
        const { detectVulkanGpu } = require("../utils/vulkanDetection");
        return await detectVulkanGpu();
      } catch (error) {
        return { available: false, error: error.message };
      }
    });

    ipcMain.handle("get-log-level", async () => {
      return debugLogger.getLevel();
    });

    ipcMain.handle("app-log", async (event, entry) => {
      debugLogger.logEntry(entry);
      return { success: true };
    });

    const SYSTEM_SETTINGS_URLS = {
      darwin: {
        microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
        sound: "x-apple.systempreferences:com.apple.preference.sound?input",
        accessibility:
          "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        systemAudio:
          "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        screenRecording:
          "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        calendars: "x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars",
        loginItems: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
      },
      win32: {
        microphone: "ms-settings:privacy-microphone",
        sound: "ms-settings:sound",
        loginItems: "ms-settings:startupapps",
      },
    };

    const openSystemSettings = async (settingType) => {
      const platform = process.platform;
      const urls = SYSTEM_SETTINGS_URLS[platform];
      const useAppPicker =
        platform === "darwin" && settingType === "accessibility" && usesAppControlPicker();
      const url = useAppPicker ? PRIVACY_SETTINGS_URL : urls?.[settingType];

      if (!url) {
        // Platform doesn't support this settings URL
        const messages = {
          microphone: i18nMain.t("systemSettings.microphone"),
          sound: i18nMain.t("systemSettings.sound"),
          accessibility: i18nMain.t("systemSettings.accessibility"),
          systemAudio: i18nMain.t("systemSettings.systemAudio"),
          screenRecording: i18nMain.t("systemSettings.screenRecording"),
          loginItems: i18nMain.t("systemSettings.loginItems"),
        };
        return {
          success: false,
          error:
            messages[settingType] || `${settingType} settings are not available on this platform.`,
        };
      }

      try {
        await shell.openExternal(url);
        if (useAppPicker) void this.clipboardManager.requestPostEventAccess();
        return { success: true };
      } catch (error) {
        debugLogger.error(`Failed to open ${settingType} settings:`, error);
        return { success: false, error: error.message };
      }
    };

    ipcMain.handle("open-microphone-settings", () => openSystemSettings("microphone"));
    ipcMain.handle("open-sound-input-settings", () => openSystemSettings("sound"));
    ipcMain.handle("get-system-default-microphone", (_event, options = {}) =>
      resolveSystemDefaultMicrophone({
        refresh: options?.refresh === true,
        wait: options?.wait !== false,
      })
    );
    ipcMain.handle("open-accessibility-settings", () => openSystemSettings("accessibility"));
    ipcMain.handle("open-system-audio-settings", () => openSystemSettings("systemAudio"));
    ipcMain.handle("open-screen-recording-settings", () => openSystemSettings("screenRecording"));

    ipcMain.handle("capture-screen-context", async (event) => {
      // A verdict still on its way is waited for below.
      const held = this.effectivePolicyManager.getCurrent();
      if (held.status === "error" || isScreenContextBlocked(held)) return null;
      const panel = this.windowManager.controlPanelWindow;
      const hidePanel = isFromWindow(event, panel) && panel.isVisible() && !panel.isMinimized();
      const focused = hidePanel && panel.isFocused();
      const panelBounds = hidePanel ? panel.getBounds() : null;
      let restorePanel = hidePanel;
      const closed = () => {
        restorePanel = false;
      };
      if (hidePanel) {
        panel.once("close", closed);
        panel.hide();
      }
      try {
        if (hidePanel) await new Promise((resolve) => setTimeout(resolve, 80));
        // Outside the Control Panel, capture immediately at the invocation moment;
        // the policy verdict resolves concurrently and decides whether to
        // return it. null matches capture's contract — a screenshot must never
        // break the dictation it accompanies.
        // The target's window rect picks the display it is on rather than the one
        // under the cursor, and the panel reposition has normally cached it already.
        // A failed rect read falls back to the cursor rather than rejecting: the
        // policy branch below can abandon this promise, and capture's contract is
        // to yield null, never to throw.
        const targetPid = this.textEditMonitor?.lastTargetPid;
        const capturePromise = Promise.resolve(
          panelBounds ??
            (targetPid ? this.textEditMonitor.getTargetWindowBounds?.(targetPid) : null)
        )
          .catch(() => null)
          .then((targetBounds) => screenContextCapture.captureActiveDisplay(targetBounds));
        let timer;
        try {
          const snapshot = await Promise.race([
            this.refreshEffectivePolicy(event),
            new Promise((resolve) => {
              timer = setTimeout(
                () => resolve(this.effectivePolicyManager.getCurrent()),
                POLICY_TIMEOUT_MS
              );
            }),
          ]);
          if (!snapshot.success || isScreenContextBlocked(snapshot)) return null;
        } finally {
          clearTimeout(timer);
        }
        return await capturePromise;
      } finally {
        if (hidePanel) panel.removeListener("close", closed);
        if (
          restorePanel &&
          this.windowManager.controlPanelWindow === panel &&
          !panel.isDestroyed()
        ) {
          if (focused) {
            panel.show();
            panel.focus();
          } else panel.showInactive();
        }
      }
    });

    // Snapshot the launch-time TCC status so a mid-session grant (which macOS
    // only honors after a relaunch) is detectable even if the renderer never
    // checked before the user granted.
    screenContextCapture.getAccessStatus();

    ipcMain.handle("check-screen-recording-access", () => screenContextCapture.getAccessResult());

    ipcMain.handle("request-screen-recording-access", async () => {
      const status = await screenContextCapture.requestAccess();
      if (process.platform === "darwin" && status !== "granted") {
        await openSystemSettings("screenRecording");
      }
      return screenContextCapture.getAccessResult();
    });

    // Preserve the renderer setting while app-wide content protection is
    // temporarily disabled for screen recording.
    ipcMain.handle("screen-context-set-enabled", (event, enabled) => {
      this.windowManager?.setScreenContextProtection(enabled);
      return { success: true };
    });

    ipcMain.handle("open-calendar-privacy-settings", () => openSystemSettings("calendars"));

    ipcMain.handle("toggle-media-playback", () => {
      const mediaPlayer = require("./mediaPlayer");
      return mediaPlayer.toggleMedia();
    });

    ipcMain.handle("pause-media-playback", () => {
      const mediaPlayer = require("./mediaPlayer");
      return mediaPlayer.pauseMedia();
    });

    ipcMain.handle("resume-media-playback", () => {
      const mediaPlayer = require("./mediaPlayer");
      return mediaPlayer.resumeMedia();
    });

    ipcMain.handle("request-microphone-access", async () => {
      return microphoneAccess.requestMicrophoneAccess(systemPreferences);
    });

    ipcMain.handle("check-microphone-access", () => {
      return microphoneAccess.readMicrophoneAccess(systemPreferences);
    });

    const buildSystemAudioAccess = (partial = {}) => ({
      granted: false,
      status: "unsupported",
      mode: "unsupported",
      supportsPersistentGrant: false,
      supportsPersistentPortalGrant: false,
      supportsNativeCapture: false,
      supportsOnboardingGrant: false,
      requiresRuntimeSharePrompt: false,
      strategy: "unsupported",
      restoreTokenAvailable: false,
      portalVersion: null,
      ...partial,
    });

    const getLinuxSystemAudioAccess = async () => {
      const capability = await this.linuxPortalAudioManager?.getCapability().catch((error) => ({
        available: false,
        supportsPersistentGrant: false,
        supportsPersistentPortalGrant: false,
        supportsSystemAudio: false,
        supportsNativeCapture: false,
        portalVersion: null,
        error: error.message,
      }));
      const available = !!capability?.available;
      const supportsSystemAudio = !!capability?.supportsSystemAudio;
      const supportsNativeCapture = !!capability?.supportsNativeCapture;
      const granted = available && supportsSystemAudio && supportsNativeCapture;
      const helperError =
        typeof capability?.error === "string" &&
        !capability.error.includes("helper binary not found")
          ? capability.error
          : undefined;

      return buildSystemAudioAccess({
        granted,
        status: granted ? "granted" : "unknown",
        mode: granted ? "loopback" : "unsupported",
        supportsNativeCapture,
        strategy: granted ? "pipewire-loopback" : "unsupported",
        portalVersion: capability?.portalVersion ?? null,
        error: helperError,
      });
    };

    // System audio is always capturable on Windows: via the native WASAPI
    // process-loopback helper when available (hears every output device),
    // otherwise via Chromium's default-device loopback in the renderer.
    const getWindowsSystemAudioAccess = async ({ refreshCapability = false } = {}) => {
      const capability = await this.windowsLoopbackAudioManager
        ?.getCapability({ force: refreshCapability })
        .catch(() => ({
          available: false,
        }));
      const helperAvailable = !!capability?.available;

      return buildSystemAudioAccess({
        granted: true,
        status: "granted",
        mode: "loopback",
        supportsNativeCapture: helperAvailable,
        strategy: helperAvailable ? "wasapi-loopback" : "loopback",
      });
    };

    const getSystemAudioAccess = async () => {
      if (process.platform === "win32") {
        return getWindowsSystemAudioAccess();
      }

      if (process.platform === "linux") {
        return getLinuxSystemAudioAccess();
      }

      if (!this.audioTapManager?.isSupported()) {
        return buildSystemAudioAccess();
      }

      const result = this.audioTapManager.checkAccess();
      return buildSystemAudioAccess({
        granted: result.granted,
        status: result.status,
        mode: "native",
        strategy: "native",
      });
    };

    ipcMain.handle("check-system-audio-access", () => getSystemAudioAccess());

    ipcMain.handle("permission-guide-verify-system-audio", async () => {
      if (!this.audioTapManager?.isSupported()) return buildSystemAudioAccess();
      const result = await this.audioTapManager.requestAccess();
      return buildSystemAudioAccess({ ...result, mode: "native", strategy: "native" });
    });

    ipcMain.handle("request-system-audio-access", async () => {
      if (process.platform === "win32") {
        return getWindowsSystemAudioAccess();
      }

      if (process.platform === "linux") {
        return getLinuxSystemAudioAccess();
      }

      if (!this.audioTapManager?.isSupported()) {
        return buildSystemAudioAccess();
      }

      try {
        const result = await this.audioTapManager.requestAccess();
        if (result.granted) {
          return buildSystemAudioAccess({
            granted: true,
            status: "granted",
            mode: "native",
            strategy: "native",
          });
        }
      } catch {
        // Falls through to opening System Settings
      }

      await openSystemSettings("systemAudio");
      const status = this.audioTapManager.getPermissionStatus();
      return buildSystemAudioAccess({
        granted: false,
        status,
        mode: "native",
        strategy: "native",
      });
    });

    ipcMain.handle("auth-clear-session", async (event) => {
      try {
        await Promise.race([
          this.metaActivation?.close(),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]).catch(() => {});
        let tokenState;
        try {
          const win = BrowserWindow.fromWebContents(event.sender);
          if (win) {
            await win.webContents.session.clearStorageData({ storages: ["cookies"] });
          }
        } finally {
          // Retire cookie-authorized requests after cookie storage has settled.
          tokenState = tokenStore.clear();
        }
        return {
          success: tokenState.success,
          tokenState,
          ...(tokenState.success ? {} : { error: "Could not clear persisted bearer token" }),
        };
      } catch (error) {
        debugLogger.error("Failed to clear auth session:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("auth-get-token", () => tokenStore.get());
    ipcMain.handle("auth-get-token-state", () => tokenStore.getState());
    ipcMain.handle("auth-set-token", (_event, token, expectedGeneration) => {
      if (typeof token !== "string" || !token) {
        // Surface silent rotation-to-empty so we can spot regressions where the
        // renderer thinks it's persisting a token but the value never lands.
        debugLogger.debug("auth-set-token ignored: empty or non-string token", {
          type: typeof token,
        });
        return {
          success: false,
          code: "AUTH_CONTEXT_UNVALIDATED",
          ...tokenStore.getState(),
        };
      }
      return tokenStore.setIfGeneration(token, expectedGeneration);
    });

    // In production, VITE_* env vars aren't available in the main process because
    // Vite only inlines them into the renderer bundle at build time. Load the
    // runtime-env.json that the Vite build writes to src/dist/ as a fallback.
    const runtimeEnv = (() => {
      const fs = require("fs");
      const envPath = path.join(__dirname, "..", "dist", "runtime-env.json");
      try {
        if (fs.existsSync(envPath)) return JSON.parse(fs.readFileSync(envPath, "utf8"));
      } catch {}
      return {};
    })();

    const getApiUrl = () =>
      process.env.OPENWHISPR_API_URL ||
      process.env.VITE_OPENWHISPR_API_URL ||
      runtimeEnv.VITE_OPENWHISPR_API_URL ||
      "";

    const getAuthUrl = () =>
      process.env.AUTH_URL ||
      process.env.VITE_AUTH_URL ||
      runtimeEnv.VITE_AUTH_URL ||
      "https://auth.openwhispr.com";

    const getSessionCookiesFromWindow = async (win) => {
      const scopedUrls = [getAuthUrl(), getApiUrl()].filter(Boolean);
      const cookiesByName = new Map();

      for (const url of scopedUrls) {
        try {
          const scopedCookies = await win.webContents.session.cookies.get({ url });
          for (const cookie of scopedCookies) {
            if (!cookiesByName.has(cookie.name)) {
              cookiesByName.set(cookie.name, cookie.value);
            }
          }
        } catch (error) {
          debugLogger.warn("Failed to read scoped auth cookies", {
            url,
            error: error.message,
          });
        }
      }

      // Fallback for older sessions where cookies are not URL-scoped as expected.
      if (cookiesByName.size === 0) {
        const allCookies = await win.webContents.session.cookies.get({});
        for (const cookie of allCookies) {
          if (!cookiesByName.has(cookie.name)) {
            cookiesByName.set(cookie.name, cookie.value);
          }
        }
      }

      const cookieHeader = [...cookiesByName.entries()]
        .map(([name, value]) => `${name}=${value}`)
        .join("; ");

      debugLogger.debug(
        "Resolved auth cookies for cloud request",
        {
          cookieCount: cookiesByName.size,
          scopedUrls,
        },
        "auth"
      );

      return cookieHeader;
    };

    // Bearer auth is preferred. Cookie fallback covers the brief window before
    // main.js's startup migration bridge runs (or if it failed for this user).
    const getAuthHeaderFromWindow = async (win) => {
      const token = tokenStore.get();
      if (token) return { Authorization: `Bearer ${token}` };
      const cookieHeader = win ? await getSessionCookiesFromWindow(win) : "";
      return cookieHeader ? { Cookie: cookieHeader } : {};
    };

    const getAuthHeader = async (event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      return getAuthHeaderFromWindow(win);
    };

    // Honors system proxy via Electron's net stack. useSessionCookies:false so
    // Electron doesn't auto-attach jar cookies on top of our explicit headers.
    const controlOrigins = () =>
      [getApiUrl(), getAuthUrl()].filter(Boolean).map((url) => new URL(url).origin);
    const networkAllowed = (url) =>
      devicePolicyNetworkAllowed(this.effectivePolicyManager.getCurrent(), url, controlOrigins());
    this.isProductNetworkAllowed = networkAllowed;
    const proxyFetch = async (url, init = {}) => {
      const operation = this._productRequestContext.getStore();
      const assertAllowed = () => {
        if (
          !networkAllowed(url) ||
          (operation &&
            !runningOperationAllowed(
              this.effectivePolicyManager.getCurrent(),
              operation.accountId,
              appVersion,
              operation.channel,
              operation.args
            ))
        )
          throw Object.assign(new Error("Blocked by device policy"), {
            code: "DEVICE_POLICY_BLOCKED",
          });
      };
      assertAllowed();
      const signals = [
        init.signal,
        operation?.signal,
        this._remoteProductRetirement?.signal,
      ].filter(Boolean);
      const response = await net.fetch(url, {
        ...init,
        useSessionCookies: false,
        signal: signals.length ? AbortSignal.any(signals) : undefined,
      });
      if (!operation?.preserveCreateReceipt || !response.ok) assertAllowed();
      return response;
    };
    const withPolicyHeaders = (headers) => withPolicyRequestHeaders(headers, appVersion);
    const handleCloudApiRequest = createCloudApiRequestHandler({
      getApiUrl,
      getAppVersion: () => appVersion,
      proxyFetch,
      tokenStore,
      logger: debugLogger,
    });
    const backgroundCloudApiRequest = createCloudApiRequestHandler({
      getApiUrl,
      getAppVersion: () => appVersion,
      tokenStore,
      proxyFetch: (url, init) => proxyFetch(url, { ...init, signal: AbortSignal.timeout(10_000) }),
    });
    // Collectors have no renderer IPC operation to own their policy checks or
    // cancellation, but their uploads follow the same backup rules as sync.
    const requestBackgroundCloudApi = createProductHandler(
      "cloud-api-request",
      (_event, opts) => backgroundCloudApiRequest(opts),
      true
    );
    const handleBackgroundCloudApiRequest = async (opts) => {
      const origin = this.effectivePolicyManager.getCurrent();
      const result = await requestBackgroundCloudApi(undefined, opts);
      if (result?.code !== "DEVICE_POLICY_BLOCKED") return result;
      const current = this.effectivePolicyManager.getCurrent();
      // A settled backup denial has the API's discard semantics. Loading or a
      // replacement identity only delays the original account's pending facts.
      if (
        current.success &&
        current.policy?.dataRetention.cloudBackupAllowed === false &&
        current.accountId === origin.accountId &&
        current.authGeneration === opts.expectedAuthGeneration &&
        origin.authGeneration === opts.expectedAuthGeneration
      ) {
        return { ...result, status: 403, code: "POLICY_CLOUD_BACKUP_BLOCKED" };
      }
      return result;
    };
    try {
      const ActivationDatabase = require("better-sqlite3");
      const activationDb = new ActivationDatabase(
        path.join(getAppDataDirectory(), "meta-activation.db")
      );
      activationDb.pragma("foreign_keys = ON");
      this.metaActivation = new MetaActivation({
        db: activationDb,
        getScope: () =>
          accountScopeBinding.resolveActiveAccountScope({
            ...tokenStore.getState(),
            binding: accountScopeBinding.read(),
          }),
        request: handleBackgroundCloudApiRequest,
        logger: debugLogger,
      });
      this.metaActivation.start();
      // A machine that slept through the hourly re-sync takes server time
      // again on wake, before its next batch.
      powerMonitor.on("resume", () => void this.metaActivation?.resync());
    } catch {
      // Marketing bookkeeping must never prevent ordinary dictation/startup.
      debugLogger.warn("Activation storage unavailable");
    }
    // Dashboard funnel milestones (app sign-in, onboarding completion). Like
    // activation, it must never stand in the way of dictation or startup.
    try {
      this.productEvents = new ProductEvents({
        store: createProductEventsStore(productEventsFile()),
        getScope: () =>
          accountScopeBinding.resolveActiveAccountScope({
            ...tokenStore.getState(),
            binding: accountScopeBinding.read(),
          }),
        request: handleBackgroundCloudApiRequest,
        getAppVersion: () => appVersion,
        logger: debugLogger,
      });
      void this.productEvents.flush();
    } catch {
      debugLogger.warn("Product events storage unavailable");
    }
    ipcMain.handle("product-events-record-app-session", (_event, context) =>
      this.productEvents?.recordAppSession(context)
    );
    ipcMain.handle("product-events-record-onboarding-completed", (_event, completion) =>
      this.productEvents?.recordOnboardingCompleted(completion)
    );
    ipcMain.handle("product-events-record-dictation", (_event, dictation) => {
      const startedAt = Date.parse(dictation?.startedAt);
      // History's recovery fallback uses the current account. A funnel fact
      // needs a proven live origin instead, including an explicitly guest one.
      if (
        !Number.isFinite(startedAt) ||
        startedAt < this.databaseManager._accountTrackedSince ||
        startedAt > Date.now()
      ) {
        return;
      }
      const accountId = this.databaseManager._accountSpokenUnder(dictation.startedAt);
      if (!accountId) return;
      return this.productEvents?.recordDictationCompleted(
        {
          ...dictation,
          // While onboarding holds the app only its try-it dictation can run.
          practice: this.windowManager?.isOnboardingActive() !== false,
        },
        { accountId, authGeneration: null }
      );
    });
    ipcMain.handle("activation-close", async () => {
      await Promise.race([
        this.metaActivation?.close(),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]).catch(() => {});
    });
    ipcMain.handle("activation-begin", () => this.metaActivation?.begin() ?? null);
    ipcMain.handle("activation-stop", (_event, id) => {
      if (typeof id === "string") this.metaActivation?.stopCapture(id);
    });
    ipcMain.handle("activation-finish", (_event, id, words) =>
      this.metaActivation?.finish(id, words)
    );
    ipcMain.handle("activation-cancel", (_event, id) => this.metaActivation?.cancel(id));
    const workspacePolicyManager = createWorkspacePolicyManager({
      cachePath: path.join(getAppDataDirectory(), "workspace-policy.json"),
      getApiUrl,
      getAppVersion: () => appVersion,
      proxyFetch,
      tokenStore,
      // Only the binding main validated may hand a verdict to a rotated credential.
      getValidatedAccountId: () =>
        accountScopeBinding.resolveActiveAccountScope({
          ...tokenStore.getState(),
          binding: accountScopeBinding.read(),
        })?.accountId ?? null,
      broadcast: (snapshot) => this.effectivePolicyManager?.updateWorkspace(snapshot),
      logger: debugLogger,
    });
    this.readWorkspacePolicy = async () => {
      const state = tokenStore.getState();
      const accountId = this.databaseManager.activeAccountId;
      if (!state.token)
        return accountId == null ? { success: true, managed: false, status: "guest" } : null;
      const scope = accountScopeBinding.resolveActiveAccountScope({
        ...state,
        binding: accountScopeBinding.read(),
      });
      if (!scope || scope.accountId !== accountId) return null;
      const policy = await workspacePolicyManager.getPolicy({
        accountId: scope.accountId,
        expectedAuthGeneration: state.generation,
        authHeaders: { Authorization: `Bearer ${state.token}` },
      });
      return this.databaseManager.activeAccountId === accountId ? policy : null;
    };
    require("./nimiBusinessAI").configure(() => this.readWorkspacePolicy());
    let cookieGeneration = null;
    // The credential generation whose session was last read. Until it is, no
    // bearer doesn't prove a guest: a cookie session may await its migration.
    let credentialsGeneration = null;
    const getScope = () => {
      const state = tokenStore.getState();
      const active = accountScopeBinding.resolveActiveAccountScope({
        ...state,
        binding: accountScopeBinding.read(),
      });
      return {
        // A binding the credential doesn't match names no account (see
        // accountScopeBinding), so a guest or cookie session has none.
        accountId:
          active?.accountId ??
          (typeof this.databaseManager.activeAccountId === "string"
            ? this.databaseManager.activeAccountId
            : null),
        authGeneration: state.generation,
        authenticated:
          Boolean(state.token) ||
          typeof this.databaseManager.activeAccountId === "string" ||
          cookieGeneration === state.generation,
      };
    };
    this.effectivePolicyManager = createEffectivePolicyManager({
      devicePolicy: this.managedDevicePolicy,
      workspacePolicyManager: {
        heldPolicy: (request) => workspacePolicyManager.heldPolicy(request),
        // A session cookie the API rejects has expired: with no bearer and no
        // account this is a guest, not an identity waiting on its policy.
        getPolicy: async (request) => {
          const policy = await workspacePolicyManager.getPolicy(request);
          if (
            !request.authHeaders?.Authorization &&
            typeof this.databaseManager.activeAccountId !== "string" &&
            policy.code !== "POLICY_UNRESOLVABLE" &&
            policy.httpStatus === 401
          )
            cookieGeneration = null;
          return policy;
        },
      },
      getScope,
      broadcast: (snapshot, updatePolicy) => {
        // Known restrictions still apply while the workspace decision is pending.
        if (snapshot.status !== "loading" || !snapshot.deviceReady || snapshot.policy)
          this._audioFeaturePolicy?.update(snapshot);
        if (snapshot.success || snapshot.policy) this._meetingAdmission?.recheck();
        if (snapshot.workspaceRequired || snapshot.authGeneration === credentialsGeneration)
          this._localModelPolicy?.update(snapshot);
        // The updater would take a verdict still loading for a failed lookup.
        if (updatePolicy.status !== "loading") this.updateManager?.updatePolicy?.(updatePolicy);
        if (
          !snapshot.deviceReady ||
          snapshot.localOnly ||
          (snapshot.status === "error" && snapshot.managed)
        )
          this._stopRemoteProductWork();
        else if (snapshot.success || snapshot.policy) {
          this._retireDisallowedProductWork(snapshot);
          if (snapshot.success) this._startRemoteProductWork();
        }
        broadcastToWindows("effective-policy-changed", snapshot);
      },
    });
    this.refreshEffectivePolicy = async (event, { refresh = false, held = false } = {}) => {
      const scope = getScope();
      if (this.managedDevicePolicy.getSnapshot().status === "loading")
        return this.effectivePolicyManager.getCurrent();
      let authHeaders;
      try {
        authHeaders = event?.sender
          ? await getAuthHeader(event)
          : await getAuthHeaderFromWindow(
              [this.windowManager.controlPanelWindow, this.windowManager.mainWindow].find(
                (win) => win && !win.isDestroyed()
              ) ??
                // With no window yet, a cookie session is in the default session.
                (session.defaultSession && { webContents: { session: session.defaultSession } })
            );
      } catch (error) {
        debugLogger.warn("Policy credentials could not be read", { error: error.message });
        if (scope.authGeneration !== tokenStore.getState().generation)
          return this.effectivePolicyManager.getCurrent();
        cookieGeneration = scope.authGeneration;
        credentialsGeneration = scope.authGeneration;
        // Not the server's verdict: only an account last seen managed fails closed.
        this.effectivePolicyManager.updateWorkspace({
          success: false,
          code: "POLICY_CREDENTIALS_UNREADABLE",
          accountId: scope.accountId,
          authGeneration: scope.authGeneration,
          managed: workspacePolicyManager.accountWasManaged(scope.accountId),
        });
        return this.effectivePolicyManager.getCurrent();
      }
      if (scope.authGeneration !== tokenStore.getState().generation)
        return this.effectivePolicyManager.getCurrent();
      // Other cookies in the jar say nothing about who this is, so none is sent.
      const sessionCookie = SESSION_COOKIE_PATTERN.test(authHeaders.Cookie ?? "");
      cookieGeneration = sessionCookie ? scope.authGeneration : null;
      credentialsGeneration = scope.authGeneration;
      const currentScope = getScope();
      return this.effectivePolicyManager.getPolicy({
        accountId: currentScope.accountId,
        expectedAuthGeneration: scope.authGeneration,
        authHeaders: authHeaders.Authorization || sessionCookie ? authHeaders : {},
        refresh,
        held,
      });
    };
    this.getUpdatePolicy = async (options) => {
      await this.refreshEffectivePolicy(undefined, options);
      return this.effectivePolicyManager.getUpdatePolicy();
    };
    const { createAudioFeaturePolicy } = require("./audioFeaturePolicy");
    // CLI and tray-only sessions also refresh while a native server stays loaded.
    this._localModelPolicyRefreshTimer = this._localModelPolicy?.startPeriodicRefresh(
      5 * 60 * 1000
    );
    this._audioFeaturePolicy = createAudioFeaturePolicy({
      getPolicy: (event, options) => this.refreshEffectivePolicy(event, options),
      onBlocked: (purpose, code) => {
        if (purpose === "meeting") this._stopMeetingForPolicy?.(code);
      },
      onChange: () => this._syncMeetingDetectorPolicy?.(),
      logger: debugLogger,
    });
    this._meetingAdmission = createMeetingRecordingAdmission({
      getPolicy: () => this._audioFeaturePolicy.activeMeetingPolicy(),
      resolveFeature: () =>
        this.managedMeetingPolicy.isMeetingRecordingDisabled()
          ? { success: false, code: "POLICY_MEETING_RECORDING_DISABLED" }
          : this._audioFeaturePolicy.resolve("meeting"),
      getNote: (id) => this.databaseManager.getNote(id),
      getEvent: (id) => this.databaseManager.getCalendarEventById(id),
      generation: () => tokenStore.getState().generation,
      confirmInternal: async (owner, signal) => {
        const parent = BrowserWindow.fromWebContents(owner);
        if (!parent || parent.isDestroyed() || signal.aborted) return false;
        // A meeting hotkey leaves the panel behind the call; the question must be seen.
        if (parent === this.windowManager.controlPanelWindow) this.windowManager.showControlPanel();
        const { response } = await require("electron").dialog.showMessageBox(parent, {
          type: "question",
          message: i18nMain.t("notes.meeting.internalAttendeesQuestion"),
          buttons: [
            i18nMain.t("notes.meeting.internalAttendeesConfirm"),
            i18nMain.t("common.cancel"),
          ],
          defaultId: 1,
          cancelId: 1,
          signal,
        });
        return response === 0;
      },
      onRevoked: ({ owner, sessionId }, code, active) => {
        if (active) this._stopMeetingForPolicy(code, sessionId);
        if (!owner?.isDestroyed?.()) {
          try {
            owner?.send?.("meeting-recording-admission-revoked", { sessionId, code });
          } catch (error) {
            debugLogger.warn("Meeting admission owner unavailable", { error: error.message });
          }
        }
      },
    });
    this.databaseManager.onCalendarEventsUpdated = (noteId) =>
      this._meetingAdmission.recheck(noteId);
    ipcMain.handle("check-meeting-recording-start", (event, options) =>
      this._meetingAdmission.prepare(event.sender, options)
    );
    ipcMain.on("release-meeting-recording-start", (event, sessionId) =>
      this._meetingAdmission.release(event.sender, sessionId)
    );

    this.windowManager.getMeetingAttendeePolicy = () =>
      this._audioFeaturePolicy.activeMeetingPolicy();
    this.windowManager.getMeetingRecordingRefusal = () =>
      this._audioFeaturePolicy.failure("meeting");
    this.windowManager.resolveMeetingRecordingRefusal = () =>
      this._audioFeaturePolicy.resolve("meeting");

    // Signed in, load the policy now (from cache when offline): an app started
    // to the tray has no control panel to fetch it, and the tray item, the
    // meeting hotkey, and calendar reminders all read this snapshot.
    this._audioFeaturePolicy.update(this.effectivePolicyManager.getCurrent());

    registerProductHelpIpc({
      ipcMain,
      fetch: proxyFetch,
      canLookup: createConnectorPolicyResolver({
        getAuthHeader: createConnectorAuthLookup({
          hasBearerToken: () => Boolean(tokenStore.get()),
          windowFor: (event) => BrowserWindow.fromWebContents(event.sender),
          authHeaderFor: getAuthHeaderFromWindow,
        }),
        getPolicy: (options) =>
          this.effectivePolicyManager.getPolicy({ ...options, accountId: getScope().accountId }),
        peekPolicy: (options) =>
          this.effectivePolicyManager.peekPolicy({ ...options, accountId: getScope().accountId }),
        getAuthGeneration: () => tokenStore.getState().generation,
        classifySnapshot: (snapshot) => remoteHelpPolicyState(snapshot, appVersion),
        fallbackOnUnavailable: true,
      }),
      getBasics: async () => ({
        // checkAccess reads the cached permission verdict; it never requests access.
        systemAudioPermission:
          process.platform === "darwin"
            ? this.audioTapManager?.checkAccess()?.status || "unknown"
            : "unknown",
        platform: process.platform,
        version: appVersion,
        microphonePermission:
          process.platform === "linux"
            ? "unknown"
            : systemPreferences.getMediaAccessStatus("microphone"),
        accessibilityPermission:
          process.platform === "darwin"
            ? (await this.clipboardManager.checkAccessibilityPermissions(true))
              ? "granted"
              : "not-granted"
            : "not-applicable",
      }),
    });
    if (this.connectorManager) {
      registerConnectorIpc({
        ipcMain,
        manager: this.connectorManager,
        getPolicyState: createConnectorPolicyResolver({
          getAuthHeader: createConnectorAuthLookup({
            hasBearerToken: () => Boolean(tokenStore.get()),
            windowFor: (event) => BrowserWindow.fromWebContents(event.sender),
            authHeaderFor: getAuthHeaderFromWindow,
          }),
          getPolicy: (options) =>
            this.effectivePolicyManager.getPolicy({ ...options, accountId: getScope().accountId }),
          peekPolicy: (options) =>
            this.effectivePolicyManager.peekPolicy({ ...options, accountId: getScope().accountId }),
          getAuthGeneration: () => tokenStore.getState().generation,
        }),
        // The account bound to the credential in use, the same binding
        // get-active-account-scope serves (not the separately synced
        // database scope, which lags a sign-in or account switch).
        getAccountScope: () =>
          accountScopeBinding.resolveActiveAccountScope({
            ...tokenStore.getState(),
            binding: accountScopeBinding.read(),
          }),
        findContacts: (query) =>
          searchContacts(this.databaseManager.getContactLookupSources(), query),
        noteAttendees: createNoteAttendeesLookup({
          getContactLookupSources: () => this.databaseManager.getContactLookupSources(),
          getCalendarEventById: (id) => this.databaseManager.getCalendarEventById(id),
          getSpeakerMappings: (noteId) => this.databaseManager.getSpeakerMappings(noteId),
          getSpeakerProfiles: () => this.databaseManager.getSpeakerProfiles(),
          getGmailAddress: async () =>
            (await this.connectorManager.connectorStatus("gmail"))?.accountLabel ?? null,
        }),
      });
    }
    registerSkillsIpc({
      ipcMain,
      library: this.skillLibrary,
      shell,
      broadcast: broadcastToWindows,
    });
    const { createEnterpriseAudioCredentials } = require("./enterpriseAudioCredentials");
    const {
      createEnterpriseAudioTransport,
      requiresEnterpriseTransport,
    } = require("./enterpriseAudioTransport");
    const {
      createEnterpriseAudioRuntime,
      createEnterpriseAudioRequestResolver,
      createEnterpriseAudioConfigChangedError,
      enforcesEnterpriseTranscription,
    } = require("./enterpriseAudioRuntime");
    let audioRetirement = new AbortController();
    this._retireEnterpriseAudio = (required = false, reason = undefined) => {
      audioRetirement.abort(createEnterpriseAudioConfigChangedError());
      audioRetirement = new AbortController();
      if (required || this._activeEnterpriseAudioMeeting) void this._stopMeetingForPolicy?.(reason);
    };
    // _enterpriseAudioOwner is the last binding enterprise audio ran under. A
    // token rotation drops the binding (its auth generation is stale) but keeps
    // the owner, so a snapshot for the same account, workspace and config
    // doesn't retire the running work.
    const sameEnterpriseAudioScope = (previous, next) =>
      previous?.accountId === next.accountId && previous?.workspaceId === next.workspaceId;
    // Personal uploads also have a workspace owner, even without an enterprise
    // audio binding. Reconfirming the same personal workspace keeps them alive.
    let dictationWorkspaceBinding;
    const observeDictationWorkspace = (scope) => {
      if (
        !dictationWorkspaceBinding ||
        !sameEnterpriseAudioScope(dictationWorkspaceBinding, scope)
      ) {
        dictationWorkspaceBinding?.controller.abort(createEnterpriseAudioConfigChangedError());
        dictationWorkspaceBinding = { ...scope, controller: new AbortController() };
      }
      return dictationWorkspaceBinding.controller.signal;
    };
    const enterpriseAudioStopReason = (previous, next) =>
      !previous
        ? undefined
        : previous.accountId !== next.accountId
          ? "accountChanged"
          : previous.workspaceId !== next.workspaceId
            ? "workspaceChanged"
            : undefined;
    // The binding a snapshot continues: the current one or, after a token
    // rotation, the owner when the snapshot keeps its account and workspace.
    const continuedEnterpriseAudioBinding = (snapshot) =>
      this._enterpriseAudioBinding ??
      (sameEnterpriseAudioScope(this._enterpriseAudioOwner, snapshot)
        ? this._enterpriseAudioOwner
        : null);
    const bindEnterpriseAudio = (binding) => {
      this._enterpriseAudioBinding = binding;
      if (binding?.config) this._enterpriseAudioOwner = binding;
    };
    this.enterpriseAudioCredentials = createEnterpriseAudioCredentials({
      directory: path.join(getAppDataDirectory(), "enterprise-audio-keys"),
      onChanged: () => this._retireEnterpriseAudio(),
    });
    const enterpriseAudioTransport = createEnterpriseAudioTransport({
      resolveProxy: (url) => require("electron").session.defaultSession.resolveProxy(url),
    });
    const getEnterpriseAudioRequest = createEnterpriseAudioRequestResolver({
      getScopeRevision: () => this._enterpriseAudioScopeRevision ?? 0,
      getIdentity: () => {
        const state = tokenStore.getState();
        const scope = accountScopeBinding.resolveActiveAccountScope({
          ...state,
          binding: accountScopeBinding.read(),
        });
        return {
          accountId: scope?.accountId ?? null,
          authGeneration: state.generation,
          signedIn: Boolean(state.token || this.databaseManager.activeAccountId),
        };
      },
      getBinding: () => this._enterpriseAudioBinding,
      setBinding: bindEnterpriseAudio,
      getAuthHeaders: getAuthHeader,
      getWorkspaces: async (authHeaders) => {
        const response = await proxyFetch(`${getApiUrl()}/api/workspaces`, {
          headers: { ...authHeaders, "x-openwhispr-version": appVersion },
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error("Enterprise workspace lookup failed");
        const workspaces = (await response.json()).data;
        if (!Array.isArray(workspaces)) throw new Error("Enterprise workspace response is invalid");
        return workspaces;
      },
      getConfig: (request) => {
        this._enterpriseAudioScope = {
          accountId: request.accountId,
          workspaceId: request.workspaceId,
          authGeneration: request.expectedAuthGeneration,
        };
        observeDictationWorkspace(this._enterpriseAudioScope);
        return this.enterpriseIdentityManager.getConfig(request);
      },
    });
    const matchesEnterpriseAudioScope = (snapshot) => {
      const scope = this._enterpriseAudioScope;
      return (
        scope &&
        scope.accountId === snapshot.accountId &&
        scope.workspaceId === snapshot.workspaceId &&
        scope.authGeneration === snapshot.authGeneration
      );
    };
    // Give a confirmed personal scope the same freshness window as an enterprise config.
    let personalDictationScope;
    const rememberPersonalDictationScope = (scope) => {
      personalDictationScope = {
        ...scope,
        revision: this._enterpriseAudioScopeRevision,
        expiresAt: Date.now() + CONFIG_REFRESH_MS,
      };
    };
    this.enterpriseIdentityManager = createEnterpriseIdentityManager({
      cachePath: path.join(getAppDataDirectory(), "managed-enterprise-config.json"),
      getApiUrl,
      getAppVersion: () => appVersion,
      proxyFetch,
      tokenStore,
      enterpriseFetch: (url, init, network, bundles, identity) => {
        if (!requiresEnterpriseTransport(network)) return proxyFetch(url, init);
        const caPem = network.caBundleId
          ? bundles?.find((bundle) => bundle.id === network.caBundleId)?.pem
          : undefined;
        if (network.caBundleId && !caPem)
          throw Object.assign(new Error("Certificate bundle is unavailable"), {
            code: "MANAGED_CA_UNAVAILABLE",
          });
        return enterpriseAudioTransport.request(url, {
          ...init,
          network,
          caPem,
          readCredential: (slot) =>
            this.enterpriseAudioCredentials.read(identity.accountId, identity.workspaceId, slot),
        });
      },
      broadcast: (snapshot) => {
        if (!matchesEnterpriseAudioScope(snapshot)) return;
        if (snapshot.code === "ENTERPRISE_REQUIRED") rememberPersonalDictationScope(snapshot);
        else {
          if (
            personalDictationScope &&
            sameEnterpriseAudioScope(personalDictationScope, snapshot)
          ) {
            dictationWorkspaceBinding?.controller.abort(createEnterpriseAudioConfigChangedError());
            dictationWorkspaceBinding = undefined;
          }
          personalDictationScope = null;
        }
        const old = continuedEnterpriseAudioBinding(snapshot);
        const required = enforcesEnterpriseTranscription(snapshot);
        if (
          old &&
          (!sameEnterpriseAudioScope(old, snapshot) ||
            old.generation !== snapshot.config?.generation)
        )
          this._retireEnterpriseAudio(required, enterpriseAudioStopReason(old, snapshot));
        else if (!old && required) this._retireEnterpriseAudio(true);
        if (snapshot.config)
          bindEnterpriseAudio({ ...snapshot, generation: snapshot.config.generation });
        else {
          // A known enforced workspace whose config was evicted keeps failing closed.
          this._enterpriseAudioBinding = required ? snapshot : null;
          this._retireEnterpriseAudio(required);
        }
        broadcastToWindows("managed-enterprise-config-changed", snapshot);
      },
      logger: debugLogger,
    });
    const dictationWorkspace = () => {
      const databaseWorkspace = this.databaseManager.activeWorkspaceId;
      const enterpriseWorkspace = this._enterpriseAudioScope?.workspaceId;
      if (databaseWorkspace && enterpriseWorkspace && databaseWorkspace !== enterpriseWorkspace)
        throw createEnterpriseAudioConfigChangedError();
      return databaseWorkspace ?? enterpriseWorkspace ?? null;
    };
    const captureDictationWorkspace = () => {
      try {
        return observeDictationWorkspace({
          accountId: getScope().accountId,
          workspaceId: dictationWorkspace(),
        });
      } catch (error) {
        return AbortSignal.abort(error);
      }
    };

    handleRemoteProduct("cloud-health-check", async () => {
      const apiUrl = getApiUrl();
      if (!apiUrl) {
        return {
          ok: false,
          code: "NO_API_URL",
          messageKey: "streaming.errors.cloudUnreachable.generic",
        };
      }
      const url = `${apiUrl}/api/health`;
      try {
        const res = await proxyFetch(url, {
          method: "GET",
          signal: AbortSignal.timeout(3000),
        });
        return { ok: res.ok, status: res.status };
      } catch (err) {
        const classified = classifyAndLog(err, url);
        if (classified.isNetworkError) {
          return { ok: false, code: classified.code, messageKey: classified.messageKey };
        }
        return {
          ok: false,
          code: "UNKNOWN",
          messageKey: "streaming.errors.cloudUnreachable.generic",
        };
      }
    });

    let meetingTranscriptionStartInProgress = false;
    const getMeetingSystemAudioCapabilityMode = () => {
      if (this.audioTapManager?.isSupported()) return "native";
      if (process.platform === "win32") return "loopback";
      if (process.platform === "linux") return "loopback";
      return "unsupported";
    };

    const getMeetingSystemAudioMode = () => getMeetingSystemAudioCapabilityMode();

    const getMeetingSystemAudioPlan = async ({ refreshWindowsCapability = false } = {}) => {
      const mode = getMeetingSystemAudioMode();
      if (mode === "unsupported") {
        return { mode, strategy: "unsupported" };
      }

      if (mode === "native") {
        return { mode, strategy: "native" };
      }

      if (process.platform === "linux") {
        const linuxAccess = await getLinuxSystemAudioAccess();
        return {
          mode: linuxAccess.mode,
          strategy: linuxAccess.strategy || "unsupported",
        };
      }

      if (process.platform === "win32") {
        const windowsAccess = await getWindowsSystemAudioAccess({
          refreshCapability: refreshWindowsCapability,
        });
        return { mode: windowsAccess.mode, strategy: windowsAccess.strategy };
      }

      // Unreachable today (loopback implies win32 or linux, both handled
      // above), but callers destructure the result, so never return undefined.
      return { mode, strategy: "unsupported" };
    };

    const hasNativeMeetingSystemAudio = () => getMeetingSystemAudioMode() === "native";
    const MEETING_MIC_REFERENCE_ALIGNMENT_MS = {
      native: 320,
      "wasapi-loopback": 100,
      "pipewire-loopback": 100,
    };
    const MEETING_MIC_REFERENCE_RECENT_MS = 1000;
    const MEETING_STARTUP_AUDIO_MAX_AGE_MS = 180_000;
    const MEETING_SYSTEM_AUDIO_SILENCE_WARNING_MS = 45000;
    const MEETING_SYSTEM_AUDIO_TICK_MS = 2000;
    let meetingSystemAudioStrategy = null;
    let meetingSystemChunkReceivedAt = null;
    let meetingSystemAudioSilenceTimer = null;
    let meetingSystemAudioTicker = null;
    let meetingSystemAudioWatchdogWin = null;

    const meetingSystemAudioWatchdog = createMeetingSystemAudioWatchdog({
      onResumed: () => {
        const win = meetingSystemAudioWatchdogWin;
        if (win && !win.isDestroyed()) {
          win.webContents.send("meeting-system-audio-resumed");
        }
      },
      onInterrupted: (payload) => {
        // debugLogger.error flattens its arguments into one string, dropping
        // both the meta and the scope, so the give-up event would vanish from a
        // log filtered on "meeting", the one filter used to triage this bug.
        if (payload.recovering) {
          debugLogger.warn("Meeting system audio interrupted, restarting", payload, "meeting");
        } else {
          debugLogger.warn("Meeting system audio capture gave up", payload, "meeting");
        }
        const win = meetingSystemAudioWatchdogWin;
        if (win && !win.isDestroyed()) {
          win.webContents.send("meeting-system-audio-interrupted", payload);
        }
      },
    });
    const meetingEchoLeakDetector = new MeetingEchoLeakDetector();
    const meetingSystemAudioHandover = createMeetingSystemAudioHandover();
    let policyMeetingStop = null;
    let meetingConnectionOptions = null;
    this.getMeetingTranscriptionOptions = () => meetingConnectionOptions;
    let meetingConnectionWin = null;
    let meetingSessionId = null;
    let meetingOwnerId = null;
    let meetingNoteId = null;
    let meetingNimi = null;
    let meetingSegments = [];
    let meetingSystemAudioHeard = false;
    let meetingPendingMicChunks = [];
    let meetingAecEnabled = false;

    const notifyMeetingNote = (note) => {
      try {
        Promise.resolve(this._asyncMirrorWrite(note)).catch((error) =>
          debugLogger.warn("Meeting file mirror notification failed", { error: error.message })
        );
      } catch (error) {
        debugLogger.warn("Meeting file mirror notification failed", { error: error.message });
      }
      try {
        broadcastToWindows("note-updated", note);
      } catch (error) {
        debugLogger.warn("Meeting note notification failed", { error: error.message });
      }
    };

    const dispatchMeetingAudioBuffer = (buffer, source, synthetic = false, capturedAt = null) => {
      if (!meetingNimi) return;
      try {
        meetingNimi.work.push(source, buffer, capturedAt);
      } catch (error) {
        if (meetingConnectionWin && !meetingConnectionWin.isDestroyed())
          meetingConnectionWin.webContents.send(
            "meeting-transcription-fatal-error",
            ipcErrorFields(error)
          );
        void meetingTranscriptionLifecycle.stopSession(meetingSessionId, { cancel: true });
      }
    };

    const stopMeetingAec = async () => {
      meetingAecEnabled = false;
      if (this.meetingAecManager) {
        await this.meetingAecManager.stop().catch(() => {});
      }
    };

    const startMeetingAec = async (systemAudioMode) => {
      meetingAecEnabled = false;
      if (meetingConnectionOptions.aecEnabled !== true) {
        return false;
      }
      if (systemAudioMode === "unsupported" || !this.meetingAecManager?.isAvailable()) {
        return false;
      }

      const started = await this.meetingAecManager
        .start({
          onMicChunk: (chunk) => {
            dispatchMeetingAudioBuffer(chunk, "mic");
          },
          onError: (error) => {
            debugLogger.warn("Meeting AEC helper disabled", { error: error.message }, "meeting");
            meetingAecEnabled = false;
            void this.meetingAecManager.stop().catch(() => {});
          },
          onWarning: (warning) => {
            debugLogger.debug("Meeting AEC helper warning", warning, "meeting");
          },
        })
        .catch((error) => {
          debugLogger.warn("Meeting AEC helper start failed", { error: error.message }, "meeting");
          return false;
        });

      meetingAecEnabled = !!started;
      if (meetingAecEnabled) {
        debugLogger.info("Meeting AEC helper started", { systemAudioMode }, "meeting");
      }
      return meetingAecEnabled;
    };

    const flushPendingMeetingMicChunks = (force = false) => {
      if (!meetingPendingMicChunks.length) {
        return;
      }

      const now = Date.now();
      const holdMs =
        force || !meetingMicNeedsReferenceAlignment()
          ? 0
          : MEETING_MIC_REFERENCE_ALIGNMENT_MS[meetingSystemAudioStrategy];
      while (meetingPendingMicChunks.length > 0) {
        const next = meetingPendingMicChunks[0];
        // Buffered startup audio is timed by its capture: it isn't held for a
        // reference that would have arrived long ago, and its analysis is
        // recorded at that time. The detector still correlates it against the
        // latest system audio it holds, not the audio of its own moment.
        const capturedAt = next.capturedAt ?? null;
        if (holdMs && now - (capturedAt ?? next.queuedAt) < holdMs) {
          break;
        }

        meetingPendingMicChunks.shift();
        const analysis = meetingEchoLeakDetector.analyzeMicChunk(next.buffer, capturedAt ?? now);
        if (next.analysisOnly) {
          continue;
        }
        if (analysis?.shouldMute && !meetingAecEnabled) {
          dispatchMeetingAudioBuffer(Buffer.alloc(next.buffer.length), "mic", false, capturedAt);
          continue;
        }

        dispatchMeetingAudioBuffer(next.buffer, "mic", false, capturedAt);
      }
    };

    const meetingMicNeedsReferenceAlignment = () =>
      Object.hasOwn(MEETING_MIC_REFERENCE_ALIGNMENT_MS, meetingSystemAudioStrategy) &&
      meetingSystemChunkReceivedAt !== null &&
      Date.now() - meetingSystemChunkReceivedAt < MEETING_MIC_REFERENCE_RECENT_MS;

    const setMeetingSystemAudioStrategy = (strategy) => {
      meetingSystemAudioStrategy = strategy;
      // A capture that fell back no longer delivers the reference these
      // chunks are waiting for, so release them now.
      if (!meetingMicNeedsReferenceAlignment()) {
        flushPendingMeetingMicChunks(true);
      }
    };

    const processMeetingMicWithAec = (buffer) => {
      if (!meetingAecEnabled) {
        return false;
      }

      const sent = this.meetingAecManager?.processMicBuffer(buffer);
      if (sent) {
        meetingPendingMicChunks.push({
          buffer,
          queuedAt: Date.now(),
          analysisOnly: true,
        });
        flushPendingMeetingMicChunks();
        return true;
      }

      meetingAecEnabled = false;
      return false;
    };

    let dictationPreviewSessionActive = false;
    let dictationPreviewDisplay = true;
    let dictationPreviewOperation = Promise.resolve();

    const queueDictationPreviewOperation = (operation) => {
      const result = dictationPreviewOperation.catch(() => {}).then(operation);
      dictationPreviewOperation = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    };

    const resetDictationPreviewState = ({ preserveSession = false } = {}) => {
      if (!preserveSession) dictationPreviewSessionActive = false;
      dictationPreviewDisplay = true;
    };

    this._stopLocalDictationPreview = () => {
      resetDictationPreviewState();
      this.windowManager.hideTranscriptionPreview();
    };
    const clearMeetingSystemAudioSilenceTimer = () => {
      if (meetingSystemAudioSilenceTimer) {
        clearTimeout(meetingSystemAudioSilenceTimer);
        meetingSystemAudioSilenceTimer = null;
      }
    };

    // One-shot: system capture is active but nothing audible has arrived by the
    // deadline, so tell the meeting window the remote side may be missing from
    // the transcript. Audio arriving before the deadline cancels it outright;
    // the toast itself is time-boxed by the renderer, not by later audio.
    const armMeetingSystemAudioSilenceTimer = (win, systemAudioStrategy) => {
      clearMeetingSystemAudioSilenceTimer();
      meetingSystemAudioSilenceTimer = setTimeout(() => {
        meetingSystemAudioSilenceTimer = null;
        if (meetingSystemAudioHeard) return;
        debugLogger.debug(
          "Meeting system audio still silent past warning window",
          { systemAudioStrategy, timeoutMs: MEETING_SYSTEM_AUDIO_SILENCE_WARNING_MS },
          "meeting"
        );
        if (win && !win.isDestroyed()) {
          win.webContents.send("meeting-system-audio-silent", { systemAudioStrategy });
        }
      }, MEETING_SYSTEM_AUDIO_SILENCE_WARNING_MS);
    };

    const clearMeetingSystemAudioTicker = () => {
      if (meetingSystemAudioTicker) {
        clearInterval(meetingSystemAudioTicker);
        meetingSystemAudioTicker = null;
      }
    };

    const stopMeetingSystemAudioWatchdog = () => {
      clearMeetingSystemAudioTicker();
      // Detaches the capture too, which strands any restart still in flight.
      meetingSystemAudioWatchdog.stop();
      meetingSystemAudioWatchdogWin = null;
    };

    // Rolling counterpart to the one-shot warning above, which only covers a
    // session that never produced audio and stops watching once any arrives.
    const startMeetingSystemAudioWatchdog = (win, systemAudioStrategy) => {
      // Deliberately not stopMeetingSystemAudioWatchdog(): capture is already
      // running and attached by this point, and detaching it here would leave a
      // watchdog that reports stalls it cannot recover from.
      clearMeetingSystemAudioTicker();
      meetingSystemAudioWatchdogWin = win;
      meetingSystemAudioWatchdog.start({
        systemAudioStrategy,
        // Only the macOS tap delivers a chunk every period regardless of what
        // is playing; a gap from the loopback helpers proves nothing.
        watchesDelivery: systemAudioStrategy === "native",
      });
      meetingSystemAudioTicker = setInterval(
        () => meetingSystemAudioWatchdog.tick(),
        MEETING_SYSTEM_AUDIO_TICK_MS
      );
    };

    const retireMeetingCapture = async () => {
      clearMeetingSystemAudioSilenceTimer();
      stopMeetingSystemAudioWatchdog();
      await this.audioTapManager?.stop().catch(() => {});
      await this.linuxPortalAudioManager?.stop().catch(() => {});
      await this.windowsLoopbackAudioManager?.stop().catch(() => {});
      flushPendingMeetingMicChunks(true);
      await stopMeetingAec();
    };
    const rollbackMeetingTranscriptionStart = async () => {
      await retireMeetingCapture();
      await meetingNimi?.close();
      meetingNimi = null;
      meetingSessionId = null;
      meetingOwnerId = null;
      meetingConnectionOptions = null;
      meetingPendingMicChunks = [];
      meetingSystemAudioStrategy = null;
      meetingSystemChunkReceivedAt = null;
      this._activeMeetingNoteId = null;
      this.activeMeetingSpeakerConfig = null;
    };

    // Capture preparation does not open provider sockets or select a model.
    handleAudioFeature("meeting-transcription-prepare", "meeting", async () => {
      try {
        await getMeetingSystemAudioPlan();
        return { success: true };
      } catch (error) {
        return toPolicyFailure(error);
      }
    });

    const assertMeetingAllowed = () => {
      const denied = this._audioFeaturePolicy?.activeFailure("meeting");
      if (denied) throw Object.assign(new Error(denied.error), { code: denied.code });
    };
    const startMeetingTranscription = async (event, options = {}) => {
      if (meetingTranscriptionStartInProgress || meetingNimi || this.remoteMeetingNotes?.size)
        return { success: false, error: "Operation in progress" };
      meetingTranscriptionStartInProgress = true;
      const recordingSessionId = options.sessionId;
      meetingSessionId = recordingSessionId;
      meetingOwnerId = event.sender.id;
      meetingConnectionOptions = options;
      meetingConnectionWin = BrowserWindow.fromWebContents(event.sender);
      meetingSegments = [];
      meetingPendingMicChunks = [];
      meetingSystemAudioHeard = false;
      meetingSystemAudioHandover.reset();
      meetingEchoLeakDetector.reset();
      this._activeMeetingNoteId = options.noteId ?? null;
      const canNotify = () =>
        !event.sender.isDestroyed() && meetingSessionId === recordingSessionId;
      try {
        const note = this.databaseManager.getNote(options.noteId);
        if (!Number.isInteger(options.noteId) || !note || note.deleted_at)
          throw new Error("The recording note is unavailable");
        if (note.transcript && !note.transcript.startsWith("["))
          throw new Error(
            "The existing recording transcript needs one-time conversion before recording again"
          );
        if (
          typeof (options.prompt || "") !== "string" ||
          Buffer.byteLength(options.prompt || "", "utf8") > 4 * 1024
        )
          throw new Error("The transcription dictionary prompt exceeds Nimi's 4 KiB input budget");
        meetingNoteId = note.id;
        meetingNimi = require("./nimiAI").openMeetingWork(
          {
            event,
            payload: {
              requestId: recordingSessionId,
              language: options.language || "",
              prompt: options.prompt || "",
              diarization: options.diarization === true,
            },
          },
          {
            getDiarization: () =>
              this.activeMeetingSpeakerConfig?.enabled ?? options.diarization === true,
            getMaxSpeakers: () =>
              this.activeMeetingSpeakerConfig?.expectedCount ??
              this._resolveNoteExpectedSpeakerCount(note),
            onResult: (chunk) => {
              if (meetingNimi?.cancelRequested) return;
              const segments = require("./nimiMeetingTranscript").projectMeetingTranscript(
                chunk,
                recordingSessionId
              );
              const currentNote = this.databaseManager.getNote(meetingNoteId);
              if (segments.length && currentNote && !currentNote.deleted_at) {
                const saved = this.databaseManager.saveMeetingNoteResult(
                  meetingNoteId,
                  segments,
                  null,
                  chunk.speakerRepresentations
                );
                const persisted = new Map(
                  JSON.parse(saved.note.transcript).map((segment) => [segment.id, segment])
                );
                for (let index = 0; index < segments.length; index++)
                  segments[index] = persisted.get(segments[index].id);
                notifyMeetingNote(saved.note);
              }
              meetingSegments.push(...segments);
              if (canNotify())
                for (const segment of segments)
                  event.sender.send("meeting-transcription-segment", {
                    ...segment,
                    type: "final",
                    sessionId: recordingSessionId,
                  });
            },
            onError: (error) => {
              if (meetingNimi?.cancelRequested) return;
              if (canNotify())
                event.sender.send("meeting-transcription-fatal-error", ipcErrorFields(error));
              void meetingTranscriptionLifecycle.stopSession(recordingSessionId);
            },
            onAbort: () => {
              void meetingTranscriptionLifecycle.stopSession(recordingSessionId, { cancel: true });
            },
          }
        );
        const current = meetingNimi;
        current.captureSaved = new Promise((resolve, reject) => {
          current.resolveCaptureSaved = resolve;
          current.rejectCaptureSaved = reject;
        });
        current.captureSaved.catch(() => {});
        let { mode: systemAudioMode, strategy: systemAudioStrategy } =
          await getMeetingSystemAudioPlan({ refreshWindowsCapability: true });
        setMeetingSystemAudioStrategy(systemAudioStrategy);
        meetingNimi.assertCurrent();
        await startMeetingAec(systemAudioMode);
        ({ systemAudioMode, systemAudioStrategy } = await startMeetingSystemAudio(
          event,
          systemAudioMode,
          systemAudioStrategy,
          "during Nimi meeting capture"
        ));
        meetingNimi.assertCurrent();
        await this.meetingDetectionEngine?.beginRecordingSession({
          sessionId: recordingSessionId,
          autoEndEligible: options.autoEndEligible === true,
          ownerWebContents: event.sender,
          noteId: options.noteId ?? null,
          systemAudioAvailable: false,
        });
        this.meetingDetectionEngine?.setUserRecording(true);
        if (systemAudioStrategy !== "unsupported") {
          armMeetingSystemAudioSilenceTimer(meetingConnectionWin, systemAudioStrategy);
          startMeetingSystemAudioWatchdog(meetingConnectionWin, systemAudioStrategy);
        }
        return {
          success: true,
          sessionId: recordingSessionId,
          systemAudioMode,
          systemAudioStrategy,
        };
      } catch (error) {
        await rollbackMeetingTranscriptionStart();
        this.meetingDetectionEngine?.endRecordingSession(recordingSessionId);
        this.meetingDetectionEngine?.setUserRecording(false);
        return toPolicyFailure(error);
      } finally {
        meetingTranscriptionStartInProgress = false;
      }
    };

    const sendMeetingAudio = (audioBuffer, source, synthetic = false, capturedAt = null) => {
      if (!meetingNimi) return;
      if (this._meetingAdmission?.activeRefusal()) return;
      const effective = this.effectivePolicyManager.getCurrent();
      if (
        this._audioFeaturePolicy?.activeFailure("meeting") ||
        (effective.success &&
          !productOperationAllowed(effective, appVersion, "meeting-transcription", [
            meetingConnectionOptions ?? {},
          ]))
      )
        return;
      const buffer = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);
      if (!synthetic) this.meetingDetectionEngine?.recordMeetingAudioChunk(source, buffer);
      if (source === "system") {
        if (!synthetic) {
          const receivedAt = Date.now();
          meetingEchoLeakDetector.recordSystemChunk(buffer, receivedAt);
          meetingSystemChunkReceivedAt = receivedAt;
          if (meetingAecEnabled && !this.meetingAecManager?.processSystemBuffer(buffer))
            meetingAecEnabled = false;
          flushPendingMeetingMicChunks();
          const { rms, peak } = computeChunkStats(buffer);
          const audible = rms >= MEETING_MIC_SILENCE_RMS || peak >= MEETING_MIC_SILENCE_PEAK;
          meetingSystemAudioWatchdog.recordChunk(audible);
          if (audible) meetingSystemAudioHeard = true;
        }
        dispatchMeetingAudioBuffer(buffer, source, synthetic, capturedAt);
        return;
      }
      if (processMeetingMicWithAec(buffer)) return;
      if (!hasNativeMeetingSystemAudio()) {
        const analysis = meetingEchoLeakDetector.analyzeMicChunk(buffer, capturedAt ?? Date.now());
        dispatchMeetingAudioBuffer(
          analysis?.shouldMute && !meetingAecEnabled ? Buffer.alloc(buffer.length) : buffer,
          source,
          synthetic,
          capturedAt
        );
      } else {
        meetingPendingMicChunks.push({ buffer, queuedAt: Date.now(), capturedAt });
        flushPendingMeetingMicChunks();
      }
    };

    // The Windows helper reports capture_silent when its own stream is silent
    // while a render endpoint is playing, which activation success cannot
    // detect. Start renderer loopback beside it; the handover decides whether
    // it takes the channel.
    const degradeMeetingSystemAudioToLoopback = (event) => {
      if (!meetingSystemAudioHandover.begin()) return;
      debugLogger.warn(
        "Windows system audio helper captured only silence, starting renderer loopback beside it",
        {},
        "meeting"
      );
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed()) {
        win.webContents.send("meeting-system-audio-degraded");
      }
    };

    const completeMeetingSystemAudioHandover = () => {
      debugLogger.info("Renderer loopback took over system audio capture", {}, "meeting");
      meetingSystemAudioWatchdog.detachCapture();
      // Renderer loopback runs on the mic's clock, so the mic stops waiting.
      setMeetingSystemAudioStrategy("loopback");
      void this.windowsLoopbackAudioManager?.stop().catch(() => {});
    };

    const startManagedMeetingSystemAudio = (event, manager, warningLabel, onWarningCode) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const timeline =
        manager === this.audioTapManager ? require("./meetingAudioTimeline")() : null;
      let captureStarted = false;
      const startCapture = () => {
        if (captureStarted) timeline?.markRestart();
        captureStarted = true;
        return manager.start({
          onChunk: (chunk) => {
            if (!meetingSystemAudioHandover.acceptNativeChunk(chunk)) return;
            if (timeline) {
              timeline.write(chunk, (buffer, synthetic, capturedAt) =>
                sendMeetingAudio(buffer, "system", synthetic, capturedAt)
              );
            } else {
              sendMeetingAudio(chunk, "system");
            }
          },
          onError: (error) => {
            if (win && !win.isDestroyed()) {
              win.webContents.send("meeting-transcription-error", error.message);
            }
          },
          onWarning: (warning) => {
            debugLogger.warn(
              warningLabel,
              { code: warning.code, message: warning.message },
              "meeting"
            );
            onWarningCode?.(warning.code);
          },
        });
      };

      // Keep the native sample timeline through recovery, including the stall
      // before detection and the helper restart. New sessions get a new timeline.
      meetingSystemAudioWatchdog.attachCapture({
        stop: () => manager.stop(),
        start: startCapture,
      });

      return startCapture();
    };

    const fallBackToMicOnly = async () => {
      stopMeetingSystemAudioWatchdog();
    };

    const startMeetingSystemAudio = async (
      event,
      systemAudioMode,
      systemAudioStrategy,
      context
    ) => {
      assertMeetingAllowed();
      if (systemAudioMode === "native") {
        try {
          await startManagedMeetingSystemAudio(
            event,
            this.audioTapManager,
            "macOS system audio tap warning",
            (code) => {
              // The tap is pinned to the devices it saw at creation, so a route
              // change can strand it. Restart before the stall window elapses.
              if (code === "device_invalidated") {
                meetingSystemAudioWatchdog.reportDeviceInvalidated();
              }
            }
          );
          return { systemAudioMode, systemAudioStrategy };
        } catch (error) {
          debugLogger.warn(
            `Native system audio tap failed ${context}, falling back to mic-only`,
            { error: error.message },
            "meeting"
          );
          await fallBackToMicOnly("native");
          return { systemAudioMode: "unsupported", systemAudioStrategy: "unsupported" };
        }
      }

      if (systemAudioStrategy === "wasapi-loopback") {
        try {
          await startManagedMeetingSystemAudio(
            event,
            this.windowsLoopbackAudioManager,
            "Windows system audio warning",
            (code) => {
              if (code === "capture_silent") {
                degradeMeetingSystemAudioToLoopback(event);
              }
            }
          );
          return { systemAudioMode, systemAudioStrategy };
        } catch (error) {
          debugLogger.warn(
            `Windows system audio helper failed ${context}, falling back to renderer loopback`,
            { error: error.message },
            "meeting"
          );
          // The renderer captures via Chromium's display-media loopback when
          // it sees the downgraded strategy in the start result.
          return { systemAudioMode, systemAudioStrategy: "loopback" };
        }
      }

      if (systemAudioStrategy !== "pipewire-loopback") {
        return { systemAudioMode, systemAudioStrategy };
      }

      try {
        await startManagedMeetingSystemAudio(
          event,
          this.linuxPortalAudioManager,
          "Linux PipeWire system audio warning"
        );
        return { systemAudioMode, systemAudioStrategy };
      } catch (error) {
        debugLogger.warn(
          `Linux PipeWire helper failed ${context}, falling back to mic-only`,
          { error: error.message },
          "meeting"
        );
        await fallBackToMicOnly("PipeWire");
        return { systemAudioMode: "unsupported", systemAudioStrategy: "unsupported" };
      }
    };

    ipcMain.on("meeting-transcription-send", (event, audioBuffer, source, sessionId, capturedAt) => {
      if (event.sender.id !== meetingOwnerId || sessionId !== meetingSessionId || !meetingNimi)
        return;
      if (!["mic", "system"].includes(source)) return;
      const buffer = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);
      if (!buffer.length || buffer.length > 2 * 1024 * 1024 || buffer.length % 2) return;
      if (source === "system") {
        const route = meetingSystemAudioHandover.acceptRendererChunk(buffer);
        if (route === "drop") return;
        if (route === "takeover") completeMeetingSystemAudioHandover();
      }
      const now = Date.now();
      sendMeetingAudio(
        buffer,
        source,
        false,
        Number.isFinite(capturedAt)
          ? Math.min(Math.max(capturedAt, now - MEETING_STARTUP_AUDIO_MAX_AGE_MS), now)
          : null
      );
    });

    this._stopMeetingForPolicy = (reason = "policyRestricted", expectedSessionId) => {
      if (expectedSessionId && policyMeetingStop?.sessionId !== expectedSessionId) return;
      const wasActive =
        meetingConnectionOptions ||
        meetingNimi ||
        meetingTranscriptionStartInProgress;
      meetingConnectionOptions = null;
      this._activeEnterpriseAudioMeeting = false;
      if (wasActive) broadcastToWindows("meeting-transcription-error", reason);
      const stopped = meetingTranscriptionLifecycle.stopSession(
        expectedSessionId,
        reason === "accountChanged" || reason === "workspaceChanged"
          ? { cancel: true, reason: "account-change" }
          : "policy"
      );
      if (policyMeetingStop && !policyMeetingStop.promise) policyMeetingStop.promise = stopped;
      void stopped.catch((error) =>
        debugLogger.warn("Policy meeting stop failed", { error: error.message })
      );
    };

    const commitMeetingCapture = (current, segments, sessionId, status) =>
      require("./meetingCapturePersistence").commitMeetingCapture(
        this,
        current,
        meetingNoteId,
        segments,
        sessionId,
        status,
        notifyMeetingNote
      );

    const commitMeetingCancellation = (current, sessionId) => {
      current.cancelCommit ??= commitMeetingCapture(current, meetingSegments, sessionId, {
        status: "canceled",
      });
      return current.cancelCommit;
    };

    const canceledMeetingResult = async (current, sessionId) => {
      try {
        await commitMeetingCancellation(current, sessionId);
        return {
          success: false,
          reason: "canceled",
          mediaRetained: current.mediaCommitted === true,
        };
      } catch (error) {
        return { success: false, error: error.message, ...ipcErrorFields(error) };
      }
    };

    const stopMeetingTranscription = async (expectedSessionId, { cancel = false } = {}) => {
      if (meetingSessionId !== expectedSessionId || !meetingNimi)
        return { success: false, reason: "stale-session" };
      const current = meetingNimi;
      current.finalizing = true;
      this.meetingDetectionEngine?.endRecordingSession(expectedSessionId);
      this.meetingDetectionEngine?.setUserRecording(false);
      try {
        if (cancel) await current.close();
        await retireMeetingCapture();
        if (cancel) return { success: false, reason: "canceled" };
        // Capture is immutable now. Preserve it before waiting for model tails;
        // an explicit cancellation can then retire inference without losing audio.
        await commitMeetingCapture(current, meetingSegments, expectedSessionId, {
          status: "processing",
        });
        current.resolveCaptureSaved();
        if (current.cancelRequested) return await canceledMeetingResult(current, expectedSessionId);
        const recognition = await current.work.finish();
        if (current.cancelRequested) return await canceledMeetingResult(current, expectedSessionId);
        current.assertCurrent();
        const segments = [...meetingSegments].sort((a, b) => a.timestamp - b.timestamp);
        await commitMeetingCapture(current, segments, expectedSessionId, { status: "completed" });
        return {
          success: true,
          transcript: recognition
            .filter((c) => c.transcript.status === "transcribed")
            .sort(
              (a, b) =>
                a.anchorMs +
                (a.startFrame / a.sampleRate) * 1000 -
                (b.anchorMs + (b.startFrame / b.sampleRate) * 1000)
            )
            .map((c) => c.transcript.text)
            .join("\n"),
          segments,
          recognition,
          sessionId: expectedSessionId,
        };
      } catch (error) {
        current.rejectCaptureSaved?.(error);
        if (current.cancelRequested) return await canceledMeetingResult(current, expectedSessionId);
        // A failed inference is not a successful complete transcript. Keep its
        // actual capture for explicit recovery while the original scope lives.
        try {
          await Promise.allSettled([...current.work.pending]);
          current.assertCurrent();
          if (!cancel)
            await commitMeetingCapture(current, meetingSegments, expectedSessionId, {
              status: "failed",
              error: error.message,
            });
        } catch (retentionError) {
          debugLogger.warn("Failed meeting capture could not be retained", {
            error: retentionError.message,
          });
        }
        return { success: false, error: error.message, ...ipcErrorFields(error) };
      } finally {
        current.rejectCaptureSaved?.(new Error("Meeting capture retired"));
        await current.close();
        if (meetingNimi === current) {
          meetingNimi = null;
          meetingSessionId = null;
          meetingOwnerId = null;
          meetingNoteId = null;
          meetingPendingMicChunks = [];
          meetingConnectionOptions = null;
          this._activeMeetingNoteId = null;
        }
      }
    };

    const meetingTranscriptionLifecycle = createMeetingTranscriptionLifecycle({
      start: async ({
        sessionId,
        ownerWebContents,
        options: { transcriptionOptions, authGeneration },
      }) => {
        const admission = this._meetingAdmission.start(ownerWebContents, {
          ...transcriptionOptions,
          sessionId,
        });
        if (!admission.success) return admission;
        policyMeetingStop = {
          sessionId,
          ownerWebContents,
          authGeneration,
          promise: null,
        };
        let result;
        try {
          result = await startMeetingTranscription(
            { sender: ownerWebContents },
            { ...transcriptionOptions, sessionId }
          );
        } finally {
          if (!result?.success) this._meetingAdmission.end(sessionId);
        }
        if (result?.success)
          this.meetingAuditLog?.recordingStarted({
            sessionId,
            noteId: transcriptionOptions.noteId,
            trigger: transcriptionOptions.startSource,
          });
        return result;
      },
      stop: (sessionId, disposition) => {
        this.meetingAuditLog?.recordingStopped({ sessionId, reason: disposition?.reason });
        return stopMeetingTranscription(sessionId, disposition).finally(() => this._meetingAdmission.end(sessionId));
      },
      cancel: (sessionId) => {
        if (meetingSessionId === sessionId)
          void meetingNimi
            ?.close()
            .catch((error) =>
              debugLogger.warn("Meeting canceled work cleanup failed", { error: error.message })
            );
      },
      onError: (error, sessionId) => {
        debugLogger.error(
          "Meeting transcription owner-loss teardown failed",
          { error: error?.message, sessionId },
          "meeting"
        );
      },
    });

    ipcMain.handle("is-meeting-recording-disabled", () =>
      this.managedMeetingPolicy.isMeetingRecordingDisabled()
    );

    handleAudioFeature(
      "meeting-transcription-start",
      "meeting",
      (event, options = {}) => {
        const sessionId =
          typeof options.sessionId === "string" && options.sessionId.length > 0
            ? options.sessionId
            : crypto.randomUUID();
        // A refused start must not replace the owner's current recording in the lifecycle queue.
        if (
          (this._audioFeaturePolicy.activeMeetingPolicy()?.externalAttendees ?? "allowed") !==
          "allowed"
        ) {
          const admission = this._meetingAdmission.checkStart(event.sender, {
            ...options,
            sessionId,
          });
          if (!admission.success) return admission;
        }
        return meetingTranscriptionLifecycle.startSession({
          sessionId,
          ownerWebContents: event.sender,
          options: {
            transcriptionOptions: options,
            authGeneration: tokenStore.getState().generation,
          },
        });
      },
      (failure, options = {}) => auditMeetingRefusal(failure, options.startSource, options.noteId)
    );

    // The renderer refuses some starts itself, before asking main.
    ipcMain.handle("meeting-recording-refused", (_event, { noteId, startSource, reason } = {}) => {
      this.meetingAuditLog?.recordingRefused({ noteId, trigger: startSource, reason });
    });

    ipcMain.handle("meeting-transcription-stop", async (event, expectedSessionId, reason) => {
      const stopped = policyMeetingStop;
      if (stopped?.promise && stopped.sessionId === expectedSessionId) {
        if (
          stopped.ownerWebContents !== event.sender ||
          stopped.authGeneration !== tokenStore.getState().generation
        )
          return { success: false, reason: "stale-session" };
        const result = await stopped.promise;
        return stopped.authGeneration === tokenStore.getState().generation
          ? result
          : { success: false, reason: "stale-session" };
      }
      // "window-lost" and "app-quit" are main's own findings, never the renderer's.
      const rendererReason = ["window-lost", "app-quit"].includes(reason) ? null : reason;
      return meetingTranscriptionLifecycle.stopSession(expectedSessionId, rendererReason);
    });

    ipcMain.handle("meeting-transcription-cancel", async (event, expectedSessionId) => {
      const current = meetingNimi;
      if (!current || expectedSessionId !== meetingSessionId)
        return { success: false, reason: "stale-session" };
      if (event.sender.id !== meetingOwnerId) return { success: false, reason: "wrong-owner" };
      if (!current.finalizing) return { success: false, reason: "not-finalizing" };
      // Fence publication immediately; finish capture preservation before abort
      // retires the protected scope. Both paths share the same terminal write.
      current.cancelRequested = true;
      const stopped = meetingTranscriptionLifecycle.stopSession(expectedSessionId);
      try {
        const cancellation = await require("./cancelRecordingInference").cancelRecordingInference({
          preserve: async () => {
            await current.captureSaved;
            await commitMeetingCancellation(current, expectedSessionId);
          },
          cancel: () => current.cancel(),
        });
        await current.close();
        await stopped;
        return { success: true, reason: "cancel-requested", jobs: cancellation.jobs };
      } catch (error) {
        await current.close();
        await stopped;
        return {
          success: false,
          error: error.message,
          ...ipcErrorFields(error),
          jobs: error.details?.jobs || [],
        };
      }
    });

    ipcMain.handle(
      "meeting-transcription-set-system-audio-available",
      async (event, sessionId, available) => {
        const updated = await this.meetingDetectionEngine?.setRecordingSystemAudioAvailable(
          sessionId,
          available === true,
          event.sender
        );
        return updated === true ? { success: true } : { success: false, reason: "stale-session" };
      }
    );

    ipcMain.handle("meeting-recording-move-to-copy", (event, sessionId, previousNoteId, copyId, guard) => {
      if (!meetingNimi || sessionId !== meetingSessionId || event.sender.id !== meetingOwnerId ||
          previousNoteId !== meetingNoteId || !isRowIdArgument(copyId) || !guard || isStaleNoteWrite(guard)) {
        return { success: false };
      }
      meetingNimi.assertCurrent();
      const original = this.databaseManager.getNote(previousNoteId);
      const copy = this.databaseManager.getNote(copyId);
      if ((original && !original.deleted_at) || !copy || copy.deleted_at || copy.note_type !== "meeting" ||
          this.databaseManager.getSpace(copy.space_id)?.kind !== "private") return { success: false };
      if (meetingSegments.length) {
        const saved = this.databaseManager.saveMeetingNoteResult(copyId, meetingSegments);
        notifyMeetingNote(saved.note);
      }
      meetingNoteId = copyId;
      this._activeMeetingNoteId = copyId;
      return { success: true };
    });
    ipcMain.handle("meeting-transcription-set-mic-muted", (event, sessionId, muted) => {
      const updated = this.meetingDetectionEngine?.setRecordingMicMuted(
        sessionId,
        muted === true,
        event.sender
      );
      return updated === true ? { success: true } : { success: false, reason: "stale-session" };
    });

    ipcMain.handle("start-dictation-preview", async (_event, { display = true } = {}) =>
      queueDictationPreviewOperation(async () => {
        resetDictationPreviewState();
        dictationPreviewSessionActive = true;
        dictationPreviewDisplay = display;
        if (display) await this.windowManager.showTranscriptionPreview("");
        return { success: true };
      })
    );

    ipcMain.handle("dismiss-dictation-preview", () =>
      queueDictationPreviewOperation(async () => {
        resetDictationPreviewState();
        this.windowManager.hideTranscriptionPreview();
        return { success: true };
      })
    );

    ipcMain.handle("update-dictation-preview", (_event, text) =>
      queueDictationPreviewOperation(async () => {
        if (typeof text !== "string" || !text.trim()) {
          return { success: true };
        }
        if (!dictationPreviewSessionActive) {
          resetDictationPreviewState();
          dictationPreviewSessionActive = true;
          dictationPreviewDisplay = true;
        }
        await this.windowManager.showTranscriptionPreview(text);
        return { success: true };
      })
    );

    ipcMain.handle("complete-dictation-preview", (_event, { text } = {}) =>
      queueDictationPreviewOperation(async () => {
        if (!dictationPreviewSessionActive) {
          return { success: true };
        }
        if (typeof text === "string" && text.trim()) {
          this.windowManager.completeTranscriptionPreview(text);
        } else {
          resetDictationPreviewState();
          this.windowManager.hideTranscriptionPreview();
        }
        return { success: true };
      })
    );

    ipcMain.handle("hide-dictation-preview", () =>
      queueDictationPreviewOperation(async () => {
        resetDictationPreviewState();
        this.windowManager.hideTranscriptionPreview();
        return { success: true };
      })
    );

    ipcMain.handle("stop-dictation-preview", async (_event, options = {}) =>
      queueDictationPreviewOperation(async () => {
        const display = dictationPreviewDisplay;
        resetDictationPreviewState({ preserveSession: display });
        if (display && dictationPreviewSessionActive)
          this.windowManager.holdTranscriptionPreview(options);
        return { success: true, streamed: false, text: "" };
      })
    );

    ipcMain.handle("agent-open-note", async (_event, noteId) => {
      try {
        const note = this.databaseManager.getNote(noteId);
        await this.windowManager.queueNoteNavigation({
          noteId,
          folderId: note?.folder_id ?? null,
        });
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to open note from agent:", error);
        return { success: false, error: error.message };
      }
    });

    handleRemoteProduct("agent-web-search", async (event, query, numResults = 5) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        debugLogger.debug("Agent web search request", { query, numResults }, "cloud-api");

        const response = await proxyFetch(`${apiUrl}/api/agent/web-search`, {
          method: "POST",
          headers: withPolicyHeaders({
            "Content-Type": "application/json",
            ...authHeader,
          }),
          body: JSON.stringify({ query, numResults }),
        });

        if (!response.ok) {
          if (response.status === 401) {
            return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
          }
          if (response.status === 503) {
            return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
          }

          return toPolicyFailure(
            await readPolicyResponseError(response, `API error: ${response.status}`)
          );
        }

        const data = await response.json();
        return { success: true, ...data };
      } catch (error) {
        debugLogger.error("Agent web search error:", error);
        return toPolicyFailure(error);
      }
    });

    ipcMain.handle(
      "cloud-streaming-usage",
      async (event, text, audioDurationSeconds, opts = {}) => {
        try {
          const apiUrl = getApiUrl();
          if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

          const authHeader = await getAuthHeader(event);
          if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

          const response = await proxyFetch(`${apiUrl}/api/streaming-usage`, {
            method: "POST",
            headers: withPolicyHeaders({
              "Content-Type": "application/json",
              ...authHeader,
            }),
            body: JSON.stringify({
              text,
              audioDurationSeconds,
              sessionId: this.sessionId,
              clientType: "desktop",
              appVersion: appVersion,
              clientVersion: appVersion,
              sttProvider: opts.sttProvider,
              sttModel: opts.sttModel,
              sttProcessingMs: opts.sttProcessingMs,
              sttLanguage: opts.sttLanguage,
              sttDetectedLanguage: opts.sttDetectedLanguage,
              sttDetectedLanguageConfidence: opts.sttDetectedLanguageConfidence,
              sttDetectedLanguageAudioSeconds: opts.sttDetectedLanguageAudioSeconds,
              sttDetectedLanguageStatus: opts.sttDetectedLanguageStatus,
              orukeetLanguageRouting: opts.orukeetLanguageRouting,
              orukeetCleanup: opts.orukeetCleanup,
              audioSizeBytes: opts.audioSizeBytes,
              audioFormat: opts.audioFormat,
              clientTotalMs: opts.clientTotalMs,
              sendLogs: opts.sendLogs,
              clientTranscriptionId: opts.clientTranscriptionId,
              localDate: opts.localDate,
              analyticsOccurredAt: opts.analyticsOccurredAt,
              analyticsWordCount: opts.analyticsWordCount,
              analyticsCounterVersion: opts.analyticsCounterVersion,
            }),
          });

          if (response.status === 401) {
            return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
          }
          if (response.status === 503) {
            return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
          }
          if (!response.ok) {
            throw new Error(`API error: ${response.status}`);
          }

          const data = await response.json();
          return { success: true, ...data };
        } catch (error) {
          debugLogger.error("Cloud streaming usage error", { error: error.message }, "cloud-api");
          return { success: false, error: error.message };
        }
      }
    );

    ipcMain.handle("cloud-usage", async (event) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        // Never serve entitlement from Chromium's HTTP cache: a cached
        // response can outlive the account that produced it.
        const response = await proxyFetch(`${apiUrl}/api/usage`, {
          headers: authHeader,
          cache: "no-store",
        });

        if (!response.ok) {
          if (response.status === 401) {
            return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
          }
          if (response.status === 503) {
            return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
          }
          const errorData = await response.json().catch(() => ({}));
          const message = errorData.error || `API error: ${response.status}`;
          debugLogger.error(`Cloud usage fetch error: ${message}`);
          return { success: false, error: message, code: errorData.code };
        }

        const data = await response.json();
        return { success: true, ...data };
      } catch (error) {
        debugLogger.error("Cloud usage fetch error:", error);
        return { success: false, error: error.message };
      }
    });

    const fetchStripeUrl = async (event, endpoint, errorPrefix, body, expectedAuthGeneration) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const fence =
          expectedAuthGeneration === undefined
            ? null
            : captureAuthFence(tokenStore, expectedAuthGeneration);
        const authHeader = fence
          ? { Authorization: fence.authorization }
          : await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        const headers = { ...authHeader };
        const fetchOpts = { method: "POST", headers };
        if (body) {
          headers["Content-Type"] = "application/json";
          fetchOpts.body = JSON.stringify(body);
        }

        const response = fence
          ? await fence.awaitBound(() => proxyFetch(`${apiUrl}${endpoint}`, fetchOpts))
          : await proxyFetch(`${apiUrl}${endpoint}`, fetchOpts);

        if (!response.ok) {
          if (response.status === 401) {
            return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
          }
          if (response.status === 503) {
            return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
          }
          const errorData = await response.json().catch(() => ({}));
          const message = errorData.error || `API error: ${response.status}`;
          debugLogger.error(`${errorPrefix}: ${message}`);
          return { success: false, error: message, code: errorData.code };
        }

        const data = fence ? await fence.awaitBound(() => response.json()) : await response.json();
        return { success: true, url: data.url };
      } catch (error) {
        debugLogger.error(`${errorPrefix}: ${error.message}`);
        return {
          success: false,
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
        };
      }
    };

    ipcMain.handle("cloud-checkout", (event, opts, expectedAuthGeneration) =>
      fetchStripeUrl(
        event,
        "/api/stripe/checkout",
        "Cloud checkout error",
        opts || undefined,
        expectedAuthGeneration
      )
    );

    ipcMain.handle("cloud-billing-portal", (event, expectedAuthGeneration) =>
      fetchStripeUrl(
        event,
        "/api/stripe/portal",
        "Cloud billing portal error",
        undefined,
        expectedAuthGeneration
      )
    );

    ipcMain.handle("cloud-switch-plan", async (event, opts) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        const response = await proxyFetch(`${apiUrl}/api/stripe/switch-plan`, {
          method: "POST",
          headers: { ...authHeader, "Content-Type": "application/json" },
          body: JSON.stringify(opts),
        });

        if (response.status === 401) {
          return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
        }
        if (response.status === 503) {
          return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
        }

        const data = await response.json();
        if (!response.ok) {
          return { success: false, error: data.error || "Failed to switch plan" };
        }
        return data;
      } catch (error) {
        debugLogger.error(`Cloud switch plan error: ${error.message}`);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("cloud-preview-switch", async (event, opts) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        const response = await proxyFetch(`${apiUrl}/api/stripe/preview-switch`, {
          method: "POST",
          headers: { ...authHeader, "Content-Type": "application/json" },
          body: JSON.stringify(opts),
        });

        if (response.status === 401) {
          return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
        }
        if (response.status === 503) {
          return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
        }

        const data = await response.json();
        if (!response.ok) {
          return { success: false, error: data.error || "Failed to preview plan change" };
        }
        return { success: true, ...data };
      } catch (error) {
        debugLogger.error(`Cloud preview switch error: ${error.message}`);
        return { success: false, error: error.message };
      }
    });

    handleRemoteProduct("cloud-api-request", async (_event, opts) => {
      const operation = this._productRequestContext.getStore();
      if (operation.args[1]?.resolvingShareVisibility) {
        const path = new URL(opts.path, "https://api.example.test").pathname.replace(
          /\/rotate-token\/?$/,
          ""
        );
        const current = await handleCloudApiRequest({
          ...opts,
          path,
          method: "GET",
          body: undefined,
        });
        if (!current.success) return current;
        const data = current.data?.data ?? current.data;
        operation.args = [opts, { shareVisibility: data?.share?.visibility }];
        if (
          !productOperationAllowed(
            this.effectivePolicyManager.getCurrent(),
            appVersion,
            operation.channel,
            operation.args
          )
        )
          return policyBlockedFailure(this.effectivePolicyManager.getCurrent());
      }
      return handleCloudApiRequest(opts);
    });
    ipcMain.handle("affiliate-get-candidate", () => ({
      config: affiliateLinks.configuration(),
      candidate: affiliateLinks.candidateForCurrentAccount(),
      generation: tokenStore.getState().generation,
    }));
    ipcMain.handle("affiliate-save-candidate", (_event, input) =>
      affiliateLinks.saveCandidate(input)
    );
    ipcMain.handle("affiliate-resolve-link", (_event, link, generation) =>
      affiliateLinks.resolveLink(link, generation)
    );

    ipcMain.handle("get-workspace-policy", async (event, accountId, expectedAuthGeneration) => {
      const authHeaders = await getAuthHeader(event);
      return workspacePolicyManager.getPolicy({ accountId, expectedAuthGeneration, authHeaders });
    });

    // Answers at once: only the device read gates a window, and the
    // workspace verdict arrives by broadcast.
    ipcMain.handle("get-effective-policy", (event, options) => {
      void this.refreshEffectivePolicy(event, { refresh: options?.refresh === true });
      return this.effectivePolicyManager.getCurrent();
    });

    ipcMain.handle(
      "get-managed-enterprise-config",
      async (event, accountId, workspaceId, expectedAuthGeneration, forceRefresh = false) => {
        const active = accountScopeBinding.resolveActiveAccountScope({
          ...tokenStore.getState(),
          binding: accountScopeBinding.read(),
        });
        if (active?.accountId !== accountId || active?.authGeneration !== expectedAuthGeneration)
          throw Object.assign(new Error("Enterprise audio identity changed"), {
            code: "AUTH_CONTEXT_CHANGED",
          });
        const scope = { accountId, workspaceId, authGeneration: expectedAuthGeneration };
        observeDictationWorkspace(scope);
        const scopeChanged = !matchesEnterpriseAudioScope(scope);
        if (scopeChanged) {
          this._enterpriseAudioScopeRevision = (this._enterpriseAudioScopeRevision ?? 0) + 1;
          this._enterpriseAudioScope = scope;
          this._enterpriseAudioBinding = null;
          // Only an enterprise meeting belongs to the old scope; a personal one
          // continues, and so does one a token rotation leaves in its scope.
          if (!sameEnterpriseAudioScope(this._enterpriseAudioOwner, scope))
            this._retireEnterpriseAudio(
              false,
              enterpriseAudioStopReason(this._enterpriseAudioOwner, scope)
            );
        }
        const authHeaders = await getAuthHeader(event);
        const snapshot = await this.enterpriseIdentityManager.getConfig({
          accountId,
          workspaceId,
          expectedAuthGeneration,
          authHeaders,
          forceRefresh,
        });
        if (snapshot.success && snapshot.config && matchesEnterpriseAudioScope(snapshot)) {
          const previous = continuedEnterpriseAudioBinding(snapshot);
          // A cached envelope skips the broadcast, which would otherwise enforce the new scope.
          const required = scopeChanged && enforcesEnterpriseTranscription(snapshot);
          if (
            previous &&
            (!sameEnterpriseAudioScope(previous, snapshot) ||
              previous.generation !== snapshot.config.generation)
          )
            this._retireEnterpriseAudio(required, enterpriseAudioStopReason(previous, snapshot));
          else if (!previous && required) this._retireEnterpriseAudio(true);
          bindEnterpriseAudio({ ...snapshot, generation: snapshot.config.generation });
        }
        return snapshot;
      }
    );
    // Any window clears its identity (at boot, on a token rotation, on a purge),
    // so a clear alone retires nothing; sign-out and account changes retire
    // enterprise audio where main learns them. A clear that names the scope the
    // renderer moves to ends work another scope owns, even before it resolves.
    ipcMain.handle("clear-managed-enterprise-identity", async (_event, options) => {
      const next = options?.next;
      if (typeof next?.accountId === "string" && isWorkspaceIdArgument(next.workspaceId))
        observeDictationWorkspace(next);
      const owner = this._enterpriseAudioOwner;
      if (
        owner &&
        typeof next?.accountId === "string" &&
        (typeof next.workspaceId === "string" || next.workspaceId === null) &&
        !sameEnterpriseAudioScope(owner, next)
      ) {
        this._retireEnterpriseAudio(false, enterpriseAudioStopReason(owner, next));
        this._enterpriseAudioOwner = null;
      }
      this._enterpriseAudioBinding = null;
      this._enterpriseAudioScope = null;
      this._enterpriseAudioScopeRevision = (this._enterpriseAudioScopeRevision ?? 0) + 1;
      this.enterpriseIdentityManager.clear(options);
    });

    // Unknown ids are a no-op: BYOK providers don't register a controller,
    // and the renderer fires this for every cancel.
    ipcMain.handle("cancel-upload-transcription", async (_event, requestId) => {
      return { success: this._uploadCancelRegistry.cancel(requestId) > 0 };
    });

    ipcMain.handle("get-referral-stats", async (event) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) {
          throw new Error("OpenWhispr API URL not configured");
        }

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) {
          throw new Error("Not authenticated");
        }

        const response = await proxyFetch(`${apiUrl}/api/referrals/stats`, {
          headers: {
            ...authHeader,
          },
        });

        if (!response.ok) {
          if (response.status === 401) {
            throw new Error("Unauthorized - please sign in");
          }
          if (response.status === 503) {
            throw new Error("Service temporarily unavailable");
          }
          throw new Error(`Failed to fetch referral stats: ${response.status}`);
        }

        const data = await response.json();
        return data;
      } catch (error) {
        debugLogger.error("Error fetching referral stats:", error);
        throw error;
      }
    });

    ipcMain.handle("send-referral-invite", async (event, email) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) {
          throw new Error("OpenWhispr API URL not configured");
        }

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) {
          throw new Error("Not authenticated");
        }

        const response = await proxyFetch(`${apiUrl}/api/referrals/invite`, {
          method: "POST",
          headers: {
            ...authHeader,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ email }),
        });

        if (!response.ok) {
          let errorMessage = `Failed to send invite: ${response.status}`;
          try {
            const errorData = await response.json();
            if (errorData.error) errorMessage = errorData.error;
          } catch (_) {}
          throw new Error(errorMessage);
        }

        const data = await response.json();
        return data;
      } catch (error) {
        debugLogger.error("Error sending referral invite:", error);
        throw error;
      }
    });

    ipcMain.handle("get-referral-invites", async (event) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) {
          throw new Error("OpenWhispr API URL not configured");
        }

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) {
          throw new Error("Not authenticated");
        }

        const response = await proxyFetch(`${apiUrl}/api/referrals/invites`, {
          headers: {
            ...authHeader,
          },
        });

        if (!response.ok) {
          if (response.status === 401) {
            throw new Error("Unauthorized - please sign in");
          }
          if (response.status === 503) {
            throw new Error("Service temporarily unavailable");
          }
          throw new Error(`Failed to fetch referral invites: ${response.status}`);
        }

        const data = await response.json();
        return data;
      } catch (error) {
        debugLogger.error("Error fetching referral invites:", error);
        throw error;
      }
    });

    ipcMain.handle("get-ydotool-status", () => {
      const { getYdotoolStatus } = require("./ensureYdotool");
      return getYdotoolStatus();
    });

    ipcMain.handle("get-debug-state", async () => {
      try {
        return {
          enabled: debugLogger.isEnabled(),
          logPath: debugLogger.getLogPath(),
          logLevel: debugLogger.getLevel(),
        };
      } catch (error) {
        debugLogger.error("Failed to get debug state:", error);
        return { enabled: false, logPath: null, logLevel: "info" };
      }
    });

    ipcMain.handle("set-debug-logging", async (event, enabled) => {
      try {
        await this.environmentManager.saveDebugLogging(enabled);

        debugLogger.refreshLogLevel();
        // Each window caches its level on first log, so tell them all to re-read it.
        broadcastToWindows("log-level-changed");

        return {
          success: true,
          enabled: debugLogger.isEnabled(),
          logPath: debugLogger.getLogPath(),
        };
      } catch (error) {
        debugLogger.error("Failed to set debug logging:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("open-logs-folder", async () => {
      try {
        const logsDir = path.join(getAppDataDirectory(), "logs");
        await shell.openPath(logsDir);
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to open logs folder:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-model-registry-updates", () => false);
    ipcMain.handle("set-model-registry-updates", async () => ({ success: true }));
    ipcMain.handle("get-app-version", async () => {
      return this.updateManager.getAppVersion();
    });

    ipcMain.handle("get-post-migration-state", () => ({
      justMigrated: postMigrationDetector.isReturningFromOldBundle(),
    }));

    ipcMain.handle("get-oauth-protocol-registered", () => this.oauthProtocolRegistered);

    ipcMain.handle("get-oauth-protocol", () => this.oauthProtocol);

    ipcMain.handle("mark-bundle-migrated", () => {
      postMigrationDetector.markBundleMigrated();
    });

    ipcMain.handle("mark-bundle-migration-dismissed", () => {
      postMigrationDetector.markBundleMigrationDismissed();
    });

    // Agent mode handlers
    ipcMain.handle("update-voice-agent-hotkey", async (_event, hotkey) => {
      const hotkeyManager = this.windowManager.hotkeyManager;
      const voiceAgentCallback = this.windowManager._voiceAgentHotkeyCallback;
      if (!voiceAgentCallback) {
        return { success: false };
      }

      if (!hotkey) {
        const removed = await hotkeyManager.unregisterSlot("voiceAgent");
        if (removed === false) return { success: false };
        this.environmentManager.saveVoiceAgentKey?.("");
        this.windowManager.reconcileNativeKeyListeners();
        this._notifyHotkeyChanged("");
        return { success: true, message: "Voice agent hotkey cleared" };
      }

      const result = await hotkeyManager.registerSlot("voiceAgent", hotkey, voiceAgentCallback, {
        atomic: true,
      });
      this.windowManager.reconcileNativeKeyListeners();
      if (result.success) {
        this.environmentManager.saveVoiceAgentKey?.(hotkey);
        this._notifyHotkeyChanged(hotkey);
        return { success: true, message: `Voice agent hotkey updated to: ${hotkey}` };
      }

      return { success: false, message: result.error };
    });

    ipcMain.handle("get-voice-agent-key", async () => {
      return this.environmentManager.getVoiceAgentKey?.() || "";
    });

    ipcMain.handle("update-translation-hotkey", async (_event, hotkey) => {
      const hotkeyManager = this.windowManager.hotkeyManager;
      const translationCallback = this.windowManager._translationHotkeyCallback;
      if (!translationCallback) {
        return { success: false };
      }

      if (!hotkey) {
        const removed = await hotkeyManager.unregisterSlot("translation");
        if (removed === false) return { success: false };
        this.environmentManager.saveTranslationKey?.("");
        this.windowManager.reconcileNativeKeyListeners();
        this._notifyHotkeyChanged("");
        return { success: true, message: "Translation hotkey cleared" };
      }

      const result = await hotkeyManager.registerSlot("translation", hotkey, translationCallback, {
        atomic: true,
      });
      this.windowManager.reconcileNativeKeyListeners();
      if (result.success) {
        this.environmentManager.saveTranslationKey?.(hotkey);
        this._notifyHotkeyChanged(hotkey);
        return { success: true, message: `Translation hotkey updated to: ${hotkey}` };
      }

      return { success: false, message: result.error };
    });

    ipcMain.handle("get-translation-key", async () => {
      return this.environmentManager.getTranslationKey?.() || "";
    });

    // Provider-neutral availability over the shared calendar cache.
    ipcMain.handle("calendar-get-availability", async (_event, request) => {
      try {
        return {
          success: true,
          availability: getCalendarAvailability({
            request,
            databaseManager: this.databaseManager,
            calendarProviders: [
              { provider: "google", manager: this.googleCalendarManager },
              { provider: "microsoft", manager: this.microsoftCalendarManager },
              { provider: "apple", manager: this.appleCalendarManager },
            ],
          }),
        };
      } catch (error) {
        debugLogger.warn(
          "Calendar availability request failed",
          { error: error instanceof Error ? error.message : String(error) },
          "calendar"
        );
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to check calendar availability",
        };
      }
    });

    const authorizeCalendar = async (event, requestId, authorize) => {
      requestId = requestId || crypto.randomUUID();
      const requests = this._calendarAuthorizationRequests;
      const controller = requests.begin(event.sender.id, requestId);
      const abort = () => controller.abort();
      const policySignal = this._productRequestContext.getStore()?.signal;
      policySignal?.addEventListener("abort", abort, { once: true });
      if (policySignal?.aborted) abort();
      event.sender.once("destroyed", abort);
      try {
        // A cancel after the account was saved doesn't undo it, so report what happened.
        return await authorize(controller.signal);
      } catch (error) {
        if (controller.signal.aborted)
          return { success: false, error: "oauth_cancelled", reason: "cancelled" };
        debugLogger.error("Calendar authorization failed", { error: error.message }, "calendar");
        return { success: false, error: error.message };
      } finally {
        event.sender.removeListener("destroyed", abort);
        policySignal?.removeEventListener("abort", abort);
        requests.complete(event.sender.id, requestId, controller);
      }
    };
    ipcMain.handle("calendar-cancel-connect", (event, requestId) =>
      this._calendarAuthorizationRequests.cancel(event.sender.id, requestId)
    );

    // Google Calendar
    handleRemoteProduct("gcal-start-oauth", (event, requestId) =>
      authorizeCalendar(event, requestId, (signal) =>
        this.googleCalendarManager.startOAuth({ signal })
      )
    );

    ipcMain.handle("gcal-disconnect", async (_event, email) => {
      try {
        this.googleCalendarManager.disconnect(email);
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Google Calendar disconnect failed",
          { error: error.message },
          "calendar"
        );
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("gcal-get-connection-status", async () => {
      try {
        return this.googleCalendarManager.getConnectionStatus();
      } catch (error) {
        return { connected: false, email: null };
      }
    });

    ipcMain.handle("gcal-get-calendars", async () => {
      try {
        return { success: true, calendars: this.googleCalendarManager.getCalendars() };
      } catch (error) {
        return { success: false, calendars: [] };
      }
    });

    handleRemoteProduct("gcal-set-calendar-selection", async (_event, calendarId, isSelected) => {
      try {
        await this.googleCalendarManager.setCalendarSelection(calendarId, isSelected);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    handleRemoteProduct("gcal-set-primary-only", async (_event, value) => {
      try {
        await this.googleCalendarManager.setPrimaryOnly(value);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    handleRemoteProduct("gcal-sync-events", async () => {
      try {
        await this.googleCalendarManager.syncEvents();
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("gcal-get-upcoming-events", async (_event, windowMinutes, options) => {
      try {
        return {
          success: true,
          events: await this.googleCalendarManager.getUpcomingEvents(windowMinutes, {
            includeAllDay: options?.includeAllDay === true,
          }),
        };
      } catch (error) {
        return { success: false, events: [] };
      }
    });

    ipcMain.handle("gcal-get-event", async (_event, eventId) => {
      try {
        const event = this.databaseManager.getCalendarEventById(eventId);
        return { success: true, event };
      } catch (error) {
        return { success: false, event: null };
      }
    });

    ipcMain.handle("calendar-get-linkable-events", async () => {
      try {
        // A day past the synced history: an all-day row's plain-date end reads
        // as UTC midnight, up to 14 hours off the user's local end.
        const endsAfter = new Date(
          Date.now() - CALENDAR_LOOKBACK_MS - 24 * 60 * 60 * 1000
        ).toISOString();
        return {
          success: true,
          events: this.databaseManager.getLinkableCalendarEvents({ endsAfter }),
        };
      } catch (error) {
        debugLogger.debug("Linkable calendar events failed", { error: error.message }, "calendar");
        return { success: false, events: [] };
      }
    });

    // Microsoft Calendar
    handleRemoteProduct("mcal-start-oauth", (event, requestId) =>
      authorizeCalendar(event, requestId, (signal) =>
        this.microsoftCalendarManager.startOAuth({ signal })
      )
    );

    ipcMain.handle("mcal-disconnect", async (_event, email) => {
      try {
        this.microsoftCalendarManager.disconnect(email);
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Microsoft Calendar disconnect failed",
          { error: error.message },
          "calendar"
        );
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("mcal-get-connection-status", async () => {
      try {
        return this.microsoftCalendarManager.getConnectionStatus();
      } catch (error) {
        debugLogger.error(
          "Microsoft Calendar connection status failed",
          { error: error.message },
          "calendar"
        );
        return { connected: false, accounts: [] };
      }
    });

    handleRemoteProduct("mcal-set-primary-only", async (_event, value) => {
      try {
        await this.microsoftCalendarManager.setPrimaryOnly(value);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    // Apple Calendar (macOS EventKit)
    ipcMain.handle("acal-connect", (event, requestId) =>
      authorizeCalendar(event, requestId, (signal) => this.appleCalendarManager.connect({ signal }))
    );

    ipcMain.handle("acal-disconnect", async () => {
      try {
        return this.appleCalendarManager.disconnect();
      } catch (error) {
        debugLogger.error("Apple Calendar disconnect failed", { error: error.message }, "acal");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("acal-get-connection-status", async () => {
      try {
        return this.appleCalendarManager.getConnectionStatus();
      } catch (error) {
        debugLogger.error(
          "Apple Calendar connection status failed",
          { error: error.message },
          "acal"
        );
        return { connected: false, sourceNames: [] };
      }
    });

    ipcMain.handle("search-contacts", async (_event, query) => {
      try {
        const contacts = this.databaseManager.searchContacts(query);
        return { success: true, contacts };
      } catch (error) {
        return { success: false, contacts: [] };
      }
    });

    // Limited to connected calendars and contact sources, like find_contact, with the addresses
    // the invite dialog can't use left out before the limit so they don't crowd out the rest.
    ipcMain.handle("search-invite-contacts", async (_event, query, exclude) => {
      try {
        const excluded = new Set(
          (Array.isArray(exclude) ? exclude : []).map((email) => String(email).toLowerCase())
        );
        const { contacts } = searchContacts(
          this.databaseManager.getContactLookupSources(),
          String(query ?? ""),
          { limit: excluded.size + INVITE_SUGGESTION_LIMIT }
        );
        return {
          success: true,
          contacts: contacts
            .filter((contact) => !excluded.has(contact.email.toLowerCase()))
            .slice(0, INVITE_SUGGESTION_LIMIT)
            .map(({ email, name }) => ({ email, name })),
        };
      } catch {
        return { success: false, contacts: [] };
      }
    });

    ipcMain.handle("upsert-contact", async (_event, contact) => {
      try {
        this.databaseManager.addManualContact(contact);
        return { success: true };
      } catch (error) {
        return { success: false };
      }
    });

    ipcMain.handle("get-md5-hash", (_event, text) => {
      return crypto.createHash("md5").update(text.toLowerCase().trim()).digest("hex");
    });

    const NOTIFICATION_PREF_KEYS = new Set([
      "notificationsEnabled",
      "notifyMeetingDetection",
      "notifyCalendarReminders",
    ]);

    this._syncMeetingDetectorPolicy = () => {
      this.meetingDetectionEngine?.setPreferences(
        deriveDetectorPreferences({
          ...this.windowManager.notificationPrefs,
          meetingProcessDetection: this.meetingProcessDetection,
          meetingRecordingEnabled: !this._audioFeaturePolicy.failure("meeting"),
        })
      );
      // The tray's meeting item follows the same policy.
      this.getTrayManager?.()?.updateTrayMenu?.();
    };

    ipcMain.handle("sync-notification-preferences", async (_event, prefs) => {
      try {
        if (!prefs || typeof prefs !== "object") {
          return { success: false, error: "Invalid preferences" };
        }
        for (const [key, value] of Object.entries(prefs)) {
          if (NOTIFICATION_PREF_KEYS.has(key)) {
            this.windowManager.notificationPrefs[key] = !!value;
          }
        }
        if (typeof prefs.meetingProcessDetection === "boolean") {
          this.meetingProcessDetection = prefs.meetingProcessDetection;
        }
        this._syncMeetingDetectorPolicy();
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("meeting-set-speaker-diarization-enabled", async (_event, payload) => {
      try {
        this.speakerDiarizationEnabled = payload?.enabled !== false;
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("meeting-set-session-speaker-config", async (_event, payload) => {
      try {
        const enabled = payload?.enabled !== false;
        const expectedCount = Math.max(
          1,
          Math.min(
            MAX_SPEAKER_COUNT,
            Number(payload?.expectedCount) || DEFAULT_EXPECTED_SPEAKER_COUNT
          )
        );
        // Only a stepper-set count is explicit; the diarization toggle reuses this
        // channel and must not freeze the count against roster-driven refreshes.
        this.activeMeetingSpeakerConfig = {
          enabled,
          expectedCount,
          explicit: payload?.countIsExplicit === true,
        };
        // This is the whole meeting's cluster cap. Capture channels do not
        // identify people; both channels share the same session tracker.
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-meeting-notification-destination", (event) =>
      this.getMeetingNotificationDestination(
        this.windowManager.captureMeetingNotificationOwner(event.sender)
      )
    );
    ipcMain.handle("select-meeting-notification-folder", (event, ref) =>
      this.selectMeetingNotificationFolder(
        this.windowManager.captureMeetingNotificationOwner(event.sender),
        ref
      )
    );
    ipcMain.handle("create-meeting-notification-folder", (event, request) =>
      this.createMeetingNotificationFolder(
        this.windowManager.captureMeetingNotificationOwner(event.sender),
        request
      )
    );

    ipcMain.handle("set-meeting-notification-surface", (event, state) => {
      const owner = this.windowManager.captureMeetingNotificationOwner(event.sender);
      return this.windowManager.setMeetingNotificationSurface(owner, state);
    });

    ipcMain.handle("meeting-notification-respond", (event, detectionId, action, options) => {
      const owner = this.windowManager.captureMeetingNotificationOwner(event.sender);
      if (!owner || owner.prompt.detectionId !== detectionId)
        return { success: false, code: "STALE_NOTIFICATION" };
      const respond = () =>
        this.meetingDetectionEngine.handleNotificationResponse(detectionId, action, options, owner);
      if (action === "dismiss" || action === "open") return respond();
      // Join opens the meeting even when the org refuses to let it be recorded;
      // only the recording is subject to the policy.
      if (action === "join") this.meetingDetectionEngine.openNotificationJoinUrl(owner);
      return this._audioFeaturePolicy.run(event, "meeting", respond, {
        onRefused: (failure) => auditMeetingRefusal(failure, "prompt"),
      });
    });
    ipcMain.handle("confirm-meeting-note-navigation", (event, navigationId, status) =>
      this.windowManager.confirmMeetingNoteNavigation(event.sender, navigationId, status)
    );
    ipcMain.handle("meeting-note-opened-without-recording", (event, id) => {
      if (
        event.sender !== this.windowManager.controlPanelWindow?.webContents ||
        typeof id !== "string"
      )
        return;
      this.meetingDetectionEngine?.markMeetingNoteOnly(id);
    });
    ipcMain.handle("meeting-note-closed", (event, id) => {
      if (
        event.sender !== this.windowManager.controlPanelWindow?.webContents ||
        typeof id !== "string"
      )
        return;
      this.meetingDetectionEngine?.closeMeetingNote(id);
    });

    ipcMain.handle("join-calendar-meeting", async (_event, eventId, notesOnly) => {
      try {
        // Sent from the open panel, which may have just opened the meeting
        // link: leave the meeting in front rather than pulling the panel back.
        const refusal = await this.meetingDetectionEngine.joinCalendarMeeting(
          eventId,
          "calendar-join",
          {
            activate: false,
            startSource: "calendar-join",
            ...(notesOnly === true && { notesOnly: true }),
          }
        );
        return refusal ?? { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    // The pill's menu is the only renderer that starts a meeting by hand.
    handleAudioFeature(
      "start-manual-meeting",
      "meeting",
      () => this.windowManager.startManualMeeting({ startSource: "pill" }),
      (failure) => auditMeetingRefusal(failure, "pill")
    );

    ipcMain.handle("get-meeting-notification-data", async (event) => {
      if (this.windowManager?.notificationWindow?.webContents !== event.sender) return null;
      return this.windowManager?._pendingNotificationData ?? null;
    });

    ipcMain.handle("get-pending-meeting-note-navigation", async (event) => {
      return this.windowManager?.consumePendingMeetingNoteNavigation(event.sender) ?? null;
    });

    ipcMain.handle("get-pending-note-navigation", async () => {
      return this.windowManager?.consumePendingNoteNavigation() ?? null;
    });

    ipcMain.handle("get-pending-settings-section", async () => {
      return this.windowManager?.consumePendingSettingsSection() ?? null;
    });

    ipcMain.handle("meeting-notification-ready", async (event) => {
      this.windowManager?.showNotificationWindow(event.sender);
    });

    // Note files (markdown mirror) handlers
    let awaitingNoteFilesStartup = true;
    let pendingNoteFilesPath;
    const finishNoteFilesSetup = () => {
      this._noteFilesSync?.deleteMergedNotes(this.databaseManager.mergedNotes);
      this._flushAccountRepairMirrors();
    };
    ipcMain.handle("note-files-set-enabled", async (event, enabled, customPath, options) => {
      const startup = options?.startup === true;
      const fromDictation = startup && isFromWindow(event, this.windowManager?.mainWindow);
      if (
        startup &&
        !fromDictation &&
        !isFromWindow(event, this.windowManager?.controlPanelWindow)
      ) {
        return { success: true };
      }
      try {
        if (startup && (!fromDictation || !awaitingNoteFilesStartup)) {
          if (await this._noteFilesSync?.retryInitialization()) finishNoteFilesSetup();
          return { success: true };
        }
        // Later window requests can retry the current destination using main's settings.
        awaitingNoteFilesStartup = false;
        if (!enabled) {
          if (!startup) this.noteFiles.disable();
          return { success: true };
        }
        const requestedPath = startup ? (pendingNoteFilesPath ?? customPath) : customPath;
        const basePath = requestedPath || path.join(getAppDataDirectory(), "notes");
        await this.noteFiles.enable(basePath, {
          skipRebuild: startup ? pendingNoteFilesPath === undefined : Boolean(options?.skipRebuild),
        });
        finishNoteFilesSetup();
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Failed to set note-files enabled",
          { error: error.message },
          "note-files"
        );
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("note-files-set-path", async (_event, newPath) => {
      try {
        // A folder selection can arrive while the dictation renderer is still starting.
        if (awaitingNoteFilesStartup) {
          pendingNoteFilesPath = newPath;
          return { success: true };
        }
        if (!this.noteFiles.enabled) return { success: false, error: "Note files not enabled" };
        await this.noteFiles.setPath(newPath);
        finishNoteFilesSetup();
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to set note-files path", { error: error.message }, "note-files");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("note-files-rebuild", async () => {
      try {
        if (!this.noteFiles.enabled) return { success: false, error: "Note files not enabled" };
        await this.noteFiles.rebuild();
        finishNoteFilesSetup();
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to rebuild note files", { error: error.message }, "note-files");
        return { success: false, error: error.message };
      }
    });

    // Workspace names live on the server; the mirror's directories need them offline too.
    ipcMain.handle("note-files-set-workspace-names", async (_event, workspaces) => {
      try {
        const rows = (Array.isArray(workspaces) ? workspaces : []).filter(
          (workspace) =>
            typeof workspace?.id === "string" &&
            workspace.id &&
            typeof workspace.name === "string" &&
            workspace.name.trim()
        );
        if (this.databaseManager.setWorkspaceNames(rows) > 0) this.noteFiles.containersChanged();
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to save workspace names", { error: error.message }, "note-files");
        return { success: false };
      }
    });

    ipcMain.handle("note-files-get-default-path", async () => {
      return path.join(getAppDataDirectory(), "notes");
    });

    ipcMain.handle("show-note-file", async (_event, noteId) => {
      try {
        const filePath = this.noteFiles.notePath(noteId);
        if (!filePath) return { success: false };
        shell.showItemInFolder(filePath);
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Failed to show note file",
          { noteId, error: error.message },
          "note-files"
        );
        return { success: false };
      }
    });

    ipcMain.handle("show-folder-in-explorer", async (_event, folderId) => {
      try {
        const dirPath = this.noteFiles.folderPath(folderId);
        if (!dirPath) return { success: false };
        await shell.openPath(dirPath);
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Failed to show folder",
          { folderId, error: error.message },
          "note-files"
        );
        return { success: false };
      }
    });

    ipcMain.handle("note-files-pick-folder", async () => {
      try {
        const { dialog } = require("electron");
        const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
        if (result.canceled || !result.filePaths.length) {
          return { canceled: true };
        }
        return { canceled: false, path: result.filePaths[0] };
      } catch (error) {
        debugLogger.error("Failed to pick folder", { error: error.message }, "note-files");
        return { canceled: true };
      }
    });

    ipcMain.handle("granola-import-pick-and-preview", async (event) => {
      try {
        const { dialog } = require("electron");
        // Parent the dialog so it opens as a sheet on the settings window —
        // a parentless panel can land invisible on another display/Space.
        const parentWindow = BrowserWindow.fromWebContents(event.sender);
        // Granola chunks large exports into numbered files (…-000.csv, -001, …),
        // so let the user grab the whole set in one pick.
        const dialogOptions = {
          properties: ["openFile", "multiSelections"],
          filters: [{ name: "CSV", extensions: ["csv"] }],
        };
        const result = parentWindow
          ? await dialog.showOpenDialog(parentWindow, dialogOptions)
          : await dialog.showOpenDialog(dialogOptions);
        if (result.canceled || !result.filePaths.length) {
          return { canceled: true };
        }
        const filePaths = [...result.filePaths].sort();
        const MAX_IMPORT_BYTES = 200 * 1024 * 1024;
        const { createGranolaNoteKeyAllocator, parseGranolaCsv } =
          await import("./granolaImport.js");
        const allocateNoteKey = createGranolaNoteKeyAllocator();
        const notes = [];
        const seenIds = new Set();
        let rowIssueCount = 0;
        for (const filePath of filePaths) {
          if (fs.statSync(filePath).size > MAX_IMPORT_BYTES) {
            return { canceled: false, success: false, error: "FILE_TOO_LARGE" };
          }
          const parsed = parseGranolaCsv(fs.readFileSync(filePath, "utf8"), {
            allocateNoteKey,
          });
          if (!parsed.ok) {
            return { canceled: false, success: false, error: parsed.error.code };
          }
          // File-level warnings (e.g. ignored columns) are expected on every
          // real export; only row-scoped problems belong in the issue count.
          rowIssueCount += parsed.warnings.filter((warning) => warning.row != null).length;
          for (const note of parsed.notes) {
            if (!seenIds.has(note.clientNoteId)) {
              seenIds.add(note.clientNoteId);
              notes.push(note);
            }
          }
        }
        const existing = new Set(this.databaseManager.getImportedClientNoteIds(notes));
        const freshNotes = notes.filter((n) => !existing.has(n.clientNoteId));
        // The run handler only ever imports what this preview parsed — the
        // renderer never sends a file path across the bridge.
        this._granolaImportPending = { notes };
        return {
          canceled: false,
          success: true,
          fileName: filePaths.map((p) => path.basename(p)).join(", "),
          total: notes.length,
          newCount: freshNotes.length,
          duplicateCount: notes.length - freshNotes.length,
          sampleTitles: freshNotes.slice(0, 5).map((n) => n.title),
          rowIssueCount,
        };
      } catch (error) {
        debugLogger.error(
          "Granola import preview failed",
          { error: error.message },
          "granola-import"
        );
        return { canceled: false, success: false, error: "READ_FAILED" };
      }
    });

    ipcMain.handle("granola-import-run", async () => {
      const pending = this._granolaImportPending;
      this._granolaImportPending = null;
      if (!pending) return { success: false, error: "NO_PENDING_IMPORT" };
      try {
        const result = this.databaseManager.importNotes(pending.notes);
        if (result.imported > 0) {
          // One-shot side effects: a single index wake-up (the SQLite triggers
          // already journaled every imported note) and a single mirror rebuild —
          // never per-note work (sync storm / O(notes × files) mirror scans).
          setImmediate(() => {
            try {
              this.notifyVectorChanges();
              if (this.noteFiles.enabled) {
                this.noteFiles.rebuild().catch((error) => {
                  debugLogger.error(
                    "Note file rebuild failed after Granola import",
                    { error: error.message },
                    "granola-import"
                  );
                });
              }
            } catch (sideEffectError) {
              debugLogger.error(
                "Granola import side effects failed",
                { error: sideEffectError.message },
                "granola-import"
              );
            }
          });
        }
        return {
          success: true,
          imported: result.imported,
          skipped: result.skipped,
          errors: result.errors,
        };
      } catch (error) {
        debugLogger.error("Granola import failed", { error: error.message }, "granola-import");
        return { success: false, error: "IMPORT_FAILED" };
      }
    });

    ipcMain.handle("dragon-import-pick-file", async (event) => {
      try {
        const { dialog } = require("electron");
        // Parent the dialog so it opens as a sheet on the panel window —
        // a parentless panel can land invisible on another display/Space.
        const parentWindow = BrowserWindow.fromWebContents(event.sender);
        const dialogOptions = {
          properties: ["openFile"],
          filters: [{ name: "Dragon word list", extensions: ["txt", "xml"] }],
        };
        const result = parentWindow
          ? await dialog.showOpenDialog(parentWindow, dialogOptions)
          : await dialog.showOpenDialog(dialogOptions);
        if (result.canceled || !result.filePaths.length) {
          return { canceled: true };
        }
        const [filePath] = result.filePaths;
        // A twenty-year Dragon vocabulary is well under 1 MB; anything near
        // this bound is not a word list.
        const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
        if (fs.statSync(filePath).size > MAX_IMPORT_BYTES) {
          return { canceled: false, success: false, error: "FILE_TOO_LARGE" };
        }
        // The renderer parses the bytes and applies the words, so a large or
        // malformed file never holds up hotkeys and dictation here.
        return {
          canceled: false,
          success: true,
          fileName: path.basename(filePath),
          bytes: fs.readFileSync(filePath),
        };
      } catch (error) {
        debugLogger.error("Dragon import failed", { error: error.message }, "dragon-import");
        return { canceled: false, success: false, error: "READ_FAILED" };
      }
    });

    ipcMain.handle("get-speaker-mappings", async (_event, noteId) => {
      return this.databaseManager.getSpeakerMappings(noteId);
    });

    ipcMain.handle(
      "set-speaker-mapping",
      async (_event, noteId, speakerId, displayName, email, profileId) => {
        return this._setSpeakerMapping(noteId, speakerId, displayName, email, profileId);
      }
    );

    ipcMain.handle("remove-speaker-mapping", async (_event, noteId, speakerId) => {
      this.databaseManager.removeSpeakerMapping(noteId, speakerId);
      return { success: true };
    });

    ipcMain.handle("get-speaker-profiles", async () => {
      return this.databaseManager.getSpeakerProfiles();
    });

    ipcMain.handle("attach-speaker-email", async (_event, profileId, email) => {
      try {
        const profile = this.databaseManager.attachEmailToProfile(profileId, email);
        this._retroactiveMapping(profile);
        return {
          success: true,
          profile: {
            id: profile.id,
            display_name: profile.display_name,
            email: profile.email,
            sample_count: profile.sample_count,
          },
        };
      } catch (error) {
        debugLogger.error(
          "Failed to attach email to speaker profile",
          { error: error.message },
          "speaker"
        );
        return { success: false, error: error.message };
      }
    });
  }

  _setSpeakerMapping(noteId, speakerId, displayName, email, profileId) {
    if (!this.databaseManager.getNote(noteId)) return { success: false, error: "Note not found" };
    const stored = this.databaseManager
      .getNoteSpeakerEmbeddings(noteId)
      .find((entry) => entry.speaker_id === speakerId);
    // A note's explicit naming can use only that note's persisted result, never
    // a global transient voice from a different note or recording generation.
    let resolvedProfileId = profileId ?? null;
    if (stored?.representation) {
      const profile = this.databaseManager.upsertSpeakerProfile(
        displayName,
        email || null,
        stored.representation,
        resolvedProfileId
      );
      resolvedProfileId = profile.id;
      this._retroactiveMapping(profile);
    } else {
      const profile = this.databaseManager.linkSpeakerProfile(
        displayName,
        email || null,
        resolvedProfileId
      );
      if (profile) resolvedProfileId = profile.id;
    }
    this.databaseManager.setSpeakerMapping(noteId, speakerId, resolvedProfileId, displayName);
    return { success: true, profileId: resolvedProfileId };
  }

  _retroactiveMapping(profile) {
    const account = this.databaseManager.activeAccountId,
      generation = tokenStore.getGeneration();
    setImmediate(async () => {
      try {
        if (
          account !== this.databaseManager.activeAccountId ||
          generation !== tokenStore.getGeneration()
        )
          return;
        const speakerEmbeddings = require("./speakerEmbeddings");
        const noteIds = this.databaseManager.getNotesWithUnmappedSpeakers();

        const profileRepresentations = profile.representations || [];
        if (!profileRepresentations.length) return;

        for (const noteId of noteIds) {
          const embeddings = this.databaseManager.getNoteSpeakerEmbeddings(noteId);
          const existing = this.databaseManager.getSpeakerMappings(noteId);
          const mappedSpeakers = new Set(existing.map((m) => m.speaker_id));
          for (const emb of embeddings) {
            if (mappedSpeakers.has(emb.speaker_id)) continue;

            const similarities = profileRepresentations
              .map((value) => speakerEmbeddings.cosineSimilarity(value, emb.representation))
              .filter((value) => value !== null);
            const similarity = similarities.length ? Math.max(...similarities) : null;

            if (similarity > 0.6) {
              this.databaseManager.setSpeakerMapping(
                noteId,
                emb.speaker_id,
                profile.id,
                profile.display_name
              );

              const note = this.databaseManager.getNote(noteId);
              if (note?.transcript) {
                try {
                  const segments = JSON.parse(note.transcript);
                  let changed = false;
                  for (const seg of segments) {
                    if (seg.speaker === emb.speaker_id && !seg.speakerName) {
                      if (canAutoRelabelSpeaker(seg)) {
                        applyConfirmedSpeaker(seg, {
                          speakerName: profile.display_name,
                          speakerIsPlaceholder: false,
                        });
                      } else {
                        seg.speakerName = profile.display_name;
                        seg.speakerIsPlaceholder = false;
                      }
                      changed = true;
                    }
                  }
                  if (changed) {
                    this.databaseManager.updateNote(noteId, {
                      transcript: JSON.stringify(segments),
                    });
                  }
                } catch (_) {}
              }
            }
          }
        }
      } catch (err) {
        debugLogger.warn("Retroactive speaker mapping failed", { error: err.message });
      }
    });
  }


  _tryAutoLabelOneOnOne(noteId) {
    const account = this.databaseManager.activeAccountId,
      generation = tokenStore.getGeneration();
    setImmediate(async () => {
      try {
        if (
          account !== this.databaseManager.activeAccountId ||
          generation !== tokenStore.getGeneration()
        )
          return;
        const note = this.databaseManager.getNote(noteId);
        const other = this._resolveOneOnOneOtherParticipant(note?.participants);
        if (!other) return;
        const { displayName, email } = other;

        const embeddings = this.databaseManager.getNoteSpeakerEmbeddings(noteId);
        if (!embeddings.length) return;

        const existingMappings = this.databaseManager.getSpeakerMappings(noteId);
        const mappedSpeakers = new Set(existingMappings.map((m) => m.speaker_id));

        const transcript = note.transcript ? JSON.parse(note.transcript) : [];
        const systemSpeakers = new Set(
          transcript.filter((s) => s.source !== "mic" && s.speaker).map((s) => s.speaker)
        );

        const unmapped = embeddings.filter(
          (e) => !mappedSpeakers.has(e.speaker_id) && systemSpeakers.has(e.speaker_id)
        );
        if (!unmapped.length) return;

        let profile = null;
        for (const emb of unmapped) {
          profile = this.databaseManager.upsertSpeakerProfile(
            displayName,
            email,
            emb.representation,
            profile?.id ?? null
          );
          this.databaseManager.setSpeakerMapping(noteId, emb.speaker_id, profile.id, displayName);
        }

        const unmappedSystemSpeakers = new Set(unmapped.map((e) => e.speaker_id));
        let changed = false;
        for (const seg of transcript) {
          if (!unmappedSystemSpeakers.has(seg.speaker)) continue;
          if (seg.speakerName && !seg.speakerIsPlaceholder) continue;
          if (canAutoRelabelSpeaker(seg)) {
            applyConfirmedSpeaker(seg, { speakerName: displayName, speakerIsPlaceholder: false });
          } else {
            seg.speakerName = displayName;
            seg.speakerIsPlaceholder = false;
          }
          changed = true;
        }

        if (changed) {
          this.databaseManager.updateNote(noteId, { transcript: JSON.stringify(transcript) });
          const updated = this.databaseManager.getNote(noteId);
          if (updated) broadcastToWindows("note-updated", updated);
        }

        if (profile) this._retroactiveMapping(profile);

        debugLogger.info(
          "Auto-labeled 1-on-1 meeting speakers",
          { noteId, displayName, speakerCount: unmapped.length },
          "speaker"
        );
      } catch (err) {
        debugLogger.warn("Auto-label 1-on-1 failed", { noteId, error: err.message }, "speaker");
      }
    });
  }

  deleteTranscriptionInternal(id) {
    const result = this.databaseManager.deleteTranscription(id);
    if (result?.success) {
      // After the scoped delete, so another account's recording is never touched.
      this.audioStorageManager.deleteAudio(id);
      setImmediate(() => {
        broadcastToWindows("transcription-deleted", { id });
      });
    }
    return result;
  }

  deleteNoteInternal(id) {
    const snapshots = this._captureMirrorDeletionNotes({ id });
    const result = this.databaseManager.deleteNote(id);
    if (result?.success) {
      setImmediate(() => broadcastToWindows("note-deleted", { id }));
      this.notifyVectorChanges();
      this._asyncMirrorDelete(id, snapshots);
    }
    return result;
  }
}

module.exports = IPCHandlers;
