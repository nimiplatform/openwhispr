import ReasoningService from "./ReasoningService";
import type { ReasoningConfig } from "./BaseReasoningService";
import { getSettings } from "../stores/settingsStore";
import {
  buildSelectionEditSystemPrompt,
  buildSelectionEditUserPrompt,
  createSelectionCompletionMarker,
  extractSelectionEditReplacement,
  isSelectionQuestionResponse,
} from "../helpers/selectionEditing";
import { appendScreenContextSuffix, resolvePrompt } from "../config/prompts";
import { getLlmDictionaryWords } from "../utils/snippets";
import { getAgentName } from "../utils/agentName";
import { usePolicyStore } from "../stores/policyStore";
import { isScreenContextAllowed } from "../stores/policyRules";
import { resolveDictationToneStyle, type ToneAppCategory } from "../config/toneStyle";
import { selectionEditToneSentence } from "../config/prompts/toneStyle";
import type { ChatImageAttachment } from "../components/chat/types";

/** Null means the instruction asks about the selection; answer it in chat. */
export async function editSelectedText(
  instruction: string,
  selectedText: string,
  {
    attachment,
    appCategory,
    signal,
  }: {
    attachment?: ChatImageAttachment | null;
    appCategory?: ToneAppCategory | null;
    signal: AbortSignal;
  }
): Promise<string | null> {
  const settings = getSettings();
  const agentName = getAgentName();
  const screenContext =
    attachment && isScreenContextAllowed(usePolicyStore.getState())
      ? { data: attachment.image, mediaType: attachment.mediaType }
      : undefined;
  const marker = createSelectionCompletionMarker();
  const dictionary = getLlmDictionaryWords(settings, { includeTriggers: false });
  const toneSentence = settings.toneStyleEnabled
    ? selectionEditToneSentence(resolveDictationToneStyle(settings.toneStyles, appCategory ?? null))
    : "";
  const basePrompt = [
    resolvePrompt("dictationAgent", {
      agentName,
      language: settings.preferredLanguage,
      customDictionary: dictionary,
      uiLanguage: settings.uiLanguage,
    }),
    toneSentence,
  ]
    .filter(Boolean)
    .join("\n\n");
  const systemPrompt = buildSelectionEditSystemPrompt(basePrompt, marker);
  const config: ReasoningConfig = {
    signal,
    inferenceScope: "dictationAgent",
    requiresAgent: true,
    disableThinking: settings.dictationAgentDisableThinking,
    reasoningEffort: settings.dictationAgentReasoningEffort,
    systemPrompt,
    maxTokens: 8192,
    contextSize: 16384,
    temperature: 0.2,
    requireCompleteOutput: true,
    requestId: crypto.randomUUID(),
  };
  if (screenContext) {
    config.screenContext = screenContext;
    const screenPrompt = appendScreenContextSuffix(basePrompt, settings.uiLanguage);
    config.systemPrompt = buildSelectionEditSystemPrompt(screenPrompt, marker);
  }

  signal.throwIfAborted();
  const userPrompt = buildSelectionEditUserPrompt(instruction, selectedText);
  const run = (runConfig: ReasoningConfig): Promise<string> =>
    ReasoningService.processText(userPrompt, "", agentName, runConfig);

  let result: string;
  try {
    result = await run(config);
  } catch (error) {
    // As with the wake word, a screenshot the model or transport rejects
    // must not cost the edit: run it once more without the screenshot.
    if (!config.screenContext || signal.aborted) throw error;
    result = await run({ ...config, screenContext: undefined, systemPrompt });
  }
  signal.throwIfAborted();
  if (isSelectionQuestionResponse(result, marker)) return null;
  return extractSelectionEditReplacement(result, marker);
}
