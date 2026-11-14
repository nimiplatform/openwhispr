import {
  readNimiAIConfig,
  invokeNimiBusiness,
  NIMI_AI_CONFIG_CHANGED_EVENT,
} from "../../services/nimiClient";
import React, { useState, useRef, useEffect } from "react";
import { NIMI_USER_CANCEL } from "../../services/nimiRequest";
import { useTranslation } from "react-i18next";
import {
  Upload,
  FileAudio,
  X,
  AlertCircle,
  ArrowRight,
  FolderOpen,
  Plus,
  Settings,
  Link2,
  Users,
} from "../icons";
import { useShallow } from "zustand/react/shallow";
import { Button } from "../ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "../ui/pageWidth";
import { CARD_SURFACE_CLASS } from "../ui/surfaces";
import { GRADIENT_CIRCLE } from "../ui/gradientCircle";
import { Toggle } from "../ui/toggle";
import EmptyStateCard from "../ui/EmptyStateCard";
import { cn } from "../lib/utils";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "../ui/dialog";
import { Input } from "../ui/input";
import type { FolderItem } from "../../types/electron";
import {
  findDefaultFolder,
  findVideosFolder,
  DOWNLOAD_ERROR_KEYS,
  transcriptionErrorKey,
  MEETINGS_FOLDER_NAME,
} from "./shared";
import { useAuth } from "../../hooks/useAuth";
import { useUsage } from "../../hooks/useUsage";
import { useSettings } from "../../hooks/useSettings";
import { requestSignIn } from "../../utils/requestSignIn";
import { describeProviderError } from "../../utils/describeProviderError";
import {
  getAllReasoningModels,
  getBatchTranscriptionModel,
  getParakeetModelInfo,
  getTranscriptionProviders,
  isSherpaLocalProvider,
} from "../../models/ModelRegistry";
import {
  useSettingsStore,
  selectIsCloudCleanupMode,
  selectPolicyEffectiveSettings,
  selectResolvedUploadTranscription,
  getSettings,
} from "../../stores/settingsStore";
import { useBatchQueue } from "../../stores/batchQueueStore";
import type { TranscribeOptions } from "../../stores/batchQueueStore";
import {
  transcribeFileWithSpeakers,
  getTranscriptionApiKey,
} from "../../services/fileTranscription";
import type {
  FileTranscriptionConfig,
  FileTranscriptionResult,
  DiarizationSettings,
} from "../../services/fileTranscription";
import { MAX_SPEAKER_COUNT } from "../../constants/speakerDetection.json";
import BatchQueueView from "./BatchQueueView";
import { generateNoteTitle } from "../../utils/generateTitle";
import { getBaseLanguageCode } from "../../utils/languageSupport";
import { isTranscriptionContextAllowed } from "../../stores/policyRules";
import { usePolicyStore } from "../../stores/policyStore";
import { usePolicySnapshot, useTranscriptionContextAllowed } from "../../hooks/usePolicy";
import { byokFileSizeLimit, resolveTranscriptionRoute } from "../../helpers/transcriptionRoute";
import { saveUploadNote, uploadTitleFallback } from "../../services/uploadNotes";
import { useManagedScopeResolution } from "../../stores/enterpriseIdentityStore";
import { isManagedTranscriptionActive } from "../../services/managedTranscription";
import { UploadCompleteWarnings, UploadModelSettingsButton } from "./UploadAudioFeedback";
import { isSupportedUploadFile, uploadFileUrlPattern } from "../../utils/uploadAudioFormats";
import { isRemoteWorkspace, workspace } from "../../remote/context";
import { chooseAudioFiles, stageAudioFiles } from "../../remote/files";
import { downloadAudio, releaseAudioSource } from "../../services/audioSource";
import type { TranscriptionFile } from "../../services/fileTranscription";

type UploadState = "idle" | "selected" | "downloading" | "transcribing" | "complete" | "error";

const CLOUD_FREE_MAX_FILE_SIZE = 25 * 1024 * 1024; // 25 MB — free plan cloud limit
const CLOUD_PRO_MAX_FILE_SIZE = 500 * 1024 * 1024; // 500 MB — pro plan cloud limit

const MAX_BATCH_URLS = 50;

// Every action on this page: the brand pill for the next step, a ghost pill beside it.
const PRIMARY_ACTION_CLASS = "rounded-full px-5 font-medium";
const SECONDARY_ACTION_CLASS = "rounded-full px-4";

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isYouTubeUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname;
    return host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com");
  } catch {
    return false;
  }
}

function parseBatchUrls(text: string): { valid: string[]; skipped: number } {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const line of lines) {
    try {
      const parsed = new URL(line);
      const httpsOk = parsed.protocol === "https:";
      const httpYoutubeOk = parsed.protocol === "http:" && isYouTubeUrl(line);
      if ((httpsOk || httpYoutubeOk) && !seen.has(line)) {
        seen.add(line);
        valid.push(line);
      }
    } catch {
      // invalid line, counted as skipped
    }
  }
  const capped = valid.slice(0, MAX_BATCH_URLS);
  return { valid: capped, skipped: lines.length - capped.length };
}

interface UploadAudioViewProps {
  onNoteCreated?: (noteId: number, folderId: number | null) => void;
  onOpenSettings?: (section: string) => void;
}

export default function UploadAudioView({ onNoteCreated, onOpenSettings }: UploadAudioViewProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<UploadState>("idle");
  const [file, setFile] = useState<{
    name: string;
    path: string;
    fileId?: string;
    size: string;
    sizeBytes: number;
    fromUrl?: boolean;
    durationSeconds?: number | null;
  } | null>(null);
  useEffect(() => {
    if (!file?.fileId) return;
    const captured = workspace(),
      fileId = file.fileId;
    return () => {
      void captured.releaseUpload(fileId).catch(() => undefined);
    };
  }, [file?.fileId]);
  const [result, setResult] = useState<string | null>(null);
  const [partialWarning, setPartialWarning] = useState<{ failed: number; total: number } | null>(
    null
  );
  const [diarizationWarning, setDiarizationWarning] = useState(false);
  const [speakerMatchingWarning, setSpeakerMatchingWarning] = useState(false);
  const [noteId, setNoteId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [progress, setProgress] = useState(0);
  const progressRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [chunkProgress, setChunkProgress] = useState<{
    chunksTotal: number;
    chunksCompleted: number;
  } | null>(null);
  const progressCleanupRef = useRef<(() => void) | null>(null);
  const runIdRef = useRef(0);
  const activeRequestIdRef = useRef<string | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const urlDownloadActiveRef = useRef(false);

  const [urlInput, setUrlInput] = useState("");
  const [downloadProgress, setDownloadProgress] = useState<{
    stage: string;
    percent: number;
    title?: string;
  } | null>(null);
  const [downloadedSource, setDownloadedSource] = useState<TranscriptionFile | null>(null);
  const downloadedSourceRef = useRef(downloadedSource);
  useEffect(() => {
    downloadedSourceRef.current = downloadedSource;
  }, [downloadedSource]);
  const [urlExpanded, setUrlExpanded] = useState(false);
  const [skippedNotice, setSkippedNotice] = useState<string | null>(null);
  const singleDownloadIdRef = useRef<string | null>(null);

  const batch = useBatchQueue();

  const [diarizationEnabled, setDiarizationEnabled] = useState(
    () => localStorage.getItem("uploadDiarizationEnabled") === "true"
  );
  // Earlier builds accepted decimals; a saved one would read as Auto.
  const [diarizationNumSpeakers, setDiarizationNumSpeakers] = useState<string>(() => {
    const saved = localStorage.getItem("uploadDiarizationNumSpeakers") || "";
    return /^\d+$/.test(saved) ? saved : "";
  });

  useEffect(() => {
    localStorage.setItem("uploadDiarizationEnabled", String(diarizationEnabled));
  }, [diarizationEnabled]);

  useEffect(() => {
    localStorage.setItem("uploadDiarizationNumSpeakers", diarizationNumSpeakers);
  }, [diarizationNumSpeakers]);

  const buildDiarizationSettings = async (): Promise<DiarizationSettings> => ({
    enabled: diarizationEnabled,
    numSpeakers: diarizationNumSpeakers ? Number(diarizationNumSpeakers) : null,
  });
  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [selectedFolderId, setSelectedFolderId] = useState<string>("");
  // Batch destination folder, deliberately separate from the single-flow one:
  // handleFolderChange moves the already-saved note when noteId is set.
  const [batchFolderId, setBatchFolderId] = useState<string>("");
  const [showNewFolderDialog, setShowNewFolderDialog] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");

  const [providerReady, setProviderReady] = useState<boolean | null>(null);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [providerRetry, setProviderRetry] = useState(0);

  const { isSignedIn } = useAuth();
  const usage = useUsage();
  // The server enforces the free-tier size limit regardless, so an unresolved
  // entitlement should not block a payer's upload.
  const isProUser = usage?.hasPaidAccessOptimistic ?? false;

  const apiKeys = useSettings();
  const {
    openaiApiKey,
    groqApiKey,
    xaiApiKey,
    mistralApiKey,
    geminiApiKey,
    tinfoilApiKey,
    deepgramApiKey,
    assemblyaiApiKey,
    customTranscriptionApiKey,
  } = apiKeys;
  const policyState = usePolicySnapshot();

  const {
    useLocalWhisper,
    whisperModel,
    localTranscriptionProvider,
    parakeetModel,
    cohereModel,
    cloudTranscriptionProvider,
    cloudTranscriptionModel,
    cloudTranscriptionBaseUrl,
    cloudTranscriptionMode,
    transcriptionMode,
    remoteTranscriptionUrl,
    remoteTranscriptionModel,
  } = useSettingsStore(
    useShallow((settings) =>
      selectResolvedUploadTranscription(selectPolicyEffectiveSettings(settings, policyState))
    )
  );
  const uploadAllowedByPolicy = useTranscriptionContextAllowed("upload");

  const setUploadTranscriptionMode = useSettingsStore((s) => s.setUploadTranscriptionMode);
  const setUploadCloudTranscriptionMode = useSettingsStore(
    (s) => s.setUploadCloudTranscriptionMode
  );
  const setUploadUseLocalWhisper = useSettingsStore((s) => s.setUploadUseLocalWhisper);

  const cortiClientId = useSettingsStore((s) => s.cortiClientId);
  const cortiClientSecret = useSettingsStore((s) => s.cortiClientSecret);
  const cortiEnvironment = useSettingsStore((s) => s.cortiEnvironment);
  const cortiTenant = useSettingsStore((s) => s.cortiTenant);
  const preferredLanguage = useSettingsStore((s) => s.preferredLanguage);
  const isCloudCleanup = useSettingsStore((settings) =>
    selectIsCloudCleanupMode(selectPolicyEffectiveSettings(settings, policyState))
  );
  const effectiveCleanupModel = useSettingsStore((settings) => {
    const effectiveSettings = selectPolicyEffectiveSettings(settings, policyState);
    return selectIsCloudCleanupMode(effectiveSettings) ? "" : effectiveSettings.cleanupModel;
  });
  const useCleanupModel = useSettingsStore((s) => s.useCleanupModel);
  const enterpriseTranscriptionSetupMode = useSettingsStore(
    (s) => s.enterpriseTranscriptionSetupMode
  );
  const managedActive =
    useManagedScopeResolution("transcription", enterpriseTranscriptionSetupMode).kind === "managed";

  const isOpenWhisprCloud =
    isSignedIn && cloudTranscriptionMode === "openwhispr" && !useLocalWhisper;

  // Mode detection
  const isSelfHosted = transcriptionMode === "self-hosted" && !useLocalWhisper;
  const isByok = !useLocalWhisper && !isOpenWhisprCloud;

  useEffect(() => {
    return () => {
      if (progressRef.current) clearInterval(progressRef.current);
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadAbortRef.current?.abort();
      if (urlDownloadActiveRef.current) {
        window.electronAPI.cancelUrlDownload();
      }
      if (downloadedSourceRef.current) {
        void releaseAudioSource(downloadedSourceRef.current).catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    // Uploads and URL downloads are a personal flow: scope the folder list
    // (and the by-name "Videos" destination lookup) to the private space so a
    // same-named team folder can never capture them.
    let cancelled = false;
    const loadFolders = async () => {
      try {
        const spaces = (await window.electronAPI.getSpaces?.()) ?? [];
        const privateSpace = spaces.find((space) => space.kind === "private");
        const items = (await window.electronAPI.getFolders?.(privateSpace?.id ?? null)) ?? [];
        if (cancelled) return;
        setFolders(items);
        const personal = findDefaultFolder(items);
        if (personal) {
          setSelectedFolderId(String(personal.id));
          setBatchFolderId(String(personal.id));
        }
      } catch (error) {
        if (!cancelled) console.error("Failed to load upload folders:", error);
      }
    };
    void loadFolders();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let canceled = false;
    let request = 0;
    let controller: AbortController | undefined;
    const refresh = async () => {
      const currentRequest = ++request;
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      try {
        const snapshot = await readNimiAIConfig(signal);
        if (!canceled && currentRequest === request) {
          setProviderError(null);
          setProviderReady(
            snapshot.effectiveSelections.some(
              (selection) =>
                selection.capabilityContract === "audio.transcribe" && selection.state === "ready"
            )
          );
        }
      } catch (error) {
        if (!canceled && !signal.aborted && currentRequest === request) {
          setProviderReady(null);
          setProviderError(error instanceof Error ? error.message : String(error));
        }
      }
    };
    void refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener(NIMI_AI_CONFIG_CHANGED_EVENT, refresh);
    return () => {
      canceled = true;
      controller?.abort();
      window.removeEventListener("focus", refresh);
      window.removeEventListener(NIMI_AI_CONFIG_CHANGED_EVENT, refresh);
    };
  }, [providerRetry]);

  const getActiveModelLabel = (): string => t("nimi.modelsTitle");

  const buildTranscriptionConfig = (): FileTranscriptionConfig => ({
    language: getBaseLanguageCode(preferredLanguage) || "",
  });

  const generateTitle = async (text: string, signal?: AbortSignal): Promise<string> => {
    if (!useCleanupModel) return "";
    if (!getSettings().autoGenerateNoteTitle) return "";
    return generateNoteTitle(text, "", { signal });
  };

  const handleBrowse = async () => {
    if (isRemoteWorkspace) {
      try {
        const files = await chooseAudioFiles();
        if (files.length === 1 && !batch.isProcessing && !batch.hasQueue) {
          setFile({ ...files[0], size: formatFileSize(files[0].sizeBytes) });
          setState("selected");
          setError(null);
        } else if (files.length) batch.addFiles(files);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
      return;
    }
    const res = await window.electronAPI.selectAudioFile({ multiple: true });
    if (res.canceled) return;

    const filePaths: string[] = res.filePaths || (res.filePath ? [res.filePath] : []);
    if (filePaths.length === 0) return;

    // While a batch runs (or a queue exists), new files join the queue.
    if (filePaths.length === 1 && !batch.isProcessing && !batch.hasQueue) {
      const fp = filePaths[0];
      const name = fp.split(/[/\\]/).pop() || "audio";
      const sizeBytes = (await window.electronAPI.getFileSize?.(fp)) ?? 0;
      setFile({ name, path: fp, size: sizeBytes ? formatFileSize(sizeBytes) : "", sizeBytes });
      setState("selected");
      setError(null);
      return;
    }

    const items: Array<{ name: string; path: string; sizeBytes: number }> = [];
    for (const fp of filePaths) {
      const name = fp.split(/[/\\]/).pop() || "audio";
      const sizeBytes = (await window.electronAPI.getFileSize?.(fp)) ?? 0;
      items.push({ name, path: fp, sizeBytes });
    }
    batch.addFiles(items);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;
    if (isRemoteWorkspace) {
      try {
        const staged = await stageAudioFiles(Array.from(files));
        if (!mountedRef.current) {
          const captured = workspace();
          await Promise.allSettled(staged.map((file) => captured.releaseUpload(file.fileId)));
          return;
        }
        if (staged.length === 1 && !batch.isProcessing && !batch.hasQueue) {
          setFile({ ...staged[0], size: formatFileSize(staged[0].sizeBytes) });
          setState("selected");
          setError(null);
        } else batch.addFiles(staged);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
      return;
    }

    const validFiles: Array<{ name: string; path: string; sizeBytes: number }> = [];
    const skippedNames: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!isSupportedUploadFile(f.name)) {
        skippedNames.push(f.name);
        continue;
      }
      const filePath = window.electronAPI.getPathForFile(f);
      if (filePath) {
        validFiles.push({ name: f.name, path: filePath, sizeBytes: f.size });
      }
    }

    setSkippedNotice(
      skippedNames.length > 0
        ? t("notes.upload.unsupportedFiles", { names: skippedNames.join(", ") })
        : null
    );
    if (validFiles.length === 0) return;

    if (validFiles.length === 1 && !batch.isProcessing && !batch.hasQueue) {
      const f = validFiles[0];
      setFile({
        name: f.name,
        path: f.path,
        size: formatFileSize(f.sizeBytes),
        sizeBytes: f.sizeBytes,
      });
      setState("selected");
      setError(null);
    } else {
      batch.addFiles(validFiles);
    }
  };

  const reset = () => {
    if (file?.fileId)
      void workspace()
        .releaseUpload(file.fileId)
        .catch(() => undefined);
    if (progressRef.current) clearInterval(progressRef.current);
    if (progressCleanupRef.current) progressCleanupRef.current();
    progressCleanupRef.current = null;
    if (downloadedSource) {
      void releaseAudioSource(downloadedSource).catch(() => {});
      setDownloadedSource(null);
    }
    setState("idle");
    setFile(null);
    setResult(null);
    setPartialWarning(null);
    setDiarizationWarning(false);
    setSpeakerMatchingWarning(false);
    setNoteId(null);
    setError(null);
    setProgress(0);
    setChunkProgress(null);
    setUrlInput("");
    setDownloadProgress(null);
    setSkippedNotice(null);
    const personal = findDefaultFolder(folders);
    if (personal) setSelectedFolderId(String(personal.id));
  };

  const cancelTranscription = () => {
    uploadAbortRef.current?.abort(NIMI_USER_CANCEL);
    activeRequestIdRef.current = null;
    runIdRef.current++;
    reset();
  };
  const handleTranscribe = async () => {
    if (!file || batch.isProcessing) return;
    if (
      !isManagedTranscriptionActive() &&
      !isTranscriptionContextAllowed(usePolicyStore.getState(), getSettings(), "upload")
    ) {
      setError(t("common.managedByOrg"));
      return;
    }
    const currentFile = file;
    const currentTempSource = downloadedSource;
    const runId = ++runIdRef.current;
    const requestId = crypto.randomUUID();
    activeRequestIdRef.current = requestId;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setState("transcribing");
    setError(null);
    setProgress(0);
    setChunkProgress(null);
    setDiarizationWarning(false);
    setSpeakerMatchingWarning(false);

    progressCleanupRef.current =
      window.electronAPI.onUploadTranscriptionProgress?.((data) => {
        if (data.requestId !== requestId || !data.chunksTotal) return;
        setChunkProgress({ chunksTotal: data.chunksTotal, chunksCompleted: data.chunksCompleted });
        setProgress((data.chunksCompleted / data.chunksTotal) * 90);
      }) ?? null;

    try {
      const diarization = await buildDiarizationSettings();
      const res: FileTranscriptionResult = await transcribeFileWithSpeakers(
        currentFile.fileId ? { fileId: currentFile.fileId } : currentFile.path,
        buildTranscriptionConfig(),
        diarization,
        currentFile.durationSeconds,
        { requestId, timestamps: true, signal: controller.signal }
      );

      if (runId !== runIdRef.current) return;

      if (progressRef.current) clearInterval(progressRef.current);
      if (progressCleanupRef.current) progressCleanupRef.current();
      progressCleanupRef.current = null;

      if (res.success && res.text) {
        setProgress(100);
        setResult(res.text);
        setPartialWarning(
          res.failedChunks && res.totalChunks
            ? { failed: res.failedChunks, total: res.totalChunks }
            : null
        );
        setDiarizationWarning(!!res.diarizationWarning);
        setSpeakerMatchingWarning(!!res.speakerMatchingWarning);

        let title: string;
        if (currentFile.fromUrl) {
          title = currentFile.name;
        } else {
          const aiTitle = await generateTitle(res.text, controller.signal);
          controller.signal.throwIfAborted();
          if (runId !== runIdRef.current) return;
          title = aiTitle || uploadTitleFallback(res.text, currentFile.name);
        }

        const noteRes = await saveUploadNote({
          title,
          requestId,
          signal: controller.signal,
          text: res.text,
          sourceName: currentFile.name,
          folderId: selectedFolderId ? Number(selectedFolderId) : null,
          diarization,
          durationSeconds: res.durationSeconds,
          segments: res.segments,
        });
        if (runId !== runIdRef.current) return;
        if (!noteRes.success || !noteRes.note)
          throw new Error(t("notes.upload.transcriptionFailed"));
        setNoteId(noteRes.note.id);
        if (currentTempSource) {
          void releaseAudioSource(currentTempSource).catch(() => {});
          setDownloadedSource(null);
        }
        setState("complete");
      } else {
        setProgress(0);
        const errorKey = transcriptionErrorKey(res);
        setError(
          errorKey
            ? t(`notes.upload.${errorKey}`)
            : res.messageKey
              ? describeProviderError({ ...res, message: res.error }, t).description
              : res.error || t("notes.upload.transcriptionFailed")
        );
        setState("error");
      }
    } catch (err) {
      if (
        runId !== runIdRef.current &&
        !(err as { audioCancellationFailed?: boolean })?.audioCancellationFailed
      )
        return;
      if (progressRef.current) clearInterval(progressRef.current);
      if (progressCleanupRef.current) progressCleanupRef.current();
      progressCleanupRef.current = null;
      setProgress(0);
      const errorKey = transcriptionErrorKey(err);
      if (errorKey) {
        setError(t(`notes.upload.${errorKey}`));
      } else {
        setError(
          err instanceof Error
            ? describeProviderError(err, t).description
            : t("notes.upload.errorOccurred")
        );
      }
      setState("error");
    } finally {
      if (activeRequestIdRef.current === requestId) activeRequestIdRef.current = null;
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      void invokeNimiBusiness("openwhispr.ai.detach", { requestId }).catch(() => {});
    }
  };

  const handleUrlSubmit = async () => {
    const trimmed = urlInput.trim();
    if (!trimmed) return;

    // While a batch runs (or a queue exists), submitted URLs join the queue.
    if (batch.isProcessing || batch.hasQueue) {
      handleBatchUrlSubmit();
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      setError(t("notes.upload.urlInvalid"));
      setState("error");
      return;
    }

    // Main enforces HTTPS for direct downloads (YouTube http URLs get coerced),
    // so reject here instead of surfacing a misleading late failure.
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isYouTubeUrl(trimmed))) {
      setError(t("notes.upload.urlInvalid"));
      setState("error");
      return;
    }

    setState("downloading");
    setError(null);
    setDownloadProgress({ stage: "resolving", percent: 0 });

    const downloadId = crypto.randomUUID();
    singleDownloadIdRef.current = downloadId;
    const cleanupProgress = window.electronAPI.onUrlDownloadProgress?.((data) => {
      if (data.downloadId && data.downloadId !== downloadId) return;
      setDownloadProgress(data);
    });

    urlDownloadActiveRef.current = true;
    try {
      const res = await downloadAudio(trimmed, downloadId);

      if (!mountedRef.current) {
        // Unmounted mid-download: nothing owns the temp file anymore, delete it.
        if (res.success) void releaseAudioSource(res.source).catch(() => {});
        return;
      }

      if (!res.success) {
        const fail = res as { success: false; error: string; code?: string };
        if (fail.code === "DOWNLOAD_CANCELLED") {
          setState("idle");
          return;
        }
        const key = DOWNLOAD_ERROR_KEYS[fail.code || ""];
        setError(
          key ? t(`notes.upload.${key}`) : fail.error || t("notes.upload.urlDownloadFailed")
        );
        setState("error");
        return;
      }

      setDownloadedSource(res.source);
      setFile({
        name: res.title,
        path: typeof res.source === "string" ? res.source : "",
        ...(typeof res.source === "string" ? {} : { fileId: res.source.fileId }),
        size: formatFileSize(res.sizeBytes),
        sizeBytes: res.sizeBytes,
        fromUrl: true,
        durationSeconds: res.durationSeconds,
      });
      const videosFolder = findVideosFolder(folders);
      if (videosFolder) setSelectedFolderId(String(videosFolder.id));
      setState("selected");
    } catch (e) {
      setError(e instanceof Error ? e.message : t("notes.upload.urlDownloadFailed"));
      setState("error");
    } finally {
      urlDownloadActiveRef.current = false;
      singleDownloadIdRef.current = null;
      cleanupProgress?.();
      setDownloadProgress(null);
    }
  };

  // Retry re-runs whatever failed: a selected file's transcription, or the URL download.
  const handleRetry = () => {
    if (file) {
      handleTranscribe();
    } else if (urlInput.trim()) {
      handleUrlSubmit();
    } else {
      reset();
    }
  };

  const handleCancelDownload = () => {
    window.electronAPI.cancelUrlDownload(singleDownloadIdRef.current ?? undefined);
  };

  const handleBatchUrlSubmit = () => {
    const { valid, skipped } = parseBatchUrls(urlInput);
    if (valid.length > 0) {
      batch.addUrls(valid);
      // Same default the single-URL flow applies; the selector stays editable.
      if (!batchFolderId) {
        const videosFolder = findVideosFolder(folders);
        if (videosFolder) setBatchFolderId(String(videosFolder.id));
      }
      setUrlInput("");
      setUrlExpanded(false);
    }
    setSkippedNotice(skipped > 0 ? t("notes.upload.urlsSkipped", { n: skipped }) : null);
  };

  const startBatchProcessing = async () => {
    if (state === "downloading" || state === "transcribing") return;
    if (
      !isManagedTranscriptionActive() &&
      !isTranscriptionContextAllowed(usePolicyStore.getState(), getSettings(), "upload")
    ) {
      setSkippedNotice(t("common.managedByOrg"));
      return;
    }
    setSkippedNotice(null);

    const transcribeOpts: TranscribeOptions = {
      transcription: buildTranscriptionConfig(),
      folderId: batchFolderId ? Number(batchFolderId) : null,
      generateTitle: async (text) => (await generateTitle(text)) || null,
    };

    batch.processQueue(transcribeOpts, await buildDiarizationSettings());
  };

  const handleCreateFolder = async () => {
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    const res = await window.electronAPI.createFolder(trimmed);
    if (res.success && res.folder) {
      setFolders((prev) => [...prev, res.folder!]);
      const newId = String(res.folder.id);
      setSelectedFolderId(newId);
      if (noteId != null) {
        window.electronAPI.updateNote(noteId, { folder_id: res.folder.id });
      }
    }
    setNewFolderName("");
    setShowNewFolderDialog(false);
  };

  const handleFolderChange = (val: string) => {
    if (val === "__create_new__") {
      setShowNewFolderDialog(true);
      return;
    }
    setSelectedFolderId(val);
    if (noteId != null) {
      window.electronAPI.updateNote(noteId, { folder_id: Number(val) });
    }
  };

  const getTranscribingLabel = (): string => t("agentMode.input.transcribing");

  return (
    <div className="flex flex-col items-center h-full overflow-y-auto">
      <div
        className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 py-8 shrink-0 my-auto")}
        style={{ animation: "float-up 0.4s ease-out" }}
      >
        {state === "idle" && providerError && (
          <div role="alert" className="mb-4 rounded-lg border border-destructive/30 p-3 text-sm">
            <p>{providerError}</p>
            <Button variant="ghost" onClick={() => setProviderRetry((value) => value + 1)}>
              {t("nimi.retry")}
            </Button>
          </div>
        )}
        {state === "idle" && providerReady === false && (
          <NoProviderView t={t} onOpenSettings={() => onOpenSettings?.("uploadTranscription")} />
        )}

        {state === "idle" && providerReady !== false && (
          <>
            <IdleView
              t={t}
              getActiveModelLabel={getActiveModelLabel}
              handleDrop={handleDrop}
              handleBrowse={handleBrowse}
              isDragOver={isDragOver}
              setIsDragOver={setIsDragOver}
              onOpenSettings={onOpenSettings}
            />

            <div className="my-5 flex items-center gap-3">
              <div className="h-px flex-1 bg-border/70 dark:bg-white/10" />
              <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground/70">
                {t("notes.upload.orDivider")}
              </span>
              <div className="h-px flex-1 bg-border/70 dark:bg-white/10" />
            </div>

            {urlExpanded ? (
              <div>
                <textarea
                  dir="ltr"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder={t("notes.upload.pasteUrls")}
                  rows={4}
                  className="w-full resize-none rounded-2xl! px-4 py-3 text-sm placeholder:text-foreground/45"
                  autoFocus
                />
                <div className="mt-3 flex items-center justify-end gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setUrlExpanded(false);
                      setUrlInput("");
                    }}
                    className={SECONDARY_ACTION_CLASS}
                  >
                    {t("notes.upload.cancel")}
                  </Button>
                  <Button
                    size="sm"
                    onClick={handleBatchUrlSubmit}
                    disabled={!urlInput.trim()}
                    className={PRIMARY_ACTION_CLASS}
                  >
                    {t("notes.upload.addToQueue")}
                  </Button>
                </div>
              </div>
            ) : (
              <div dir="ltr" className="relative">
                {isYouTubeUrl(urlInput) ? (
                  <svg
                    viewBox="0 0 28 20"
                    className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-[14px] z-10 pointer-events-none"
                  >
                    <rect width="28" height="20" rx="4" fill="#FF0000" />
                    <polygon points="11,4 11,16 21,10" fill="white" />
                  </svg>
                ) : uploadFileUrlPattern.test(urlInput) ? (
                  <FileAudio
                    size={16}
                    className="absolute left-4 top-1/2 -translate-y-1/2 text-foreground/45 z-10 pointer-events-none"
                  />
                ) : (
                  <Link2
                    size={16}
                    className="absolute left-4 top-1/2 -translate-y-1/2 text-foreground/45 z-10 pointer-events-none"
                  />
                )}
                <input
                  dir="ltr"
                  type="url"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleUrlSubmit();
                    }
                  }}
                  onFocus={() => {
                    if (urlInput.includes("\n")) setUrlExpanded(true);
                  }}
                  onPaste={(e) => {
                    const pasted = e.clipboardData.getData("text");
                    if (pasted.includes("\n")) {
                      e.preventDefault();
                      setUrlInput(pasted);
                      setUrlExpanded(true);
                    }
                  }}
                  placeholder={t("notes.upload.urlPlaceholder")}
                  className="h-11 w-full rounded-full! pl-11 pr-12 text-sm placeholder:text-foreground/45"
                />
                <button
                  onClick={handleUrlSubmit}
                  disabled={!urlInput.trim()}
                  aria-label={t("notes.upload.urlSubmit")}
                  className={cn(
                    "absolute right-1.5 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-full transition-[filter,transform] duration-100",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30",
                    urlInput.trim()
                      ? cn(GRADIENT_CIRCLE, "hover:brightness-110 active:scale-95")
                      : "bg-muted text-muted-foreground"
                  )}
                >
                  <ArrowRight size={16} />
                </button>
              </div>
            )}
          </>
        )}

        {skippedNotice && <p className="mt-2 text-center text-xs text-warning">{skippedNotice}</p>}

        {batch.hasQueue && (
          <div className="mt-5">
            <BatchQueueView
              queue={batch.queue}
              completedCount={batch.completedCount}
              failedCount={batch.failedCount}
              totalCount={batch.totalCount}
              isProcessing={batch.isProcessing}
              onRemoveItem={batch.removeItem}
              onCancelAll={batch.cancelAll}
              onClearQueue={() => {
                setSkippedNotice(null);
                batch.clearQueue();
              }}
              onOpenNote={(noteId) =>
                onNoteCreated?.(noteId, batchFolderId ? Number(batchFolderId) : null)
              }
            />

            {!batch.isProcessing && batch.queue.some((i) => i.status === "queued") && (
              <div className="mt-4 flex flex-col items-center gap-3">
                {folders.length > 0 && (
                  <FolderSelect
                    t={t}
                    folders={folders}
                    value={batchFolderId}
                    onChange={setBatchFolderId}
                  />
                )}
                <Button
                  onClick={startBatchProcessing}
                  disabled={
                    !uploadAllowedByPolicy || state === "downloading" || state === "transcribing"
                  }
                  className={PRIMARY_ACTION_CLASS}
                >
                  {t("notes.upload.transcribe")}
                </Button>
              </div>
            )}
          </div>
        )}

        {state === "selected" && file && (
          <SelectedView
            t={t}
            file={file}
            getActiveModelLabel={getActiveModelLabel}
            reset={reset}
            handleTranscribe={handleTranscribe}
            transcribeDisabled={batch.isProcessing || !uploadAllowedByPolicy}

            onOpenSettings={onOpenSettings}
          />
        )}

        {state === "downloading" && downloadProgress && (
          <div
            className={cn(CARD_SURFACE_CLASS, "flex flex-col items-center px-6 py-10 text-center")}
            style={{ animation: "float-up 0.3s ease-out" }}
          >
            <ProgressWaveform />
            <ProgressBar
              percent={
                downloadProgress.stage === "downloading" && downloadProgress.percent
                  ? downloadProgress.percent
                  : null
              }
            />
            <p className="text-[15px] font-medium text-foreground">
              {downloadProgress.stage === "resolving"
                ? t("notes.upload.urlResolving")
                : t("notes.upload.urlDownloading")}
            </p>

            {downloadProgress.title && (
              <p
                dir="auto"
                className="mt-1 w-full max-w-sm truncate text-[13px] text-muted-foreground"
              >
                {downloadProgress.title}
              </p>
            )}

            <Button
              variant="ghost"
              size="sm"
              onClick={handleCancelDownload}
              className={cn(SECONDARY_ACTION_CLASS, "mt-5")}
            >
              {t("notes.upload.urlCancelDownload")}
            </Button>
          </div>
        )}

        {state === "transcribing" && (
          <TranscribingView
            t={t}
            progress={progress}
            getTranscribingLabel={getTranscribingLabel}
            file={file}
            chunkProgress={chunkProgress}
            onCancel={cancelTranscription}
          />
        )}

        {state === "complete" && result && (
          <CompleteView
            t={t}
            result={result}
            partialWarning={partialWarning}
            diarizationWarning={diarizationWarning}
            speakerMatchingWarning={speakerMatchingWarning}
            folders={folders}
            selectedFolderId={selectedFolderId}
            handleFolderChange={handleFolderChange}
            noteId={noteId}
            onNoteCreated={onNoteCreated}
            reset={reset}
          />
        )}

        {state === "error" && error && (
          <ErrorView t={t} error={error} reset={reset} onRetry={handleRetry} />
        )}

        {(state === "idle" || state === "selected") && (
          <div
            className={cn(
              CARD_SURFACE_CLASS,
              "mt-5 divide-y divide-border/60 dark:divide-white/10"
            )}
          >
            <div className="flex items-center gap-4 px-5 py-4">
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <Users size={16} className="mt-0.5 shrink-0 text-foreground/45" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">
                    {t("notes.upload.speakerDetection")}
                  </p>
                  <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">
                    {t("notes.upload.speakerDetectionDescription")}
                  </p>
                </div>
              </div>
              <Toggle
                checked={diarizationEnabled}
                ariaLabel={t("notes.upload.speakerDetection")}
                onChange={(next) => setDiarizationEnabled(next)}
              />
            </div>

            {diarizationEnabled && (
              <div className="flex items-center gap-4 px-5 py-4">
                <div className="min-w-0 flex-1 ps-7">
                  <label
                    htmlFor="upload-num-speakers"
                    className="block text-sm font-medium text-foreground"
                  >
                    {t("notes.upload.numSpeakersLabel")}
                  </label>
                  <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">
                    {t("notes.upload.numSpeakersHint")}
                  </p>
                </div>
                <input
                  id="upload-num-speakers"
                  type="number"
                  min="2"
                  max={MAX_SPEAKER_COUNT}
                  step="1"
                  inputMode="numeric"
                  value={diarizationNumSpeakers}
                  onKeyDown={(e) => {
                    if ([".", ",", "e", "E", "+", "-"].includes(e.key)) e.preventDefault();
                  }}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (raw === "") {
                      setDiarizationNumSpeakers("");
                      return;
                    }
                    const n = Number(raw);
                    if (!Number.isInteger(n)) return;
                    setDiarizationNumSpeakers(String(Math.max(2, Math.min(MAX_SPEAKER_COUNT, n))));
                  }}
                  placeholder={t("notes.upload.numSpeakersPlaceholder")}
                  className="h-9 w-32 shrink-0 rounded-xl! px-3 text-sm placeholder:text-foreground/45 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                />
              </div>
            )}
          </div>
        )}
      </div>

      <Dialog open={showNewFolderDialog} onOpenChange={setShowNewFolderDialog}>
        <DialogContent className="sm:max-w-95">
          <DialogHeader>
            <DialogTitle>{t("notes.upload.newFolder")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground/50">
              {t("notes.upload.folderName")}
            </label>
            <Input
              dir="auto"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder={t("notes.folders.folderName")}
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Enter") handleCreateFolder();
              }}
            />
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => {
                setShowNewFolderDialog(false);
                setNewFolderName("");
              }}
            >
              {t("notes.upload.cancel")}
            </Button>
            <Button onClick={handleCreateFolder} disabled={!newFolderName.trim()}>
              {t("notes.upload.create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ProgressWaveform() {
  return (
    <div className="mb-6 flex h-10 items-end justify-center gap-[3px]" aria-hidden="true">
      {[0, 1, 2, 3, 4, 5, 6].map((i) => (
        <div
          key={i}
          className="w-[3px] origin-bottom rounded-full bg-primary/60"
          style={{
            height: "100%",
            animation: `waveform-bar ${0.8 + i * 0.12}s ease-in-out infinite`,
            animationDelay: `${i * 0.08}s`,
          }}
        />
      ))}
    </div>
  );
}

// null = size unknown (no content-length): pulse a full bar instead of sitting on an empty one.
function ProgressBar({ percent }: { percent: number | null }) {
  return (
    <div className="mb-4 h-1 w-full max-w-xs overflow-hidden rounded-full bg-foreground/8 dark:bg-white/10">
      <div
        className={cn(
          "h-full rounded-full bg-primary transition-[width] duration-500 ease-out",
          percent === null && "animate-pulse"
        )}
        style={{ width: `${percent === null ? 100 : Math.min(percent, 100)}%` }}
      />
    </div>
  );
}

interface NoProviderViewProps {
  t: (key: string, options?: Record<string, unknown>) => string;
  onOpenSettings: () => void;
}

function NoProviderView({ t, onOpenSettings }: NoProviderViewProps) {
  return (
    <EmptyStateCard
      icon={Settings}
      title={t("notes.upload.noProviderTitle")}
      description={t("notes.upload.noProviderDescription")}
      headingLevel={2}
      className="py-12"
    >
      <Button onClick={onOpenSettings} className={PRIMARY_ACTION_CLASS}>
        {t("notes.upload.noProviderAction")}
      </Button>
    </EmptyStateCard>
  );
}

interface IdleViewProps {
  t: (key: string, options?: Record<string, unknown>) => string;
  getActiveModelLabel: () => string;
  handleDrop: (e: React.DragEvent) => void;
  handleBrowse: () => void;
  isDragOver: boolean;
  setIsDragOver: (v: boolean) => void;
  onOpenSettings?: (section: string) => void;
}

function IdleView({
  t,
  getActiveModelLabel,
  handleDrop,
  handleBrowse,
  isDragOver,
  setIsDragOver,
  onOpenSettings,
}: IdleViewProps) {
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      handleBrowse();
    }
  };

  return (
    <>
      <div className="flex flex-col items-center gap-2 text-center">
        <h2 className="text-xl font-semibold tracking-tight text-foreground">
          {t("notes.upload.title")}
        </h2>
        <UploadModelSettingsButton
          label={t("notes.upload.using", { model: getActiveModelLabel() })}
          actionLabel={t("notes.upload.noProviderAction")}
          onOpenSettings={onOpenSettings}
          className="text-[13px] text-muted-foreground"
        />
      </div>

      <div
        role="button"
        tabIndex={0}
        aria-label={t("notes.upload.dropOrBrowse")}
        onDrop={handleDrop}
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragOver(true);
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          setIsDragOver(false);
        }}
        onClick={handleBrowse}
        onKeyDown={handleKeyDown}
        className={cn(
          "group mt-6 flex cursor-pointer flex-col items-center rounded-2xl border border-dashed px-6 py-12 text-center",
          "transition-[background-color,border-color,transform] duration-200",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30",
          isDragOver
            ? "scale-[1.01] border-primary/60 bg-primary/5 dark:bg-primary/10"
            : "border-border bg-card/50 hover:border-primary/40 hover:bg-primary/5 dark:border-white/15 dark:bg-surface-2/60 dark:hover:bg-primary/10"
        )}
        style={isDragOver ? { animation: "drag-pulse 1.5s ease-in-out infinite" } : undefined}
      >
        <span
          className={cn(
            "flex h-11 w-11 items-center justify-center rounded-xl transition-colors",
            isDragOver
              ? "bg-primary/15 text-primary"
              : "bg-surface-3 text-foreground/70 group-hover:text-primary"
          )}
        >
          <Upload size={20} />
        </span>
        <p
          className={cn(
            "mt-4 text-[15px] font-medium",
            isDragOver ? "text-primary" : "text-foreground"
          )}
        >
          {isDragOver ? t("notes.upload.dropToUpload") : t("notes.upload.dropOrBrowse")}
        </p>
        {!isDragOver && (
          <p className="mt-1 max-w-md text-[13px] leading-relaxed text-foreground/60">
            {t("notes.upload.supportedFormats")}
          </p>
        )}
      </div>
    </>
  );
}

interface SelectedViewProps {
  t: (key: string, options?: Record<string, unknown>) => string;
  file: { name: string; path: string; size: string; sizeBytes: number };
  getActiveModelLabel: () => string;
  reset: () => void;
  handleTranscribe: () => void;
  transcribeDisabled: boolean;
  onOpenSettings?: (section: string) => void;
}

function SelectedView({
  t,
  file,
  getActiveModelLabel,
  reset,
  handleTranscribe,
  transcribeDisabled,
  onOpenSettings,
}: SelectedViewProps) {
  return (
    <div className="flex flex-col gap-3" style={{ animation: "float-up 0.3s ease-out" }}>
      <div className={cn(CARD_SURFACE_CLASS, "flex items-center gap-4 p-4")}>
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary dark:bg-primary/15">
          <FileAudio size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <p dir="ltr" className="truncate text-sm font-medium text-foreground">
            {file.name}
          </p>
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
            {file.size && (
              <>
                <span className="shrink-0">{file.size}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <UploadModelSettingsButton
              label={getActiveModelLabel()}
              actionLabel={t("notes.upload.noProviderAction")}
              onOpenSettings={onOpenSettings}
              className="min-w-0 truncate text-start"
            />
          </div>
        </div>
        <button
          onClick={reset}
          aria-label={t("notes.upload.cancel")}
          className="flex size-8 shrink-0 items-center justify-center rounded-full text-foreground/45 transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
        >
          <X size={14} />
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
        <Button
          onClick={handleTranscribe}
          disabled={transcribeDisabled}
          className={PRIMARY_ACTION_CLASS}
        >
          {t("notes.upload.transcribe")}
        </Button>
        <Button variant="ghost" onClick={reset} className={SECONDARY_ACTION_CLASS}>
          {t("notes.upload.cancel")}
        </Button>
      </div>
    </div>
  );
}

interface TranscribingViewProps {
  t: (key: string, options?: Record<string, unknown>) => string;
  progress: number;
  getTranscribingLabel: () => string;
  file: { name: string; path: string; size: string; sizeBytes: number } | null;
  chunkProgress: { chunksTotal: number; chunksCompleted: number } | null;
  onCancel: () => void;
}

function TranscribingView({
  t,
  progress,
  getTranscribingLabel,
  file,
  chunkProgress,
  onCancel,
}: TranscribingViewProps) {
  const hasChunkInfo = chunkProgress !== null && chunkProgress.chunksTotal > 0;

  return (
    <div
      className={cn(CARD_SURFACE_CLASS, "flex flex-col items-center px-6 py-10 text-center")}
      style={{ animation: "float-up 0.3s ease-out" }}
    >
      <ProgressWaveform />
      <ProgressBar percent={progress} />

      <p className="text-[15px] font-medium text-foreground">{getTranscribingLabel()}</p>
      {hasChunkInfo ? (
        <p className="mt-1 text-[13px] text-muted-foreground">
          {t("notes.upload.chunkProgress", {
            completed: chunkProgress.chunksCompleted,
            total: chunkProgress.chunksTotal,
          })}
        </p>
      ) : null}
      {!hasChunkInfo && file ? (
        <p dir="ltr" className="mt-1 w-full max-w-sm truncate text-[13px] text-muted-foreground">
          {file.name}
        </p>
      ) : null}
      <Button
        variant="ghost"
        size="sm"
        onClick={onCancel}
        className={cn(SECONDARY_ACTION_CLASS, "mt-5")}
      >
        {t("notes.upload.cancelTranscription")}
      </Button>
    </div>
  );
}

interface FolderSelectProps {
  t: (key: string) => string;
  folders: FolderItem[];
  value: string;
  onChange: (val: string) => void;
  includeCreateNew?: boolean;
  className?: string;
}

function FolderSelect({
  t,
  folders,
  value,
  onChange,
  includeCreateNew,
  className,
}: FolderSelectProps) {
  return (
    <div className={cn("flex items-center justify-center gap-2", className)}>
      <FolderOpen size={14} className="shrink-0 text-muted-foreground" />
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="h-9 w-52 rounded-full px-3.5 text-sm [&>svg]:h-3.5 [&>svg]:w-3.5">
          <SelectValue placeholder={t("notes.upload.selectFolder")} />
        </SelectTrigger>
        <SelectContent>
          {folders.map((f) => {
            const isMeetings = f.name === MEETINGS_FOLDER_NAME && !!f.is_default;
            return (
              <SelectItem
                key={f.id}
                value={String(f.id)}
                disabled={isMeetings}
                className="text-sm py-1.5 ps-2.5 pe-7 rounded-md"
              >
                <span className="flex items-center gap-1.5">
                  <span dir="auto">{f.name}</span>
                  {isMeetings && (
                    <span className="text-[9px] uppercase tracking-wider text-foreground/45 font-medium">
                      {t("notes.folders.soon")}
                    </span>
                  )}
                </span>
              </SelectItem>
            );
          })}
          {includeCreateNew && (
            <>
              <SelectSeparator />
              <SelectItem value="__create_new__" className="text-sm py-1.5 ps-2.5 pe-7 rounded-md">
                <span className="flex items-center gap-1.5 text-primary">
                  <Plus size={12} />
                  {t("notes.upload.newFolder")}
                </span>
              </SelectItem>
            </>
          )}
        </SelectContent>
      </Select>
    </div>
  );
}

interface CompleteViewProps {
  t: (key: string, options?: Record<string, unknown>) => string;
  result: string;
  partialWarning: { failed: number; total: number } | null;
  diarizationWarning: boolean;
  speakerMatchingWarning: boolean;
  folders: FolderItem[];
  selectedFolderId: string;
  handleFolderChange: (val: string) => void;
  noteId: number | null;
  onNoteCreated?: (noteId: number, folderId: number | null) => void;
  reset: () => void;
}

function CompleteView({
  t,
  result,
  partialWarning,
  diarizationWarning,
  speakerMatchingWarning,
  folders,
  selectedFolderId,
  handleFolderChange,
  noteId,
  onNoteCreated,
  reset,
}: CompleteViewProps) {
  return (
    <div
      className={cn(CARD_SURFACE_CLASS, "flex flex-col items-center px-6 py-10 text-center")}
      style={{ animation: "float-up 0.3s ease-out" }}
    >
      <div className="relative w-12 h-12 mb-4">
        <svg className="w-12 h-12 -rotate-90" viewBox="0 0 36 36">
          <circle
            cx="18"
            cy="18"
            r="15"
            fill="none"
            strokeWidth="1.5"
            className="stroke-success/20"
          />
          <circle
            cx="18"
            cy="18"
            r="15"
            fill="none"
            strokeWidth="1.5"
            className="stroke-success"
            strokeDasharray="94.25"
            strokeLinecap="round"
            style={{ animation: "ring-fill 0.8s ease-out forwards" }}
          />
        </svg>
        <div className="absolute inset-0 flex items-center justify-center">
          <svg className="w-5 h-5 text-success" viewBox="0 0 24 24" fill="none">
            <path
              d="M5 13l4 4L19 7"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray="24"
              strokeDashoffset="24"
              style={{ animation: "draw-check 0.4s ease-out 0.5s forwards" }}
            />
          </svg>
        </div>
      </div>

      <p className="text-[15px] font-medium text-foreground">
        {t("notes.upload.transcriptionComplete")}
      </p>
      <p className="mt-1 max-w-md text-[13px] leading-relaxed text-muted-foreground line-clamp-2">
        {result.slice(0, 150)}
      </p>

      <UploadCompleteWarnings
        partialWarning={partialWarning}
        diarizationWarning={diarizationWarning}
        speakerMatchingWarning={speakerMatchingWarning}
        t={t}
      />

      {folders.length > 0 && (
        <FolderSelect
          t={t}
          folders={folders}
          value={selectedFolderId}
          onChange={handleFolderChange}
          includeCreateNew
          className="mt-5"
        />
      )}

      <div className="mt-5 flex items-center gap-2">
        {noteId != null && onNoteCreated && (
          <Button
            onClick={() =>
              onNoteCreated(noteId, selectedFolderId ? Number(selectedFolderId) : null)
            }
            className={PRIMARY_ACTION_CLASS}
          >
            {t("notes.upload.openNote")}
          </Button>
        )}
        <Button variant="ghost" onClick={reset} className={SECONDARY_ACTION_CLASS}>
          {t("notes.upload.uploadAnother")}
        </Button>
      </div>
    </div>
  );
}

interface ErrorViewProps {
  t: (key: string) => string;
  error: string;
  reset: () => void;
  onRetry: () => void;
}

function ErrorView({ t, error, reset, onRetry }: ErrorViewProps) {
  return (
    <div className="flex flex-col gap-4" style={{ animation: "float-up 0.3s ease-out" }}>
      <div className="flex items-start gap-3 rounded-2xl border border-destructive/20 bg-destructive/5 p-4 dark:bg-destructive/10">
        <AlertCircle size={16} className="mt-0.5 shrink-0 text-destructive" />
        <p className="flex-1 text-sm leading-relaxed text-destructive">{error}</p>
        <button
          onClick={reset}
          aria-label={t("common.close")}
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-foreground/45 transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
        >
          <X size={14} />
        </button>
      </div>

      <div className="flex items-center justify-center gap-2">
        <Button onClick={onRetry} className={PRIMARY_ACTION_CLASS}>
          {t("notes.upload.retry")}
        </Button>
        <Button variant="ghost" onClick={reset} className={SECONDARY_ACTION_CLASS}>
          {t("notes.upload.startOver")}
        </Button>
      </div>
    </div>
  );
}
