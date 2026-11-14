import { bindWorkspace } from "./context";
import { workspaceStorage } from "./storage";
import { createWorkspaceBusinessAPI } from "./business-api";
import type { RemoteWorkspace } from "./client";

export type TrustedWorkspaceWindow = Window & {
  startOpenWhisprWorkspace?: (binding: RemoteWorkspace) => Promise<void>;
  endOpenWhisprWorkspace?: () => void;
  acceptSelectedAudio?: (files: File[]) => Promise<void>;
};
const current = window as TrustedWorkspaceWindow;
current.startOpenWhisprWorkspace = async (binding) => {
  if (window.parent === window || window.parent.location.origin !== location.origin)
    throw new Error("Open this workspace through its Nimi account entry.");
  binding.signal.throwIfAborted();
  bindWorkspace(binding);
  delete current.startOpenWhisprWorkspace;
  Object.defineProperty(window, "localStorage", {
    value: workspaceStorage(window.localStorage, binding.namespace),
    configurable: false,
  });
  Object.defineProperty(window, "electronAPI", {
    value: createWorkspaceBusinessAPI(),
    configurable: false,
  });
  const [{ mountWorkspace }, { stageAudioFiles }, queue] = await Promise.all([
    import("./business-app"),
    import("./files"),
    import("../stores/batchQueueStore"),
  ]);
  binding.signal.throwIfAborted();
  const dispose = await mountWorkspace(binding);
  current.endOpenWhisprWorkspace = dispose;
  current.acceptSelectedAudio = async (files) => {
    binding.signal.throwIfAborted();
    const staged = await stageAudioFiles(files);
    binding.signal.throwIfAborted();
    queue.addFiles(staged);
    window.dispatchEvent(new Event("openwhispr:show-audio-upload"));
  };
};
