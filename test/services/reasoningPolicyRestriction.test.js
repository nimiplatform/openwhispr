const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const esTranslations = require("../../src/locales/es/translation.json");
const enTranslations = require("../../src/locales/en/translation.json");

test("reasoning policy asserts throw messages localized to the active UI language", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-reasoning-policy-test-",
  });

  const { assertAgentAllowedByPolicy, assertReasoningAllowedByPolicy } = await vite.ssrLoadModule(
    "/services/reasoningPolicy.ts"
  );
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");

  usePolicyStore.setState({
    status: "managed",
    appVersion: "1.8.1",
    policy: {
      version: 1,
      transcription: { allowedModes: [], allowedByokProviders: [] },
      llm: { allowedModes: [], allowedByokProviders: [], allowedEnterpriseProviders: [] },
      features: { agentEnabled: false, webSearchEnabled: false },
      sharing: { externalLinkSharing: "disabled" },
      dataRetention: {
        audioRetentionMaxDays: null,
        localHistoryMode: "user_choice",
        cloudBackupAllowed: false,
      },
      minAppVersion: null,
    },
  });

  await i18n.changeLanguage("es");
  assert.notEqual(
    esTranslations.common.policyAgentRestricted,
    enTranslations.common.policyAgentRestricted,
    "the localized strings must differ so this test can prove translation happened"
  );

  assert.throws(() => assertAgentAllowedByPolicy(), {
    message: esTranslations.common.policyAgentRestricted,
  });
  assert.throws(() => assertReasoningAllowedByPolicy("openai", "providers"), {
    message: esTranslations.common.policyAiProcessingRestricted,
  });

  await i18n.changeLanguage("en");
  assert.throws(() => assertAgentAllowedByPolicy(), {
    message: enTranslations.common.policyAgentRestricted,
  });
});

test("running work ends on a settled error, as in main, and only a loading verdict leaves it be", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-running-policy-check-test-",
  });
  const { runningPolicyCheck } = await vite.ssrLoadModule("/services/reasoningPolicy.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  let checks = 0;
  const check = runningPolicyCheck(() => {
    checks += 1;
  });
  for (const [status, code] of [
    ["error", "POLICY_UNRESOLVABLE"],
    ["error", "POLICY_SIGN_IN_REQUIRED"],
    ["error", "DEVICE_POLICY_INVALID"],
  ]) {
    usePolicyStore.setState({ status, code });
    check();
  }
  assert.equal(checks, 3);
  usePolicyStore.setState({ status: "loading", code: "POLICY_LOADING" });
  check();
  assert.equal(checks, 3);
});

test("managed enterprise policies fail closed for Nimi one-shot and streaming AI", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-nimi-policy-fail-closed-",
  });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { defaultDevicePolicy } = require("../../src/helpers/managedDevicePolicy");
  const policy = defaultDevicePolicy();
  policy.llm.allowedModes = ["local"];
  usePolicyStore.setState({ status: "managed", policy, appVersion: "1.11.1" });
  const { default: service } = await vite.ssrLoadModule("/services/ReasoningService.ts");
  t.after(() => service.destroy());

  await assert.rejects(
    service.processText("private", "", null, { systemPrompt: "Answer" }),
    { code: "BUSINESS_AI_POLICY_UNSUPPORTED" }
  );
  await assert.rejects(
    service
      .processTextStreamingAI([{ role: "user", content: "private" }], { systemPrompt: "Answer" })
      .next(),
    { code: "BUSINESS_AI_POLICY_UNSUPPORTED" }
  );
});

test("one-shot reasoning cannot transmit after policy changes to managed", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t);
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const policy = require("../../src/helpers/managedDevicePolicy").defaultDevicePolicy();
  usePolicyStore.setState({ status: "managed", policy, appVersion: "1.11.1" });
  const { default: service } = await vite.ssrLoadModule("/services/ReasoningService.ts");
  t.after(() => service.destroy());
  const request = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected transmission");
  });
  await assert.rejects(
    service.processText("private", "", null, { systemPrompt: "Answer" }),
    { code: "BUSINESS_AI_POLICY_UNSUPPORTED" }
  );
  assert.equal(request.mock.callCount(), 0);
});
