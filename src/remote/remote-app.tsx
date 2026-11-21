import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  NimiAppAccessGate,
  NimiAppSessionProvider,
  NimiAccountControl,
  useNimiAppSession,
  type NimiAppScope,
  type NimiAppSession,
} from "@nimiplatform/kit/auth/app";
import { NimiThemeProvider, TooltipProvider } from "@nimiplatform/kit/ui";
import { openWorkspace, type RemoteWorkspace, type WorkspaceHost } from "./client";
import { bindWorkspace, unbindWorkspace } from "./context";
import { workspaceStorage } from "./storage";
import { createWorkspaceBusinessAPI } from "./business-api";
import { UPLOAD_AUDIO_EXTENSIONS } from "../constants/uploadAudioFormats.json";
import { createWorkspaceNavigationMemory, type WorkspaceNavigationMemory } from "./navigation";
import "../index.css";
import "./remote.css";

const nativeLocalStorage = window.localStorage;

type Receiver = { namespace: string; signal: AbortSignal; accept(files: File[]): Promise<void> };
const browserFiles: WorkspaceHost = {
  async saveFile(file, chunks) {
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let received = 0;
    for await (const chunk of chunks) {
      parts.push(new Uint8Array(chunk));
      received += chunk.length;
    }
    if (received !== file.size) throw new Error("The download was incomplete.");
    const url = URL.createObjectURL(new Blob(parts, { type: file.mimeType })),
      link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  },
};

function WorkspaceSurface({
  scope,
  files,
  choose,
  onReceiver,
  navigation,
}: {
  scope: NimiAppScope;
  files: WorkspaceHost;
  choose(namespace: string): void;
  onReceiver(receiver?: Receiver): void;
  navigation: WorkspaceNavigationMemory;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [binding, setBinding] = useState<RemoteWorkspace>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const lifetime = new AbortController();
    let opened: RemoteWorkspace | undefined;
    setBinding(undefined);
    setError("");
    void openWorkspace(scope, lifetime.signal)
      .then((value) => {
        opened = value;
        if (lifetime.signal.aborted) {
          void value.close().catch(() => undefined);
          return;
        }
        setBinding(value);
      })
      .catch((failure) => {
        if (!lifetime.signal.aborted) {
          navigation.clear();
          setError(failure.message || String(failure));
        }
      });
    return () => {
      lifetime.abort(new Error("This workspace view ended. Reopen it to read saved work."));
      onReceiver(undefined);
      void opened?.close().catch(() => undefined);
    };
  }, [scope, attempt, onReceiver, navigation]);

  useEffect(() => {
    const container = containerRef.current;
    if (!binding || !container) return;
    let disposed = false;
    let disposeWorkspace: (() => void) | undefined;

    const enriched = Object.freeze({
      ...binding,
      navigation: navigation.bind(binding),
      host: {
        ...files,
        chooseAudio: () => {
          binding.signal.throwIfAborted();
          choose(binding.namespace);
        },
      },
    });

    try {
      binding.signal.throwIfAborted();
      bindWorkspace(enriched);
      Object.defineProperty(window, "localStorage", {
        value: workspaceStorage(nativeLocalStorage, binding.namespace),
        configurable: true,
      });
      Object.defineProperty(window, "electronAPI", {
        value: createWorkspaceBusinessAPI(),
        configurable: true,
      });
    } catch (failure) {
      unbindWorkspace(enriched);
      if (!binding.signal.aborted) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
      return;
    }

    void Promise.all([
      import("./business-app"),
      import("./files"),
      import("../stores/batchQueueStore"),
    ])
      .then(async ([{ mountWorkspace }, { stageAudioFiles }, queue]) => {
        if (disposed || binding.signal.aborted) return;
        const dispose = await mountWorkspace(enriched, container);
        if (disposed || binding.signal.aborted) {
          dispose();
          return;
        }
        disposeWorkspace = dispose;
        onReceiver({
          namespace: binding.namespace,
          signal: binding.signal,
          accept: async (selectedFiles) => {
            binding.signal.throwIfAborted();
            const staged = await stageAudioFiles(selectedFiles);
            binding.signal.throwIfAborted();
            queue.addFiles(staged);
            window.dispatchEvent(new Event("openwhispr:show-audio-upload"));
          },
        });
      })
      .catch((failure) => {
        if (!disposed && !binding.signal.aborted) {
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      });

    return () => {
      disposed = true;
      onReceiver(undefined);
      disposeWorkspace?.();
      unbindWorkspace(enriched);
      Object.defineProperty(window, "localStorage", {
        value: nativeLocalStorage,
        configurable: true,
      });
      Reflect.deleteProperty(window, "electronAPI");
    };
  }, [binding, files, choose, onReceiver, navigation]);

  return error ? (
    <section className="ow-connect">
      <h1>Open your PC workspace</h1>
      <p role="alert">{error}</p>
      <button onClick={() => setAttempt((value) => value + 1)}>
        Connect the current PC workspace
      </button>
    </section>
  ) : binding ? (
    <div
      key={attempt}
      ref={containerRef}
      className="ow-workspace"
      data-testid="openwhispr-remote-workspace"
    />
  ) : (
    <section className="ow-connect" role="status">
      Opening the original PC workspace…
    </section>
  );
}

// File data belongs to the verified identity, outside the replaceable Runtime view.
function IdentityWorkspace({ signal, files }: { signal: AbortSignal; files: WorkspaceHost }) {
  const [navigation] = useState(() => createWorkspaceNavigationMemory(signal));
  const input = useRef<HTMLInputElement>(null),
    receiver = useRef<Receiver | undefined>(undefined);
  const selectionNamespace = useRef("");
  const [selected, setSelected] = useState<File[]>([]),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [connected, setConnected] = useState(false);
  const onReceiver = useCallback((value?: Receiver) => {
    receiver.current = value;
    setConnected(!!value);
  }, []);
  const choose = useCallback(
    (namespace: string) => {
      signal.throwIfAborted();
      selectionNamespace.current = namespace;
      setSelected([]);
      setError("");
      input.current?.click();
    },
    [signal]
  );
  useEffect(() => {
    const clear = () => {
      setSelected([]);
      receiver.current = undefined;
      if (input.current) input.current.value = "";
    };
    signal.addEventListener("abort", clear, { once: true });
    return () => signal.removeEventListener("abort", clear);
  }, [signal]);
  const deliver = async () => {
    const target = receiver.current;
    if (busy || !target || !selected.length || signal.aborted) return;
    if (target.namespace !== selectionNamespace.current) {
      setError(
        "These files were selected for a different PC workspace. Discard them and select again."
      );
      return;
    }
    target.signal.throwIfAborted();
    setBusy(true);
    setError("");
    try {
      await target.accept(selected);
      if (!signal.aborted) setSelected([]);
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label="Choose audio or video"
        accept={UPLOAD_AUDIO_EXTENSIONS.map((extension) => "." + extension).join(",")}
        onChange={(event) => {
          if (!signal.aborted) setSelected(Array.from(event.target.files || []));
          event.target.value = "";
        }}
      />
      {!!selected.length && (
        <section className="ow-selection" aria-label="Selected audio">
          <p>
            {selected.length} selected: {selected.map((file) => file.name).join(", ")}
          </p>
          <p>
            Import these files into the current PC workspace, then choose transcription settings.
          </p>
          {error && <p role="alert">{error}</p>}
          <button disabled={busy || !connected} onClick={() => void deliver()}>
            {busy ? "Importing…" : "Import selected audio"}
          </button>
          <button
            disabled={busy}
            onClick={() => {
              setSelected([]);
              setError("");
            }}
          >
            Discard selection
          </button>
        </section>
      )}
      <NimiAppAccessGate title="OpenWhispr" language="en" externalAccountControl>
        {(scope) => (
          <WorkspaceSurface
            key={scope.viewKey}
            scope={scope}
            files={files}
            choose={choose}
            onReceiver={onReceiver}
            navigation={navigation}
          />
        )}
      </NimiAppAccessGate>
    </>
  );
}

function Content({ files }: { files: WorkspaceHost }) {
  const { snapshot } = useNimiAppSession();
  return snapshot.identity.status === "signed-in" ? (
    <IdentityWorkspace
      key={snapshot.identity.viewKey}
      signal={snapshot.identity.signal}
      files={files}
    />
  ) : (
    <NimiAppAccessGate title="OpenWhispr" language="en" externalAccountControl>
      {() => null}
    </NimiAppAccessGate>
  );
}

export function mountRemoteOpenWhispr(session: NimiAppSession, host: WorkspaceHost = browserFiles) {
  const root = createRoot(document.getElementById("root")!);
  root.render(
    <NimiThemeProvider accentPack="nimi-accent">
      <TooltipProvider>
        <NimiAppSessionProvider session={session}>
          <div className="ow-remote-shell">
            <header className="ow-remote-header">
              <strong>OpenWhispr</strong>
              <span>PC workspace</span>
              <div className="ow-account">
                <NimiAccountControl language="en" />
              </div>
            </header>
            <p className="ow-remote-notice">
              Keep OpenWhispr and Nimi Home open on your PC. Notes and completed transcripts stay in
              the original workspace. Desktop shortcuts and automatic typing remain on the PC.
            </p>
            <Content files={host} />
          </div>
        </NimiAppSessionProvider>
      </TooltipProvider>
    </NimiThemeProvider>
  );
  void session.start();
  return () => {
    root.unmount();
    session.dispose();
  };
}
