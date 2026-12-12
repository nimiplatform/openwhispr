import type { NoteItem, ConversationPreview } from "../types/electron";

export async function searchNimiNotes(
  query: string,
  limit = 5,
  spaceId: number | null = null,
  folderId: number | null = null,
  signal?: AbortSignal
): Promise<{ notes: NoteItem[]; mode: "keyword" | "hybrid" }> {
  const { runNimiRequest } = await import("./nimiClient");
  return runNimiRequest("openwhispr.notes.search", { query, limit, spaceId, folderId }, signal);
}

export async function searchNimiConversations(
  query: string,
  limit = 20,
  signal?: AbortSignal
): Promise<{ conversations: ConversationPreview[]; mode: "keyword" | "semantic" }> {
  const { runNimiRequest } = await import("./nimiClient");
  return runNimiRequest("openwhispr.conversations.search", { query, limit }, signal);
}
