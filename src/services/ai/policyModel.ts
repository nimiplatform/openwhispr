import { wrapLanguageModel } from "ai";
import type {
  LanguageModelV3,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { onPolicyRestriction } from "../reasoningPolicy";

export function guardLanguageModel(
  model: LanguageModelV3 | LanguageModelV4,
  assertAllowed: () => void
) {
  const watch = (params: LanguageModelV4CallOptions) => {
    assertAllowed();
    const controller = new AbortController();
    const unsubscribe = onPolicyRestriction(assertAllowed, (error) => controller.abort(error));
    const signal = params.abortSignal
      ? AbortSignal.any([params.abortSignal, controller.signal])
      : controller.signal;
    return {
      signal,
      unsubscribe,
      assert() {
        signal.throwIfAborted();
        assertAllowed();
      },
    };
  };
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      async wrapGenerate({ params, model: wrappedModel }) {
        const scope = watch(params);
        try {
          const result = await wrappedModel.doGenerate({ ...params, abortSignal: scope.signal });
          scope.assert();
          return result;
        } finally {
          scope.unsubscribe();
        }
      },
      async wrapStream({ params, model: wrappedModel }) {
        const scope = watch(params);
        try {
          const result = await wrappedModel.doStream({ ...params, abortSignal: scope.signal });
          scope.assert();
          const reader = result.stream.getReader();
          let onAbort: () => void;
          const cleanup = () => {
            scope.unsubscribe();
            scope.signal.removeEventListener("abort", onAbort);
          };
          const stream = new ReadableStream<LanguageModelV4StreamPart>({
            start(controller) {
              onAbort = () => {
                cleanup();
                controller.error(scope.signal.reason);
                void reader.cancel(scope.signal.reason).catch(() => {});
              };
              scope.signal.addEventListener("abort", onAbort, { once: true });
            },
            async pull(controller) {
              try {
                scope.assert();
                const chunk = await reader.read();
                scope.assert();
                if (chunk.done) {
                  cleanup();
                  controller.close();
                } else controller.enqueue(chunk.value);
              } catch (error) {
                cleanup();
                controller.error(error);
                void reader.cancel(error).catch(() => {});
              }
            },
            cancel(reason) {
              cleanup();
              return reader.cancel(reason);
            },
          });
          return { ...result, stream };
        } catch (error) {
          scope.unsubscribe();
          throw error;
        }
      },
    },
  });
}
