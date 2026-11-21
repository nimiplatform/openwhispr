import React from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { I18nDirectionProvider } from "../components/I18nDirectionProvider";
import { ToastProvider } from "../components/ui/Toast";
import { SettingsProvider } from "../hooks/useSettings";
import { useTheme } from "../hooks/useTheme";
import { usePolicyStore } from "../stores/policyStore";
import { useSettingsStore } from "../stores/settingsStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { useSkillsStore } from "../stores/skillsStore";
import { resetForAccountChange as resetChatForAccountChange } from "../stores/chatTurnStore";
import type { OrgPolicy } from "../types/policy";
import { clearBatchQueue } from "../stores/batchQueueStore";
import ControlPanel from "../components/ControlPanel";
import ErrorBoundary from "../components/ErrorBoundary";
import CleanupFailureToastListener from "../components/CleanupFailureToastListener";
import i18n from "../i18n";
import { bindDocumentLanguage } from "../utils/i18nDocument";
import type { RemoteWorkspace } from "./client";
import { readNavigationNote } from "./navigation";
import {
  initializeNotesTree,
  setActiveContext,
  ensureContainerLoaded,
  folderContainerKey,
  spaceContainerKey,
  updateNoteInStore,
  setActiveNoteId,
  resetForAccountChange as resetNotesForAccountChange,
} from "../stores/noteStore";
import "@fontsource-variable/inter/opsz.css";
import "@fontsource-variable/caveat";
import "../brandFonts";
import "../index.css";

function WorkspaceBody({ binding }: { binding: RemoteWorkspace }) {
  useTheme();
  return (
    <ControlPanel
      initialView={binding.navigation?.initial.view}
      onNavigationChange={binding.navigation?.update}
    />
  );
}

export async function mountWorkspace(
  binding: RemoteWorkspace,
  container: HTMLElement = document.getElementById("root")!
) {
  const context = binding.context;
  const policy = context.policy;
  usePolicyStore.setState({
    deviceReady: true,
    deviceManaged: false,
    localOnly: false,
    requireSignIn: false,
    revision: 1,
    appVersion: context.version,
    accountId: context.accountId,
    authGeneration: context.authGeneration,
    managed: policy?.managed === true,
    status: !context.accountId
      ? "unmanaged"
      : !policy?.success
        ? "error"
        : policy.managed
          ? "managed"
          : "unmanaged",
    policy: (policy?.policy || null) as OrgPolicy | null,
  });
  const applyRetention = (retention: RemoteWorkspace["context"]["retention"]) =>
    useSettingsStore.setState({
      dataRetentionEnabled: retention.ready && retention.dataRetentionEnabled,
      audioRetentionDays: retention.ready ? retention.audioRetentionDays : 0,
      transcriptRetentionDays: retention.transcriptRetentionDays,
    });
  applyRetention(context.retention);
  binding.subscribe("workspace-retention-changed", applyRetention);
  bindDocumentLanguage(i18n, document.documentElement);
  const selected = await readNavigationNote(binding.navigation, binding.signal, (id) =>
    window.electronAPI.getNote(id)
  );
  if (selected) {
    try {
      await initializeNotesTree();
      binding.signal.throwIfAborted();
      setActiveContext(selected.space_id, selected.folder_id ?? null);
      await ensureContainerLoaded(
        selected.folder_id != null
          ? folderContainerKey(selected.folder_id)
          : spaceContainerKey(selected.space_id)
      );
      binding.signal.throwIfAborted();
      updateNoteInStore(selected);
      setActiveNoteId(selected.id);
    } catch (error) {
      binding.navigation?.clear();
      throw error;
    }
  }
  binding.signal.throwIfAborted();
  const root = createRoot(container);
  root.render(
    <React.StrictMode>
      <ErrorBoundary>
        <I18nextProvider i18n={i18n}>
          <I18nDirectionProvider>
            <SettingsProvider>
              <ToastProvider>
                <CleanupFailureToastListener />
                <WorkspaceBody binding={binding} />
              </ToastProvider>
            </SettingsProvider>
          </I18nDirectionProvider>
        </I18nextProvider>
      </ErrorBoundary>
    </React.StrictMode>
  );
  const stop = binding.startEvents((error) => {
    binding.navigation?.clear();
    root.render(
      <main className="p-6">
        <h1 className="text-xl font-semibold">Reconnect your PC workspace</h1>
        <p role="alert">{error.message}</p>
        <p>Use the Nimi account control above. Saved work remains on your PC.</p>
      </main>
    );
  });
  let ended = false;
  const dispose = () => {
    if (ended) return;
    ended = true;
    stop();
    clearBatchQueue();
    resetChatForAccountChange();
    resetNotesForAccountChange();
    useWorkspaceStore.getState().resetForAccountChange();
    useSkillsStore.setState({ skills: [], loaded: false, loadError: false });
    root.unmount();
    binding.signal.removeEventListener("abort", dispose);
  };
  binding.signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
