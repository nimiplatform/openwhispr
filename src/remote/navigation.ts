import type { ControlPanelView } from "../components/controlPanelNav";
import type { NoteItem } from "../types/electron";
import type { RemoteWorkspace } from "./client";

export interface WorkspaceNavigationState {
  view: ControlPanelView;
  noteId: number | null;
}
export interface WorkspaceNavigation {
  readonly initial: Readonly<WorkspaceNavigationState>;
  update(view: ControlPanelView, noteId: number | null): void;
  clear(): void;
}
const home = (): WorkspaceNavigationState => ({ view: "home", noteId: null });

// Only the signed-in identity document owns this memory. The PC namespace
// includes its verified target, consumer and business account; no note text,
// client, task or callback survives a replaced workspace document.
export function createWorkspaceNavigationMemory(identity: AbortSignal) {
  let saved: { key: string; state: WorkspaceNavigationState } | undefined;
  let current: object | undefined;
  const clear = () => {
    saved = undefined;
    current = undefined;
  };
  identity.addEventListener("abort", clear, { once: true });
  return {
    clear,
    bind(binding: Pick<RemoteWorkspace, "namespace" | "context" | "signal">): WorkspaceNavigation {
      identity.throwIfAborted();
      binding.signal.throwIfAborted();
      const key = JSON.stringify([binding.namespace, binding.context.authGeneration]);
      if (saved?.key !== key) saved = { key, state: home() };
      const document = {};
      current = document;
      const isCurrent = () => !identity.aborted && !binding.signal.aborted && current === document;
      return Object.freeze({
        initial: Object.freeze({ ...saved.state }),
        update(view: ControlPanelView, noteId: number | null) {
          if (isCurrent())
            saved = { key, state: { view, noteId: view === "personal-notes" ? noteId : null } };
        },
        clear() {
          if (isCurrent()) clear();
        },
      });
    },
  };
}
export type WorkspaceNavigationMemory = ReturnType<typeof createWorkspaceNavigationMemory>;

// A retained locator is never an authorized record or a cached body. Resolve
// it through the new document's ordinary PC operation before opening the view.
export async function readNavigationNote(
  navigation: WorkspaceNavigation | undefined,
  signal: AbortSignal,
  getNote: (id: number) => Promise<NoteItem | null>
): Promise<NoteItem | null> {
  if (navigation?.initial.view !== "personal-notes" || navigation.initial.noteId == null)
    return null;
  try {
    signal.throwIfAborted();
    const note = await getNote(navigation.initial.noteId);
    signal.throwIfAborted();
    if (!note)
      throw new Error("The previously selected note is no longer available in this workspace.");
    return note;
  } catch (error) {
    navigation.clear();
    throw error;
  }
}
