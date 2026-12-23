import { createNimiClient, type NimiLocalAppClient } from "@nimiplatform/sdk";
import {
  createNimiLocalAppStandardShellSurface,
  ensureNimiShellMounted,
  getNimiShell,
  invokeShell,
  type NimiShellElement,
} from "@nimiplatform/app-shell/runtime";
import { createNimiRequestRunner } from "./nimiRequest";
import {
  bindNimiShellLifecycle,
  publishNimiShellLifecycle,
} from "./nimiShellLifecycle";
import { requireNimiTranscriptionModel } from "../helpers/nimiTranscriptionConfig";
import { isControlPanelWindow } from "../utils/windowContext";
import { usePolicyStore } from "../stores/policyStore";
import NIMI_SLOTS from "../constants/nimiSlots.json";
import i18n from "../i18n";

export const OPENWHISPR_APP_ID = "ai.nimi.openwhispr";
export const NIMI_AI_SLOTS = NIMI_SLOTS;

let client: NimiLocalAppClient | null = null;
let desktopShellInitialized = false;
let unbindShellLifecycle: (() => void) | null = null;

export function onNimiSlotChange(slotId: string, refresh: () => void): () => void {
  const changed = (event: Event) => {
    if ((event as CustomEvent<{ slotId: string }>).detail.slotId === slotId) refresh();
  };
  window.addEventListener("nimi:slot-change", changed);
  return () => window.removeEventListener("nimi:slot-change", changed);
}

export function initNimiDesktopShell(): NimiShellElement | null {
  if (!isControlPanelWindow() || typeof document === "undefined") return null;
  if (
    !document.getElementById("nimi-shell-bootstrap") &&
    typeof __NIMI_APP_SHELL_BOOTSTRAP__ !== "undefined"
  ) {
    const script = document.createElement("script");
    script.id = "nimi-shell-bootstrap";
    script.type = "application/json";
    script.textContent = JSON.stringify(__NIMI_APP_SHELL_BOOTSTRAP__);
    (document.head ?? document.documentElement).appendChild(script);
  }
  const shell = ensureNimiShellMounted(document);
  if (shell && !unbindShellLifecycle) {
    unbindShellLifecycle = bindNimiShellLifecycle(shell, {
      onClearPrivateState: () => {
        client = null;
      },
      onTransition: (transition) => {
        publishNimiShellLifecycle(transition);
      },
    });
  }
  if (!desktopShellInitialized && typeof window !== "undefined") {
    desktopShellInitialized = true;
    window.addEventListener(
      "pagehide",
      () => {
        unbindShellLifecycle?.();
        unbindShellLifecycle = null;
        desktopShellInitialized = false;
        getNimiShell()?.session?.dispose();
      },
      { once: true }
    );
  }
  return shell;
}

function nativeClient(): NimiLocalAppClient {
  client ??= createNimiClient({
    localApp: { standardShell: createNimiLocalAppStandardShellSurface() },
  });
  return client;
}

export function getNimiClient(): NimiLocalAppClient {
  return nativeClient();
}

export async function invokeNimiBusiness<T>(
  command: string,
  input: Record<string, unknown>
): Promise<T> {
  return invokeShell<T>(command, input);
}

const MODEL_COMMANDS = new Set([
  "openwhispr.ai.edit-text",
  "openwhispr.ai.transcribe",
  "openwhispr.ai.transcribe-file",
  "openwhispr.recording.transcribe",
  "openwhispr.history.retry",
]);
const NEW_AI_WORK_COMMANDS = new Set([
  "openwhispr.recording.begin",
  "openwhispr.ai.edit-text",
  "openwhispr.ai.transcribe",
  "openwhispr.ai.transcribe-file",
  "openwhispr.history.retry",
]);

/** An explicit new task can recover this Host; it never retries a business command. */
export async function ensureNimiSessionReady(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  try {
    const status = await nativeClient().auth.status();
    signal?.throwIfAborted();
    if (!status.sessionBound) throw Object.assign(new Error(status.reasonCode), status);
  } catch (cause) {
    signal?.throwIfAborted();
    const reason =
      cause && typeof cause === "object" && "reasonCode" in cause
        ? String(cause.reasonCode)
        : cause instanceof Error
          ? cause.message
          : String(cause);
    throw Object.assign(new Error(i18n.t("nimi.sessionConnectionUnavailable", { reason })), {
      code: "NIMI_SESSION_UNAVAILABLE",
      reasonCode: reason,
      messageKey: "nimi.sessionConnectionUnavailable",
      messageParams: { reason },
      settingsTarget: "speechToText",
      technicalDetails: { underlyingError: reason },
    });
  }
}

export async function prepareNimiAIWork(
  signal?: AbortSignal,
  options?: { requireTranscription: boolean }
): Promise<void> {
  const initial = usePolicyStore.getState();
  const accountId = initial.accountId;
  const authGeneration = initial.authGeneration;
  await assertNimiBusinessAIAllowed(signal);
  await ensureNimiSessionReady(signal);
  signal?.throwIfAborted();
  const current = usePolicyStore.getState();
  if (current.accountId !== accountId || current.authGeneration !== authGeneration) {
    throw Object.assign(new Error(i18n.t("nimi.sessionScopeChanged")), {
      code: "NIMI_SESSION_CHANGED",
    });
  }
  if (options?.requireTranscription) {
    await requireNimiTranscriptionModel(getNimiClient().aiConfig, signal);
  }
  await assertNimiBusinessAIAllowed(signal);
  signal?.throwIfAborted();
  const final = usePolicyStore.getState();
  if (final.accountId !== accountId || final.authGeneration !== authGeneration)
    throw Object.assign(new Error(i18n.t("nimi.sessionScopeChanged")), {
      code: "NIMI_SESSION_CHANGED",
    });
}

/** Configuration reads recover the technical connection without admitting AI work. */
export async function readNimiAIConfig(slotId: string, signal?: AbortSignal) {
  const initial = usePolicyStore.getState();
  const accountId = initial.accountId;
  const authGeneration = initial.authGeneration;
  const check = () => {
    signal?.throwIfAborted();
    const current = usePolicyStore.getState();
    if (current.accountId !== accountId || current.authGeneration !== authGeneration)
      throw Object.assign(new Error(i18n.t("nimi.sessionScopeChanged")), {
        code: "NIMI_SESSION_CHANGED",
      });
  };
  await ensureNimiSessionReady(signal);
  check();
  const snapshot = await getNimiClient().aiConfig.get({ slotId });
  check();
  return snapshot;
}

const runRequest = createNimiRequestRunner(invokeNimiBusiness);
export async function runNimiRequest<T>(
  command: string,
  input: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  if (NEW_AI_WORK_COMMANDS.has(command)) await prepareNimiAIWork(signal);
  else if (MODEL_COMMANDS.has(command)) await assertNimiBusinessAIAllowed(signal);
  signal?.throwIfAborted();
  return runRequest<T>(command, input, signal);
}

export async function assertNimiBusinessAIAllowed(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const state = usePolicyStore.getState();
  if (state.status === "managed" || state.managed) {
    throw Object.assign(new Error(i18n.t("nimi.businessAIManaged")), {
      code: "BUSINESS_AI_POLICY_UNSUPPORTED",
    });
  }
  if (state.status === "loading" || state.status === "error") {
    throw Object.assign(new Error(i18n.t("nimi.businessAIUnresolved")), {
      code: "BUSINESS_AI_POLICY_UNRESOLVED",
    });
  }
  await invokeNimiBusiness("openwhispr.business.ai-access", {});
  signal?.throwIfAborted();
}
