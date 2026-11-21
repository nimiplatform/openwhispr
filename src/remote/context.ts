import type { RemoteWorkspace } from "./client";

export const isRemoteWorkspace =
  typeof document !== "undefined" &&
  document.documentElement?.hasAttribute?.("data-openwhispr-workspace") === true;
let binding: RemoteWorkspace | undefined;

// One active binding at a time per remote workspace view; old callbacks hold
// their retired binding's aborted signal and cannot reach a newer workspace.
export function bindWorkspace(value: RemoteWorkspace): void {
  if (!isRemoteWorkspace || binding)
    throw new Error("This App document cannot replace its workspace.");
  binding = value;
}

export function unbindWorkspace(expected?: RemoteWorkspace): void {
  if (!expected || binding === expected) {
    binding = undefined;
  }
}

export function workspace(): RemoteWorkspace {
  if (!binding) throw new Error("The PC workspace is not connected.");
  binding.signal.throwIfAborted();
  return binding;
}

// Data enters the SDK in the realm that owns the captured public client.
// Call controls (signals and opaque receipts) are never data-cloned here.
export function workspaceSDKInput<T>(value: T): T {
  return isRemoteWorkspace ? workspace().sdkInput(value) : value;
}
