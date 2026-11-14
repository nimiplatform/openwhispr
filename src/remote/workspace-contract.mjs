import { z } from "zod";
import catalog from "./workspace-catalog.json" with { type: "json" };
import speakerLimits from "../constants/speakerDetection.json" with { type: "json" };

export const INTEGRATION_ID = "openwhispr.workspace.v1";
export const CHUNK_BYTES = 131072;
export const PAYLOAD_BYTES = 32 * 1024 * 1024;
export const AUDIO_BYTES = 1024 * 1024 * 1024;
const text = z.string().max(PAYLOAD_BYTES);
const label = z.string().max(4096);
const id = z.number().int().positive();
const optionalId = id.nullable().optional();
const jsonObject = z.record(z.string(), z.json());
const noteUpdates = z.strictObject({
  title: text.nullable().optional(),
  content: text.optional(),
  enhanced_content: text.nullable().optional(),
  enhancement_prompt: text.nullable().optional(),
  enhancement_template_id: optionalId,
  enhanced_at_content_hash: label.nullable().optional(),
  folder_id: optionalId,
  space_id: optionalId,
  transcript: text.nullable().optional(),
  calendar_event_id: label.nullable().optional(),
  participants: text.nullable().optional(),
  diarization_enabled: z.number().int().min(0).max(1).optional(),
  expected_speaker_count: z
    .number()
    .int()
    .min(1)
    .max(speakerLimits.MAX_SPEAKER_COUNT)
    .nullable()
    .optional(),
});
const actionFields = z.strictObject({
  name: label.optional(),
  description: text.optional(),
  prompt: text.optional(),
  icon: label.optional(),
  sort_order: z.number().int().optional(),
  sections: z.json().optional(),
  output: z.json().optional(),
  kind: z.string().max(64).optional(),
});
const words = z.array(label).max(50000);
const parameters = {
  id,
  text,
  rawText: text.nullable().optional(),
  title: text.nullable().optional(),
  content: text,
  query: text,
  name: label,
  description: text.optional(),
  prompt: text.optional(),
  icon: label.optional(),
  noteType: z.enum(["personal", "meeting", "upload"]).nullable().optional(),
  audioDuration: z.number().nonnegative().nullable().optional(),
  folderId: optionalId,
  spaceId: optionalId,
  noteId: optionalId,
  conversationId: id,
  limit: z.number().int().min(1).max(100000).optional(),
  offset: z.number().int().nonnegative().optional(),
  includeArchived: z.boolean().optional(),
  words,
  snippets: z.array(jsonObject).max(50000),
  changes: z.strictObject({ add: words.optional(), remove: words.optional() }),
  fields: actionFields.optional(),
  role: z.enum(["user", "assistant", "system", "tool"]),
  metadata: jsonObject.optional(),
  input: z.strictObject({
    eventId: label,
    wordCount: z.number().int().nonnegative(),
    occurredAt: label,
    localDate: label,
    spokenDurationMs: z.number().nonnegative().nullable().optional(),
    mode: label,
    provider: label.nullable().optional(),
    model: label.nullable().optional(),
  }),
};
export const businessSchemas = Object.fromEntries(
  catalog.map((row) => {
    const fields = {};
    for (const name of row.parameters) {
      // Remote plain-note creation cannot assign a PC path or cloud/account ownership.
      if (name === "sourceFile") continue;
      if (name === "updates")
        fields[name] = row.operation === "notes.update" ? noteUpdates : actionFields;
      else if (name === "options")
        fields[name] =
          row.operation === "history.list"
            ? z.strictObject({ includeDiscarded: z.boolean().optional() }).optional()
            : z
                .strictObject({
                  status: z.string().max(64).optional(),
                  errorMessage: text.nullable().optional(),
                  errorCode: label.nullable().optional(),
                  routeKind: label.nullable().optional(),
                  clientTranscriptionId: label.optional(),
                  analyticsOccurredAt: label.nullable().optional(),
                  recognition: z.json().nullable().optional(),
                })
                .optional();
      else if (parameters[name]) fields[name] = parameters[name];
      else throw new Error(`Review the workspace parameter ${row.operation}.${name}`);
    }
    return [row.operation, z.strictObject(fields)];
  })
);
const opaqueId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9-]+$/);
const mime = z.enum(["audio/wav", "audio/webm", "audio/ogg", "audio/mp4"]);
export const workflowSchemas = {
  "workflow.ai-access": z.strictObject({}),
  "workflow.transcribe": z.strictObject({
    data: z.string().max(PAYLOAD_BYTES),
    mimeType: mime,
    language: label.optional(),
    prompt: z.string().max(4096).optional(),
    timestamps: z.boolean().optional(),
    diarization: z.boolean().optional(),
  }),
  "workflow.edit-text": z.strictObject({
    text,
    systemPrompt: text,
    maxTokens: z.number().int().positive().optional(),
    temperature: z.number().optional(),
    disableThinking: z.boolean().optional(),
    requireCompleteOutput: z.boolean().optional(),
    inferenceScope: z.string().max(128).optional(),
  }),
  "workflow.notes-search": z.strictObject({
    query: text,
    limit: parameters.limit,
    spaceId: optionalId,
    folderId: optionalId,
  }),
  "workflow.conversations-search": z.strictObject({ query: text, limit: parameters.limit }),
  "workflow.history-retry": z.strictObject({
    id,
    language: label.optional(),
    prompt: z.string().max(4096).optional(),
    preferredLanguage: label.optional(),
    cleanupPrompt: z.string().max(32768).optional(),
    translationPrompt: z.string().max(32768).optional(),
    translationSourceLanguage: label.optional(),
    translationTargetLanguage: label.optional(),
    chineseScriptPreference: label.optional(),
  }),
  "workflow.recording-begin": z.strictObject({ mimeType: mime }),
  "workflow.recording-append": z.strictObject({
    offset: z.number().int().nonnegative(),
    data: z.string().max(174764),
  }),
  "workflow.recording-transcribe": z.strictObject({
    language: label.optional(),
    prompt: z.string().max(4096).optional(),
  }),
  "workflow.transcribe-file": z.strictObject({
    fileId: opaqueId,
    language: label.optional(),
    timestamps: z.boolean().optional(),
    diarization: z.boolean().optional(),
    numSpeakers: z.number().int().min(1).max(speakerLimits.MAX_SPEAKER_COUNT).nullable().optional(),
    retainForNote: z.boolean().optional(),
  }),
  "workflow.commit-note": z.strictObject({
    title: z.string().min(1).max(1000),
    sourceName: label.optional(),
    folderId: optionalId,
  }),
  "workflow.cancel": z.strictObject({}),
  "workflow.detach": z.strictObject({}),
};
export const workflowCommands = {
  "workflow.ai-access": "openwhispr.business.ai-access",
  "workflow.transcribe": "openwhispr.ai.transcribe",
  "workflow.edit-text": "openwhispr.ai.edit-text",
  "workflow.notes-search": "openwhispr.notes.search",
  "workflow.conversations-search": "openwhispr.conversations.search",
  "workflow.history-retry": "openwhispr.history.retry",
  "workflow.recording-begin": "openwhispr.recording.begin",
  "workflow.recording-append": "openwhispr.recording.append",
  "workflow.recording-transcribe": "openwhispr.recording.transcribe",
  "workflow.transcribe-file": "openwhispr.ai.transcribe-file",
  "workflow.commit-note": "openwhispr.upload.commit-note",
  "workflow.cancel": "openwhispr.ai.cancel",
  "workflow.detach": "openwhispr.ai.detach",
};
export const mediaSchemas = {
  "notes.export": z.strictObject({ noteId: id, format: z.enum(["txt", "md"]) }),
  "transcripts.export": z.strictObject({
    noteId: id,
    format: z.enum(["txt", "srt", "md", "json"]),
    source: jsonObject.optional(),
  }),
  "media.history.open": z.strictObject({ id }),
  "media.note.open": z.strictObject({
    noteId: id,
    recordingSessionId: z.string().max(128).optional(),
    source: z.enum(["mic", "system"]).optional(),
  }),
  "media.history.attach": z.strictObject({ id, fileId: opaqueId, metadata: jsonObject.optional() }),
  "media.url-import": z.strictObject({ url: z.string().min(1).max(2048), downloadId: opaqueId }),
  "media.url-cancel": z.strictObject({ downloadId: opaqueId.optional() }),
};
export const meetingSchemas = {
  "meeting.prepare": z.strictObject({}),
  "meeting.start": z.strictObject({
    captureRequestId: opaqueId,
    noteId: id,
    language: label.optional(),
    prompt: z.string().max(4096).optional(),
    diarization: z.boolean(),
    numSpeakers: z.number().int().min(1).max(speakerLimits.MAX_SPEAKER_COUNT).nullable().optional(),
  }),
  "meeting.stop": z.strictObject({ captureRequestId: opaqueId }),
  "meeting.cancel": z.strictObject({ captureRequestId: opaqueId }),
  "meeting.configure": z.strictObject({
    captureRequestId: opaqueId,
    enabled: z.boolean(),
    expectedCount: z
      .number()
      .int()
      .min(1)
      .max(speakerLimits.MAX_SPEAKER_COUNT)
      .nullable()
      .optional(),
  }),
};
const schemaJson = (schema) => JSON.stringify(z.toJSONSchema(schema, { target: "draft-7" }));
const response = JSON.stringify({ type: "object", additionalProperties: true });
const operation = (name, description, schema, effect = "read") => ({
  name,
  displayName: name.replaceAll(".", " · "),
  description,
  effect,
  inputSchemaJson: schemaJson(schema),
  outputSchemaJson: response,
  supportsCancel: false,
  retryPolicy: "none",
});
const scoped = (fields) => z.strictObject({ sessionId: opaqueId, ...fields });
const bodyInput = (body) =>
  scoped({
    commandId: opaqueId,
    requestId: opaqueId,
    payload: body.optional(),
    payloadId: opaqueId.optional(),
  }).refine((value) => (value.payload !== undefined) !== (value.payloadId !== undefined));
// Refinements are enforced when materializing the body at the PC trust boundary;
// the declared oneOf makes the same single-source rule explicit to Runtime.
function submitted(name, body, effect, description) {
  const result = operation(name, description, bodyInput(body), effect);
  const schema = JSON.parse(result.inputSchemaJson);
  schema.oneOf = [
    { required: ["payload"], not: { required: ["payloadId"] } },
    { required: ["payloadId"], not: { required: ["payload"] } },
  ];
  result.inputSchemaJson = JSON.stringify(schema);
  return result;
}
const writeNames = new Set([
  "create",
  "save",
  "delete",
  "clear",
  "record",
  "replace",
  "edit",
  "update",
  "rename",
  "move",
  "append",
  "archive",
  "unarchive",
]);
export const operations = [
  operation(
    "workspace.open",
    "Open this caller's original verified PC business workspace. Nimi identity is not a business login ticket.",
    z.strictObject({}),
    "write"
  ),
  operation(
    "workspace.inspect",
    "Read this PC workspace and policy; a changed business account ends the old scope.",
    scoped({})
  ),
  operation(
    "workspace.events",
    "Read bounded original business events, never Host credentials or arbitrary native events.",
    scoped({ cursor: z.number().int().nonnegative() })
  ),
  operation(
    "workspace.close",
    "Release this viewing session; explicit workflow cancellation remains a separate action.",
    scoped({}),
    "write"
  ),
  ...catalog.map((row) =>
    submitted(
      row.operation,
      businessSchemas[row.operation],
      writeNames.has(row.operation.split(".").at(-1)) ? "write" : "read",
      `Use the original OpenWhispr ${row.operation} business operation in the captured PC account. It is never automatically replayed.`
    )
  ),
  ...Object.entries(workflowSchemas).map(([name, body]) =>
    submitted(
      name,
      body,
      "write",
      `Run the original PC ${name} workflow once. Observe its original request; cancellation and detachment are explicit.`
    )
  ),
  ...Object.entries(mediaSchemas).map(([name, body]) =>
    submitted(
      name,
      body,
      ["media.history.attach", "media.url-import", "media.url-cancel"].includes(name)
        ? "write"
        : "read",
      `Use the original OpenWhispr ${name} result. Files are selected by owned object or note identity, never an arbitrary PC path.`
    )
  ),
  ...Object.entries(meetingSchemas).map(([name, body]) =>
    submitted(
      name,
      body,
      name === "meeting.prepare" ? "read" : "write",
      "Control this caller's microphone-note workflow. The PC's original finite audio scheduler, real word alignment and media persistence own the result. PC system audio is not captured."
    )
  ),
  operation(
    "meeting.audio",
    "Append one ordered microphone PCM16 mono 24 kHz frame batch. Never repeat an uncertain frame write.",
    scoped({
      captureRequestId: opaqueId,
      offset: z.number().int().nonnegative(),
      data: z.string().max(174764),
    }),
    "write"
  ),
  operation(
    "meeting.state",
    "Read this caller's capture state without recording or restarting it.",
    scoped({ captureRequestId: opaqueId })
  ),
  operation(
    "request.read",
    "Read this caller's original operation outcome without resubmitting it.",
    scoped({ commandId: opaqueId })
  ),
  operation(
    "response.read",
    "Read an ordered result chunk owned by this caller and workspace.",
    scoped({ id: opaqueId, offset: z.number().int().nonnegative() })
  ),
  operation(
    "response.release",
    "Release a consumed result snapshot.",
    scoped({ id: opaqueId }),
    "write"
  ),
  operation(
    "upload",
    "Stage bounded payload or audio bytes for a named business operation; this never grants PC path access.",
    scoped({
      action: z.enum(["begin", "append", "finish", "release", "keep"]),
      id: opaqueId.optional(),
      ids: z.array(opaqueId).max(64).optional(),
      kind: z.enum(["payload", "audio"]).optional(),
      name: z.string().max(1024).optional(),
      size: z.number().int().min(1).max(AUDIO_BYTES).optional(),
      offset: z.number().int().nonnegative().optional(),
      data: z.string().max(174764).optional(),
    }),
    "write"
  ),
];
export { catalog };
