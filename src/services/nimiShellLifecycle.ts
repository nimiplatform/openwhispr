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

export const NIMI_REVOCATION_REASON_CODES = new Set<string>([
  "RUNTIME_CLIENT_SOURCE_PAUSED",
  "RUNTIME_CLIENT_NOT_ADMITTED",
  "SOURCE_NOT_ALLOWED",
  "RUNTIME_CLIENT_CONTEXT_INVALID",
  "PRIMARY_RUNTIME_BINDING_CHANGED",
  "RUNTIME_CLIENT_SOURCE_CHANGED",
]);

export function isNimiSnapshotRevoked(snapshot?: NimiAppSessionSnapshot | null): boolean {
  if (!snapshot) return false;
  if (snapshot.pendingRevocation === true) return true;
  const reasonCode = snapshot.issue?.reasonCode;
  return typeof reasonCode === "string" && NIMI_REVOCATION_REASON_CODES.has(reasonCode);
}

export function isNimiExplicitSignedOut(
  snapshot?: NimiAppSessionSnapshot | null,
  detail?: NimiScopeChangeDetail | null
): boolean {
  if (isNimiSnapshotRevoked(snapshot)) return false;
  if (detail?.reason === "signed-out") return true;
  return (
    snapshot?.runtime?.status === "disconnected" &&
    snapshot.runtime.reason === "signed-out"
  );
}

export function resolveLiveScopeFromSnapshot(
  snapshot?: NimiAppSessionSnapshot | null
): NimiAppScope | null {
  if (!snapshot) return null;
  if (snapshot.runtime.status === "connected") return snapshot.runtime.scope;
  return snapshot.webView?.scope ?? null;
}

export function resolveNimiShellViewKey(input: {
  detailViewKey?: string | null;
  snapshot?: NimiAppSessionSnapshot | null;
  scope?: NimiAppScope | null;
}): string | null {
  const effectiveScope = input.scope ?? resolveLiveScopeFromSnapshot(input.snapshot);
  return input.detailViewKey ?? input.snapshot?.webView?.viewKey ?? effectiveScope?.viewKey ?? null;
}

export function classifyNimiShellTransition(input: {
  eventType: "scope-change" | "state-change" | "revoked";
  detail?: NimiScopeChangeDetail | null;
  snapshot?: NimiAppSessionSnapshot | null;
  hadConnection?: boolean;
  previousViewKey?: string | null;
  revocationLatched?: boolean;
}): NimiShellLifecycleTransition {
  const snapshot = input.snapshot ?? null;
  const detail = input.detail ?? null;
  const scope =
    input.eventType === "scope-change"
      ? (detail?.scope ?? null)
      : input.eventType === "revoked"
        ? null
        : resolveLiveScopeFromSnapshot(snapshot);
  const viewKey = resolveNimiShellViewKey({
    detailViewKey: detail?.viewKey,
    snapshot,
    scope,
  });

  // Always evaluate pendingRevocation and all 6 canonical revocation reason codes
  // before signed-out or disconnected so revocation locks stay engaged.
  if (
    input.eventType === "revoked" ||
    detail?.reason === "revoked" ||
    isNimiSnapshotRevoked(snapshot)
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

  // Desktop snapshots leave `webView === null` even when connected; treat a
  // live runtime scope consistently across both scope-change and state-change.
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
      clearPrivateState: false,
      stopActiveCapture: viewChanged,
    };
  }

  // Hold the revocation latch across same-tick unexpected signed-out or
  // disconnected snapshots until explicit signed-out or a fresh live scope arrives.
  if (input.revocationLatched) {
    return {
      status: "revoked",
      scope: null,
      viewKey: null,
      retained: false,
      clearPrivateState: true,
      stopActiveCapture: true,
    };
  }

  // Unexpected sign-out while previously connected mirrors <nimi-shell> revocation lock.
  if (snapshot?.identity?.status === "signed-out") {
    if (input.hadConnection) {
      return {
        status: "revoked",
        scope: null,
        viewKey: null,
        retained: false,
        clearPrivateState: true,
        stopActiveCapture: true,
      };
    }
    return {
      status: "signed-out",
      scope: null,
      viewKey: null,
      retained: false,
      clearPrivateState: true,
      stopActiveCapture: true,
    };
  }

  // Transient disconnects with a retained webView preserve user work/drafts.
  const retainedBySnapshot =
    snapshot?.webView != null &&
    (snapshot.runtime.status === "recovering" ||
      snapshot.runtime.status === "connecting" ||
      (snapshot.runtime.status === "disconnected" && !snapshot.runtime.reason));
  if (
    detail?.retained === true ||
    detail?.reason === "transient-disconnect" ||
    retainedBySnapshot
  ) {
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

  // Non-retained disconnect (including Desktop `webView === null` when runtime
  // drops from connected to disconnected/unavailable, or manual disconnect).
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
  let hadConnection = resolveLiveScopeFromSnapshot(shell.snapshot) !== null || shell.scope != null;
  let lastViewKey = resolveNimiShellViewKey({
    snapshot: shell.snapshot ?? null,
    scope: shell.scope ?? null,
  });
  let lastStatus: NimiShellLifecycleStatus | null = null;
  let lastScope: NimiAppScope | null = shell.scope ?? resolveLiveScopeFromSnapshot(shell.snapshot);
  let revocationLatched = isNimiSnapshotRevoked(shell.snapshot);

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
      revocationLatched,
    });
    const unchanged =
      transition.status === lastStatus &&
      transition.viewKey === lastViewKey &&
      transition.scope === lastScope &&
      transition.retained === (lastStatus === "transient-disconnect");
    if (unchanged) return;

    const prevStatus = lastStatus;
    lastStatus = transition.status;
    lastScope = transition.scope;
    lastViewKey = transition.viewKey;
    if (transition.status === "connected") {
      hadConnection = true;
      revocationLatched = false;
    } else if (transition.status === "revoked") {
      hadConnection = false;
      revocationLatched = true;
    } else if (transition.status === "signed-out") {
      hadConnection = false;
      revocationLatched = false;
    } else if (transition.status === "disconnected") {
      hadConnection = false;
    }

    if (transition.clearPrivateState && prevStatus !== transition.status) {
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
