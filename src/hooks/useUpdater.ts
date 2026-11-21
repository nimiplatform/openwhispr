import { useCallback } from "react";
import type { UpdateStatusResult } from "../types/electron";

interface UpdateInfo {
  version?: string;
  releaseDate?: string;
  releaseNotes?: string;
  files?: unknown[];
}

const NIMI_MANAGED_STATUS: UpdateStatusResult = {
  updateMode: "it_managed",
  policyReady: true,
  policyUnavailable: false,
  effectiveAutoUpdatesEnabled: false,
  stagedUpdate: false,
  updateAvailable: false,
  updateDownloaded: false,
  isDevelopment: false,
  isSupported: false,
};

export function useUpdater() {
  const getAppVersion = useCallback(async () => {
    const result = await window.electronAPI.getAppVersion();
    return result.version;
  }, []);

  const noopAction = useCallback(
    async () => ({
      success: false,
      code: "UPDATES_MANAGED_BY_ORG" as const,
      message: "Updates are managed by Nimi.",
    }),
    []
  );

  return {
    status: NIMI_MANAGED_STATUS,
    info: null as UpdateInfo | null,
    downloadProgress: 0,
    isChecking: false,
    isDownloading: false,
    isInstalling: false,
    checkForUpdates: noopAction,
    downloadUpdate: noopAction,
    installUpdate: noopAction,
    getAppVersion,
  };
}
