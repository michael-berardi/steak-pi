import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isExpertReviewModel, selectWorkerModel, selectWorkerThinking } from "../src/model-route-policy.ts";
import { routingConfig, setRoutingConfigOverride, verificationGateFor } from "../src/routing-config.ts";
import { configuredWorkerProfiles, resolveWorkerSelection, type WorkerSelector } from "../src/subagents/model-selection.ts";
import { workerChainFallback } from "../src/subagents/pi-worker.ts";
import { isQuotaTierRoute, quotaProviderOf, routeQuotaBlock, readProviderQuota } from "../src/subagents/provider-quota.ts";

type Model = NonNullable<ExtensionContext["model"]>;
const astra = { provider: "openai", id: "gpt-6.3-astra", api: "openai-responses", baseUrl: "https://api.openai.com/v1", input: ["text", "image"] } as Model;
const route = "openai/gpt-6.3-astra";
const profile = "steak-pi/gpt-6-3-astra";
const parent = { provider: "other", id: "worker", input: ["text"] } as Model;
const policy = {
  subscriptionRouteChecks: [{ provider: "openai", host: "api.openai.com", api: astra.api, pathPattern: "^/v1/?$",
    exact: true, oauth: true, modelPattern: "gpt-", excludeIdPattern: "batch" }],
  expertReview: { model: route, thinking: "xhigh", requireOAuth: true, api: astra.api, baseUrl: astra.baseUrl },
  workerProfiles: [{ id: profile, model: route }],
  providerQuotaFallback: [{ quota: "codex", provider: "openai", models: [astra.id], accountRouter: true }],
  verificationGates: [{ match: "^other/worker$", reviewer: "claude-code/claude-opus-5-5" }],
};
function registry(model = astra, oauth = true, available = true) {
  return {
    find: () => model, getAvailable: () => available ? [model] : [], getProvider: () => ({ streamSimple() {} }),
    hasConfiguredAuth: () => available, isUsingOAuth: () => oauth,
  } as unknown as ExtensionContext["modelRegistry"];
}
function review(select: WorkerSelector, catalog = registry()) {
  return resolveWorkerSelection(parent, "low", { ...select, tasks: [{ role: "reviewer", label: "check", task: "Check work" }] },
    catalog, configuredWorkerProfiles(), undefined, {}, {});
}

describe("explicit Astra verifier on a configured ChatGPT subscription", () => {
  beforeEach(() => setRoutingConfigOverride(policy));
  afterEach(() => setRoutingConfigOverride(undefined));

  it.each([{ model: route }, { profile }, { profile: "gpt-6-3-astra" }])("preserves exact override %o", (selector) => {
    const result = review(selector);
    expect(result.model).toBe(astra);
    expect(result.thinkingLevel).toBe("xhigh");
    expect(result.selection).toMatchObject({ provider: "openai", modelId: astra.id, source: "override" });
    expect(result.alternates).toBeUndefined();
    expect(workerChainFallback(result.selection, result.model)).toBeUndefined();
    expect(verificationGateFor("other/worker")?.reviewer).toBe("claude-code/claude-opus-5-5");
  });

  it.each(["gpt-6.2-astra", "gpt-6.3-sol", "gpt-6.3-luna", "gpt-6.30-astra", "gpt-6.3-astra-batch"])("does not elevate %s", id => {
    const other = { ...astra, id };
    expect(isExpertReviewModel(other)).toBe(false);
    expect(selectWorkerThinking(other, "low")).toBe("low");
    expect(quotaProviderOf(other)).toBeUndefined();
    expect(() => review({ model: route }, registry(other))).toThrow(/no fallback/);
  });

  it.each(["openai-codex", "codex", "openrouter", "azure", "local"])("does not transfer expert settings or a quota grant to %s", provider => {
    const other = { ...astra, provider };
    expect(isExpertReviewModel(other)).toBe(false);
    expect(selectWorkerThinking(other, "low")).toBe("low");
    expect(quotaProviderOf(other)).toBeUndefined();
    expect(() => review({ model: provider + "/" + other.id }, registry(other))).toThrow(/pinned/);
  });

  it("refuses unavailable, unauthenticated, misdirected and unregistered selections", () => {
    expect(() => review({ model: route }, registry(astra, true, false))).toThrow(/no fallback/);
    expect(() => review({ model: route }, registry(astra, false))).toThrow(/pinned/);
    expect(() => review({ model: route }, registry({ ...astra, baseUrl: "https://other.example/v1" }))).toThrow(/pinned/);
    expect(() => review({ model: route }, registry({ ...astra, api: "openai-codex-responses" }))).toThrow(/pinned/);
    expect(() => review({ profile: "disk-astra-63" })).toThrow(/unavailable/);
    expect(() => review({ model: "gpt-6.3-astra" })).toThrow(/exact provider/);
    setRoutingConfigOverride({ ...policy, retiredProfiles: ["gpt-6-3-astra"],
      retiredModelPatterns: [{ pattern: "gpt-6[.]3-astra$", message: "retired by fixture" }] });
    expect(() => review({ profile })).toThrow(/retired/);
  });

  it("rejects an unqualified image default before any other reviewer can take it", () => {
    expect(() => {
      setRoutingConfigOverride({ ...policy, implicitReview: { route: "claude-code/claude-opus-5-5", imageRoute: astra.id } });
      routingConfig();
    }).toThrow(/implicitReview.imageRoute/);
  });

  it("honors an exact quota veto even on the legacy reviewer path", async () => {
    const snapshot = await readProviderQuota(async () => ({ providers: {
      codex: { accounts: [{ id: "primary", state: "cooling-down", stateText: "plan used up" }] },
    } }));
    expect(isQuotaTierRoute(route, "codex")).toBe(true);
    expect(routeQuotaBlock(snapshot, astra)).toContain("plan used up");
    expect(selectWorkerModel(parent, ["reviewer"], registry())).toBe(astra);
    expect(selectWorkerModel(parent, ["reviewer"], registry(), {
      skipRoute: step => !!routeQuotaBlock(snapshot, step),
    })).toBe(parent);
    setRoutingConfigOverride({});
    expect(isQuotaTierRoute(route, "codex")).toBe(false);
    expect(isExpertReviewModel(astra)).toBe(false);
  });
});
