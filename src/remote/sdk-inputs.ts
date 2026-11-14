import type { RemoteWorkspace } from "./client";

type ScopedAI = RemoteWorkspace["scope"]["client"]["ai"];

// The original assistant still calls the actual scoped SDK. Only its two
// declared data inputs cross the trusted iframe's realm boundary; stream
// receivers and cancellation retain their original references and owner.
export function createWorkspaceTextAI(binding: RemoteWorkspace): ScopedAI {
  const ai = binding.scope.client.ai;
  return Object.freeze({
    ...ai,
    text: Object.freeze({
      ...ai.text,
      streamTurn: (input: Parameters<ScopedAI["text"]["streamTurn"]>[0]) =>
        ai.text.streamTurn(binding.sdkInput(input)),
    }),
    artifacts: Object.freeze({
      ...ai.artifacts,
      upload: (input: Parameters<ScopedAI["artifacts"]["upload"]>[0]) =>
        ai.artifacts.upload(binding.sdkInput(input)),
    }),
  });
}
