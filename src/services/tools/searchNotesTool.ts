import type { NoteSearchScope } from "../NotesService";
import type { NoteScope } from "./noteScope";
import type { NoteItem, SpaceItem } from "../../types/electron";
import type { ContainerScope } from "../../types/chat";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./ToolRegistry";
import { resolveLocalNoteId, resolveSpace } from "./utils";
import { searchNimiNotes } from "../nimiNotes";
import i18n from "../../i18n";
import { noteTranscriptText, noteTextPreview } from "../../utils/noteTranscriptText.mjs";
import { withoutAttendeesFence } from "../../utils/noteAttendees";
import { getValidatedAuthGeneration } from "../../lib/authRequestContext";

export const MAX_CONTENT_LENGTH = 500;

// The most the cloud search endpoint returns at once; it refuses a larger limit.
const MAX_SEARCH_LIMIT = 50;
const CANCELLED_SEARCH: ToolResult = { success: false, data: null, displayText: "" };

export interface SearchToolOptions {
  useCloudSearch: boolean;
  privateWorkspaceId?: string | null;
  protectNotes?: NoteScope["protectNotes"];
  /** Pins every search to this container; the LLM's space arg is dropped. */
  fixedScope?: ContainerScope;
  /**
   * The spaces search reads: the active workspace's Private and its teamspaces in scope. A note
   * anywhere else never reaches the model, whatever the space arg names.
   */
  scopeSpaceIds?: readonly number[];
}

export function createSearchNotesTool(options: SearchToolOptions): ToolDefinition {
  const { useCloudSearch, fixedScope } = options;
  const hasExplicitScope = options.scopeSpaceIds !== undefined;
  const explicitScopeSpaceIds = hasExplicitScope ? new Set(options.scopeSpaceIds) : null;

  const spaceParameter = fixedScope
    ? {}
    : {
        space: {
          type: "string",
          description: "Space name to search within. Omit to search all accessible spaces.",
        },
      };

  return {
    name: "search_notes",
    description: fixedScope
      ? "Search the notes in the folder or space the user is currently viewing, using semantic search. Understands meaning and context, not just keywords. Returns matching notes with title, date, relevance score, space, and a preview of content."
      : "Search the user's notes using semantic search. Understands meaning and context, not just keywords. Searches every space the user can access by default; pass space to search within a single space. Returns matching notes with title, date, relevance score, space, and a preview of content.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "A few topic keywords, not the full question. For questions about plan costs or prices, search for pricing.",
        },
        limit: {
          type: "number",
          description: "Maximum number of results to return (default 5)",
        },
        ...spaceParameter,
      },
      required: ["query"],
      additionalProperties: false,
    },
    readOnly: true,

    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult> {
      // Capture before local reads: every search belongs to this sign-in.
      const authGeneration = getValidatedAuthGeneration();
      const isCurrent = (): boolean =>
        !context?.signal.aborted && getValidatedAuthGeneration() === authGeneration;
      if (!isCurrent()) return CANCELLED_SEARCH;

      const query = args.query as string;
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.min(Math.max(Math.floor(args.limit), 1), MAX_SEARCH_LIMIT)
          : 5;
      const spaceName = fixedScope ? undefined : (args.space as string | undefined);

      // Only spaces in scope can be named, listed or searched.
      const allSpaces = (await window.electronAPI.getSpaces?.()) ?? [];
      const scopeSpaceIds = explicitScopeSpaceIds ?? new Set(allSpaces.map((s) => s.id));
      const spaces = explicitScopeSpaceIds
        ? allSpaces.filter((s) => scopeSpaceIds.has(s.id))
        : allSpaces;
      if (!isCurrent()) return CANCELLED_SEARCH;

      let space: SpaceItem | undefined;
      if (fixedScope) {
        space = spaces.find((s) => s.id === fixedScope.spaceId);
      } else if (spaceName) {
        const resolved = resolveSpace(spaces, spaceName);
        if (resolved.error) {
          return { success: false, data: null, displayText: resolved.error };
        }
        space = resolved.space;
      }
      const searchSpaceIds = spacesToSearch(space, spaces, scopeSpaceIds, !!fixedScope);
      const folderId = fixedScope?.folderId ?? null;

      const searchSpaces = spaces.filter((candidate) => searchSpaceIds.includes(candidate.id));
      const privateSpaces = searchSpaces.filter((candidate) => candidate.kind === "private");
      const privateWorkspaceId = privateSpaces.length
        ? (options.privateWorkspaceId ??
          privateSpaces.find((candidate) => candidate.workspace_id)?.workspace_id ??
          null)
        : null;
      const cloudScope = {
        spaceIds: searchSpaces.flatMap((candidate) =>
          candidate.kind === "team" && candidate.cloud_space_id ? [candidate.cloud_space_id] : []
        ),
        privateWorkspaceId,
      };

      // Keep main's cloud → Nimi hybrid/keyword → IPC keyword fallback order.
      // Note: searchNimiNotes already includes FTS5 keyword fallback in Nimi Host,
      // so empty results from searchNimiNotes are final and only cloud empty results fall through.
      const strategies: Array<{ kind: "cloud" | "nimi" | "keyword"; run: () => Promise<ToolResult> }> =
        [
          {
            kind: "nimi",
            run: () =>
              executeLocalSearch(
                query,
                limit,
                true,
                space,
                spaces,
                searchSpaceIds,
                hasExplicitScope,
                folderId,
                context?.signal,
                isCurrent,
                options.protectNotes
              ),
          },
          {
            kind: "keyword",
            run: () =>
              executeLocalSearch(
                query,
                limit,
                false,
                space,
                spaces,
                searchSpaceIds,
                hasExplicitScope,
                folderId,
                context?.signal,
                isCurrent,
                options.protectNotes
              ),
          },
        ];
      if (
        useCloudSearch &&
        (cloudScope.spaceIds.length || privateWorkspaceId) &&
        folderId == null
      ) {
        strategies.unshift({
          kind: "cloud",
          run: () =>
            executeCloudSearch(
              query,
              limit,
              space,
              searchSpaces,
              cloudScope,
              authGeneration,
              isCurrent,
              options.protectNotes
            ),
        });
      }

      for (let i = 0; i < strategies.length; i++) {
        if (!isCurrent()) return CANCELLED_SEARCH;
        const strategy = strategies[i];
        try {
          const result = await strategy.run();
          if (!isCurrent()) return CANCELLED_SEARCH;
          if (
            strategy.kind === "cloud" &&
            Array.isArray(result.data) &&
            result.data.length === 0 &&
            i < strategies.length - 1
          ) {
            continue;
          }
          return result;
        } catch (error) {
          if (!isCurrent()) return CANCELLED_SEARCH;
          const message = (error as Error).message || "";
          if (
            i === strategies.length - 1 ||
            ["Note search account changed", "Nimi App session changed"].some((reason) =>
              message.includes(reason)
            )
          ) {
            return {
              success: false,
              data: null,
              displayText: `Failed to search notes: ${message}`,
            };
          }
        }
      }

      return { success: false, data: null, displayText: "No search strategies available" };
    },
  };
}

// The spaces one search reads. Private stands for every Private in scope, as the tree's section
// does (the pending one too, until main binds it). A pinned container outside the scope reads
// nothing.
function spacesToSearch(
  space: SpaceItem | undefined,
  spaces: SpaceItem[],
  scopeSpaceIds: ReadonlySet<number>,
  pinned: boolean
): number[] {
  if (!space) return pinned ? [] : [...scopeSpaceIds];
  if (space.kind === "private" && !pinned) {
    return spaces.filter((s) => s.kind === "private").map((s) => s.id);
  }
  return [space.id];
}

function summaryText(
  count: number,
  query: string,
  space: SpaceItem | undefined,
  semantic: boolean
): string {
  const scope = space ? i18n.t("nimi.searchScope", { space: space.name }) : "";
  const method = i18n.t(semantic ? "nimi.searchSemantic" : "nimi.searchKeyword");
  return i18n.t(count === 0 ? "nimi.searchEmpty" : "nimi.searchResults", {
    count,
    query,
    scope,
    method,
  });
}

async function executeLocalSearch(
  query: string,
  limit: number,
  semantic: boolean,
  space: SpaceItem | undefined,
  spaces: SpaceItem[],
  spaceIds: number[],
  strictScope: boolean,
  folderId: number | null,
  signal: AbortSignal | undefined,
  isCurrent: () => boolean,
  protectNotes?: NoteScope["protectNotes"]
): Promise<ToolResult> {
  if (strictScope && spaceIds.length === 0) {
    return {
      success: true,
      data: [],
      displayText: summaryText(0, query, space, semantic),
    };
  }
  const singleSpaceId = space?.id ?? (spaceIds.length === 1 ? spaceIds[0] : null);
  const response = semantic
    ? await searchNimiNotes(query, limit, singleSpaceId, folderId, signal)
    : {
        notes: await window.electronAPI.searchNotes(query, limit, singleSpaceId, folderId, spaceIds),
        mode: "keyword" as const,
      };

  if (!isCurrent()) return CANCELLED_SEARCH;
  const spaceNameById = new Map(spaces.map((s) => [s.id, s.name]));
  const inScope = response.notes.filter((note) =>
    strictScope || space != null
      ? spaceIds.includes(note.space_id)
      : note.space_id == null || spaceIds.length === 0 || spaceIds.includes(note.space_id)
  );
  await protectNotes?.(inScope);
  if (!isCurrent()) return CANCELLED_SEARCH;

  const results = inScope.map((note) => ({
    id: note.id,
    title: withoutAttendeesFence(note.title),
    date: note.created_at,
    type: note.note_type,
    space: spaceNameById.get(note.space_id) ?? null,
    content: noteTextPreview(withoutAttendeesFence(note.content ?? ""), query, MAX_CONTENT_LENGTH),
    summary: note.enhanced_content
      ? noteTextPreview(withoutAttendeesFence(note.enhanced_content), query, MAX_CONTENT_LENGTH)
      : undefined,
    transcript: note.transcript
      ? noteTextPreview(noteTranscriptText(note.transcript), query, MAX_CONTENT_LENGTH)
      : undefined,
  }));

  return {
    success: true,
    data: results,
    displayText: summaryText(results.length, query, space, response.mode === "hybrid"),
  };
}

async function executeCloudSearch(
  query: string,
  limit: number,
  space: SpaceItem | undefined,
  spaces: SpaceItem[],
  cloudScope: NoteSearchScope,
  authGeneration: number | null,
  isCurrent: () => boolean,
  protectNotes?: NoteScope["protectNotes"]
): Promise<ToolResult> {
  if (authGeneration == null) throw new Error("Cloud note search requires a verified account");
  const { NotesService } = await import("../../services/NotesService.js");
  if (!isCurrent()) return CANCELLED_SEARCH;
  const { notes } = await NotesService.search(
    query,
    limit,
    "all",
    undefined,
    authGeneration,
    cloudScope
  );
  if (!isCurrent()) return CANCELLED_SEARCH;
  const teamByCloudId = new Map(
    spaces
      .filter((candidate) => candidate.kind === "team")
      .map((candidate) => [candidate.cloud_space_id, candidate])
  );
  const privateSpaces = spaces.filter((candidate) => candidate.kind === "private");
  const privateIds = new Set(privateSpaces.map((candidate) => candidate.id));
  const spaceIds = new Set(spaces.map((candidate) => candidate.id));
  const localNotes: NoteItem[] = [];
  let containsPrivate = false;
  const results = [];

  // The server scopes before ranking. Keep that ranking and check scope again before exposure.
  for (const cloudNote of notes) {
    const team = cloudNote.space_id ? teamByCloudId.get(cloudNote.space_id) : undefined;
    const isPrivate =
      !cloudNote.space_id && !cloudNote.workspace_id && !!cloudScope.privateWorkspaceId;
    if (!team && !isPrivate) continue;
    if (
      isPrivate &&
      cloudNote.private_workspace_id != null &&
      cloudNote.private_workspace_id !== cloudScope.privateWorkspaceId
    )
      continue;
    let local: NoteItem | null = null;
    try {
      local =
        (await window.electronAPI.getNoteForCloudRow?.(cloudNote.client_note_id, cloudNote.id)) ??
        null;
    } catch {
      // Cloud-only results remain useful without a local card; Private still protects the chat.
    }
    if (!isCurrent()) return CANCELLED_SEARCH;
    if (isPrivate) {
      // Legacy NULL placement belongs to the default; a known local move is stronger evidence.
      if (local && !privateIds.has(local.space_id)) continue;
      if (
        cloudNote.private_workspace_id == null &&
        !local &&
        !privateSpaces.some((candidate) => candidate.is_default_private === 1)
      )
        continue;
      containsPrivate = true;
    }
    const linked = local && spaceIds.has(local.space_id) && !local.deleted_at ? local : null;
    if (linked) localNotes.push(linked);
    results.push({
      id: await resolveLocalNoteId(cloudNote.client_note_id ?? cloudNote.id, async () => linked),
      title: cloudNote.title && withoutAttendeesFence(cloudNote.title),
      date: cloudNote.created_at,
      type: cloudNote.note_type,
      score: cloudNote.score,
      space: team?.name ?? privateSpaces[0]?.name ?? null,
      content: withoutAttendeesFence(
        (cloudNote.enhanced_content || cloudNote.content).slice(0, MAX_CONTENT_LENGTH)
      ),
    });
    if (results.length === limit) break;
  }
  // A cloud-only Private hit has no local id for main to inspect. Protect it explicitly.
  await protectNotes?.(localNotes, containsPrivate);
  if (!isCurrent()) return CANCELLED_SEARCH;
  return {
    success: true,
    data: results,
    displayText: summaryText(results.length, query, space, true),
  };
}
