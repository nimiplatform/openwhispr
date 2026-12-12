const test = require("node:test");
const assert = require("node:assert/strict");
const { bundledRegistryData } = require("../../src/models/registryData.js");
const { resolveProviderRequest } = require("../../src/helpers/providerConnectionTest");

// These checks cover the upstream catalog. Nimi onboarding and model selection
// are exercised through onboardingFlow and nimiSessionReadiness.
const providers = bundledRegistryData.transcriptionProviders.map((provider) => provider.id);

test("every provider has a connection check", () => {
  for (const id of providers) {
    assert.doesNotThrow(() => resolveProviderRequest({ provider: id, apiKey: "key" }), id);
  }
});

test("only OpenAI resolves to OpenAI's endpoint and key", async () => {
  const { resolveTranscriptionRoute } = await import("../../src/helpers/transcriptionRoute.ts");

  for (const id of providers) {
    const route = resolveTranscriptionRoute({
      settings: {
        transcriptionMode: "providers",
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: id,
      },
    });
    // A provider with no batch endpoint fails closed, which names no one's.
    if (route.transport === "error") continue;
    assert.equal(route.provider, id);
    if (id === "openai") continue;
    assert.doesNotMatch(String(route.endpoint), /openai\.com/, id);
    assert.notEqual(route.auth?.keyRef, "openai", id);
  }
});
