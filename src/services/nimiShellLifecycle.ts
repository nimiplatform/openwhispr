import type {
  NimiAppScope,
  NimiAppSessionSnapshot,
  NimiScopeChangeReason,
} from "@nimiplatform/app-shell";

export type NimiShellLifecycleStatus =
  | "checking"
  | "connected"
  | "transient-disconnect"
  | "disconnected"
  | "signed-out"
  | "revoked";

export interface NimiScopeChangeDetail {
  readonly scope: NimiAppScope | null;
  readonly viewKey?: string | null;
  readonly retained?: boolean;
  readonly reason?: NimiScopeChangeReason;
}

export interface NimiStateChangeDetail {
  readonly snapshot: NimiAppSessionSnapshot;
}

export interface NimiShellLifecycleTransition {
  readonly status: NimiShellLifecycleStatus;
  readonly scope: NimiAppScope | null;
  readonly viewKey: string | null;
  readonly retained: boolean;
  readonly clearPrivateState: boolean;
  readonly stopActiveCapture: boolean;
}

export interface NimiShellEventTargetLike {
  readonly snapshot?: NimiAppSessionSnapshot | null;
  readonly scope?: NimiAppScope | null;
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

export interface NimiShellLifecycleCallbacks {
  readonly onTransition?: (transition: NimiShellLifecycleTransition) => void;
  readonly onStopActiveCapture?: (transition: NimiShellLifecycleTransition) => void;
  readonly onClearPrivateState?: (transition: NimiShellLifecycleTransition) => void;
}

export function isNimiExplicitSignedOut(
  snapshot?: NimiAppSessionSnapshot | null,
  detail?: NimiScopeChangeDetail | null
): boolean {
  if (detail?.reason === "signed-out") return true;
  return (
    snapshot?.runtime?.status === "disconnected" &&
    snapshot.runtime.reason === "signed-out"
  );
}

export function classifyNimiShellTransition(input: {
  eventType: "scope-change" | "state-change" | "revoked";
  detail?: NimiScopeChangeDetail | null;
  snapshot?: NimiAppSessionSnapshot | null;
  hadConnection?: boolean;
  previousViewKey?: string | null;
}): NimiShellLifecycleTransition {
  const snapshot = input.snapshot ?? null;
  const detail = input.detail ?? null;
  const scope = snapshot?.view?.scope ?? null;
  const viewKey = snapshot?.view?.viewKey ?? null;

  if (
    input.eventType === "revoked" ||
    detail?.reason === "revoked" ||
    snapshot?.revoked
  ) {
    return {
      status: "revoked",
      scope: null,
      viewKey: null,
      retained: false,
      clearPrivateState: true,
      stopActiveCapture: true,
    };
  }

  // Explicit signed-out clears any revocation latch, clears private state, and stops capture.
  if (isNimiExplicitSignedOut(snapshot, detail)) {
    return {
      status: "signed-out",
      scope: null,
      viewKey: null,
      retained: false,
      clearPrivateState: true,
      stopActiveCapture: true,
    };
  }

  if (scope !== null) {
    const viewChanged = Boolean(
      input.hadConnection &&
        input.previousViewKey &&
        viewKey &&
        input.previousViewKey !== viewKey
    );
    return {
      status: "connected",
      scope,
      viewKey,
      retained: false,
      clearPrivateState: viewChanged,
      stopActiveCapture: viewChanged,
    };
  }

  if (snapshot?.identity.status === "signed-out") {
    return {
      status: "signed-out",
      scope: null,
      viewKey: null,
      retained: false,
      clearPrivateState: true,
      stopActiveCapture: true,
    };
  }

  if (snapshot?.view) {
    return {
      status: "transient-disconnect",
      scope: null,
      viewKey,
      retained: true,
      clearPrivateState: false,
      stopActiveCapture: false,
    };
  }

  // Passive startup check before identity resolves must stay silent.
  if (snapshot?.identity?.status === "checking") {
    return {
      status: "checking",
      scope: null,
      viewKey,
      retained: false,
      clearPrivateState: false,
      stopActiveCapture: false,
    };
  }

  const droppedSession = Boolean(
    input.hadConnection ||
      detail?.reason === "manual-disconnect" ||
      detail?.reason === "session-changed" ||
      snapshot?.runtime?.status === "unavailable" ||
      (snapshot?.runtime?.status === "disconnected" &&
        snapshot.runtime.reason === "manual-disconnect")
  );
  return {
    status: "disconnected",
    scope: null,
    viewKey,
    retained: false,
    clearPrivateState: false,
    stopActiveCapture: droppedSession,
  };
}

export function bindNimiShellLifecycle(
  shell: NimiShellEventTargetLike,
  callbacks: NimiShellLifecycleCallbacks
): () => void {
  let hadConnection = false;
  let lastViewKey: string | null = null;
  let lastStatus: NimiShellLifecycleStatus | null = null;
  let lastScope: NimiAppScope | null = null;

  const handle = (
    eventType: "scope-change" | "state-change" | "revoked",
    detail?: NimiScopeChangeDetail | null,
    snapshot?: NimiAppSessionSnapshot | null
  ) => {
    const transition = classifyNimiShellTransition({
      eventType,
      detail,
      snapshot: snapshot ?? shell.snapshot ?? null,
      hadConnection,
      previousViewKey: lastViewKey,
    });
    const unchanged =
      transition.status === lastStatus &&
      transition.viewKey === lastViewKey &&
      transition.scope === lastScope &&
      transition.retained === (lastStatus === "transient-disconnect");
    if (unchanged) return;

    lastStatus = transition.status;
    lastScope = transition.scope;
    lastViewKey = transition.viewKey;
    hadConnection = transition.status === "connected" || transition.retained;

    if (transition.clearPrivateState) {
      callbacks.onClearPrivateState?.(transition);
    }
    if (transition.stopActiveCapture) {
      callbacks.onStopActiveCapture?.(transition);
    }
    callbacks.onTransition?.(transition);
  };

  const onScopeChange: EventListener = (event) => {
    const detail = (event as CustomEvent<NimiScopeChangeDetail>).detail;
    handle("scope-change", detail, shell.snapshot ?? null);
  };
  const onStateChange: EventListener = (event) => {
    const detail = (event as CustomEvent<NimiStateChangeDetail>).detail;
    handle("state-change", null, detail?.snapshot ?? shell.snapshot ?? null);
  };
  const onRevoked: EventListener = () => {
    handle("revoked", { scope: null, viewKey: null, retained: false, reason: "revoked" }, shell.snapshot ?? null);
  };

  shell.addEventListener("nimi:scope-change", onScopeChange);
  shell.addEventListener("nimi:state-change", onStateChange);
  shell.addEventListener("nimi:revoked", onRevoked);
  handle("state-change", null, shell.snapshot);

  return () => {
    shell.removeEventListener("nimi:scope-change", onScopeChange);
    shell.removeEventListener("nimi:state-change", onStateChange);
    shell.removeEventListener("nimi:revoked", onRevoked);
  };
}

type LifecycleSubscriber = (transition: NimiShellLifecycleTransition) => void;
const subscribers = new Set<LifecycleSubscriber>();
let lastPublishedTransition: NimiShellLifecycleTransition | null = null;

export function subscribeNimiShellLifecycle(listener: LifecycleSubscriber): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

export function publishNimiShellLifecycle(transition: NimiShellLifecycleTransition): void {
  lastPublishedTransition = transition;
  for (const listener of [...subscribers]) {
    try {
      listener(transition);
    } catch {
      // One subscriber failure must never prevent other capture/state teardowns.
    }
  }
}

export function getLastNimiShellLifecycleTransition(): NimiShellLifecycleTransition | null {
  return lastPublishedTransition;
}

export function resetNimiShellLifecycleForTests(): void {
  lastPublishedTransition = null;
}
