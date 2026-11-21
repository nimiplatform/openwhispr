import React, { Suspense, useState, useEffect, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "./ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { cn } from "./lib/utils";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "./ui/BidiInterpolatedText";
import { AlertTriangle } from "./icons";
import UpgradePrompt from "./UpgradePrompt";
import PostMigrationOnboarding from "./PostMigrationOnboarding";

import { ConfirmDialog, AlertDialog } from "./ui/dialog";
import { useDialogs } from "../hooks/useDialogs";
import { usePermissions } from "../hooks/usePermissions";
import { useSignOut } from "../hooks/useSignOut";
import { useHotkey } from "../hooks/useHotkey";
import { useToast } from "./ui/useToast";
import { NIMI_USER_CANCEL } from "../services/nimiRequest";
import { useUpdater } from "../hooks/useUpdater";
import { useSettings } from "../hooks/useSettings";
import { recordingRecorderName } from "../utils/noteRecorder";
import { useAuth } from "../hooks/useAuth";
import { useJoinableWorkspaces } from "../hooks/useJoinableWorkspaces";
import { useUsage } from "../hooks/useUsage";
import { useCollapsibleSidebar } from "../hooks/useCollapsibleSidebar";
import {
  useTranscriptions,
  useShowDiscarded,
  initializeTranscriptions,
  removeTranscription as removeFromStore,
  updateTranscription as updateInStore,
  clearTranscriptions as clearStore,
} from "../stores/transcriptionStore";
import { clearInsightsCache } from "../lib/insightsCache";
import { getSettings, useSettingsStore } from "../stores/settingsStore";
import {
  startNewChat,
  subscribeChatAccountScope,
  subscribeChatPolicy,
} from "../stores/chatTurnStore";
import { useChatNeedsAttention } from "./chat/useChatNeedsAttention";
import { usePolicyStore } from "../stores/policyStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { startWorkspaceScopeBridge } from "../stores/workspaceScopeBridge";
import { useEnsureDefaultWorkspace } from "../hooks/useWorkspace";
import type { EnterpriseAudioTestLink } from "../types/enterpriseAudio";
import { useMeetingAutoTranscriptionCheck } from "../hooks/usePolicy";
import { handleMeetingRecordingRequest } from "../helpers/meetingRecordingRequest";
import { useMeetingNoteSession } from "../hooks/useMeetingNoteSession";
import {
  isAgentAllowed,
  isControlPanelViewAllowed,
  isPolicyActionAllowed,
  isTranscriptionSelectionAllowed,
  isUpdateRequiredByOrg,
} from "../stores/policyRules";
import { getNimiClient, prepareNimiAIWork, runNimiRequest } from "../services/nimiClient";
import { resolvePrompt } from "../config/prompts";
import { getDictionaryHintWords } from "../utils/snippets";
import { getBaseLanguageCode, getLanguageLabel } from "../utils/languageSupport";
import {
  useIsMeetingMode,
  useIsNarrowWindow,
  useMeetingRecordingStore,
} from "../stores/meetingRecordingStore";
import ControlPanelSidebar from "./ControlPanelSidebar";
import ControlPanelTopBar from "./ControlPanelTopBar";
import { useControlPanelNavItems, type ControlPanelView } from "./controlPanelNav";
import {
  DEFAULT_INTEGRATIONS_SECTION,
  type IntegrationsSection,
} from "./integrations/integrationsSections";
import {
  navigateAndLoadMeetingNote,
  navigateMeetingNotification,
} from "./meetingNotificationNavigation";
import MeetingRecordingMount from "./MeetingRecordingMount";
import MeetingRecordingPill from "./notes/MeetingRecordingPill";
import NewNoteMenu from "./notes/NewNoteMenu";
import ProfileMenu from "./ProfileMenu";

import { getCachedPlatform } from "../utils/platform";
import { isAccessibilitySkipped } from "../utils/permissions";

import { startRecordingForNote, useCreateNote } from "../hooks/useCreateNote";
import { useSignInCloudNudge } from "../hooks/useSignInCloudNudge";
import {
  setActiveNoteId,
  setActiveFolderId,
  navigateToContainer,
  ensureNoteLoaded,
  getActiveNoteIdValue,
  getNoteFromStore,
  useActiveNoteId,
  initializeNotes,
  subscribeMeetingNotificationFolders,
} from "../stores/noteStore";

import { shouldRunTranslateStep } from "../helpers/translationChain";
import { getAgentName } from "../utils/agentName";
import HistoryView from "./HistoryView";
import { isRemoteWorkspace } from "../remote/context";
import { ForegroundRecorder } from "../remote/ForegroundRecorder";
import BackgroundActionToastListener from "./notes/BackgroundActionToastListener";
import AssistantNoteUndoListener from "./notes/AssistantNoteUndoListener";
import SpaceSyncToastListener from "./notes/SpaceSyncToastListener";
import SharedDictionaryArrivalToastListener from "./SharedDictionaryArrivalToastListener";
import { syncService } from "../services/SyncService.js";
import logger from "../utils/logger";
import AcceptInvitationModal from "./AcceptInvitationModal";
import JoinYourTeamModal from "./JoinYourTeamModal";
import { useModalGate } from "../stores/modalGateStore";
import { useInvitationNotesEntry } from "../hooks/useInvitationNotesEntry";
import {
  consumePendingInvitationToken,
  clearPendingInvitationToken,
} from "../utils/pendingInvitationToken";
import type { SkillChatRequest, SkillChatStart, SkillOpenRequest } from "../types/skills";
import type { SourceNote } from "./chat/useSourceNote";
import type { MeetingStartSource } from "../types/electron";

const platform = getCachedPlatform();

const SIDEBAR_WIDTH_PX = 192;
// open-settings-section names an Integrations section as "integrations.<section>".
const INTEGRATIONS_TARGET_PREFIX = "integrations.";

const SettingsModal = React.lazy(() => import("./SettingsModal"));
const ReferralModal = React.lazy(() => import("./ReferralModal"));
const PersonalNotesView = React.lazy(() => import("./notes/PersonalNotesView"));
const InsightsView = React.lazy(() => import("./InsightsView"));
const DictionaryView = React.lazy(() => import("./DictionaryView"));
const UploadAudioView = React.lazy(() => import("./notes/UploadAudioView"));
const IntegrationsView = React.lazy(() => import("./IntegrationsView"));
const ChatView = React.lazy(() => import("./chat/ChatView"));
const CommandSearch = React.lazy(() => import("./CommandSearch"));

interface ControlPanelProps {
  /** Open the settings modal at this section on mount (e.g. after onboarding). */
  initialSettingsSection?: string;
  initialView?: ControlPanelView;
  onNavigationChange?(view: ControlPanelView, noteId: number | null): void;
}

export default function ControlPanel({
  initialSettingsSection,
  initialView = "home",
  onNavigationChange,
}: ControlPanelProps = {}) {
  const { t } = useTranslation();
  useEffect(subscribeMeetingNotificationFolders, []);
  const history = useTranscriptions();
  const [isLoading, setIsLoading] = useState(true);
  const [showSettings, setShowSettings] = useState(!!initialSettingsSection);
  const [showUpgradePrompt, setShowUpgradePrompt] = useState(false);
  const [showPostMigration, setShowPostMigration] = useState(false);
  const [postMigrationChecked, setPostMigrationChecked] = useState(platform !== "darwin");
  useModalGate("postMigrationPending", !postMigrationChecked);
  const [limitData, setLimitData] = useState<{ wordsUsed: number; limit: number } | null>(null);
  const hasShownUpgradePrompt = useRef(false);
  const [settingsSection, setSettingsSection] = useState<string | undefined>(
    initialSettingsSection
  );
  // Counts named show-settings requests, so asking again for the section the
  // modal was opened at still lands there after the user moved elsewhere in it.
  const [settingsRequest, setSettingsRequest] = useState(0);
  const [aiCTADismissed, setAiCTADismissed] = useState(
    () => localStorage.getItem("aiCTADismissed") === "true"
  );
  const [showReferrals, setShowReferrals] = useState(false);
  const [invitationToken, setInvitationToken] = useState<string | null>(null);
  const [showSearch, setShowSearch] = useState(false);
  const showDiscarded = useShowDiscarded();
  const [activeView, setActiveView] = useState<ControlPanelView>(initialView);
  useEffect(() => {
    if (!isRemoteWorkspace) return;
    const showUpload = () => setActiveView("upload");
    window.addEventListener("openwhispr:show-audio-upload", showUpload);
    return () => window.removeEventListener("openwhispr:show-audio-upload", showUpload);
  }, []);
  // The chat keeps its turns running behind other views; one that waits on the user marks Chat.
  const chatNeedsAttention = useChatNeedsAttention();
  useModalGate("invitation", invitationToken !== null);
  // Accepting an invitation or joining a workspace routes to Notes, which may open its structure
  // intro. Notes is lazy, so it can mount late; this holds the gate until it has taken over.
  const [notesHandOff, setNotesHandOff] = useState(false);
  const finishNotesHandOff = useCallback(() => setNotesHandOff(false), []);
  useModalGate("notesHandOff", notesHandOff && activeView === "personal-notes");
  const [invitationNotesEntry, setInvitationNotesEntry] = useInvitationNotesEntry(
    activeView === "personal-notes"
  );
  const [integrationsSection, setIntegrationsSection] = useState<IntegrationsSection>(
    DEFAULT_INTEGRATIONS_SECTION
  );
  const navItems = useControlPanelNavItems();
  const {
    collapsed: sidebarCollapsed,
    compact: compactNavigation,
    peek: sidebarPeek,
    toggle: toggleSidebar,
    showPeek: showSidebarPeek,
    hidePeek: hideSidebarPeek,
    leaveToggle: leaveSidebarToggle,
  } = useCollapsibleSidebar();
  const isMeetingMode = useIsMeetingMode();
  const isNarrowWindow = useIsNarrowWindow();
  const activeNoteId = useActiveNoteId();
  useEffect(() => {
    onNavigationChange?.(activeView, activeNoteId);
  }, [activeView, activeNoteId, onNavigationChange]);
  const isSidePanelLayout =
    isMeetingMode || (isNarrowWindow && activeView === "personal-notes" && activeNoteId != null);
  const recordingNoteId = useMeetingRecordingStore((s) => s.recordingNoteId);
  const recordingFolderId = useMeetingRecordingStore((s) => s.recordingFolderId);
  const [meetingRecordingRequest, setMeetingRecordingRequest] = useState<{
    noteId: number;
    folderId: number | null;
    event: any;
    startSource?: MeetingStartSource;
    trigger?: string;
    noteSessionId?: string;
  } | null>(null);
  // Try now and Create with assistant open a chat; Open skill on a chat's card opens the skill.
  const [skillChatRequest, setSkillChatRequest] = useState<SkillChatRequest | null>(null);
  const [openSkillRequest, setOpenSkillRequest] = useState<SkillOpenRequest | null>(null);
  const { status: updateStatus } = useUpdater();
  const { hotkey } = useHotkey();
  const { toast } = useToast();
  const { useCleanupModel } = useSettings();
  const { isSignedIn, isLoaded: authLoaded, user } = useAuth();
  const canAutoStartMeeting = useMeetingAutoTranscriptionCheck({
    isLoaded: authLoaded,
    isSignedIn,
  });
  // Suppressed while a deep-linked invitation is open so the two never stack.
  const {
    joinable,
    pending: joinablePending,
    dismiss: dismissJoinable,
    markRequested,
  } = useJoinableWorkspaces(user?.id ?? null, isSignedIn && !invitationToken);
  useModalGate("joinYourTeamPending", joinablePending);
  const usage = useUsage();

  const openTranscriptionSettings = useCallback(() => {
    setSettingsSection("transcription");
    setShowSettings(true);
  }, []);
  useSignInCloudNudge(isSignedIn, openTranscriptionSettings);

  const agentAllowedByPolicy = usePolicyStore(isAgentAllowed);
  useEffect(subscribeChatPolicy, []);
  useEffect(subscribeChatAccountScope, []);
  // Main resolves where new private notes go from the workspace this window has active.
  useEffect(startWorkspaceScopeBridge, []);
  useEnsureDefaultWorkspace();
  const { createNote } = useCreateNote(canAutoStartMeeting);
  // The note is created before the view switches so Notes mounts with it already open.
  const handleNewNote = useCallback(async () => {
    await createNote();
    setActiveView("personal-notes");
  }, [createNote]);
  const showDictionary = useCallback(() => {
    setShowSettings(false);
    setSettingsSection(undefined);
    setActiveView("dictionary");
  }, []);
  const policyActionsAllowed = usePolicyStore((state) => isPolicyActionAllowed(state));
  useEffect(() => {
    if (!isControlPanelViewAllowed(activeView, agentAllowedByPolicy, policyActionsAllowed)) {
      setActiveView("home");
    }
  }, [activeView, agentAllowedByPolicy, policyActionsAllowed]);
  const updateRequiredByOrg = usePolicyStore(isUpdateRequiredByOrg);
  const policyMinAppVersion = usePolicyStore((s) => s.policy?.minAppVersion ?? null);

  const {
    confirmDialog,
    alertDialog,
    showConfirmDialog,
    showAlertDialog,
    hideConfirmDialog,
    hideAlertDialog,
  } = useDialogs();
  const { micPermissionStatus } = usePermissions(showAlertDialog);
  const { requestSignOut } = useSignOut({ showConfirmDialog, showAlertDialog });

  const loadTranscriptions = useCallback(
    async (includeDiscarded?: boolean) => {
      try {
        setIsLoading(true);
        await initializeTranscriptions(undefined, includeDiscarded);
      } catch {
        showAlertDialog({
          title: t("controlPanel.history.couldNotLoadTitle"),
          description: t("controlPanel.history.couldNotLoadDescription"),
        });
      } finally {
        setIsLoading(false);
      }
    },
    [showAlertDialog, t]
  );

  useEffect(() => {
    loadTranscriptions();
  }, [loadTranscriptions]);

  useEffect(() => {
    const { noteFilesEnabled, noteFilesPath } = useSettingsStore.getState();
    if (!noteFilesEnabled) return;
    window.electronAPI?.noteFilesSetEnabled?.(true, noteFilesPath || undefined, {
      skipRebuild: true,
    });
  }, []);

  useEffect(() => {
    if (platform !== "darwin") return;
    const check = window.electronAPI?.getPostMigrationState?.();
    if (!check) {
      setPostMigrationChecked(true);
      return;
    }
    check
      .then((state) => {
        if (state?.justMigrated) setShowPostMigration(true);
      })
      .finally(() => setPostMigrationChecked(true));
  }, []);

  const dismissPostMigrationPermanently = useCallback(async () => {
    await window.electronAPI?.markBundleMigrated?.();
    setShowPostMigration(false);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const mod = platform === "darwin" ? e.metaKey : e.ctrlKey;
      if (mod && e.key === "k") {
        e.preventDefault();
        setShowSearch(true);
      } else if (mod && e.key === ",") {
        e.preventDefault();
        setShowSettings(true);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  useEffect(() => {
    const dispose = window.electronAPI?.onLimitReached?.(
      (data: { wordsUsed: number; limit: number }) => {
        if (!hasShownUpgradePrompt.current) {
          hasShownUpgradePrompt.current = true;
          setLimitData(data);
          setShowUpgradePrompt(true);
        } else {
          toast({
            title: t("controlPanel.limit.weeklyTitle"),
            description: t("controlPanel.limit.weeklyDescription"),
            duration: 5000,
          });
        }
      }
    );

    return () => {
      dispose?.();
    };
  }, [toast, t]);

  useEffect(() => {
    if (!usage?.isPastDue) return;
    if (sessionStorage.getItem("pastDueNotified")) return;
    sessionStorage.setItem("pastDueNotified", "true");
    toast({
      title: t("controlPanel.billing.pastDueTitle"),
      description: t("controlPanel.billing.pastDueDescription"),
      variant: "destructive",
      duration: 8000,
    });
  }, [usage?.isPastDue, toast, t]);

  useEffect(() => {
    const unsubscribe = window.electronAPI?.onWorkspaceInvitationToken?.((token) => {
      setInvitationToken(token);
      // Consume the main-process stash so a handled push isn't re-pulled on a
      // later remount.
      void window.electronAPI?.getPendingInvitationToken?.();
    });
    window.electronAPI?.getPendingInvitationToken?.().then((token) => {
      if (token) setInvitationToken(token);
    });
    return () => unsubscribe?.();
  }, []);

  useEffect(() => {
    // Also when signed out (the modal's "Sign in to accept" handles auth);
    // isSignedIn stays in the deps so a stored token resurfaces after sign-in.
    if (!authLoaded) return;
    const pending = consumePendingInvitationToken();
    if (pending) {
      setInvitationToken(pending);
      clearPendingInvitationToken();
    }
  }, [authLoaded, isSignedIn]);

  // A ref, not a per-run flag: StrictMode's remount must not cancel the first drain.
  const meetingNavigationMounted = useRef(false);
  const meetingNoteSession = useMeetingNoteSession(activeView, activeNoteId);
  const recordingIdentityRef = useRef({ user, t });
  recordingIdentityRef.current = { user, t };
  useEffect(() => {
    meetingNavigationMounted.current = true;
    const isCurrent = () => meetingNavigationMounted.current;
    const drain = async () => {
      const data = await window.electronAPI?.getPendingMeetingNoteNavigation?.();
      if (!data) return;
      if (data.navigationId) {
        if (!isCurrent() || data.spaceId == null) {
          await window.electronAPI.confirmMeetingNoteNavigation(data.navigationId, "cancel");
          return;
        }
        setActiveView("personal-notes");
        await navigateMeetingNotification(
          { ...data, navigationId: data.navigationId, spaceId: data.spaceId },
          isCurrent,
          () => import("./notes/PersonalNotesView"),
          (note) => {
            const { user: recordingUser, t: translate } = recordingIdentityRef.current;
            if (data.noteSessionId)
              meetingNoteSession.current = { id: data.noteSessionId, noteId: note.id };
            void handleMeetingRecordingRequest({
              args: {
                noteId: note.id,
                noteTitle: note.title,
                folderId: note.folder_id,
                autoEndEligible: true,
              },
              canAutoStart: canAutoStartMeeting,
              startRecording: (args) =>
                startRecordingForNote(
                  note,
                  recordingRecorderName(note, recordingUser, translate),
                  "prompt",
                  args.canAutoStart
                ),
              restoreFromMeetingMode: () => window.electronAPI?.restoreFromMeetingMode?.(),
              onSuppressed: () =>
                data.noteSessionId
                  ? window.electronAPI?.meetingNoteOpenedWithoutRecording?.(data.noteSessionId)
                  : undefined,
              onHandled: () => {},
            }).catch((error) =>
              logger.warn(
                "Failed to start notification recording",
                { error: String(error) },
                "meeting"
              )
            );
          }
        );
        return;
      }
      if (!isCurrent()) {
        // Main already gave this navigation away, so nothing else can end its session.
        if (data.noteSessionId) void window.electronAPI?.meetingNoteClosed?.(data.noteSessionId);
        return;
      }
      if (data.noteSessionId)
        meetingNoteSession.current = { id: data.noteSessionId, noteId: data.noteId };
      setActiveView("personal-notes");
      await navigateAndLoadMeetingNote(data.noteId, data.spaceId, data.folderId);
      if (
        !isCurrent() ||
        getActiveNoteIdValue() !== data.noteId ||
        !getNoteFromStore(data.noteId) ||
        (data.noteSessionId && meetingNoteSession.current?.id !== data.noteSessionId)
      ) {
        if (data.noteSessionId) void window.electronAPI?.meetingNoteClosed?.(data.noteSessionId);
        return;
      }
      setMeetingRecordingRequest({
        noteId: data.noteId,
        folderId: data.folderId,
        event: data.event,
        startSource: data.startSource,
        trigger: data.trigger,
        noteSessionId: data.noteSessionId,
      });
      if (
        data.trigger === "hotkey" &&
        useSettingsStore.getState().meetingHotkeyLayoutMode === "side-panel"
      ) {
        window.electronAPI?.snapToMeetingMode?.();
      }
    };
    const safeDrain = () => {
      void drain().catch((error) =>
        logger.warn("Failed to open meeting note", { error: String(error) }, "meeting")
      );
    };
    safeDrain();
    const cleanup = window.electronAPI?.onMeetingNoteNavigationPending?.(safeDrain);
    return () => {
      meetingNavigationMounted.current = false;
      cleanup?.();
    };
  }, [canAutoStartMeeting, meetingNoteSession]);

  useEffect(() => {
    const drain = async () => {
      const data = await window.electronAPI?.getPendingNoteNavigation?.();
      if (!data) return;
      if (data.folderId) {
        setActiveFolderId(data.folderId);
        initializeNotes(null, 50, data.folderId);
      }
      setActiveNoteId(data.noteId);
      void ensureNoteLoaded(data.noteId);
      setActiveView("personal-notes");
    };
    drain();
    const cleanup = window.electronAPI?.onNoteNavigationPending?.(drain);
    return () => cleanup?.();
  }, []);

  useEffect(() => {
    // A named section waits in main (it can outrace this listener on a cold
    // start); a bare request (app-menu Cmd+,) keeps an open modal where it is.
    const drain = async (showAnyway: boolean) => {
      const section = await window.electronAPI?.getPendingSettingsSection?.();
      // Integrations is a view, not a Settings section.
      if (section?.startsWith(INTEGRATIONS_TARGET_PREFIX)) {
        setIntegrationsSection(
          section.slice(INTEGRATIONS_TARGET_PREFIX.length) as IntegrationsSection
        );
        setActiveView("integrations");
        setShowSettings(false);
        return;
      }
      if (section) {
        setSettingsSection(section);
        setSettingsRequest((count) => count + 1);
      }
      if (section || showAnyway) setShowSettings(true);
    };
    drain(false);
    const cleanup = window.electronAPI?.onShowSettings?.(() => drain(true));
    return () => cleanup?.();
  }, []);

  // When accessibility is missing on macOS, open the permissions settings page
  useEffect(() => {
    const cleanup = window.electronAPI?.onAccessibilityMissing?.(async () => {
      if (isAccessibilitySkipped()) return;
      const migration = await window.electronAPI?.getPostMigrationState?.();
      if (migration?.justMigrated) return;
      setSettingsSection("privacyData");
      setShowSettings(true);
      toast({
        title: t("controlPanel.accessibilityMissing.title"),
        description: t("controlPanel.accessibilityMissing.description"),
        duration: 10000,
      });
    });
    return () => cleanup?.();
  }, [toast, t]);

  const handleMeetingRecordingRequestHandled = useCallback(
    () => setMeetingRecordingRequest(null),
    []
  );

  const startSkillChat = useCallback((start: SkillChatStart) => {
    setSkillChatRequest({ ...start, id: Date.now() });
    setActiveView("chat");
  }, []);
  const handleSkillChatRequestHandled = useCallback(() => setSkillChatRequest(null), []);
  const openSkill = useCallback((name: string) => {
    setIntegrationsSection("skills");
    setOpenSkillRequest({ id: Date.now(), name });
    setActiveView("integrations");
  }, []);
  const handleOpenSkillRequestHandled = useCallback(() => setOpenSkillRequest(null), []);
  // Settings sits over the notes view, so a teamspace opens by closing it and landing the tree there.
  const openTeamspace = useCallback((spaceId: number) => {
    setShowSettings(false);
    setSettingsSection(undefined);
    navigateToContainer(spaceId, null);
    setActiveView("personal-notes");
  }, []);
  const openNoteInNotes = useCallback(
    (noteId: number, folderId: number | null, spaceId?: number | null) => {
      if (folderId != null) setActiveFolderId(folderId);
      else if (spaceId != null) navigateToContainer(spaceId, null);
      setActiveNoteId(noteId);
      void ensureNoteLoaded(noteId);
      setActiveView("personal-notes");
    },
    []
  );
  const openChatSourceNote = useCallback(
    (note: SourceNote) => openNoteInNotes(note.id, note.folderId, note.spaceId),
    [openNoteInNotes]
  );

  // The side-panel layout is shared by meeting mode and by a note opened in a
  // narrow window, so leaving it means different things in each case.
  const handleExitSidePanel = useCallback(() => {
    if (isMeetingMode) window.electronAPI?.restoreFromMeetingMode?.();
    else setActiveNoteId(null);
  }, [isMeetingMode]);

  const copyToClipboard = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast({
          title: t("controlPanel.history.copiedTitle"),
          description: t("controlPanel.history.copiedDescription"),
          variant: "success",
          duration: 2000,
        });
      } catch (err) {
        toast({
          title: t("controlPanel.history.couldNotCopyTitle"),
          description: t("controlPanel.history.couldNotCopyDescription"),
          variant: "destructive",
        });
      }
    },
    [toast, t]
  );

  const deleteTranscription = useCallback(
    async (id: number) => {
      showConfirmDialog({
        title: t("controlPanel.history.deleteTitle"),
        description: t("controlPanel.history.deleteDescription"),
        onConfirm: async () => {
          try {
            const result = await window.electronAPI.deleteTranscription(id);
            if (result.success) {
              removeFromStore(id);
              syncService.requestSyncAll("manual");
            } else {
              showAlertDialog({
                title: t("controlPanel.history.couldNotDeleteTitle"),
                description: t("controlPanel.history.couldNotDeleteDescription"),
              });
            }
          } catch {
            showAlertDialog({
              title: t("controlPanel.history.couldNotDeleteTitle"),
              description: t("controlPanel.history.couldNotDeleteDescriptionGeneric"),
            });
          }
        },
        variant: "destructive",
      });
    },
    [showConfirmDialog, showAlertDialog, t]
  );

  const clearAllTranscriptions = useCallback(() => {
    showConfirmDialog({
      title: t("controlPanel.history.clearAllTitle"),
      description: t(
        isSignedIn
          ? "controlPanel.history.clearAllDescription"
          : "controlPanel.history.clearAllDescriptionDevice"
      ),
      onConfirm: async () => {
        try {
          const result = await window.electronAPI.clearTranscriptions();
          if (result.success) {
            clearStore();
            // Insights is unmounted here, and would otherwise paint the cleared totals.
            clearInsightsCache();
            syncService.requestSyncAll("manual");
            toast({
              title: t("controlPanel.history.clearAllSuccess"),
              variant: "success",
              duration: 2000,
            });
          } else {
            showAlertDialog({
              title: t("controlPanel.history.clearAllErrorTitle"),
              description: t("controlPanel.history.clearAllErrorDescription"),
            });
          }
        } catch {
          showAlertDialog({
            title: t("controlPanel.history.clearAllErrorTitle"),
            description: t("controlPanel.history.clearAllErrorDescription"),
          });
        }
      },
      variant: "destructive",
    });
  }, [isSignedIn, showConfirmDialog, showAlertDialog, toast, t]);

  const showAudioInFolder = useCallback(
    async (id: number) => {
      try {
        const result = await window.electronAPI.showAudioInFolder(id);
        if (!result?.success) {
          toast({
            title: t("controlPanel.history.audioNotFound"),
            variant: "destructive",
          });
        }
      } catch {
        toast({
          title: t("controlPanel.history.audioNotFound"),
          variant: "destructive",
        });
      }
    },
    [toast, t]
  );

  const historyRetryControllers = useRef(new Map<number, AbortController>());
  useEffect(
    () => () => {
      for (const controller of historyRetryControllers.current.values()) controller.abort();
      historyRetryControllers.current.clear();
    },
    [activeView]
  );

  const retryTranscription = useCallback(
    async (id: number, options?: { isRecover?: boolean }) => {
      if (historyRetryControllers.current.has(id)) return;
      const controller = new AbortController();
      historyRetryControllers.current.set(id, controller);
      try {
        await prepareNimiAIWork(controller.signal);
        const s = getSettings();
        const snapshot = await getNimiClient().aiConfig.get();
        controller.signal.throwIfAborted();
        const selection = snapshot.effectiveSelections.find(
          (value) => value.capabilityContract === "audio.transcribe"
        );
        if (selection?.state !== "ready")
          throw new Error(selection?.reasons.join(", ") || "AI_LOCAL_CONFIGURATION_NOT_CONFIGURED");
        const resource = selection.resource;
        const mode = resource?.oneofKind === "local" ? "local" : "providers";
        const provider = resource?.oneofKind === "cloud" ? resource.cloud.connector.provider : "";
        if (!isTranscriptionSelectionAllowed(usePolicyStore.getState(), { mode, provider })) {
          toast({ title: t("common.managedByOrg"), variant: "default" });
          return;
        }
        const agentName = getAgentName();
        const promptOptions = {
          agentName,
          language: s.preferredLanguage,
          customDictionary: getDictionaryHintWords(s),
          uiLanguage: s.uiLanguage,
        };
        const result = await runNimiRequest<{
          success: boolean;
          transcription: import("../types/electron").TranscriptionItem;
          warnings: Array<{ stage: string; message: string }>;
        }>(
          "openwhispr.history.retry",
          {
            id,
            preferredLanguage: s.preferredLanguage,
            language:
              s.preferredLanguage === "auto" ? "" : getBaseLanguageCode(s.preferredLanguage),
            prompt: getDictionaryHintWords(s).join(", "),
            cleanupPrompt: s.useCleanupModel ? resolvePrompt("cleanup", promptOptions) : "",
            translationPrompt:
              s.translationTargetLanguage &&
              shouldRunTranslateStep(s.translationSourceLanguage, s.translationTargetLanguage)
                ? resolvePrompt("translate", {
                    ...promptOptions,
                    targetLanguageLabel: getLanguageLabel(s.translationTargetLanguage),
                  })
                : "",
            translationSourceLanguage: s.translationSourceLanguage,
            translationTargetLanguage: s.translationTargetLanguage,
            chineseScriptPreference: s.chineseScriptPreference,
          },
          controller.signal
        );
        controller.signal.throwIfAborted();
        updateInStore(result.transcription);
        toast({
          title: t(
            options?.isRecover
              ? "controlPanel.history.discarded.recovered"
              : "controlPanel.history.retrySuccess"
          ),
        });
        for (const warning of result.warnings) {
          toast({
            title: t(
              warning.stage === "notification"
                ? "controlPanel.history.retryNotificationWarning"
                : "controlPanel.history.retryEditingWarning"
            ),
            description: warning.message,
            variant: "destructive",
          });
        }
      } catch (error) {
        if (
          !controller.signal.aborted ||
          (error as { audioCancellationFailed?: boolean })?.audioCancellationFailed
        )
          toast({
            title: t("controlPanel.history.retryError"),
            description: error instanceof Error ? error.message : String(error),
            variant: "destructive",
          });
      } finally {
        historyRetryControllers.current.delete(id);
      }
    },
    [toast, t]
  );

  const toggleShowDiscarded = useCallback(() => {
    loadTranscriptions(!showDiscarded);
  }, [loadTranscriptions, showDiscarded]);

  return (
    <div className="h-screen bg-surface-window flex flex-col">
      <MeetingRecordingMount />
      <MeetingRecordingPill
        activeView={activeView}
        activeNoteId={activeNoteId}
        onReturnToNote={() => {
          setActiveView("personal-notes");
          setActiveFolderId(recordingFolderId);
          setActiveNoteId(recordingNoteId);
        }}
      />
      <ConfirmDialog
        open={confirmDialog.open}
        onOpenChange={hideConfirmDialog}
        title={confirmDialog.title}
        description={confirmDialog.description}
        onConfirm={confirmDialog.onConfirm}
        variant={confirmDialog.variant}
        confirmText={confirmDialog.confirmText}
        cancelText={confirmDialog.cancelText}
      />

      <AlertDialog
        open={alertDialog.open}
        onOpenChange={hideAlertDialog}
        title={alertDialog.title}
        description={alertDialog.description}
        onOk={() => {}}
      />

      <UpgradePrompt
        open={showUpgradePrompt}
        onOpenChange={setShowUpgradePrompt}
        wordsUsed={limitData?.wordsUsed}
        limit={limitData?.limit}
      />

      <PostMigrationOnboarding
        open={showPostMigration}
        onOpenChange={setShowPostMigration}
        onDone={dismissPostMigrationPermanently}
      />

      {showSettings && (
        <Suspense fallback={null}>
          <SettingsModal
            // SettingsModal reads initialSection only on open, so a named request remounts it.
            key={`${settingsSection ?? "default"}-${settingsRequest}`}
            open={showSettings}
            onOpenChange={(open) => {
              setShowSettings(open);
              if (!open) setSettingsSection(undefined);
            }}
            initialSection={settingsSection}
            onOpenTeamspace={openTeamspace}
          />
        </Suspense>
      )}

      {showReferrals && (
        <Suspense fallback={null}>
          <ReferralModal open={showReferrals} onOpenChange={setShowReferrals} />
        </Suspense>
      )}

      <AcceptInvitationModal
        token={invitationToken}
        onClose={() => setInvitationToken(null)}
        onAccepted={(entry) => {
          setInvitationNotesEntry(entry);
          setNotesHandOff(true);
          setActiveView("personal-notes");
        }}
      />

      <JoinYourTeamModal
        joinable={joinable}
        domain={user?.email?.split("@")[1] ?? null}
        onDismiss={dismissJoinable}
        onRequested={markRequested}
        onJoined={() => {
          setNotesHandOff(true);
          setActiveView("personal-notes");
        }}
      />

      {/* Always mounted so the palette chunk is warm and Radix can play its exit animation. */}
      <Suspense fallback={null}>
        <CommandSearch
          open={showSearch}
          onOpenChange={setShowSearch}
          transcriptions={history}
          onNoteSelect={openNoteInNotes}
          onContainerSelect={(spaceId, folderId) => {
            navigateToContainer(spaceId, folderId);
            setActiveView("personal-notes");
          }}
          onTranscriptSelect={() => {
            setActiveView("home");
          }}
        />
      </Suspense>

      <div className="flex flex-1 overflow-hidden relative">
        <div
          className="shrink-0 transition-[width] duration-300 ease-out"
          style={{
            width:
              sidebarCollapsed || isSidePanelLayout || compactNavigation ? 0 : SIDEBAR_WIDTH_PX,
          }}
        />
        {compactNavigation && !sidebarCollapsed && !isSidePanelLayout && (
          <button
            type="button"
            aria-label={t("sidebar.collapse")}
            onClick={toggleSidebar}
            className="absolute inset-0 z-20 bg-black/20"
          />
        )}
        <div
          className={`absolute inset-y-0 start-0 z-30 transition-transform duration-300 ease-out ${compactNavigation ? "[&_button]:min-h-11 " : ""}${
            !isSidePanelLayout && (!sidebarCollapsed || sidebarPeek)
              ? "translate-x-0"
              : "ltr:-translate-x-full rtl:translate-x-full"
          }${
            sidebarCollapsed && sidebarPeek && !isSidePanelLayout
              ? " shadow-[10px_0_40px_-18px_rgba(0,0,0,0.2)] rtl:shadow-[-10px_0_40px_-18px_rgba(0,0,0,0.2)]"
              : ""
          }`}
          onMouseEnter={sidebarCollapsed ? showSidebarPeek : undefined}
          onMouseLeave={sidebarCollapsed ? hideSidebarPeek : undefined}
        >
          <ControlPanelSidebar
            activeView={activeView}
            chatNeedsAttention={activeView !== "chat" && chatNeedsAttention}
            onViewChange={(view) => {
              setActiveView(view);
              if (compactNavigation && !sidebarCollapsed) toggleSidebar();
            }}
            onOpenSettings={() => {
              if (compactNavigation && !sidebarCollapsed) toggleSidebar();
              setSettingsSection(undefined);
              setShowSettings(true);
            }}
            onOpenReferrals={() => setShowReferrals(true)}
            onUpgrade={() => {
              setSettingsSection("plansBilling");
              setShowSettings(true);
            }}
            isOverLimit={usage?.isOverLimit ?? false}
            isSignedIn={isSignedIn}
            upsell="hide"
            // The side-panel layout (a meeting, or a narrow window with a note open) has no room for it.
            workspaceIntroAllowed={!showSettings && !isSidePanelLayout}
          />
        </div>
        <main
          className={cn("flex-1 flex flex-col overflow-hidden p-2", isRemoteWorkspace && "min-w-0")}
        >
          <div className="flex min-h-0 flex-1 flex-col overflow-clip rounded-(--radius-shell) border border-border bg-background dark:border-white/10">
            <ControlPanelTopBar
              title={navItems.find((item) => item.id === activeView)?.label ?? ""}
              sidebarCollapsed={sidebarCollapsed}
              onToggleSidebar={toggleSidebar}
              onToggleMouseEnter={sidebarCollapsed ? showSidebarPeek : undefined}
              onToggleMouseLeave={sidebarCollapsed ? leaveSidebarToggle : undefined}
              onOpenSearch={() => setShowSearch(true)}
              isSidePanelLayout={isSidePanelLayout}
              onExitSidePanel={handleExitSidePanel}
              actions={
                <div className="flex items-center gap-2">
                  <NewNoteMenu
                    onNewNote={handleNewNote}
                    onNewChat={
                      agentAllowedByPolicy
                        ? () => {
                            startNewChat();
                            setActiveView("chat");
                          }
                        : undefined
                    }
                  />
                  <ProfileMenu
                    onOpenSettings={(section) => {
                      setSettingsSection(section);
                      setShowSettings(true);
                    }}
                    onOpenReferrals={() => setShowReferrals(true)}
                    onSignOut={requestSignOut}
                  />
                </div>
              }
            />
            <div className="scrollbar-hidden flex-1 overflow-y-auto">
              {updateRequiredByOrg && (
                <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 mb-3")}>
                  <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/50 p-3">
                    <div className="flex items-start gap-3">
                      <div className="shrink-0 w-8 h-8 rounded-md bg-amber-100 dark:bg-amber-900/50 flex items-center justify-center">
                        <AlertTriangle size={16} className="text-amber-600 dark:text-amber-400" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium text-amber-900 dark:text-amber-200 mb-0.5">
                          {t("controlPanel.updateRequiredByOrg.title")}
                        </p>
                        <p className="text-xs text-amber-700 dark:text-amber-300/80">
                          <BidiInterpolatedText
                            text={t(
                              updateStatus.updateMode === "it_managed"
                                ? "controlPanel.updateRequiredByOrg.contactIT"
                                : "controlPanel.updateRequiredByOrg.description",
                              {
                                version: BIDI_VALUE_TOKEN,
                              }
                            )}
                            value={policyMinAppVersion}
                          />
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {usage?.isPastDue && activeView === "home" && (
                <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 mb-3")}>
                  <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/50 p-3">
                    <div className="flex items-start gap-3">
                      <div className="shrink-0 w-8 h-8 rounded-md bg-amber-100 dark:bg-amber-900/50 flex items-center justify-center">
                        <AlertTriangle size={16} className="text-amber-600 dark:text-amber-400" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium text-amber-900 dark:text-amber-200 mb-0.5">
                          {t("controlPanel.billing.pastDueTitle")}
                        </p>
                        <p className="text-xs text-amber-700 dark:text-amber-300/80 mb-2">
                          {t("controlPanel.billing.bannerDescription", {
                            limit: usage.limit.toLocaleString(),
                          })}
                        </p>
                        <Button
                          variant="default"
                          size="sm"
                          className="h-7 text-xs"
                          onClick={() => {
                            setSettingsSection("account");
                            setShowSettings(true);
                          }}
                        >
                          {t("controlPanel.billing.updatePayment")}
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {activeView === "home" && (
                <>
                  {isRemoteWorkspace && <ForegroundRecorder />}
                  {!isRemoteWorkspace && micPermissionStatus !== "granted" && (
                    <div
                      role="status"
                      className="mb-4 flex items-center justify-between gap-4 rounded-xl border border-border p-4"
                    >
                      <p>
                        {t(
                          micPermissionStatus === "unknown"
                            ? "nimi.microphoneUnknown"
                            : "nimi.microphoneRequired"
                        )}
                      </p>
                      <Button
                        onClick={() => {
                          setSettingsSection("general");
                          setShowSettings(true);
                        }}
                      >
                        {t("nimi.microphoneSettings")}
                      </Button>
                    </div>
                  )}
                  <HistoryView
                    history={history}
                    isLoading={isLoading}
                    hotkey={hotkey}
                    aiCTADismissed={aiCTADismissed}
                    setAiCTADismissed={setAiCTADismissed}
                    useCleanupModel={useCleanupModel}
                    copyToClipboard={copyToClipboard}
                    deleteTranscription={deleteTranscription}
                    clearAllTranscriptions={clearAllTranscriptions}
                    onShowAudioInFolder={showAudioInFolder}
                    onRetryTranscription={retryTranscription}
                    onCancelRetry={(id) =>
                      historyRetryControllers.current.get(id)?.abort(NIMI_USER_CANCEL)
                    }
                    showDiscarded={showDiscarded}
                    onToggleDiscarded={toggleShowDiscarded}
                    userName={user?.name}
                    onOpenSettings={(section) => {
                      setSettingsSection(section);
                      setShowSettings(true);
                    }}
                    onOpenIntegrations={() => {
                      setIntegrationsSection("calendars");
                      setActiveView("integrations");
                    }}
                  />
                </>
              )}
              {activeView === "insights" && (
                <Suspense fallback={null}>
                  <InsightsView
                    onSignIn={() => {
                      setSettingsSection("account");
                      setShowSettings(true);
                    }}
                  />
                </Suspense>
              )}
              {activeView === "chat" && agentAllowedByPolicy && (
                <Suspense fallback={null}>
                  <ChatView
                    skillRequest={skillChatRequest}
                    onSkillRequestHandled={handleSkillChatRequestHandled}
                    onOpenSkill={openSkill}
                    onOpenNote={openChatSourceNote}
                  />
                </Suspense>
              )}
              {activeView === "personal-notes" && (
                <Suspense fallback={null}>
                  <PersonalNotesView
                    onOpenSettings={(section) => {
                      setSettingsSection(section);
                      setShowSettings(true);
                    }}
                    meetingRecordingRequest={meetingRecordingRequest}
                    canAutoStartMeeting={canAutoStartMeeting}
                    onMeetingRecordingRequestHandled={handleMeetingRecordingRequestHandled}
                    invitationEntry={invitationNotesEntry}
                    onInvitationEntryHandled={() => setInvitationNotesEntry(null)}
                    notesHandOff={notesHandOff}
                    onNotesHandOffDone={finishNotesHandOff}
                  />
                </Suspense>
              )}
              {activeView === "dictionary" && (
                <Suspense fallback={null}>
                  <DictionaryView
                    onUpgrade={() => {
                      setSettingsSection("plansBilling");
                      setShowSettings(true);
                    }}
                  />
                </Suspense>
              )}
              {activeView === "upload" && policyActionsAllowed && (
                <Suspense fallback={null}>
                  <UploadAudioView
                    onNoteCreated={(noteId, folderId) => {
                      setActiveNoteId(noteId);
                      if (folderId) setActiveFolderId(folderId);
                      setActiveView("personal-notes");
                    }}
                    onOpenSettings={(section) => {
                      setSettingsSection(section);
                      setShowSettings(true);
                    }}
                  />
                </Suspense>
              )}
              {activeView === "integrations" && isRemoteWorkspace && (
                <section className="mx-auto max-w-2xl p-6">
                  <h2 className="text-lg font-semibold">PC integrations</h2>
                  <p className="mt-2 text-muted-foreground">
                    Manage connected calendars, meeting detection and other desktop integrations in
                    OpenWhispr on your PC. This workspace provides your original notes, assistant,
                    audio imports and microphone recording.
                  </p>
                </section>
              )}
              {activeView === "integrations" && !isRemoteWorkspace && (
                <Suspense fallback={null}>
                  <IntegrationsView
                    isPaid={usage?.hasPaidAccessOptimistic ?? false}
                    onUpgrade={() => {
                      setSettingsSection("plansBilling");
                      setShowSettings(true);
                    }}
                    section={integrationsSection}
                    onSectionChange={setIntegrationsSection}
                    onStartSkillChat={agentAllowedByPolicy ? startSkillChat : undefined}
                    openSkillRequest={openSkillRequest}
                    onOpenSkillRequestHandled={handleOpenSkillRequestHandled}
                  />
                </Suspense>
              )}
            </div>
          </div>
        </main>
      </div>
      <BackgroundActionToastListener />
      <AssistantNoteUndoListener />
      <SpaceSyncToastListener />
      <SharedDictionaryArrivalToastListener onViewWords={showDictionary} />
    </div>
  );
}
