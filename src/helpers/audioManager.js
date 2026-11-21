import { runNimiRequest } from "../services/nimiClient";
import { NimiPreview } from "./nimiPreview";
import { transcribeNimiRecording } from "../services/nimiRecording";
import { NIMI_USER_CANCEL } from "../services/nimiRequest";
import ReasoningService from "../services/ReasoningService";
import logger from "../utils/logger";

import { getBaseLanguageCode, getLanguageLabel } from "../utils/languageSupport";

import {
  applyChineseScript,
  mergeWhisperPrompt,
  resolveChineseScriptTarget,
  resolveCleanupLanguage,
} from "../utils/chineseScript";
import {
  createLocalSpeechGateState,
  getLocalSpeechGateDecision,
  recordLocalSpeechWindow,
} from "./localSpeechGate";
import { reacquireIfDead } from "./micTrackHealth";
import { isMicWarm, WARMUP_ACQUIRE_TIMEOUT_MS } from "./micWarmState";
import {
  PreparedMicCapture,
  disposePreparedCapture,
  discardPreRoll,
  PRE_ROLL_MAX_AGE_MS,
} from "./preparedMicCapture";
import { MicStreamHold } from "./micStreamHold";
import { PcmTap } from "./pcmTap";
import { PCM_WORKLET_SOURCE } from "./pcmWorklet";
import { ActiveMicRecoveryController } from "./activeMicRecovery";
import { followsSystemDefaultMic } from "./micSelectionRecovery";
import {
  isCacheableMicrophoneResolution,
  resolvePreferredMicrophone,
  TRANSCRIPTION_AUDIO_CONSTRAINTS,
} from "./microphoneSelection";
import { isStaleDeviceError } from "./staleMicDevice";
import { shouldSaveDiscardedRecording } from "./discardedRecording";
import { countSpokenWords, localDateKey, resolveAnalyticsMode } from "./analytics";
import { getSettings, useSettingsStore } from "../stores/settingsStore";

import {
  effectiveAudioRetentionDays,
  effectiveLocalHistoryEnabled,
  isAgentAllowed,
  isCloudBackupAllowed,
  isNimiBusinessAIAllowed,
} from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";

import { transcriptionFailureOutcome } from "./transcriptionFailureOutcome";
import { assertValidCleanupOutput } from "../utils/cleanupOutput";

import { shouldRunTranslateStep } from "./translationChain";
import { detectAgentName, stripAgentAddress } from "../config/agentDetection";
import { resolveWakeWordLanguage } from "./dictationRouting";

import { appendScreenContextSuffix, resolvePrompt } from "../config/prompts";
import { resolveDictationToneStyle } from "../config/toneStyle";
import { selectionEditToneSentence } from "../config/prompts/toneStyle";
import { syncService } from "../services/SyncService.js";
import { evaluateFinishedRecording, withSalvageWarning } from "./recordingValidation";
import { isEmptyRecording } from "./recordingGuard";
import { startRecordingSpool, takeInterruptedRecordings } from "./recordingSpool";
import {
  matchesDictionaryPrompt,
  stripTrailingDictionaryEcho,
} from "../utils/dictionaryEchoFilter.js";
import {
  joinDictionaryPromptTiers,
  PROMPT_HEAD_TERMS,
  selectDictionaryPromptTiers,
  WHISPER_DECODER_PROMPT_CHARS,
} from "../utils/dictionaryPromptCap.js";
import {
  getDictionaryHintTiers,
  getEffectiveDictionaryWords,
  getLlmDictionaryWords,
  MAX_SHARED_KEYTERMS,
} from "../utils/snippets";
import { normalizeAgentSelectionContext } from "../utils/agentSelectionContext";
import { getAgentName } from "../utils/agentName";

import {
  buildSelectionEditSystemPrompt,
  buildSelectionEditUserPrompt,
  createSelectionCompletionMarker,
  extractSelectionEditReplacement,
  getSelectionCaptureDisposition,
  isSelectionQuestionResponse,
} from "./selectionEditing";

const RECORDING_TIMESLICE_MS = 250; // flush chunks periodically so short recordings still carry audio frames. See #871.
const neverCancelled = () => false;

// A selection edit that fails leaves its transcript behind; it rides out on the
// error so the failed history entry keeps it. Non-enumerable, so a logged error
// never writes the text out.
const attachTranscript = (error, transcript, clientTranscriptionId) => {
  if (!error?.selectionEditFatal || error.transcript !== undefined) return;
  const text = typeof transcript === "string" ? transcript.trim() : "";
  if (!text) return;
  Object.defineProperty(error, "transcript", { value: text, configurable: true });
  if (clientTranscriptionId) {
    Object.defineProperty(error, "transcriptClientId", {
      value: clientTranscriptionId,
      configurable: true,
    });
  }
};

const SELECTION_EDIT_FAILURE_COPY = {
  SELECTION_EDIT_INVALID_RESPONSE: "invalidResponse",
  OUTPUT_COMPLETION_UNVERIFIED: "invalidResponse",
  SELECTION_EDIT_EMPTY_RESPONSE: "emptyResponse",
  "services.reasoning.emptyOutput": "emptyResponse",
  "services.reasoning.truncatedOutput": "truncatedResponse",
  "hooks.audioRecording.errorDescriptions.cleanupEmptyReply": "emptyResponse",
  "hooks.audioRecording.errorDescriptions.cleanupTruncated": "truncatedResponse",
};

const cleanupFailureFromError = (error) => ({
  message: error?.message || String(error),
  ...(error?.messageKey ? { messageKey: error.messageKey } : {}),
  ...(error?.messageParams ? { messageParams: error.messageParams } : {}),
  ...(error?.surface ? { surface: error.surface } : {}),
  ...(error?.settingsTarget ? { settingsTarget: error.settingsTarget } : {}),
  ...(error?.action ? { action: error.action } : {}),
  ...(error?.actionKey ? { actionKey: error.actionKey } : {}),
  ...(error?.copyCommand ? { copyCommand: error.copyCommand } : {}),
  ...(error?.technicalDetails ? { technicalDetails: error.technicalDetails } : {}),
});

const micDeviceKey = (settings) =>
  `${settings.microphoneSelectionMode}|${settings.selectedMicDeviceId}`;

function getEffectiveRetentionPreferences() {
  const settings = getSettings();
  const policyState = usePolicyStore.getState();
  return {
    dataRetentionEnabled: effectiveLocalHistoryEnabled(policyState, settings.dataRetentionEnabled),
    audioRetentionDays: effectiveAudioRetentionDays(policyState, settings.audioRetentionDays),
  };
}

export function analyticsSyncEnabled(settings = getSettings()) {
  return (
    settings.isSignedIn &&
    settings.insightsSyncEnabled &&
    isCloudBackupAllowed(usePolicyStore.getState()) &&
    getEffectiveRetentionPreferences().dataRetentionEnabled
  );
}

// The agent route appends image grounding only when it carries the real image.
function dictationAgentPrompt(settings, agentName) {
  return resolvePrompt("dictationAgent", {
    agentName,
    language: settings.preferredLanguage,
    customDictionary: getLlmDictionaryWords(settings, { includeTriggers: true }),
    uiLanguage: settings.uiLanguage,
  });
}

class AudioManager {
  constructor() {
    this.mediaRecorder = null;
    this.audioChunks = [];
    this.isRecording = false;
    this.isProcessing = false;
    this.onStateChange = null;
    this.onError = null;
    this.onTranscriptionComplete = null;
    this.onPartialTranscript = null;
    this.micCaptureStatus = "inactive";
    this.cachedApiKey = null;
    this.cachedApiKeyProvider = null;
    this._micWarmedAt = 0;
    this._startInProgress = false;
    this._micOpenReported = false;
    this.preparedMicCapture = new PreparedMicCapture({
      dispose: (prepared) => this._disposePrepared(prepared),
      onActiveChange: () => {
        this._syncMicOpenGate();
        this.onStateChange?.(this.getState());
      },
    });
    const micSettings = getSettings();
    this._micHoldSeconds = Number(micSettings.micWarmHoldSeconds) || 0;
    this._micDeviceKey = micDeviceKey(micSettings);
    this.micStreamHold = new MicStreamHold({
      holdSeconds: this._micHoldSeconds,
      onHoldChange: () => this._syncMicOpenGate(),
      isBusy: () =>
        this.isRecording ||
        this.isStreaming ||
        this.mediaRecorder?.state === "recording" ||
        this.preparedMicCapture.active,
    });

    // Every window owns an AudioManager (dictation and the agent overlay), so
    // the hold has to follow the setting here rather than in one window's hook.
    this._unsubscribeSettings = useSettingsStore.subscribe((state) => {
      const holdSeconds = Number(state.micWarmHoldSeconds) || 0;
      if (holdSeconds !== this._micHoldSeconds) {
        this._micHoldSeconds = holdSeconds;
        this.micStreamHold.setHoldSeconds(holdSeconds);
      }
      const deviceKey = micDeviceKey(state);
      if (deviceKey !== this._micDeviceKey) {
        this._micDeviceKey = deviceKey;
        this.cachedMicDeviceId = null;
        this.rejectedMicDeviceId = null;
        this._micWarmedAt = 0;
        this.cancelPreparedMicCapture();
        this.micStreamHold.drop();
      }
    });

    this._onApiKeyChanged = () => {
      this.cachedApiKey = null;
      this.cachedApiKeyProvider = null;
    };
    window.addEventListener("api-key-changed", this._onApiKeyChanged);

    // Invalidate the pinned mic device when the OS adds/removes/suspends inputs.
    // Otherwise wake-after-idle keeps requesting a stale deviceId that yields silence.
    this._onDeviceChange = () => {
      this.cachedMicDeviceId = null;
      this._micWarmedAt = 0;
      this.rejectedMicDeviceId = null;
      this.cancelPreparedMicCapture();
      this.micStreamHold.drop();
      // The main process keeps the OS default mic until told it changed, so
      // re-resolve now rather than on the next hotkey press (~2s on Windows).
      window.electronAPI?.getSystemDefaultMicrophone?.({ refresh: true })?.catch(() => {});
    };
    navigator.mediaDevices?.addEventListener?.("devicechange", this._onDeviceChange);
    this.recordingStartTime = null;
    this.reasoningAvailabilityCache = { value: false, expiresAt: 0 };
    this.cachedReasoningPreference = null;
    this.isStreaming = false;
    this.streamingAudioContext = null;
    this.streamingSource = null;
    this.streamingAnalyser = null;
    this.streamingProcessor = null;
    this.streamingStream = null;
    this.streamingCleanupFns = [];
    this.streamingFinalText = "";
    this.streamingPartialText = "";
    this.streamingTextBump = null;
    this.streamingTextDebounce = null;
    this.cachedMicDeviceId = null;
    this.rejectedMicDeviceId = null;
    this.persistentAudioContext = null;
    this.workletModuleLoaded = false;
    this.workletBlobUrl = null;
    this.streamingStartInProgress = false;
    this._streamingStartSettlementWaiters = [];
    this.stopRequestedDuringStreamingStart = false;
    this._streamingStopPromise = null;
    this._streamingStopMode = null;
    this._streamingSessionGeneration = 0;
    this._streamingCancellationGeneration = 0;
    this._activeTranscriptionAbortController = null;
    this._nimiPreview = null;
    this._activeStreamingSessionId = null;
    this.streamingFallbackRecorder = null;
    this.streamingFallbackChunks = [];
    this._recordingSpool = null;
    this.voiceAgentRequested = false;
    this.translationRequested = false;
    this.translationApplied = false;
    this.pendingSelectionEdit = null;
    this.pendingAssistantConversation = null;
    this.pendingCleanupFailure = null;
    this._shownCleanupSetupKey = null;
    this._processingCancellationGeneration = 0;
    this._activeProcessingPipeline = null;
    this.assistantSelectionContext = null;
    this.screenContextPromise = null;
    this.toneStylePromise = null;
    this.lastToneAppCategory = null;
    this.toneStyleStartDeadline = 0;
    this.selectionCapturePromise = null;
    this.sttConfig = null;
    this.sttConfigFetchedAt = null;
    this.sttConfigGeneration = 0;
    this.streamingFallbackReason = null;
    this._streamingFailoverReason = null;
    this._streamingSpeechGateState = null;
    this.warmupFailureStreak = 0;
    this.lastAudioBlob = null;
    this.lastAudioMetadata = null;
    this._localSpeechGateState = null;
    this._streamingCommitActive = false;
    this._previewFlushResolve = null;
    this._batchSegments = [];
    this._batchPcmTap = null;
    this._rotatingBatchRecorder = null;
    this._rotationResolve = null;
    this._batchStopRequested = false;
    this._cancelRequestedDuringMicRecovery = false;
    this._streamingFallbackSegments = [];
    this._streamingMicSwapPromise = null;
    this.micRecovery = new ActiveMicRecoveryController({
      mediaDevices: navigator.mediaDevices,
      acquire: async (reason) => {
        try {
          const constraints = await this.getAudioConstraints(
            false,
            reason === "devicechange" || reason === "devicechange-ended",
            true
          );
          return await navigator.mediaDevices.getUserMedia(constraints);
        } catch (error) {
          logger.debug(
            "Preferred mic unavailable during recovery, falling back to default",
            { error: error.message },
            "audio"
          );
          const fallback = await this.getAudioConstraints(true, false, true);
          return navigator.mediaDevices.getUserMedia(fallback);
        }
      },
      onRecovered: (replacement, previous) => this.replaceActiveMic(replacement, previous),
      onStatusChange: (status) => this.setMicCaptureStatus(status),
      logger,
      logScope: "audio",
    });
  }

  // A recording's chunks are spooled until its result is saved, so a hung or
  // crashed app can hand the audio back on the next launch (#2073).
  _startRecordingSpool() {
    const { dataRetentionEnabled, audioRetentionDays } = getEffectiveRetentionPreferences();
    if (!dataRetentionEnabled || audioRetentionDays <= 0) return null;
    return startRecordingSpool(this.translationRequested ? "translation" : null);
  }

  _takeRecordingSpool() {
    const spool = this._recordingSpool;
    this._recordingSpool = null;
    return spool;
  }

  getCustomDictionaryArray(settings = getSettings()) {
    return getEffectiveDictionaryWords(settings);
  }

  getCustomDictionaryPromptTiers(maxChars, sharedLimits) {
    const settings = getSettings();
    const tiers = getDictionaryHintTiers(settings);
    if (maxChars !== undefined) return selectDictionaryPromptTiers(tiers, maxChars, sharedLimits);
    const scriptBias = this.getWhisperPrompt(settings, null);
    return selectDictionaryPromptTiers(tiers, Infinity, {
      sharedChars: WHISPER_DECODER_PROMPT_CHARS - (scriptBias ? scriptBias.length + 1 : 0),
      sharedWords: MAX_SHARED_KEYTERMS,
      totalTerms: PROMPT_HEAD_TERMS,
    });
  }

  getCustomDictionaryPrompt(maxChars, sharedLimits) {
    return (
      joinDictionaryPromptTiers(this.getCustomDictionaryPromptTiers(maxChars, sharedLimits)) || null
    );
  }

  getPersonalDictionaryPrompt(settings = getSettings()) {
    return getDictionaryHintTiers(settings)[0].join(", ") || null;
  }

  getEffectiveOutputLanguage(settings) {
    if (this.translationRequested && this.translationApplied) {
      return settings.translationTargetLanguage || "auto";
    }
    return this.getEffectiveSttLanguage(settings);
  }

  getWhisperPrompt(settings = getSettings(), dictionaryPrompt = this.getCustomDictionaryPrompt()) {
    return mergeWhisperPrompt(
      dictionaryPrompt,
      resolveChineseScriptTarget(
        this.getEffectiveSttLanguage(settings),
        settings.chineseScriptPreference
      )
    );
  }

  getCleanupLanguage(settings) {
    return resolveCleanupLanguage(this.getEffectiveSttLanguage(settings));
  }

  finalizeChineseScript(text, settings = getSettings()) {
    if (this.pendingSelectionEdit) return text;
    return applyChineseScript(
      text,
      resolveChineseScriptTarget(
        this.getEffectiveOutputLanguage(settings),
        settings.chineseScriptPreference,
        text
      )
    );
  }

  isDictionaryEcho(text, dictionaryPrompt, personalPrompt) {
    if (dictionaryPrompt === undefined) {
      dictionaryPrompt = this.getCustomDictionaryPrompt();
      personalPrompt = this.getPersonalDictionaryPrompt();
    }
    const settings = getSettings();
    const prompts = [dictionaryPrompt];
    if (personalPrompt && personalPrompt !== dictionaryPrompt) prompts.push(personalPrompt);
    return prompts.some(
      (prompt) =>
        matchesDictionaryPrompt(text, prompt) ||
        matchesDictionaryPrompt(text, this.getWhisperPrompt(settings, prompt))
    );
  }

  stripTrailingDictionaryEcho(text, sentPrompt) {
    const stripped = stripTrailingDictionaryEcho(text, sentPrompt, this.getCustomDictionaryArray());
    if (stripped !== text) {
      logger.debug(
        "Stripped trailing dictionary echo",
        { originalLength: text.length, strippedLength: stripped.length },
        "transcription"
      );
    }
    return stripped;
  }

  setCallbacks({
    onStateChange,
    onError,
    // Optional: the agent overlay has no dictation toast surface.
    onNoAudio = undefined,
    onTranscriptionComplete,
    onPartialTranscript,
    onPreviewUnavailable,
    onStreamingCommit,
    onTranslationFallback,
  }) {
    this.onStateChange = onStateChange;
    this.onError = onError;
    this.onNoAudio = onNoAudio;
    this.onTranscriptionComplete = onTranscriptionComplete;
    this.onPartialTranscript = onPartialTranscript;
    this.onPreviewUnavailable = onPreviewUnavailable;
    this.onStreamingCommit = onStreamingCommit;
    this.onTranslationFallback = onTranslationFallback;
  }

  notifyTranslationFallback(reason) {
    this.onTranslationFallback?.({ reason });
  }

  setMicCaptureStatus(status) {
    if (this.micCaptureStatus === status) return;
    this.micCaptureStatus = status;
    this.onStateChange?.({
      isRecording: this.isRecording,
      isProcessing: this.isProcessing,
      isStreaming: this.isStreaming,
      isPreparing: this.preparedMicCapture.active,
      micCaptureStatus: status,
    });
  }

  async beginMicRecovery(stream) {
    if (!this.isRecording) return;
    await this.micRecovery.start(stream, {
      followDefault: followsSystemDefaultMic(getSettings()),
    });
  }

  async replaceActiveMic(replacement, previous) {
    if (!this.isRecording) throw new Error("Recording is no longer active");
    await this.replaceBatchMic(replacement, previous);
  }

  async mergeRecordedSegments(segments) {
    const usable = segments.filter((segment) => segment && !isEmptyRecording(segment.size));
    if (usable.length === 0) return null;
    if (usable.length === 1) return usable[0];
    const payload = await Promise.all(
      usable.map(async (segment) => ({
        buffer: await segment.arrayBuffer(),
        mimeType: segment.type || "audio/webm",
      }))
    );
    const result = await window.electronAPI.mergeAudioSegments(payload);
    if (!result?.success) throw new Error(result?.error || "Failed to merge audio segments");
    return new Blob([result.buffer], { type: result.mimeType });
  }

  getLargestRecordedSegment(segments) {
    return segments
      .filter((segment) => segment && !isEmptyRecording(segment.size))
      .reduce(
        (largest, segment) => (segment.size > (largest?.size || 0) ? segment : largest),
        null
      );
  }

  setVoiceAgentRequested(requested) {
    this.voiceAgentRequested = requested;
    this.pendingSelectionEdit = null;
    this.pendingAssistantConversation = null;
    this.pendingCleanupFailure = null;
    this.assistantSelectionContext = null;
    this.screenContextPromise = null;
    this.toneStylePromise = null;
    this.selectionCapturePromise = null;
  }

  setAssistantSelectionContext(context) {
    this.assistantSelectionContext = normalizeAgentSelectionContext(context);
    if (this.assistantSelectionContext) this.selectionCapturePromise = null;
  }

  consumeAssistantSelectionContext() {
    const context = this.assistantSelectionContext;
    this.assistantSelectionContext = null;
    return context;
  }

  setTranslationRequested(requested) {
    this.translationRequested = requested;
    this.translationApplied = false;
  }

  getEffectiveSttLanguage(settings) {
    if (this.translationRequested) {
      return settings.translationSourceLanguage || "auto";
    }
    return settings.preferredLanguage;
  }

  beginScreenContextCapture() {
    this.screenContextPromise = window.electronAPI?.captureScreenContext?.() ?? null;
  }

  beginSelectionCapture() {
    this.selectionCapturePromise =
      window.electronAPI?.captureSelectedText?.({
        probeEditable: Boolean(getSettings().autoPasteEnabled),
      }) ?? null;
    this.selectionCapturePromise?.catch(() => {});
  }

  consumeSelectionCapture() {
    const pending = this.selectionCapturePromise;
    this.selectionCapturePromise = null;
    return (
      pending ??
      window.electronAPI?.captureSelectedText?.({
        probeEditable: Boolean(getSettings().autoPasteEnabled),
      })
    );
  }

  async consumeScreenContext() {
    const pending = this.screenContextPromise;
    this.screenContextPromise = null;
    if (!pending) return null;
    try {
      const image = await Promise.race([
        pending,
        new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
      if (!image) logger.logReasoning("SCREEN_CONTEXT_UNAVAILABLE", {});
      return image;
    } catch {
      return null;
    }
  }

  beginToneStyleCapture() {
    this.toneStylePromise =
      window.electronAPI?.captureDictationAppCategory?.()?.catch(() => null) ?? null;
    this.toneStyleStartDeadline = performance.now() + 250;
  }

  async consumeToneStyle() {
    const pending = this.toneStylePromise;
    this.toneStylePromise = null;
    const settings = getSettings();
    if (!pending || !settings.toneStyleEnabled) return null;
    const appCategory = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
    const toneStyle = resolveDictationToneStyle(settings.toneStyles, appCategory);
    logger.logReasoning("TONE_STYLE", toneStyle);
    return toneStyle;
  }

  _notifyAgentReasoningFailed() {
    this.onError?.({
      code: "AGENT_REASONING_FAILED",
      title: "Agent Unavailable",
      messageKey: "hooks.audioRecording.errorDescriptions.agentReasoningFailed",
    });
  }

  isRecordingAllowedByPolicy() {
    const policyState = usePolicyStore.getState();
    return (
      isNimiBusinessAIAllowed(policyState) &&
      (!this.voiceAgentRequested || isAgentAllowed(policyState))
    );
  }

  assertAgentAllowedByPolicy() {
    if (isAgentAllowed(usePolicyStore.getState())) return;
    const error = new Error("AI agent use is restricted by your organization.");
    error.code = "POLICY_RESTRICTED";
    error.messageKey = "common.policyAgentRestricted";
    throw error;
  }

  setSttConfig(config) {
    this.sttConfig = config;
    this.sttConfigFetchedAt = Date.now();
  }

  isSttConfigStale() {
    return false;
  }

  invalidateSttConfig() {
    this.sttConfig = null;
    this.sttConfigFetchedAt = null;
    this.sttConfigGeneration += 1;
  }

  shouldUseStreaming() {
    return false;
  }

  warmupStreamingConnection() {}

  markCleanupNoticeShown(failure) {
    if (failure?.setupKey) this._shownCleanupSetupKey = failure.setupKey;
  }

  async getAudioConstraints(
    forceDefaultMic = false,
    refreshSystemDefault = false,
    waitForSystemDefault = false
  ) {
    const settings = getSettings();
    const noProcessing = TRANSCRIPTION_AUDIO_CONSTRAINTS;

    if (
      !forceDefaultMic &&
      !refreshSystemDefault &&
      this.cachedMicDeviceId &&
      this.cachedMicDeviceId !== this.rejectedMicDeviceId
    ) {
      return {
        audio: { deviceId: { exact: this.cachedMicDeviceId }, ...noProcessing },
      };
    }

    try {
      const resolution = await resolvePreferredMicrophone({
        settings,
        forceSystemDefault: forceDefaultMic,
        refreshSystemDefault: forceDefaultMic || refreshSystemDefault,
        waitForSystemDefault,
      });
      const deviceId = resolution.device?.deviceId;

      if (deviceId && deviceId !== this.rejectedMicDeviceId) {
        if (isCacheableMicrophoneResolution(resolution)) {
          this.cachedMicDeviceId = deviceId;
        }
        logger.debug(
          "Resolved microphone input",
          {
            mode: resolution.mode,
            status: resolution.status,
            label: resolution.device.label,
          },
          "audio"
        );
        return { audio: { deviceId: { exact: deviceId }, ...noProcessing } };
      }

      logger.debug(
        "Microphone selection could not be pinned; using browser fallback",
        { mode: resolution.mode, status: resolution.status },
        "audio"
      );
    } catch (error) {
      logger.debug(
        "Failed to resolve microphone selection; using browser fallback",
        { error: error.message },
        "audio"
      );
    }

    return { audio: noProcessing };
  }

  async cacheMicrophoneDeviceId() {
    if (this.cachedMicDeviceId) return;

    try {
      const resolution = await resolvePreferredMicrophone({ settings: getSettings() });
      if (isCacheableMicrophoneResolution(resolution)) {
        this.cachedMicDeviceId = resolution.device.deviceId;
        logger.debug(
          "Microphone device ID pre-cached",
          { mode: resolution.mode, status: resolution.status },
          "audio"
        );
      }
    } catch (error) {
      logger.debug("Failed to pre-cache microphone device ID", { error: error.message }, "audio");
    }
  }

  async prepareMicCapture() {
    if (!this.isRecordingAllowedByPolicy()) return null;
    if (
      this._startInProgress ||
      this.isRecording ||
      this.isProcessing ||
      this.isStreaming ||
      this._streamingStopPromise ||
      this.mediaRecorder?.state === "recording"
    ) {
      return null;
    }
    try {
      const prepared = await this.preparedMicCapture.prepare(async () => {
        const pcmTap = this._startPcmTap();
        try {
          const constraints = await this.getAudioConstraints();
          const stream = await this._acquireCaptureStream(constraints);
          const value = {
            stream,
            constraints,
            recorder: null,
            chunks: [],
            pcmTap: null,
            startedAt: Date.now(),
          };
          this._startPreRollRecorder(value, pcmTap);
          if (!value.pcmTap) pcmTap?.close();
          return value;
        } catch (error) {
          pcmTap?.close();
          throw error;
        }
      });
      if (prepared) {
        logger.debug("Microphone capture prepared", { preRoll: !!prepared.recorder }, "audio");
      }
      return prepared;
    } catch (e) {
      logger.debug("Mic capture preparation failed (non-critical)", { error: e.message }, "audio");
      return null;
    }
  }

  cancelPreparedMicCapture() {
    this.preparedMicCapture.cancel();
  }

  _syncMicOpenGate() {
    const open = this.micStreamHold.active || this.preparedMicCapture.active;
    if (open === this._micOpenReported) return;
    this._micOpenReported = open;
    window.electronAPI?.micWarmHoldChanged?.(open);
  }

  _disposePrepared(prepared) {
    if (!prepared) return;
    disposePreparedCapture(prepared);
    this._markCaptureStreamReleased();
  }

  _startPreRollRecorder(prepared, pcmTap) {
    try {
      const recorder = new MediaRecorder(prepared.stream);
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) prepared.chunks.push(event.data);
      };
      recorder.start(RECORDING_TIMESLICE_MS);
      pcmTap?.attach(prepared.stream);
      prepared.recorder = recorder;
      prepared.pcmTap = pcmTap;
    } catch (e) {
      logger.debug("Pre-roll recorder unavailable", { error: e.message }, "audio");
    }
  }

  getWorkletBlobUrl() {
    if (!this.workletBlobUrl) {
      this.workletBlobUrl = URL.createObjectURL(
        new Blob([PCM_WORKLET_SOURCE], { type: "application/javascript" })
      );
    }
    return this.workletBlobUrl;
  }

  _startPcmTap() {
    try {
      return new PcmTap(this.getWorkletBlobUrl());
    } catch (e) {
      logger.debug("PCM tap unavailable", { error: e.message }, "audio");
      return null;
    }
  }

  _closeBatchPcmTap() {
    this._batchPcmTap?.close();
    this._batchPcmTap = null;
  }

  _constraintsKey(constraints) {
    return JSON.stringify(constraints?.audio ?? constraints ?? {});
  }

  _stampMicWarm() {
    this._micWarmedAt = Date.now();
  }

  _markCaptureStreamReleased() {
    this._stampMicWarm();
    this.micStreamHold.touch();
  }

  async _acquireCaptureStream(constraints) {
    const key = this._constraintsKey(constraints);
    const held = this.micStreamHold.acquireClone(key);
    if (held) {
      this._stampMicWarm();
      return held;
    }
    const stream = await this.acquireHealthyMicStream(
      await navigator.mediaDevices.getUserMedia(constraints),
      constraints
    );
    this._stampMicWarm();
    return this.micStreamHold.adoptAndClone(stream, key);
  }

  async _warmMicDriverIfCold(logCategory) {
    if (this.micStreamHold.active) {
      this._stampMicWarm();
      return;
    }
    if (isMicWarm(this._micWarmedAt, Date.now())) return;
    try {
      const constraints = await this.getAudioConstraints();
      const streamPromise = navigator.mediaDevices.getUserMedia(constraints);
      streamPromise
        .then((stream) => {
          stream.getTracks().forEach((track) => track.stop());
          this._stampMicWarm();
        })
        .catch(() => {});
      let timer = null;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("mic warmup timed out")),
          WARMUP_ACQUIRE_TIMEOUT_MS
        );
      });
      try {
        await Promise.race([streamPromise, deadline]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
      logger.debug("Microphone driver pre-warmed", {}, logCategory);
    } catch (e) {
      logger.debug("Mic driver warmup failed (non-critical)", { error: e.message }, logCategory);
    }
  }

  async acquireHealthyMicStream(rawStream, constraints) {
    const pinnedMicDeviceId = constraints.audio?.deviceId?.exact ?? null;
    let fallbackMicUnusable = false;
    const verifyMic = pinnedMicDeviceId !== null || this.rejectedMicDeviceId !== null;
    const stream = await reacquireIfDead(
      rawStream,
      () => {
        this.cachedMicDeviceId = null;
        return this.getAudioConstraints();
      },
      logger,
      verifyMic
        ? {
            getConstraints: () => this.getAudioConstraints(true),
            onDeviceRejected: () => {
              if (pinnedMicDeviceId) this.rejectedMicDeviceId = pinnedMicDeviceId;
            },
            onFallbackUnusable: () => {
              fallbackMicUnusable = true;
            },
          }
        : null
    );

    if (fallbackMicUnusable) {
      stream.getTracks().forEach((track) => track.stop());
      const micError = new Error("No microphone is delivering audio");
      micError.name = "MicUnusableError";
      throw micError;
    }

    return stream;
  }

  async startRecording(forceDefaultMic = false) {
    let prepared = null;
    let preparedAdopted = false;
    let freshTap = null;
    this._startInProgress = true;
    try {
      if (!this.isRecordingAllowedByPolicy()) {
        logger.warn("Recording blocked by workspace policy", {}, "audio");
        return false;
      }
      if (
        this.isRecording ||
        this.isProcessing ||
        this.isStreaming ||
        this._streamingStopPromise ||
        this.mediaRecorder?.state === "recording"
      ) {
        return false;
      }

      const activationGeneration = this._activationCaptureGeneration ?? 0;
      if (
        !(await this._beginActivationCapture()) ||
        activationGeneration !== (this._activationCaptureGeneration ?? 0)
      ) {
        return false;
      }

      const startRequestedAt = performance.now();
      prepared = forceDefaultMic ? null : await this.preparedMicCapture.take();
      const constraints =
        prepared?.constraints ?? (await this.getAudioConstraints(forceDefaultMic));
      freshTap = prepared ? null : this._startPcmTap();
      const micStream = prepared?.stream ?? (await this._acquireCaptureStream(constraints));
      const micReadyAt = performance.now();

      const audioTrack = micStream.getAudioTracks()[0];

      if (audioTrack) {
        const settings = audioTrack.getSettings();
        logger.info(
          "Recording started with microphone",
          {
            label: audioTrack.label,
            deviceId: settings.deviceId?.slice(0, 20) + "...",
            sampleRate: settings.sampleRate,
            channelCount: settings.channelCount,
            muted: audioTrack.muted,
            readyState: audioTrack.readyState,
          },
          "audio"
        );
      }

      try {
        this._silenceCtx = new AudioContext();
        if (this._silenceCtx.state === "suspended") {
          this._silenceCtx.resume().catch(() => {});
        }
        this._silenceAnalyser = this._silenceCtx.createAnalyser();
        this._silenceAnalyser.fftSize = 2048;
        this._silenceSource = this._silenceCtx.createMediaStreamSource(micStream);
        this._silenceSource.connect(this._silenceAnalyser);
        this._localSpeechGateState = createLocalSpeechGateState();
        const dataArray = new Uint8Array(this._silenceAnalyser.fftSize);
        this._silenceInterval = setInterval(() => {
          if (this._silenceCtx?.state !== "running") return;
          this._silenceAnalyser.getByteTimeDomainData(dataArray);
          let sum = 0;
          let peak = 0;
          for (let i = 0; i < dataArray.length; i++) {
            const v = (dataArray[i] - 128) / 128;
            sum += v * v;
            const abs = Math.abs(v);
            if (abs > peak) peak = abs;
          }
          const rms = Math.sqrt(sum / dataArray.length);
          recordLocalSpeechWindow(this._localSpeechGateState, rms, peak);
        }, 100);
      } catch (e) {
        logger.warn("Audio level gate setup failed, skipping", { error: e.message }, "audio");
        this._localSpeechGateState = null;
      }

      this.audioChunks = [];
      this._batchSegments = [];
      this._closeBatchPcmTap();
      this._batchStopRequested = false;
      this._cancelRequestedDuringMicRecovery = false;
      this._receivedAudioData = false;
      const preRollUsable =
        prepared?.recorder?.state === "recording" &&
        Date.now() - prepared.startedAt <= PRE_ROLL_MAX_AGE_MS;
      if (!preRollUsable) discardPreRoll(prepared);
      const preRoll = preRollUsable
        ? { recorder: prepared.recorder, chunks: prepared.chunks }
        : null;
      this.recordingStartTime = preRoll ? prepared.startedAt : Date.now();
      this._batchPcmTap = preRoll ? prepared.pcmTap : freshTap;
      this._recordingSpool = this._startRecordingSpool();
      this.createBatchRecorder(micStream, preRoll);
      freshTap?.attach(micStream);
      preparedAdopted = true;
      this.isRecording = true;
      this.onStateChange?.({
        isRecording: true,
        isProcessing: false,
        isPreparing: false,
        micCaptureStatus: "active",
      });
      logger.info(
        "Recording start timing",
        {
          micReadyMs: Math.round(micReadyAt - startRequestedAt),
          totalMs: Math.round(performance.now() - startRequestedAt),
          usedPreparedCapture: !!prepared,
          preparedAgeMs: prepared?.startedAt ? Date.now() - prepared.startedAt : 0,
        },
        "audio"
      );

      this._streamingCommitActive = false;
      if (
        getSettings().showTranscriptionPreview &&
        this._batchPcmTap &&
        !this.voiceAgentRequested
      ) {
        const language = getBaseLanguageCode(this.getEffectiveSttLanguage(getSettings())) || "";
        this._nimiPreview = new NimiPreview({
          transcribe: (audio, signal) =>
            runNimiRequest(
              "openwhispr.ai.transcribe",
              {
                audio,
                mimeType: "audio/wav",
                language,
                timestamps: false,
              },
              signal
            ),
          onText: (text) => this.onPartialTranscript?.(text),
          onError: (error) => {
            logger.warn("Nimi preview unavailable", { error: error.message }, "audio");
            window.electronAPI?.hideDictationPreview?.();
            this.onPreviewUnavailable?.();
          },
        });
        const preview = this._nimiPreview;
        this._batchPcmTap.onPcm = (samples) => preview.push(samples);
        for (const part of this._batchPcmTap.capturedPcm()) preview.push(part);
      }
      await this.beginMicRecovery(micStream);

      return true;
    } catch (error) {
      this._cancelActivationCapture(this._takeActivationCapture());
      freshTap?.close();
      if (prepared && !preparedAdopted) this._disposePrepared(prepared);
      if (isStaleDeviceError(error) && !forceDefaultMic) {
        logger.warn("Pinned microphone unavailable, retrying on default mic", {}, "audio");
        this.cachedMicDeviceId = null;
        return this.startRecording(true);
      }

      let errorTitle = "Recording Error";
      let errorDescription = `Failed to access microphone: ${error.message}`;

      if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
        errorTitle = "Microphone Access Denied";
        errorDescription =
          "Please grant microphone permission in your system settings and try again.";
      } else if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") {
        errorTitle = "No Microphone Found";
        errorDescription = "No microphone was detected. Please connect a microphone and try again.";
      } else if (error.name === "NotReadableError" || error.name === "TrackStartError") {
        errorTitle = "Microphone In Use";
        errorDescription =
          "The microphone is being used by another application. Please close other apps and try again.";
      } else if (error.name === "MicUnusableError") {
        errorTitle = "Microphone Muted";
        errorDescription =
          "Your microphones stayed muted and produced no audio. Please check your sound input settings and try again.";
      }

      this.onError?.({
        title: errorTitle,
        description: errorDescription,
      });
      return false;
    } finally {
      this._startInProgress = false;
    }
  }

  createBatchRecorder(micStream, adoption = null) {
    const recorder = adoption?.recorder ?? new MediaRecorder(micStream);
    const segmentChunks = adoption ? [...adoption.chunks] : [];
    if (segmentChunks.length > 0) {
      this._receivedAudioData = true;
      this._localSpeechGateState = null;
    }
    this.mediaRecorder = recorder;
    this.audioChunks = segmentChunks;
    this.recordingMimeType = recorder.mimeType || "audio/webm";
    const spoolChunk = this._recordingSpool?.addSegment(this.recordingMimeType);
    segmentChunks.forEach((chunk) => spoolChunk?.(chunk));

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        this._receivedAudioData = true;
        segmentChunks.push(event.data);
        spoolChunk?.(event.data);
      }
    };

    recorder.onstop = async () => {
      const segment = new Blob(segmentChunks, { type: recorder.mimeType || "audio/webm" });
      segmentChunks.length = 0;
      const rotating = this._rotatingBatchRecorder === recorder;
      if (rotating || this.micRecovery.started) {
        if (segment.size > 0) this._batchSegments.push(segment);
        micStream.getTracks().forEach((track) => track.stop());
        this._markCaptureStreamReleased();
        if (rotating) {
          this._rotatingBatchRecorder = null;
          this._rotationResolve?.();
          this._rotationResolve = null;
        } else {
          void this.micRecovery.recover("recorder-stopped");
        }
        return;
      }

      micStream.getTracks().forEach((track) => track.stop());
      this._markCaptureStreamReleased();
      await this.finalizeBatchRecording(segment);
    };

    if (!adoption) recorder.start(RECORDING_TIMESLICE_MS);
    return recorder;
  }

  async finalizeBatchRecording(finalSegment) {
    const spool = this._takeRecordingSpool();
    const activationCapture = this._takeActivationCapture();
    try {
      if (activationCapture) {
        void window.electronAPI?.stopActivationCapture?.(activationCapture).catch(() => {});
      }
      await this._finalizeBatchRecording(finalSegment, activationCapture);
    } finally {
      this._cancelActivationCapture(activationCapture);
      spool?.finish();
    }
  }

  async _finalizeBatchRecording(finalSegment, activationCapture = null) {
    const processingPipeline = this._startProcessingPipeline();
    processingPipeline.activationCapture = activationCapture;
    const wasCancelled = () => this._shouldAbandonProcessingPipeline(processingPipeline);
    this.micRecovery.stop();
    this.teardownSpeechGate();
    const previewStopPromise = this.cleanupPreview({
      showCleanup: this.shouldShowPreviewCleanupState(),
    });
    const rawWavPromise = this._batchPcmTap?.stop();
    this._batchPcmTap = null;
    this.isRecording = false;
    this.isProcessing = true;
    this.onStateChange?.({
      isRecording: false,
      isProcessing: true,
      isPreparing: false,
      micCaptureStatus: "inactive",
    });

    const segments = finalSegment ? [...this._batchSegments, finalSegment] : this._batchSegments;
    this._batchSegments = [];
    const segmentsCount = segments.filter((segment) => segment?.size > 0).length;
    let audioBlob = null;
    let salvagedRecording = false;
    try {
      audioBlob = await this.mergeRecordedSegments(segments);
    } catch (error) {
      if (wasCancelled()) {
        this._settleProcessingPipeline(processingPipeline);
        return;
      }
      logger.error("Failed to assemble recovered recording", { error: error.message }, "audio");
      audioBlob = this.getLargestRecordedSegment(segments);
      salvagedRecording = !!audioBlob;
    }
    if (wasCancelled()) {
      this._settleProcessingPipeline(processingPipeline);
      return;
    }
    audioBlob = audioBlob || new Blob([], { type: this.recordingMimeType || "audio/webm" });
    this.lastAudioBlob = audioBlob;

    logger.info(
      "Recording stopped",
      {
        blobSize: audioBlob.size,
        blobType: audioBlob.type,
        segmentsCount,
      },
      "audio"
    );

    const durationSeconds = this.recordingStartTime
      ? (Date.now() - this.recordingStartTime) / 1000
      : null;
    const analyticsOccurredAt = new Date(this.recordingStartTime || Date.now()).toISOString();
    this.recordingStartTime = null;
    const recordingCheck = evaluateFinishedRecording({
      blobSize: audioBlob.size,
      receivedAudioData: this._receivedAudioData,
    });
    if (!recordingCheck.usable) {
      logger.info(
        "Dropping degenerate recording before transcription",
        {
          blobSize: audioBlob.size,
          reason: recordingCheck.reason,
          receivedAudioData: this._receivedAudioData,
        },
        "audio"
      );
      if (!this._settleProcessingPipeline(processingPipeline)) return;
      this._localSpeechGateState = null;
      this.onTranscriptionComplete?.({ success: true, text: "" });
      return;
    }
    const previewStop = this._streamingCommitActive ? await previewStopPromise : null;
    if (wasCancelled()) {
      this._settleProcessingPipeline(processingPipeline);
      return;
    }
    this._streamingCommitActive = false;
    const rawWav = await rawWavPromise;

    await this.processAudio(
      audioBlob,
      {
        durationSeconds,
        analyticsOccurredAt,
        ...(salvagedRecording ? { salvagedRecording: true } : {}),
        ...(previewStop?.streamed ? { streamedText: previewStop.text } : {}),
        ...(rawWav ? { rawWav } : {}),
      },
      processingPipeline
    );
    await processingPipeline.resultHandled;
  }

  async replaceBatchMic(replacement) {
    try {
      const recorder = this.mediaRecorder;
      if (!recorder) throw new Error("Batch recorder is no longer active");
      if (recorder.state === "recording") {
        await new Promise((resolve) => {
          this._rotatingBatchRecorder = recorder;
          this._rotationResolve = resolve;
          if (typeof recorder.stop === "function") recorder.stop();
        });
      }
      if (!this.isRecording) throw new Error("Recording stopped during microphone recovery");

      this._silenceSource?.disconnect();
      if (this._silenceCtx && this._silenceAnalyser) {
        this._silenceSource = this._silenceCtx.createMediaStreamSource(replacement);
        this._silenceSource.connect(this._silenceAnalyser);
      }
      this._previewSource?.disconnect();
      if (this._previewAudioContext && this._previewProcessor) {
        this._previewSource = this._previewAudioContext.createMediaStreamSource(replacement);
        this._previewSource.connect(this._previewProcessor);
      }
      this._batchPcmTap?.attach(replacement);
      this.createBatchRecorder(replacement);
    } finally {
      const cancelRequested = this._cancelRequestedDuringMicRecovery;
      const stopRequested = this._batchStopRequested;
      this._cancelRequestedDuringMicRecovery = false;
      this._batchStopRequested = false;
      if (cancelRequested) this.cancelRecording();
      else if (stopRequested) this.stopRecording();
    }
  }

  stopRecording() {
    if (this._batchStopRequested) return false;
    this.micRecovery.stop();
    if (this._rotatingBatchRecorder) {
      this._batchStopRequested = true;
      return true;
    }
    if (this.mediaRecorder?.state === "recording") {
      this.mediaRecorder.stop();
      this._batchStopRequested = true;
      return true;
    }
    if (this.isRecording && !this.isStreaming) {
      void this.finalizeBatchRecording(null);
      return true;
    }
    return false;
  }

  teardownSpeechGate() {
    if (this._silenceInterval) {
      clearInterval(this._silenceInterval);
      this._silenceInterval = null;
    }
    this._silenceCtx?.close().catch(() => {});
    this._silenceCtx = null;
    this._silenceAnalyser = null;
    this._silenceSource = null;
    this._levelData = null;
  }

  getRecordingAudioLevel() {
    const pair = this._silenceAnalyser
      ? { ctx: this._silenceCtx, analyser: this._silenceAnalyser }
      : this.streamingAnalyser
        ? { ctx: this.streamingAudioContext, analyser: this.streamingAnalyser }
        : null;
    if (!pair?.ctx) return null;
    if (pair.ctx.state === "suspended") {
      pair.ctx.resume().catch(() => {});
      return null;
    }
    if (pair.ctx.state !== "running") return null;
    const analyser = pair.analyser;
    if (!this._levelData || this._levelData.length !== analyser.fftSize) {
      this._levelData = new Uint8Array(analyser.fftSize);
    }
    analyser.getByteTimeDomainData(this._levelData);
    let sum = 0;
    for (let i = 0; i < this._levelData.length; i++) {
      const v = (this._levelData[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / this._levelData.length);
  }

  cancelRecording() {
    this._cancelActivationCapture(this._takeActivationCapture());
    this.micRecovery.stop();
    if (this._rotatingBatchRecorder) {
      this._cancelRequestedDuringMicRecovery = true;
      return true;
    }
    if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
      const recorder = this.mediaRecorder;
      const discarded = this.takeDiscardedBatchSnapshot();
      this.mediaRecorder.onstop = () => {
        recorder.stream?.getTracks().forEach((track) => track.stop());
        this.persistDiscardedBatchRecording(discarded);
      };

      this.resetDiscardedBatchRecordingState();

      if (typeof recorder.stop === "function") recorder.stop();

      if (recorder.stream) {
        recorder.stream.getTracks().forEach((track) => track.stop());
        this._markCaptureStreamReleased();
      }

      return true;
    }
    if (this.isRecording && !this.isStreaming) {
      this.discardBatchRecording();
      return true;
    }
    return false;
  }

  discardBatchRecording() {
    const discarded = this.takeDiscardedBatchSnapshot();
    this.resetDiscardedBatchRecordingState();
    this.persistDiscardedBatchRecording(discarded);
  }

  takeDiscardedBatchSnapshot() {
    return {
      durationSeconds: this.recordingStartTime
        ? (Date.now() - this.recordingStartTime) / 1000
        : null,
      analyticsOccurredAt: new Date(this.recordingStartTime || Date.now()).toISOString(),
      chunks: this.audioChunks,
      segments: this._batchSegments,
      mimeType: this.recordingMimeType,
    };
  }

  resetDiscardedBatchRecordingState() {
    this._takeRecordingSpool()?.finish();
    this.teardownSpeechGate();
    this._localSpeechGateState = null;

    this.cleanupPreview({ dismiss: true });
    this._closeBatchPcmTap();
    this.isRecording = false;
    this.isProcessing = false;
    this.mediaRecorder = null;
    this.audioChunks = [];
    this._batchSegments = [];
    this.recordingStartTime = null;
    this.onStateChange?.({ isRecording: false, isProcessing: false, isPreparing: false });
  }

  persistDiscardedBatchRecording({
    durationSeconds,
    analyticsOccurredAt,
    chunks,
    segments,
    mimeType,
  }) {
    const shouldSave =
      shouldSaveDiscardedRecording(getSettings(), durationSeconds, usePolicyStore.getState()) &&
      (chunks.length > 0 || segments.length > 0);
    if (shouldSave) {
      void (async () => {
        try {
          const current = new Blob(chunks, { type: mimeType });
          const blob = await this.mergeRecordedSegments([...segments, current]);
          if (blob)
            await this.saveDiscardedTranscription(blob, durationSeconds, analyticsOccurredAt);
        } catch (error) {
          const fallback = this.getLargestRecordedSegment([
            ...segments,
            new Blob(chunks, { type: mimeType }),
          ]);
          if (fallback) {
            try {
              await this.saveDiscardedTranscription(fallback, durationSeconds, analyticsOccurredAt);
            } catch (fallbackError) {
              logger.warn(
                "Failed to save discarded recording fallback",
                { error: fallbackError.message },
                "audio"
              );
            }
            return;
          }
          logger.warn("Failed to save discarded recording", { error: error.message }, "audio");
        }
      })();
    }
  }

  _startProcessingPipeline() {
    const pipeline = {
      cancellationGeneration: this._processingCancellationGeneration ?? 0,
      controller: new AbortController(),
      activationCapture: null,
      resultHandled: undefined,
    };
    this._activeProcessingPipeline = pipeline;
    return pipeline;
  }

  _shouldAbandonProcessingPipeline(pipeline) {
    return (
      pipeline.controller?.signal.aborted ||
      pipeline.cancellationGeneration !== (this._processingCancellationGeneration ?? 0) ||
      this._activeProcessingPipeline !== pipeline
    );
  }

  _settleProcessingPipeline(pipeline) {
    if (this._activeProcessingPipeline !== pipeline) return false;
    this._activeProcessingPipeline = null;
    if (this.isProcessing) {
      this.isProcessing = false;
      this.onStateChange?.({ isRecording: false, isProcessing: false, isPreparing: false });
    }
    return true;
  }

  cancelProcessing() {
    this._cancelActivationCapture(this._activeProcessingPipeline?.activationCapture);
    if (this.isProcessing) {
      this._activeProcessingPipeline?.controller.abort(NIMI_USER_CANCEL);
      this._processingCancellationGeneration = (this._processingCancellationGeneration ?? 0) + 1;
      this.isProcessing = false;
      this.onStateChange?.({ isRecording: false, isProcessing: false, isPreparing: false });
      window.electronAPI?.dismissDictationPreview?.();
      return true;
    }
    return false;
  }

  async processAudio(audioBlob, metadata = {}, processingPipeline = null) {
    const pipeline = processingPipeline ?? this._startProcessingPipeline();
    if (processingPipeline && this._activeProcessingPipeline !== processingPipeline) return;
    const wasCancelled = () => this._shouldAbandonProcessingPipeline(pipeline);
    const pipelineStart = performance.now();
    const settings = getSettings();
    let noAudioDetected = false;
    const speechGateDecision = getLocalSpeechGateDecision(this._localSpeechGateState);
    this._localSpeechGateState = null;

    if (speechGateDecision.skip && speechGateDecision.reason === "silence") {
      logger.info(
        "Speech gate skipped transcription",
        {
          reason: speechGateDecision.reason,
          useLocalWhisper: settings.useLocalWhisper,
          localProvider: settings.localTranscriptionProvider,
          peakRms: speechGateDecision.peakRms?.toFixed(4),
          peakAmplitude: speechGateDecision.peakAmplitude?.toFixed(4),
          speechWindowCount: speechGateDecision.speechWindowCount,
          maxConsecutiveSpeechWindows: speechGateDecision.maxConsecutiveSpeechWindows,
        },
        "audio"
      );
      if (!this._settleProcessingPipeline(pipeline)) return;
      this.onTranscriptionComplete?.({ success: true, text: "" });
      return;
    }

    const clientTranscriptionId = crypto.randomUUID();
    try {
      const sourceAudio = metadata.rawWav ?? audioBlob;
      if (wasCancelled()) return;
      const dictionaryPrompt = this.getCustomDictionaryPrompt() || "";
      const response = await transcribeNimiRecording(
        sourceAudio,
        getBaseLanguageCode(this.getEffectiveSttLanguage(settings)) || "",
        pipeline.controller.signal,
        dictionaryPrompt
      );
      if (wasCancelled()) return;
      const rawText = dictionaryPrompt
        ? this.stripTrailingDictionaryEcho(response.transcript.text, dictionaryPrompt)
        : response.transcript.text;
      let processedText = "";
      if (rawText) {
        try {
          processedText = await this.processTranscriptionWithNimi(
            rawText,
            wasCancelled,
            pipeline.controller.signal
          );
        } catch (reasoningError) {
          attachTranscript(reasoningError, rawText, clientTranscriptionId);
          throw reasoningError;
        }
      }
      let result = {
        success: true,
        text: processedText,
        rawText,
        source: "nimi",
        clientTranscriptionId,
        transcription: response.transcript,
        chunks: response.chunks,
        decodedRawWav: Boolean(metadata.rawWav),
        timings: {},
      };

      if (wasCancelled() || !this.isProcessing) {
        return;
      }

      this.lastAudioMetadata = {
        durationMs: metadata?.durationSeconds
          ? Math.round(metadata.durationSeconds * 1000)
          : Math.round(performance.now() - pipelineStart),
        provider: "nimi",
        model: null,
      };

      result = withSalvageWarning(result, metadata.salvagedRecording && !result?.decodedRawWav);

      result = {
        ...result,
        ...(metadata.analyticsOccurredAt
          ? { analyticsOccurredAt: metadata.analyticsOccurredAt }
          : {}),
        ...this._takePendingResultExtras(),
      };

      await this._completeActivationCapture(pipeline.activationCapture, result);
      if (wasCancelled()) return;
      this._recordDictationCompleted(result);

      logger.info(
        "Dictation delivery started",
        { source: result.source, textLength: result.text.length },
        "clipboard"
      );
      const deliveryPromise = (async () => {
        try {
          await this.onTranscriptionComplete?.(result);
        } catch (deliveryError) {
          logger.error(
            "Dictation delivery callback failed",
            { error: deliveryError?.message },
            "clipboard"
          );
          this.onError?.({ title: "Paste Error", code: "PASTE_FAILED", transcript: result.text });
        }
      })();
      pipeline.resultHandled = deliveryPromise;
      await deliveryPromise;
      logger.info("Dictation delivery settled", { source: result.source }, "clipboard");

      if (result?.source === "openwhispr") {
        window.dispatchEvent(new Event("usage-changed"));
      }

      const roundTripDurationMs = Math.round(performance.now() - pipelineStart);

      const timingData = {
        mode: "nimi",
        model: null,
        audioDurationMs: metadata.durationSeconds
          ? Math.round(metadata.durationSeconds * 1000)
          : null,
        reasoningProcessingDurationMs: result?.timings?.reasoningProcessingDurationMs ?? null,
        roundTripDurationMs,
        audioSizeBytes: audioBlob.size,
        audioFormat: audioBlob.type,
        outputTextLength: result?.text?.length,
        transcriptionProcessingDurationMs:
          result?.timings?.transcriptionProcessingDurationMs ?? null,
      };

      logger.info("Pipeline timing", timingData, "performance");
    } catch (error) {
      const errorAtMs = Math.round(performance.now() - pipelineStart);

      if (wasCancelled()) {
        if (error?.audioCancellationFailed)
          this.onError?.({
            title: "Transcription cancellation",
            description: error.message,
            code: error.code,
            reasonCode: error.reasonCode,
            audioCancellationFailed: true,
            details: error.details,
            jobId: error.jobId ?? error.details?.jobId,
            clientSubmissionId: error.clientSubmissionId ?? error.details?.clientSubmissionId,
          });
        logger.info("Transcription cancelled by user", { errorAtMs }, "performance");
        return;
      }

      logger.error(
        "Pipeline failed",
        {
          errorAtMs,
          error: error.message,
        },
        "performance"
      );

      const outcome = transcriptionFailureOutcome(error);
      noAudioDetected = outcome.noAudio;
      if (outcome.report) this.onError?.(outcome.report);
      if (outcome.keepAudio && this.lastAudioBlob) {
        pipeline.resultHandled = this.saveFailedTranscription(
          error.message,
          error.code || null,
          metadata,
          { transcript: error.transcript, clientTranscriptionId: error.transcriptClientId }
        );
      }
    } finally {
      const shouldNotifyNoAudio =
        !wasCancelled() && noAudioDetected && this._activeProcessingPipeline === pipeline;
      this._settleProcessingPipeline(pipeline);
      if (shouldNotifyNoAudio) this.onNoAudio?.();
    }
  }

  async processWithReasoningModel(text, model, agentName, config, wasCancelled = neverCancelled) {
    const assertActive = () => {
      config?.signal?.throwIfAborted();
      if (wasCancelled()) throw new DOMException("Selection edit was canceled", "AbortError");
    };
    assertActive();
    if (config?.requiresAgent) this.assertAgentAllowedByPolicy();
    logger.logReasoning("CALLING_REASONING_SERVICE", {
      model,
      agentName,
      textLength: text.length,
      hasOverrides: !!config,
    });

    const startTime = Date.now();

    try {
      const result = await ReasoningService.processText(text, model, agentName, config);
      assertActive();

      const processingTime = Date.now() - startTime;

      logger.logReasoning("REASONING_SERVICE_COMPLETE", {
        model,
        processingTimeMs: processingTime,
        resultLength: result.length,
        success: true,
      });

      return result;
    } catch (error) {
      const processingTime = Date.now() - startTime;

      logger.logReasoning("REASONING_SERVICE_ERROR", {
        model,
        processingTimeMs: processingTime,
        error: error.message,
        stack: error.stack,
      });

      assertActive();
      throw error;
    }
  }

  _bankAssistantDirective(transcript, config, options = {}) {
    if (!this.isProcessing) return;
    const { selectedContext, deliverySessionId, deliveryAcceptsMarkdown } = options || {};
    this.pendingAssistantConversation = {
      transcript,
      screenContext: config?.rawScreenContext ?? null,
      ...(selectedContext ? { selectedContext } : {}),
      ...(deliverySessionId ? { deliverySessionId, deliveryAcceptsMarkdown } : {}),
    };
  }

  _takePendingResultExtras() {
    const extras = {
      ...(this.pendingAssistantConversation
        ? { assistantConversation: this.pendingAssistantConversation }
        : {}),
      ...(this.pendingSelectionEdit ? { selectionEdit: this.pendingSelectionEdit } : {}),
      ...(this.pendingCleanupFailure ? { cleanupFailure: this.pendingCleanupFailure } : {}),
    };
    this.pendingAssistantConversation = null;
    this.pendingSelectionEdit = null;
    this.pendingCleanupFailure = null;
    return extras;
  }

  _bankPanelAgentCommand(
    text,
    agentName,
    config,
    { selectedContext, selectedText, deliverySessionId, deliveryAcceptsMarkdown } = {}
  ) {
    this.assertAgentAllowedByPolicy();
    const settings = getSettings();
    const command = this.voiceAgentRequested
      ? text
      : stripAgentAddress(
          text,
          agentName,
          config?.wakeWordLanguage ?? resolveWakeWordLanguage(settings),
          config?.snippets ?? settings.snippets
        );
    const resolvedSelectedContext =
      selectedContext ??
      (selectedText === undefined
        ? undefined
        : { text: selectedText, sourceMessageId: "", source: "external" });
    this._bankAssistantDirective(command, config, {
      selectedContext: resolvedSelectedContext,
      deliverySessionId,
      deliveryAcceptsMarkdown,
    });
    return text;
  }

  async processAgentCommand(text, model, agentName, config, wasCancelled = neverCancelled) {
    if (wasCancelled()) return text;
    const assistantSelectionContext = this.consumeAssistantSelectionContext();
    if (assistantSelectionContext) {
      this.selectionCapturePromise = null;
      return this._bankPanelAgentCommand(text, agentName, config, {
        selectedContext: assistantSelectionContext,
      });
    }

    let capture;
    try {
      capture = await this.consumeSelectionCapture();
    } catch (cause) {
      const error = new Error(
        `Selection edit could not safely read the selection: ${cause.message}`
      );
      error.code = "SELECTION_EDIT_CAPTURE_FAILED";
      error.messageKey = "hooks.audioRecording.selectionEditing.unavailable";
      error.selectionEditFatal = true;
      error.cause = cause;
      throw error;
    }
    if (wasCancelled()) return text;

    const captureDisposition = getSelectionCaptureDisposition(capture);
    const deliverySessionId =
      captureDisposition === "caret" && getSettings().autoPasteEnabled
        ? capture.sessionId
        : undefined;
    const deliveryAcceptsMarkdown = capture?.acceptsMarkdown === true;

    if (!config?.selectionEditReachable) {
      return this._bankPanelAgentCommand(text, agentName, config, {
        selectedText:
          captureDisposition === "selection" && typeof capture?.text === "string"
            ? capture.text
            : undefined,
        deliverySessionId,
        deliveryAcceptsMarkdown,
      });
    }

    if (capture?.status === "too_large") {
      const error = new Error(
        `Selected text exceeds the ${capture.maxCharacters || 6000} character limit`
      );
      error.code = "SELECTION_EDIT_TOO_LARGE";
      error.messageKey = "hooks.audioRecording.selectionEditing.tooLarge";
      error.selectionEditFatal = true;
      throw error;
    }

    if (captureDisposition === "standalone" || captureDisposition === "caret") {
      return this._bankPanelAgentCommand(text, agentName, config, {
        deliverySessionId,
        deliveryAcceptsMarkdown,
      });
    }

    if (capture?.status !== "selected") {
      const error = new Error("Selection edit could not safely verify the selected text");
      error.code = "SELECTION_EDIT_CAPTURE_FAILED";
      error.messageKey =
        captureDisposition === "changed"
          ? "hooks.audioRecording.selectionEditing.changed"
          : "hooks.audioRecording.selectionEditing.unavailable";
      error.selectionEditFatal = true;
      throw error;
    }

    const toneStyle = await this.consumeToneStyle();
    const toneSentence = toneStyle ? selectionEditToneSentence(toneStyle) : "";
    const withToneSentence = (prompt) =>
      toneSentence ? `${String(prompt ?? "").trim()}\n\n${toneSentence}` : prompt;

    const { selectionEditReachable, rawScreenContext, wakeWordLanguage, ...reasoningOptions } =
      config ?? {};
    const selectionConfig = {
      ...reasoningOptions,
      maxTokens: Math.max(config?.maxTokens || 0, 8192),
      contextSize: Math.max(config?.contextSize || 0, 16384),
      temperature: config?.temperature ?? 0.2,
      requireCompleteOutput: true,
    };
    const completionMarker = createSelectionCompletionMarker();
    selectionConfig.systemPrompt = buildSelectionEditSystemPrompt(
      withToneSentence(config?.systemPrompt),
      completionMarker
    );
    if (config?.textOnlySystemPrompt) {
      selectionConfig.textOnlySystemPrompt = buildSelectionEditSystemPrompt(
        withToneSentence(config.textOnlySystemPrompt),
        completionMarker
      );
    }
    const userPrompt = buildSelectionEditUserPrompt(text, capture.text);

    try {
      const result = await this.processWithReasoningModel(
        userPrompt,
        model,
        agentName,
        selectionConfig,
        wasCancelled
      );
      if (wasCancelled()) return text;
      if (!isSelectionQuestionResponse(result, completionMarker)) {
        const replacement = extractSelectionEditReplacement(result, completionMarker);
        this.pendingSelectionEdit = { sessionId: capture.sessionId };
        return replacement;
      }
    } catch (cause) {
      const error = Object.assign(new Error(`Selection edit failed: ${cause.message}`), cause);
      const failure =
        SELECTION_EDIT_FAILURE_COPY[cause.messageKey] || SELECTION_EDIT_FAILURE_COPY[cause.code];
      error.code =
        (typeof cause.code === "string" && cause.code) || "SELECTION_EDIT_REASONING_FAILED";
      error.messageKey = failure
        ? `hooks.audioRecording.selectionEditing.${failure}`
        : cause.messageKey || "hooks.audioRecording.selectionEditing.reasoningFailed";
      error.selectionEditFatal = true;
      error.cause = cause;
      throw error;
    }

    return this._bankPanelAgentCommand(text, agentName, config, {
      selectedText: capture.text,
    });
  }

  async processTranscriptionWithNimi(text, wasCancelled, signal) {
    const settings = getSettings();
    const agentName = getAgentName();
    const promptOptions = {
      agentName,
      language: settings.preferredLanguage,
      customDictionary: getLlmDictionaryWords(settings, { includeTriggers: true }),
      uiLanguage: settings.uiLanguage,
    };
    if (
      !this.translationRequested &&
      (this.voiceAgentRequested ||
        (settings.useDictationAgent &&
          agentName &&
          detectAgentName(
            text,
            agentName,
            resolveWakeWordLanguage(settings, null, text),
            settings.snippets
          )))
    ) {
      signal?.throwIfAborted();
      if (wasCancelled()) return text;
      const screenContext = this.voiceAgentRequested ? await this.consumeScreenContext() : null;
      signal?.throwIfAborted();
      if (wasCancelled()) return text;
      const systemPrompt = dictationAgentPrompt(settings, agentName);
      return this.processAgentCommand(
        text,
        "",
        agentName,
        {
          requiresAgent: true,
          signal,
          systemPrompt: screenContext
            ? appendScreenContextSuffix(systemPrompt, settings.uiLanguage)
            : systemPrompt,
          ...(screenContext ? { screenContext, rawScreenContext: screenContext } : {}),
          selectionEditReachable: isAgentAllowed(usePolicyStore.getState()),
        },
        wasCancelled
      );
    }
    let output = text;
    if (settings.useCleanupModel) {
      const toneStyle = this.translationRequested ? null : await this.consumeToneStyle();
      try {
        output = await ReasoningService.processText(text, "", agentName, {
          signal,
          systemPrompt: resolvePrompt("cleanup", {
            ...promptOptions,
            ...(toneStyle ? { tone: toneStyle.tone, appCategory: toneStyle.appCategory } : {}),
          }),
          requireCompleteOutput: true,
        });
        signal?.throwIfAborted();
        if (!settings.customPrompts?.cleanup?.trim()) assertValidCleanupOutput(text, output);
      } catch (error) {
        signal?.throwIfAborted();
        if (error?.name === "AbortError" || wasCancelled()) throw error;
        this.pendingCleanupFailure = cleanupFailureFromError(error);
        output = text;
      }
      if (wasCancelled()) return text;
    }
    if (
      this.translationRequested &&
      shouldRunTranslateStep(settings.translationSourceLanguage, settings.translationTargetLanguage)
    ) {
      output = await ReasoningService.processText(output, "", agentName, {
        signal,
        requireCompleteOutput: true,
        systemPrompt: resolvePrompt("translate", {
          ...promptOptions,
          targetLanguageLabel: getLanguageLabel(settings.translationTargetLanguage),
        }),
      });
      signal?.throwIfAborted();
      if (wasCancelled()) return text;
      this.translationApplied = true;
    }
    return this.finalizeChineseScript(output);
  }

  async safePaste(text, options = {}) {
    try {
      const result = await window.electronAPI.pasteText(text, options);
      if (
        result?.success === false &&
        result.code === "ACCESSIBILITY_PERMISSION_REQUIRED" &&
        result.clipboardCopied === true
      ) {
        this.onError?.({
          title: "Paste Error",
          code: result.code,
          clipboardCopied: true,
          transcript: text,
        });
        return { pasted: false };
      }
      return {
        pasted: result?.pasted === true,
        ...(result?.reason ? { reason: result.reason } : {}),
        ...(result?.code ? { code: result.code } : {}),
      };
    } catch (error) {
      const message =
        error?.message ??
        (typeof error?.toString === "function" ? error.toString() : String(error));
      this.onError?.({
        title: "Paste Error",
        code: "PASTE_FAILED",
        description: message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, ""),
        transcript: text,
      });
      return { pasted: false };
    }
  }

  async _beginActivationCapture() {
    if (this._activationCapture || this.voiceAgentRequested) return true;
    const generation = this._activationCaptureGeneration ?? 0;
    try {
      const id = await window.electronAPI?.beginActivationCapture?.();
      if (generation !== (this._activationCaptureGeneration ?? 0)) {
        this._cancelActivationCapture(id);
        return false;
      }
      this._activationCapture = id;
    } catch {
      // Marketing capture must never interrupt dictation.
    }
    return generation === (this._activationCaptureGeneration ?? 0);
  }

  _takeActivationCapture() {
    this._activationCaptureGeneration = (this._activationCaptureGeneration ?? 0) + 1;
    const id = this._activationCapture;
    this._activationCapture = null;
    return id;
  }

  _cancelActivationCapture(id) {
    if (id) void window.electronAPI?.cancelActivationCapture?.(id).catch(() => {});
  }

  async _completeActivationCapture(id, result) {
    if (!id) return;
    const words =
      result?.success && !result.assistantConversation && !result.selectionEdit
        ? countSpokenWords(result.rawText)
        : 0;
    try {
      await window.electronAPI?.finishActivationCapture?.(id, words);
    } catch {
      // The main-process pending capture fences completeness after write failure.
    }
  }

  _recordDictationCompleted(result) {
    try {
      const words =
        result?.success && !result.assistantConversation && !result.selectionEdit
          ? countSpokenWords(result.rawText)
          : 0;
      if (words === 0 || !result.clientTranscriptionId) return;
      void window.electronAPI
        ?.recordDictationCompleted?.({
          captureId: result.clientTranscriptionId,
          words,
          mode: resolveAnalyticsMode(getSettings(), this.lastAudioMetadata?.provider),
          ...(result.analyticsOccurredAt ? { startedAt: result.analyticsOccurredAt } : {}),
        })
        .catch(() => {});
    } catch {
      // Measurement must never interrupt dictation.
    }
  }

  async saveTranscription(
    text,
    rawText = null,
    { clientTranscriptionId, analyticsOccurredAt, recognition } = {}
  ) {
    const { dataRetentionEnabled, audioRetentionDays } = getEffectiveRetentionPreferences();
    if (!dataRetentionEnabled) {
      logger.debug("Skipping transcription save — data retention disabled", {}, "audio");
      this.lastAudioBlob = null;
      this.lastAudioMetadata = null;
      return true;
    }

    const eventId = clientTranscriptionId || crypto.randomUUID();
    const occurredAt = analyticsOccurredAt ? new Date(analyticsOccurredAt) : new Date();
    const metadata = this.lastAudioMetadata || {};
    try {
      await window.electronAPI.recordAnalyticsEvent({
        eventId,
        wordCount: countSpokenWords(rawText || text),
        occurredAt: occurredAt.toISOString(),
        localDate: localDateKey(occurredAt),
        spokenDurationMs: metadata.durationMs || null,
        mode: resolveAnalyticsMode(getSettings(), metadata.provider),
        provider: metadata.provider || null,
        model: metadata.model || null,
      });
    } catch (analyticsError) {
      logger.warn(
        "Failed to record local analytics event",
        { error: analyticsError.message },
        "analytics"
      );
    }

    try {
      const result = await window.electronAPI.saveTranscription(text, rawText, {
        clientTranscriptionId: eventId,
        routeKind: this.translationRequested ? "translation" : null,
        analyticsOccurredAt: occurredAt.toISOString(),
        ...(recognition ? { recognition } : {}),
      });
      if (result?.id) syncService.debouncedPush("transcription", result.id);

      if (result?.id && this.lastAudioBlob) {
        if (audioRetentionDays > 0) {
          try {
            const arrayBuffer = await this.lastAudioBlob.arrayBuffer();
            await window.electronAPI.saveTranscriptionAudio(
              result.id,
              arrayBuffer,
              this.lastAudioMetadata
            );
          } catch (audioErr) {
            logger.warn("Failed to save transcription audio", { error: audioErr.message }, "audio");
          }
        }
        this.lastAudioBlob = null;
        this.lastAudioMetadata = null;
      }

      return true;
    } catch {
      return false;
    }
  }

  async saveFailedTranscription(
    errorMessage,
    errorCode = null,
    metadata = {},
    { transcript = "", clientTranscriptionId } = {}
  ) {
    const { dataRetentionEnabled, audioRetentionDays } = getEffectiveRetentionPreferences();
    if (!dataRetentionEnabled) {
      logger.debug("Skipping failed transcription save — data retention disabled", {}, "audio");
      this.lastAudioBlob = null;
      this.lastAudioMetadata = null;
      return;
    }

    try {
      const keptTranscript = typeof transcript === "string" ? transcript : "";
      const result = await window.electronAPI.saveTranscription(
        keptTranscript,
        keptTranscript || null,
        {
          status: "failed",
          errorMessage,
          errorCode,
          routeKind: this.translationRequested ? "translation" : null,
          ...(clientTranscriptionId ? { clientTranscriptionId } : {}),
          ...(metadata?.analyticsOccurredAt
            ? { analyticsOccurredAt: metadata.analyticsOccurredAt }
            : {}),
        }
      );
      if (result?.id) syncService.debouncedPush("transcription", result.id);

      if (result?.id && this.lastAudioBlob) {
        if (audioRetentionDays > 0) {
          try {
            const durationMs = metadata?.durationSeconds
              ? Math.round(metadata.durationSeconds * 1000)
              : null;
            const arrayBuffer = await this.lastAudioBlob.arrayBuffer();
            await window.electronAPI.saveTranscriptionAudio(result.id, arrayBuffer, {
              durationMs,
              provider: null,
              model: null,
            });
          } catch (audioErr) {
            logger.warn(
              "Failed to save audio for failed transcription",
              { error: audioErr.message },
              "audio"
            );
          }
        }
        this.lastAudioBlob = null;
        this.lastAudioMetadata = null;
      }
    } catch (error) {
      logger.error(
        "Failed to save failed transcription record",
        { error: error.message },
        "audio"
      );
    }
  }

  async saveDiscardedTranscription(blob, durationSeconds, analyticsOccurredAt = null) {
    let savedId = null;
    try {
      const result = await window.electronAPI.saveTranscription("", null, {
        status: "discarded",
        routeKind: this.translationRequested ? "translation" : null,
        ...(analyticsOccurredAt ? { analyticsOccurredAt } : {}),
      });
      if (!result?.id) return;
      savedId = result.id;

      if (blob) {
        const durationMs = durationSeconds ? Math.round(durationSeconds * 1000) : null;
        const arrayBuffer = await blob.arrayBuffer();
        await window.electronAPI.saveTranscriptionAudio(savedId, arrayBuffer, {
          durationMs,
          provider: null,
          model: null,
        });
      }

      syncService.debouncedPush("transcription", savedId);
    } catch (error) {
      logger.error(
        "Failed to save discarded transcription record",
        { error: error.message },
        "audio"
      );
      if (savedId != null) {
        try {
          await window.electronAPI.deleteTranscription(savedId);
        } catch (cleanupError) {
          logger.warn(
            "Failed to clean up discarded row after audio save failure",
            { error: cleanupError.message },
            "audio"
          );
        }
      }
    }
  }

  async recoverInterruptedRecordings(errorMessage) {
    let recordings;
    try {
      recordings = await takeInterruptedRecordings();
    } catch (error) {
      logger.warn("Failed to read interrupted recordings", { error: error.message }, "audio");
      return;
    }
    const { dataRetentionEnabled, audioRetentionDays } = getEffectiveRetentionPreferences();
    const keepAudio = dataRetentionEnabled && audioRetentionDays > 0;
    for (const recording of recordings) {
      if (!keepAudio || (await this._saveInterruptedRecording(recording, errorMessage))) {
        recording.discard();
      }
    }
  }

  async _saveInterruptedRecording({ segments, startedAt, durationMs, routeKind }, errorMessage) {
    let audio;
    try {
      audio = await this.mergeRecordedSegments(segments);
    } catch (error) {
      logger.warn("Failed to merge interrupted recording", { error: error.message }, "audio");
      audio = this.getLargestRecordedSegment(segments);
    }
    if (!audio) return true;

    let savedId = null;
    try {
      const result = await window.electronAPI.saveTranscription("", null, {
        status: "failed",
        errorMessage,
        errorCode: "CRASH_RECOVERY",
        routeKind,
        analyticsOccurredAt: new Date(startedAt).toISOString(),
      });
      savedId = result?.id ?? null;
      if (savedId === null) return false;
      const audioResult = await window.electronAPI.saveTranscriptionAudio(
        savedId,
        await audio.arrayBuffer(),
        { durationMs, provider: null, model: null }
      );
      if (!audioResult?.success) throw new Error("Failed to save recovered audio");
      syncService.debouncedPush("transcription", savedId);
      logger.info("Recovered interrupted recording", { id: savedId, durationMs }, "audio");
      return true;
    } catch (error) {
      logger.error("Failed to save interrupted recording", { error: error.message }, "audio");
      if (savedId !== null) {
        await window.electronAPI.deleteTranscription(savedId).catch(() => {});
      }
      return false;
    }
  }

  getState() {
    return {
      isRecording: this.isRecording,
      isProcessing: this.isProcessing,
      isStreaming: this.isStreaming,
      isPreparing: this.preparedMicCapture.active,
      isStreamingStartInProgress: this.streamingStartInProgress,
      isFinalizingStreaming: Boolean(this._streamingStopPromise),
      micCaptureStatus: this.micCaptureStatus,
    };
  }

  cleanup() {
    this._nimiPreview?.close();
    this._nimiPreview = null;
    this._processingCancellationGeneration += 1;
    this._activeProcessingPipeline?.controller.abort();
    this.micRecovery.stop();
    this._unsubscribeSettings?.();
    this.preparedMicCapture.cancel();
    this._closeBatchPcmTap();
    this.micStreamHold.drop();
    this.lastAudioBlob = null;
    this.lastAudioMetadata = null;
    const recorder = this.mediaRecorder;
    const stoppedByCancel =
      recorder?.state === "recording" && !this._rotatingBatchRecorder && this.cancelRecording();
    if (!stoppedByCancel) {
      recorder?.stream?.getTracks().forEach((track) => track.stop());
    }
    if (this.persistentAudioContext && this.persistentAudioContext.state !== "closed") {
      this.persistentAudioContext.close().catch(() => {});
      this.persistentAudioContext = null;
      this.workletModuleLoaded = false;
    }
    if (this.workletBlobUrl) {
      URL.revokeObjectURL(this.workletBlobUrl);
      this.workletBlobUrl = null;
    }
    this.onStateChange = null;
    this.onError = null;
    this.onTranscriptionComplete = null;
    this.onPartialTranscript = null;
    this.onStreamingCommit = null;
    if (this._onApiKeyChanged) {
      window.removeEventListener("api-key-changed", this._onApiKeyChanged);
    }
    if (this._onDeviceChange) {
      navigator.mediaDevices?.removeEventListener?.("devicechange", this._onDeviceChange);
    }
  }

  shouldShowPreviewCleanupState() {
    const settings = getSettings();
    return settings.useCleanupModel || this.translationRequested || this.voiceAgentRequested;
  }

  async cleanupPreview({ dismiss = false, showCleanup = false } = {}) {
    this._nimiPreview?.close();
    this._nimiPreview = null;
    if (dismiss) return window.electronAPI?.dismissDictationPreview?.();
    return window.electronAPI?.stopDictationPreview?.({ showCleanup });
  }
}

export default AudioManager;
