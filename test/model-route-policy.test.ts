import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sdkPiAiUrl } from "./helpers/pi-sdk-dependencies.ts";
import { assertModelRoute, assertSubscriptionRequest, guardProvider, selectWorkerModel, selectWorkerThinking, createRegistryGuard, GPT_ROUTE_ERROR, isModelRouteAllowed, guardModelRuntime, isExpertReviewModel, selectChainedWorkerModel, eligibleChainFallback, workerChainFor, recordedWorkerChain, type WorkerRouteStep } from "../src/model-route-policy.ts";
import { workerChainFallback } from "../src/subagents/pi-worker.ts";
import { eligibleGoFallback } from "../src/opencode-go-routing.ts";
import { TERRA_MODEL, DEFAULT_TEXT_WORKER_CHAIN, DEFAULT_MULTIMODAL_WORKER_CHAIN, ROUTINE_GPT_MODEL, EXPERT_TEXT_REVIEW_CHAIN, EXPERT_MULTIMODAL_REVIEW_CHAIN } from "./helpers/routing-fixture.ts";
import type { QuotaSnapshot } from "../src/subagents/provider-quota.ts";

// The SDK's own pi-ai event stream: chain tests exercise real provider streams.
const { createAssistantMessageEventStream } = await import(/* @vite-ignore */ sdkPiAiUrl);

type Model = Parameters<typeof assertSubscriptionRequest>[0];
type Provider = Parameters<typeof guardProvider>[0];

// These are provider-policy tests: pin an empty harness directory so the curated
// picker scope stays unknown (fail open) instead of reading the operator's live
// manifests. Curation itself is covered by test/model-visibility.test.ts.
const emptyHarnessDir = mkdtempSync(join(tmpdir(), "policy-no-harness-"));
beforeAll(() => { vi.stubEnv("ULTRATERM_HARNESS_DIR", emptyHarnessDir); vi.stubEnv("ULTRATERM_HARNESS_RESOURCES", emptyHarnessDir); });
afterAll(() => { vi.unstubAllEnvs(); rmSync(emptyHarnessDir, { recursive: true, force: true }); });
// Resolve the SDK's own pi-ai: 0.86 requires normalization before provider dispatch.
const { normalizeContext } = await import(/* @vite-ignore */ sdkPiAiUrl);
function emptyContext(): Parameters<Provider["streamSimple"]>[1] {
  // 0.85 accepts Context directly and does not export normalizeContext.
  const normalize = typeof normalizeContext === "function" ? normalizeContext : (context: { messages: never[] }) => context;
  return normalize({ messages: [] });
}

type Registry = Parameters<typeof selectWorkerModel>[2];
const astra = {
  id: "gpt-6-astra", name: "GPT-6 Astra", provider: "openai-codex",
  api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api",
  input: ["text", "image"],
} as Model;
const luna = { ...astra, id: "gpt-5.6-luna", name: "GPT-5.6 Luna" };
const mimo = { ...astra, id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash", provider: "xiaomi", api: "openai-completions", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1" } as Model;
// FINAL automatic worker chain fixtures: real verified endpoints only.
const chainModels = {
  goPrimary: { ...astra, id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "opencode-go", api: "openai-completions", baseUrl: "https://opencode.ai/zen/go/v1", input: ["text"] } as Model,
  sol: { ...astra, id: "gpt-6.1-terra", name: "GPT-6.1 Terra", input: ["text"] } as Model,
  mimoFlash: { ...astra, id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash", provider: "xiaomi", api: "openai-completions", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1", input: ["text", "image"] } as Model,
  mimoPro: { ...astra, id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", provider: "xiaomi", api: "openai-completions", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1", input: ["text", "image"] } as Model,
  zaiGlm: { ...astra, id: "glm-5.3-flash", name: "GLM-5.3 Flash", provider: "zai", api: "openai-completions", baseUrl: "https://api.z.ai/api/coding/paas/v4", input: ["text", "image"] } as Model,
  // The reviewed OpenRouter Exacto route that leads the default text worker chain (2026-10-31).
  openRouter: { ...astra, id: "deepseek/deepseek-v4.1-flash-1017:exacto", name: "DeepSeek V4.1 Flash (OpenRouter Exacto)", provider: "openrouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", input: ["text"] } as Model,
};
const OPENROUTER_STEP = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1017:exacto" } as const;
const GO_STEP = { provider: "opencode-go", id: "deepseek-v4.1-flash" } as const;
const TERRA_STEP = { provider: "openai-codex", id: "gpt-6.1-terra" } as const;

/** Chain registries resolve exact provider/id pairs, like the native registry. */
function chainRegistry(models: readonly Model[] = Object.values(chainModels) as Model[]): Registry {
  return {
    find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
    getAvailable: () => [...models],
    hasConfiguredAuth: () => true,
    isUsingOAuth: () => true,
    getProvider: () => ({ streamSimple() {} }),
  } as unknown as Registry;
}

function fakeProvider(id = "openai-codex") {
  return {
    id, name: id, auth: {}, getModels: () => id === "xiaomi" ? [mimo] : [astra],
    stream: vi.fn(() => "stream"), streamSimple: vi.fn(() => "simple"),
    fetchDeferred: vi.fn(() => "deferred"), cancelDeferred: vi.fn(async () => {}),
  } as unknown as Provider;
}

function fakeRegistry() {
  const native = new Map<string, Provider>();
  const registry = {
    getAll: () => [astra, mimo],
    getProvider: (id: string) => native.get(id) ?? fakeProvider(id),
    getRegisteredNativeProvider: (id: string) => native.get(id),
    registerProvider: vi.fn((provider: Provider) => native.set(provider.id, provider)),
    isUsingOAuth: vi.fn(() => true),
    hasConfiguredAuth: vi.fn((_model: Model) => true),
    getAvailable: vi.fn(() => [astra, mimo]),
    find: vi.fn(() => luna),
  };
  return { registry: registry as unknown as Registry, native, methods: registry };
}

describe("synthetic: GPT coding-plan route policy", () => {
  it.each(["gpt-6-astra", "gpt-5.6-luna", "gpt4", "chatgpt-4o-latest", "openai/gpt-6-astra", "GPT-7"])('denies GPT family %s outside Codex', (id) => {
    for (const provider of ["openrouter", "openai", "azure", "zai", "OPENAI-CODEX", "openai-codex "]) {
      expect(() => assertModelRoute({ id, provider })).toThrow(GPT_ROUTE_ERROR);
    }
  });
  it("detects friendly-name aliases and rejects batch or nested provider routes", () => {
    expect(() => assertModelRoute({ id: "alias", name: "GPT-6 Astra", provider: "openrouter" })).toThrow();
    for (const id of ["gpt-6-astra:batch", "gpt-6-astra-batch", "openrouter/openai/gpt-6-astra"]) {
      expect(() => assertModelRoute({ id, provider: "openai-codex" })).toThrow();
    }
  });
  it("allows non-GPT routes unchanged", () => {
    expect(() => assertSubscriptionRequest(mimo, false)).not.toThrow();
    expect(() => assertModelRoute({ ...mimo, provider: "openrouter" })).not.toThrow();
  });
  it("requires actual OAuth, Codex API, and official coding-plan endpoint", () => {
    expect(() => assertSubscriptionRequest(astra, true)).not.toThrow();
    expect(() => assertSubscriptionRequest(astra, false)).toThrow();
    expect(() => assertSubscriptionRequest({ ...astra, api: "openai-responses" }, true)).toThrow();
    for (const baseUrl of ["https://openrouter.ai/api/v1", "https://api.openai.com/v1", "https://chatgpt.com.evil.test/backend-api", "http://chatgpt.com/backend-api", "https://chatgpt.com/backend-api?proxy=1", "https://user@chatgpt.com/backend-api"]) {
      expect(() => assertSubscriptionRequest({ ...astra, baseUrl }, true)).toThrow();
    }
  });
  it("blocks every provider execution entry before any delegate is called", async () => {
    const provider = fakeProvider("openrouter");
    const guarded = guardProvider(provider, () => true);
    const blocked = { ...astra, provider: "openrouter" };
    expect(() => guarded.stream(blocked, emptyContext())).toThrow();
    expect(() => guarded.streamSimple(blocked, emptyContext())).toThrow();
    expect(() => guarded.fetchDeferred!(blocked, {} as never)).toThrow();
    await expect(guarded.cancelDeferred!(blocked, {} as never)).rejects.toThrow();
    for (const key of ["stream", "streamSimple", "fetchDeferred", "cancelDeferred"] as const) {
      expect(provider[key]).not.toHaveBeenCalled();
    }
  });
  it("preserves dispatch API coverage while hiding forbidden availability without removing MiMo images", () => {
    const blocked = { ...astra, provider: "openrouter" };
    const batch = { ...astra, id: "gpt-6-astra:batch" };
    const imageMimo = { ...mimo, input: ["text", "image"] } as Model;
    const models = [astra, blocked, batch, imageMimo];
    const filterModels = vi.fn((items: Model[]) => items);
    const guarded = guardProvider({ ...fakeProvider(), getModels: () => models, filterModels }, () => true);
    expect(guarded.getModels()).toEqual([...models, TERRA_MODEL]);
    expect(guarded.filterModels!(models, undefined)).toEqual([astra, imageMimo]);
    expect(filterModels).toHaveBeenCalledWith(models, undefined);
    expect(models).toHaveLength(4);
    expect(imageMimo.input).toContain("image");
  });

  it("keeps nonthrowing catalog decisions equivalent to dispatch route assertions", () => {
    const cases = [
      [astra, true], [mimo, true], [{ ...mimo, provider: "openrouter" }, true],
      [{ ...astra, id: "openai-codex/gpt-6-astra" }, true],
      [{ ...astra, provider: "openrouter" }, false],
      [{ ...astra, provider: "OPENAI-CODEX" }, false],
      [{ ...astra, id: "gpt-6-astra:batch" }, false],
      [{ ...astra, id: "openrouter/openai/gpt-6-astra" }, false],
      [{ ...astra, id: "alias", provider: "zai" }, false],
    ] as const;
    for (const [model, allowed] of cases) {
      expect(isModelRouteAllowed(model)).toBe(allowed);
      if (allowed) expect(() => assertModelRoute(model)).not.toThrow();
      else expect(() => assertModelRoute(model)).toThrow(GPT_ROUTE_ERROR);
    }
  });

  it("allocates no rejection exceptions while filtering a mixed catalog", () => {
    const models = Array.from({ length: 1024 }, (_, index) =>
      index % 2 ? { ...astra, provider: "openrouter" } : mimo);
    const guarded = guardProvider({ ...fakeProvider(), getModels: () => models }, () => true);
    const { visible, filtered, errorCount } = (() => {
      const errors = vi.spyOn(globalThis, "Error");
      try {
        const visible = guarded.getModels();
        const filtered = guarded.filterModels!(models, undefined);
        return { visible, filtered, errorCount: errors.mock.calls.length };
      } finally {
        errors.mockRestore();
      }
    })();
    expect(errorCount).toBe(0);
    expect(visible).toHaveLength(1025);
    expect(filtered).toHaveLength(512);
    expect(filtered.every((model) => model === mimo)).toBe(true);
  });

  it("checks OAuth at execution time and passes allowed requests through unchanged", async () => {
    const provider = fakeProvider();
    let oauth = true;
    const guarded = guardProvider(provider, () => oauth);
    const context = emptyContext();
    const options = { signal: new AbortController().signal };
    const events = guarded.streamSimple(astra, context, options);
    for await (const _event of events) { /* drain native gate */ }
    expect(provider.streamSimple).toHaveBeenCalledWith(astra, context, options);
    oauth = false;
    expect(() => guarded.streamSimple(astra, context, options)).toThrow();
    expect(provider.streamSimple).toHaveBeenCalledTimes(1);
  });
  it("installs once per provider and re-guards a replaced provider", () => {
    const { registry, native, methods } = fakeRegistry();
    const install = createRegistryGuard();
    install(registry); install(registry);
    createRegistryGuard()(registry); // A fresh extension factory after /reload.
    expect(methods.registerProvider).toHaveBeenCalledTimes(2);
    native.delete("openai-codex");
    install(registry);
    expect(methods.registerProvider).toHaveBeenCalledTimes(3);
  });
  it("guards every catalog provider even before its credentials resolve", () => {
    // 0.8.1 keeps guard-all: the guard also carries the curated picker filter and
    // the pre-output fallback metering check, and Pi resolves file-backed auth
    // after the first install, so a credentials-only filter would skip both.
    const { registry, native, methods } = fakeRegistry();
    const openrouterGpt = { ...astra, provider: "openrouter" } as Model;
    registry.getAll = () => [astra, mimo, openrouterGpt];
    methods.hasConfiguredAuth.mockImplementation((model: Model) => model.provider === "xiaomi");
    createRegistryGuard()(registry);
    expect([...native.keys()].sort()).toEqual(["openai-codex", "openrouter", "xiaomi"]);
    expect(() => native.get("openrouter")!.streamSimple(openrouterGpt, emptyContext())).toThrow(GPT_ROUTE_ERROR);
    // The 0.7.0 `active` argument is accepted and changes nothing.
    createRegistryGuard()(registry, openrouterGpt);
    expect([...native.keys()].sort()).toEqual(["openai-codex", "openrouter", "xiaomi"]);
  });
  it("re-guards a new configured API without stacking unchanged wrappers", () => {
    const { registry, native, methods } = fakeRegistry();
    const install = createRegistryGuard();
    install(registry);
    const overlay = { ...astra, api: "openai-completions" } as Model;
    const base = native.get("openai-codex")!;
    registry.getAll = () => [overlay, mimo];
    registry.getProvider = (id) => id === "openai-codex"
      ? { ...base, getModels: () => [overlay] } : native.get(id);
    install(registry);
    expect(methods.registerProvider).toHaveBeenCalledTimes(4);
    expect(() => native.get("openai-codex")!.streamSimple(overlay, emptyContext())).toThrow(GPT_ROUTE_ERROR);
    install(registry);
    expect(methods.registerProvider).toHaveBeenCalledTimes(4);
  });

  it("reapplies worker runtime guards after an API refresh without stacking unchanged providers", () => {
    const { registry, native, methods } = fakeRegistry();
    const runtime = {
      getModel: (provider: string, id: string) => registry.getAll().find(model => model.provider === provider && model.id === id),
      getModels: () => registry.getAll(),
      getProvider: (id: string) => registry.getProvider(id),
      getRegisteredNativeProvider: (id: string) => registry.getRegisteredNativeProvider(id),
      registerNativeProvider: (provider: Provider) => registry.registerProvider(provider),
      isUsingOAuth: () => true,
    } as unknown as Parameters<typeof guardModelRuntime>[0];
    guardModelRuntime(runtime); guardModelRuntime(runtime);
    expect(methods.registerProvider).toHaveBeenCalledTimes(2);
    const overlay = { ...astra, api: "openai-completions" } as Model;
    const base = native.get("openai-codex")!;
    registry.getAll = () => [overlay, mimo];
    registry.getProvider = (id) => id === "openai-codex"
      ? { ...base, getModels: () => [overlay] } : native.get(id);
    guardModelRuntime(runtime);
    expect(methods.registerProvider).toHaveBeenCalledTimes(4);
    expect(() => native.get("openai-codex")!.streamSimple(overlay, emptyContext())).toThrow(GPT_ROUTE_ERROR);
  });

  it("defaults Astra worker effort to medium without changing other models", () => {
    expect(selectWorkerThinking(astra, "high")).toBe("medium");
    expect(selectWorkerThinking({ id: "openai-codex/gpt-6-astra" }, "xhigh")).toBe("medium");
    expect(selectWorkerThinking(mimo, "high")).toBe("high");
    expect(selectWorkerThinking(luna, "low")).toBe("low");
  });
  it.each(["high", "xhigh"] as const)("requires a concrete benefit before escalating Astra to %s", (level) => {
    expect(() => selectWorkerThinking(astra, "high", level)).toThrow(/concrete task benefit/);
    expect(selectWorkerThinking(astra, "medium", level, "Analyze concurrent credential rotation and crash recovery invariants.")).toBe(level);
  });

  it("routes routine GPT runs through the final text chain, retaining the parent for review", () => {
    const chain = chainRegistry();
    // Go heads the chain: no allowlist grant is needed for the prepaid subscription tier.
    expect(selectWorkerModel(astra, ["scout", "worker"], chain)).toEqual(chainModels.goPrimary);
    expect(selectWorkerModel(astra, [undefined], chain)).toEqual(chainModels.goPrimary);
    expect(selectWorkerModel(astra, ["scout", "worker"], chain, { approvePaidRoute: () => true })).toEqual(chainModels.goPrimary);
    // Once Go is used up, Terra is selected next.
    expect(selectWorkerModel(astra, ["scout", "worker"], chainRegistry([chainModels.openRouter, chainModels.sol]),
      { approvePaidRoute: () => true })).toEqual(chainModels.sol);
    // Reviewer role prefers the scarce Astra expert; with the expert route absent
    // from this registry, the legacy fallback still retains the parent exactly.
    expect(selectWorkerModel(astra, ["worker", "reviewer"], chain)).toBe(astra);
    // Unmapped non-GPT parents keep their own model; automatic routing never
    // substitutes a paid route for a parent the operator already selected.
    expect(selectWorkerModel(mimo, ["worker"], chain)).toBe(mimo);
  });
  it("prefers the scarce Astra expert for the default reviewer role, never a metered substitute", () => {
    // The expert review chains are pinned exactly: Astra first, then the routine
    // subscription order. Astra is deliberately absent from the routine chains.
    expect([...EXPERT_TEXT_REVIEW_CHAIN]).toEqual([
      { provider: "openai-codex", id: "gpt-6-astra" },
      GO_STEP, TERRA_STEP, { ...OPENROUTER_STEP, onlyWhen: { provider: "claude", everyAccount: { remainingBelow: 20, behindPaceAbove: 15 } } }]);
    expect(EXPERT_MULTIMODAL_REVIEW_CHAIN).toEqual([
      { provider: "openai-codex", id: "gpt-6-astra" }, { provider: "openai-codex", id: "gpt-6.1-terra" },
      { provider: "xiaomi", id: "mimo-v2.6-flash" }]);
    expect(isExpertReviewModel(astra)).toBe(true);
    expect(isExpertReviewModel({ ...astra, id: "gpt-5.6-luna" })).toBe(false);
    expect(DEFAULT_TEXT_WORKER_CHAIN.some(isExpertReviewModel)).toBe(false);
    // Subscription-authenticated Astra serves the default reviewer role.
    const withAstra = chainRegistry([astra, chainModels.goPrimary, chainModels.zaiGlm]);
    expect(selectWorkerModel(chainModels.goPrimary, ["reviewer"], withAstra)).toBe(astra);
    expect(selectChainedWorkerModel(withAstra, EXPERT_TEXT_REVIEW_CHAIN)).toBe(astra);
    // An API-key/metered Astra-shaped route is never the expert: the chain skips
    // it and lands on the routine prepaid subscription order instead.
    const metered = { ...astra, baseUrl: "https://api.openai.com/v1" } as Model;
    expect(selectChainedWorkerModel(chainRegistry([metered, chainModels.goPrimary, chainModels.zaiGlm]), EXPERT_TEXT_REVIEW_CHAIN))
      .toBe(chainModels.goPrimary);
    expect(selectWorkerModel(chainModels.goPrimary, ["reviewer"], chainRegistry([metered, chainModels.goPrimary])))
      .toBe(chainModels.goPrimary);
    // Without Codex OAuth the exact subscription identity is unproven: no expert.
    const noOAuth = { ...chainRegistry([astra, chainModels.goPrimary]), isUsingOAuth: () => false } as unknown as Registry;
    expect(selectChainedWorkerModel(noOAuth, EXPERT_TEXT_REVIEW_CHAIN)).toBe(chainModels.goPrimary);
    // A localhost impostor cannot become the expert even when local routes are
    // normally allowed; a fake OAuth bit or a generous paid approval cannot help.
    const local = { ...astra, baseUrl: "http://localhost:8080/v1" } as Model;
    const locallyApproved = chainRegistry([local, chainModels.goPrimary]);
    expect(selectChainedWorkerModel(locallyApproved, EXPERT_TEXT_REVIEW_CHAIN,
      { approvePaidRoute: () => true })).toBe(chainModels.goPrimary);
    // Nothing eligible fails closed with the same contract as the routine chain.
    expect(() => selectChainedWorkerModel(chainRegistry([metered]), EXPERT_TEXT_REVIEW_CHAIN)).toThrow(/no fallback was selected/);
  });
  it("never auto-selects GPT-5.6 Luna and fails closed without an authenticated chain route", () => {
    const { registry } = fakeRegistry();
    expect(() => selectWorkerModel(astra, ["worker"], registry)).toThrow(/no fallback was selected/);
    for (const chain of [DEFAULT_TEXT_WORKER_CHAIN, DEFAULT_MULTIMODAL_WORKER_CHAIN,
      EXPERT_TEXT_REVIEW_CHAIN, EXPERT_MULTIMODAL_REVIEW_CHAIN,
      workerChainFor({ provider: "xiaomi", id: "mimo-v2.6-pro" }, false),
      workerChainFor({ provider: "xiaomi", id: "mimo-v2.6-pro" }, true)]) {
      expect(chain.some((step) => step.id === ROUTINE_GPT_MODEL ||
        ["zai", "z-ai", "inco"].includes(step.provider))).toBe(false);
    }
    // Go is the prepaid chain head; the OpenRouter step is the one exact reviewed route the operator allowlists,
    // never a sibling or alias.
    expect(DEFAULT_TEXT_WORKER_CHAIN[0]).toEqual(GO_STEP);
    expect(DEFAULT_TEXT_WORKER_CHAIN.map((step) => `${step.provider}/${step.id}`))
      .toEqual(["opencode-go/deepseek-v4.1-flash", "openai-codex/gpt-6.1-terra", "openrouter/deepseek/deepseek-v4.1-flash-1017:exacto"]);
  });

  it("resolves the ordered text chain: Go DeepSeek, then Codex OAuth Terra, then OpenRouter DeepSeek as a semi-fallback", () => {
    // The default worker order since 2026-11-01: Go first, then Terra, and OpenRouter DeepSeek only when Claude is short.
    expect([...DEFAULT_TEXT_WORKER_CHAIN]).toEqual([GO_STEP, TERRA_STEP, { ...OPENROUTER_STEP, onlyWhen: { provider: "claude", everyAccount: { remainingBelow: 20, behindPaceAbove: 15 } } }]);
    expect(DEFAULT_MULTIMODAL_WORKER_CHAIN).toEqual([{ provider: "openai-codex", id: "gpt-6.1-terra" }, { provider: "xiaomi", id: "mimo-v2.6-flash" }]);
    // Go and Terra are subscription routes: selected with NO paid allowlist grant.
    expect(selectChainedWorkerModel(chainRegistry(), DEFAULT_TEXT_WORKER_CHAIN)).toBe(chainModels.goPrimary);
    expect(selectChainedWorkerModel(chainRegistry(), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => false }))
      .toBe(chainModels.goPrimary);
    
    // Without Go, Terra is selected next.
    expect(selectChainedWorkerModel(chainRegistry([chainModels.sol]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => false }))
      .toBe(chainModels.sol);
    
    // The reviewed OpenRouter Exacto route serves its semi-fallback tier only under the operator's exact allowlist grant and when Claude is short.
    const lowQuota = { known: true, providers: { claude: { provider: "claude", accounts: 2, rows: [{ id: "primary", label: "Primary", usedPercent: 85, why: "" }], exhausted: false, unconfigured: false, ineligible: false, cause: "" } } } as unknown as QuotaSnapshot;
    expect(selectChainedWorkerModel(chainRegistry([chainModels.openRouter]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => true, quotaSnapshot: lowQuota }))
      .toBe(chainModels.openRouter);
    
    // Without the grant the chain skips it and reaches nothing (since Terra is absent).
    expect(() => selectChainedWorkerModel(chainRegistry([chainModels.openRouter]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => false, quotaSnapshot: lowQuota }))
      .toThrow(/no fallback was selected/);

    // 2026-11-02: the router's top-level usedPercent is the most-limiting window, which can be the five-hour one. A plan at 83%
    // of its five hours but 34% of its week (the statusline names the windows "5h"/"7d") still has its week: not short, so the
    // paid step stays skipped while that plan can serve.
    const week = Date.now() / 1000 + 3 * 86400;
    const fiveHourOnly = { known: true, providers: { claude: { provider: "claude", accounts: 3, rows: [
      { id: "primary", label: "Claude 1", usedPercent: 98, windows: [{ name: "seven_day", usedPercent: 98, resetAt: week }], why: "" },
      { id: "lent", label: "Claude (Team)", usedPercent: 83, windows: [{ name: "5h", usedPercent: 83, resetAt: Date.now() / 1000 + 3600 }, { name: "7d", usedPercent: 34, resetAt: week }], why: "" },
    ], exhausted: false, unconfigured: false, ineligible: false, cause: "" } } } as unknown as QuotaSnapshot;
    expect(() => selectChainedWorkerModel(chainRegistry([chainModels.openRouter]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => true, quotaSnapshot: fiveHourOnly }))
      .toThrow(/no fallback was selected/);
    // The same plan with its week nearly used is short, and the paid step may serve.
    const weekUsed = JSON.parse(JSON.stringify(fiveHourOnly).replace('"usedPercent":34', '"usedPercent":95'));
    expect(selectChainedWorkerModel(chainRegistry([chainModels.openRouter]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => true, quotaSnapshot: weekUsed }))
      .toBe(chainModels.openRouter);
      
    // Its sibling id without :exacto is a different billing target and never satisfies the OpenRouter step.
    const sibling = { ...chainModels.openRouter, id: "deepseek/deepseek-v4.1-flash" } as Model;
    expect(() => selectChainedWorkerModel(chainRegistry([sibling]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => true, quotaSnapshot: lowQuota }))
      .toThrow(/no fallback was selected/);
      
    // A different baseUrl on the same id is a different billing target too.
    const offEndpoint = { ...chainModels.openRouter, baseUrl: "https://openrouter.ai/api/v2" } as Model;
    expect(() => selectChainedWorkerModel(chainRegistry([offEndpoint]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => true, quotaSnapshot: lowQuota }))
      .toThrow(/no fallback was selected/);
      
    // OpenRouter and Go unavailable: Codex OAuth Terra serves the text run, never retired Z.ai.
    expect(selectChainedWorkerModel(chainRegistry([chainModels.sol, chainModels.zaiGlm]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => false, quotaSnapshot: lowQuota }))
      .toBe(chainModels.sol);
      
    expect(() => selectChainedWorkerModel(chainRegistry([chainModels.zaiGlm]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => true, quotaSnapshot: lowQuota }))
      .toThrow(/no fallback was selected/);
      
    // A lone Go route still resolves its own chain step, whatever the grant.
    expect(selectChainedWorkerModel(chainRegistry([chainModels.goPrimary]),
      DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => true, quotaSnapshot: lowQuota })).toBe(chainModels.goPrimary);
  });
  it("refuses API-key or off-plan Terra fallbacks even with a paid grant", () => {
    const noOAuth = { ...chainRegistry([chainModels.sol]), isUsingOAuth: () => false } as unknown as Registry;
    expect(() => selectChainedWorkerModel(noOAuth, DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => true }))
      .toThrow(/no fallback was selected/);
    for (const baseUrl of ["https://api.openai.com/v1", "https://chatgpt.com.evil.test/backend-api"]) {
      expect(() => selectChainedWorkerModel(chainRegistry([{ ...chainModels.sol, baseUrl } as Model]),
        DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => true })).toThrow(/no fallback was selected/);
    }
  });
  it("requires the operator's authenticated available catalog to carry the route", () => {
    const catalog = (models: readonly Model[], available: readonly Model[] = models, authenticated: readonly Model[] = models) => ({
      find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
      getAvailable: () => [...available],
      hasConfiguredAuth: (model: Model) => authenticated.includes(model),
      isUsingOAuth: () => true,
      getProvider: () => ({ streamSimple() {} }),
    } as unknown as Registry);
    const approve = () => true;
    // The reviewed Singapore Token Plan route is an actual subscription route:
    // authenticated, catalog-available and selected with NO paid grant (regression).
    expect(selectChainedWorkerModel(catalog([chainModels.goPrimary]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => false }))
      .toBe(chainModels.goPrimary);
    // Reviewed routes outside the subscription set still need the operator's exact grant.
    const inco = { id: "deepseek-v4.1-flash:fast", name: "DeepSeek V4.1 Flash (Inco)", provider: "inco", api: "openai-completions", baseUrl: "https://api.inco.ai/v1", input: ["text"] } as Model;
    const incoChain = [{ provider: "inco", id: "deepseek-v4.1-flash:fast" }];
    expect(selectChainedWorkerModel(catalog([chainModels.goPrimary, inco]), incoChain, { approvePaidRoute: approve })).toBe(inco);
    expect(() => selectChainedWorkerModel(catalog([chainModels.goPrimary, inco]), incoChain, { approvePaidRoute: () => false }))
      .toThrow(/no fallback was selected/);
    const retiredInco = { ...inco, id: "glm-5.3-flash:fast", name: "GLM 5.3 Flash (Inco)" } as Model;
    expect(() => selectChainedWorkerModel(catalog([retiredInco]), [{ provider: "inco", id: retiredInco.id }], { approvePaidRoute: approve }))
      .toThrow(/no fallback was selected/);
    // Absent from the operator's available catalog, or unauthenticated, both fail
    // closed regardless of grants; none of them may spend.
    expect(() => selectChainedWorkerModel(catalog([chainModels.goPrimary], []), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => false }))
      .toThrow(/no fallback was selected/);
    expect(() => selectChainedWorkerModel(catalog([chainModels.goPrimary], undefined, []), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => false }))
      .toThrow(/no fallback was selected/);
  });

  it("rejects lookalike, query, hash, port, credential, and non-plan MiMo endpoints at chain selection", () => {
    for (const baseUrl of [
      "https://token-plan-sgp.xiaomimimo.com.evil.test/v1",
      "https://token-plan-sgp.xiaomimimo.com.attacker.test/anthropic",
      "https://token-plan-sgp.xiaomimimo.com:8443/v1",
      "https://token-plan-sgp.xiaomimimo.com/v1?plan=sgp",
      "https://token-plan-sgp.xiaomimimo.com/v1#token",
      "https://user:secret@token-plan-sgp.xiaomimimo.com/v1",
      "http://token-plan-sgp.xiaomimimo.com/v1",
      "https://token-plan-sgp.xiaomimimo.com/v1/payg",
      "https://token-plan-sgp.xiaomimimo.com/payg",
      "https://token-plan-cn.xiaomimimo.com/v1",
      "https://api.xiaomimimo.com/v1",
    ]) {
      const model = { ...chainModels.mimoFlash, baseUrl } as Model;
      // Never a subscription route, never a reviewed exact route, never auto-selected:
      // the chain must fail closed rather than spend on a different billing target.
      expect(() => selectChainedWorkerModel(chainRegistry([model]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: () => true }))
        .toThrow(/no fallback was selected/);
    }
  });

  it("resolves the multimodal chain and rejects unreviewed or unreachable endpoints", () => {
    const approve = () => true;
    expect(selectChainedWorkerModel(chainRegistry(), DEFAULT_MULTIMODAL_WORKER_CHAIN, { requireImages: true, approvePaidRoute: approve }))
      .toBe(chainModels.mimoFlash);
    const withoutMimo = chainRegistry([chainModels.zaiGlm]);
    expect(() => selectChainedWorkerModel(withoutMimo, DEFAULT_MULTIMODAL_WORKER_CHAIN, { requireImages: true, approvePaidRoute: approve }))
      .toThrow(/no fallback was selected/);
    // Same-named provider pointed at a different host is a different billing
    // target and never enters the default chain.
    const offPlan = { ...chainModels.mimoFlash, baseUrl: "https://api.xiaomimimo.com/v1" } as Model;
    expect(() => selectChainedWorkerModel(chainRegistry([offPlan]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: approve }))
      .toThrow(/no fallback was selected/);
    // A non-subscription, unreviewed endpoint never substitutes for the coding-plan route.
    const offPlanGlm = { ...chainModels.zaiGlm, baseUrl: "https://metered.example/v1" } as Model;
    expect(() => selectChainedWorkerModel(chainRegistry([offPlanGlm]), DEFAULT_MULTIMODAL_WORKER_CHAIN, { requireImages: true, approvePaidRoute: approve }))
      .toThrow(/no fallback was selected/);
    // Text chain steps still require text capability, multimodal steps images.
    expect(() => selectChainedWorkerModel(chainRegistry([{ ...chainModels.goPrimary, input: ["image"] } as Model]), DEFAULT_TEXT_WORKER_CHAIN, { approvePaidRoute: approve }))
      .toThrow(/no fallback was selected/);
  });
});

/** Scripted per-model provider events, forwarded through the real pi-ai stream. */
type RouteEvent = Record<string, unknown>;
function routedMessage(model: Model, errorMessage?: string) {
  return {
    role: "assistant" as const, content: [], api: model.api, provider: model.provider, model: model.id, timestamp: 1,
    stopReason: errorMessage ? "error" as const : "stop" as const, ...(errorMessage ? { errorMessage } : {}),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}
const routeStart = (model: Model): RouteEvent => ({ type: "start", partial: routedMessage(model) });
const routeText = (model: Model, delta = "served"): RouteEvent[] => [
  { type: "text_start", contentIndex: 0, partial: routedMessage(model) },
  { type: "text_delta", contentIndex: 0, delta, partial: routedMessage(model) },
];
const routeTool = (model: Model): RouteEvent => ({ type: "toolcall_start", contentIndex: 0, partial: routedMessage(model) });
const routeFail = (model: Model, errorMessage: string): RouteEvent => ({ type: "error", reason: "error", error: routedMessage(model, errorMessage) });
const routeDone = (model: Model): RouteEvent => ({ type: "done", reason: "stop", message: routedMessage(model) });

/** A registry whose providers are the guarded compositions the worker runtime
 * installs, so a hop re-enters the same gate/approval boundary as production. */
function chainRuntime(options: {
  models: readonly Model[];
  scripts: Record<string, (model: Model) => RouteEvent[]>;
  chain: readonly WorkerRouteStep[];
  approve?: (model: Model) => boolean;
  /** Extra fallback options (the project policy's skipRoute / approval from workerChainFallback). */
  extra?: { approvePaidRoute?: (model: Model) => boolean; skipRoute?: (step: WorkerRouteStep) => boolean };
}) {
  const native = new Map<string, Provider>();
  const calls = new Map<string, ReturnType<typeof vi.fn>>();
  const registry = {
    getAll: () => [...options.models],
    find: (provider: string, id: string) => options.models.find((model) => model.provider === provider && model.id === id),
    getAvailable: () => [...options.models],
    hasConfiguredAuth: () => true,
    isUsingOAuth: () => true,
    getProvider: (id: string) => {
      const installed = native.get(id);
      if (installed) return installed;
      const models = options.models.filter((model) => model.provider === id);
      if (!models.length) return undefined;
      const streamSimple = vi.fn((model: Model) => {
        const stream = createAssistantMessageEventStream();
        for (const event of (options.scripts[id] ?? ((target: Model) => [routeStart(target), routeDone(target)]))(model)) {
          stream.push(event as never);
        }
        stream.end();
        return stream;
      });
      calls.set(id, streamSimple);
      return { id, name: id, getModels: () => [...models], stream: streamSimple, streamSimple } as unknown as Provider;
    },
    getRegisteredNativeProvider: (id: string) => native.get(id),
    registerProvider: (provider: Provider) => { native.set(provider.id, provider); },
  };
  const fallbacks: Array<{ from: WorkerRouteStep; to: Model }> = [];
  const installed = createRegistryGuard(options.approve ?? (() => false), {
    chain: options.chain,
    ...(options.chain === DEFAULT_MULTIMODAL_WORKER_CHAIN ? { requireImages: true } : {}),
    approvePaidRoute: options.extra?.approvePaidRoute ?? options.approve ?? (() => false),
    ...(options.extra?.skipRoute ? { skipRoute: options.extra.skipRoute } : {}),
    registry: registry as never,
    onFallback: (from, to) => fallbacks.push({ from, to }),
  });
  installed(registry as never);
  return { registry, calls, fallbacks };
}

async function drain(stream: AsyncIterable<unknown>) {
  const events: Array<Record<string, any>> = [];
  for await (const event of stream) events.push(event as Record<string, any>);
  return events;
}

describe("synthetic: pre-output custom-chain fallback (real provider streams)", () => {
  // Exercise the generic chain engine with a three-step test chain. This is
  // deliberately not the shipped MiMo -> Terra default, tested separately below.
  const DEFAULT_TEXT_WORKER_CHAIN = [chainModels.goPrimary, chainModels.sol, chainModels.mimoFlash]
    .map(({ provider, id }) => ({ provider, id }));
  const context = () => emptyContext();
  const session = (signal?: AbortSignal) => ({ sessionId: "chain-session", ...(signal ? { signal } : {}) });
  const goPrimary = chainModels.goPrimary;
  const sol = chainModels.sol;
  const mimoFlash = chainModels.mimoFlash;
  const offPlanMimo = { ...mimoFlash, baseUrl: "https://api.xiaomimimo.com/v1" } as Model;
  const meteredGlm = { ...chainModels.zaiGlm, baseUrl: "https://metered.example/v1" } as Model;

  it("passes a transient Go failure through without retrying retired GLM", async () => {
    const retiredGo = { ...goPrimary, id: "glm-5.3-flash", name: "GLM 5.3 Flash" } as Model;
    const failure = routeFail(goPrimary, "429 rate limit exceeded");
    const runtime = chainRuntime({
      models: [goPrimary, retiredGo],
      scripts: { "opencode-go": model => [routeStart(model), failure] },
      chain: [{ provider: goPrimary.provider, id: goPrimary.id }],
      approve: () => true,
    });
    const events = await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goPrimary, context(), session() as never));
    expect(runtime.calls.get("opencode-go")!.mock.calls.map(call => call[0].id)).toEqual([goPrimary.id]);
    expect(events.at(-1)).toBe(failure);
    expect(events.some(event => event.type === "done")).toBe(false);
    expect(runtime.fallbacks).toHaveLength(0);
  });

  it("hops before output to the next available custom-chain route with real provenance", async () => {
    const runtime = chainRuntime({
      models: [goPrimary, mimoFlash],
      scripts: {
        "opencode-go": (model) => [routeStart(model), routeFail(model, "503 service unavailable")],
        xiaomi: (model) => [routeStart(model), ...routeText(model, "token plan answered"), routeDone(model)],
      },
      chain: DEFAULT_TEXT_WORKER_CHAIN,
      approve: () => true,
    });
    const events = await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goPrimary, context(), session() as never));
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events.find((event) => event.type === "done")?.message)
      .toMatchObject({ provider: "xiaomi", model: mimoFlash.id });
    expect(events.find((event) => event.type === "text_delta")?.partial)
      .toMatchObject({ provider: "xiaomi", model: mimoFlash.id });
    expect(runtime.fallbacks.map((hop) => `${hop.from.provider}/${hop.from.id}->${hop.to.provider}/${hop.to.id}`))
      .toEqual([`opencode-go/${goPrimary.id}->xiaomi/${mimoFlash.id}`]);
  });

  it("hops before output when a provider content-filter refusal names its error code (HTTP 400)", async () => {
    const refusal = "400: {\"code\":\"data_inspection_failed\",\"message\":\"Input text data may contain inappropriate content.\",\"type\":\"data_inspection_failed\"}";
    const runtime = chainRuntime({
      models: [goPrimary, mimoFlash],
      scripts: {
        "opencode-go": (model) => [routeStart(model), routeFail(model, refusal)],
        xiaomi: (model) => [routeStart(model), ...routeText(model, "next route answered"), routeDone(model)],
      },
      chain: DEFAULT_TEXT_WORKER_CHAIN,
      approve: () => true,
    });
    const events = await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goPrimary, context(), session() as never));
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events.find((event) => event.type === "done")?.message).toMatchObject({ provider: "xiaomi", model: mimoFlash.id });
    expect(runtime.fallbacks.map((hop) => `${hop.from.provider}/${hop.from.id}->${hop.to.provider}/${hop.to.id}`))
      .toEqual([`opencode-go/${goPrimary.id}->xiaomi/${mimoFlash.id}`]);
  });

  it("never resends after output when a content-filter refusal arrives mid-answer; the run fails with the named cause", async () => {
    const refusal = "400: {\"code\":\"data_inspection_failed\",\"message\":\"Input text data may contain inappropriate content.\"}";
    const failure = routeFail(goPrimary, refusal);
    const runtime = chainRuntime({
      models: [goPrimary, mimoFlash],
      scripts: {
        "opencode-go": (model) => [routeStart(model), ...routeText(model, "partial answer"), failure],
        xiaomi: (model) => [routeStart(model), ...routeText(model, "must not run"), routeDone(model)],
      },
      chain: DEFAULT_TEXT_WORKER_CHAIN,
      approve: () => true,
    });
    const events = await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goPrimary, context(), session() as never));
    expect(runtime.calls.get("xiaomi")?.mock.calls ?? []).toHaveLength(0);
    expect(runtime.fallbacks).toHaveLength(0);
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "error", error: { errorMessage: expect.stringContaining("data_inspection_failed") } });
  });

  it("records both custom-chain hops when Go and Codex subscriptions are exhausted", async () => {
    const runtime = chainRuntime({
      models: [goPrimary, sol, mimoFlash],
      scripts: {
        "opencode-go": (model) => [routeStart(model), routeFail(model, "subscription_quota_exceeded")],
        "openai-codex": model => [routeStart(model), routeFail(model, "subscription_quota_exceeded")],
        xiaomi: (model) => [routeStart(model), ...routeText(model, "token plan answered"), routeDone(model)],
      },
      chain: DEFAULT_TEXT_WORKER_CHAIN,
      approve: () => true,
    });
    const events = await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goPrimary, context(), session() as never));
    expect(events.find((event) => event.type === "done")?.message)
      .toMatchObject({ provider: "xiaomi", model: mimoFlash.id });
    expect(runtime.calls.get("xiaomi")!.mock.calls.map((call) => call[0].id)).toEqual([mimoFlash.id]);
    expect(runtime.calls.get("opencode-go")!.mock.calls.map((call) => call[0].id)).toEqual([goPrimary.id]);
    expect(runtime.calls.get("openai-codex")!.mock.calls.map(call => call[0].id)).toEqual([sol.id]);
    expect(runtime.fallbacks.map((hop) => `${hop.from.id}->${hop.to.provider}/${hop.to.id}`))
      .toEqual([`${goPrimary.id}->openai-codex/${sol.id}`, `${sol.id}->xiaomi/${mimoFlash.id}`]);
  });

  it("reaches the Token Plan route directly when Codex is unavailable", async () => {
    const runtime = chainRuntime({
      models: [goPrimary, mimoFlash],
      scripts: {
        "opencode-go": (model) => [routeStart(model), routeFail(model, "quota exhausted for this subscription plan")],
        xiaomi: (model) => [routeStart(model), routeDone(model)],
      },
      chain: DEFAULT_TEXT_WORKER_CHAIN,
      approve: () => true,
    });
    const events = await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goPrimary, context(), session() as never));
    expect(events.find((event) => event.type === "done")?.message).toMatchObject({ provider: "xiaomi", model: mimoFlash.id });
    expect(runtime.fallbacks.map((hop) => hop.to.provider)).toEqual(["xiaomi"]);
  });

  it.each(["401 unauthorized", "403 permission denied", "region unsupported", "context length exceeded", "403 temporarily unavailable region"])(
    "never hops for %s", async (message) => {
      const runtime = chainRuntime({
        models: [goPrimary, sol, mimoFlash],
        scripts: { "opencode-go": (model) => [routeStart(model), routeFail(model, message)] },
        chain: DEFAULT_TEXT_WORKER_CHAIN,
        approve: () => true,
      });
      const events = await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goPrimary, context(), session() as never));
      expect(runtime.calls.get("opencode-go")!.mock.calls).toHaveLength(1);
      expect(runtime.calls.get("xiaomi")!.mock.calls).toHaveLength(0);
      expect(events.at(-1)).toMatchObject({ type: "error", error: { provider: "opencode-go", model: goPrimary.id } });
    });

  it.each([
    ["text", 0],
    ["tool", 1],
  ])("stops permanently once %s output starts", async (kind, index) => {
    const runtime = chainRuntime({
      models: [goPrimary, sol, mimoFlash],
      scripts: {
        "opencode-go": (model) => [routeStart(model), ...(index === 0 ? routeText(model) : [routeTool(model)]), routeFail(model, "503 service unavailable")],
      },
      chain: DEFAULT_TEXT_WORKER_CHAIN,
      approve: () => true,
    });
    const events = await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goPrimary, context(), session() as never));
    expect(runtime.calls.get("opencode-go")!.mock.calls).toHaveLength(1);
    expect(runtime.calls.get("xiaomi")!.mock.calls).toHaveLength(0);
    expect(events.at(-1)?.error).toMatchObject({ provider: "opencode-go", model: goPrimary.id });
    expect(runtime.fallbacks).toHaveLength(0);
  });

  it("never spends on an unapproved or off-plan metered route", async () => {
    for (const [models, approve, label, goCalls] of [
      [[goPrimary, offPlanMimo], () => true, "off-plan Xiaomi endpoint", 1],
      [[goPrimary, meteredGlm], () => true, "generic metered PAYG", 1],
    ] as const) {
      const runtime = chainRuntime({
        models: models as readonly Model[],
        scripts: {
          "opencode-go": (model) => [routeStart(model), routeFail(model, "subscription_quota_exceeded")],
          xiaomi: (model) => [routeStart(model), routeDone(model)],
          zai: (model) => [routeStart(model), routeDone(model)],
        },
        chain: DEFAULT_TEXT_WORKER_CHAIN,
        approve,
      });
      const events = await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goPrimary, context(), session() as never));
      expect([label, runtime.calls.get("opencode-go")!.mock.calls.length]).toEqual([label, goCalls]);
      expect([label, runtime.calls.get("xiaomi")?.mock.calls.length ?? 0]).toEqual([label, 0]);
      expect([label, runtime.calls.get("zai")?.mock.calls.length ?? 0]).toEqual([label, 0]);
      expect(events.at(-1)?.type).toBe("error");
      expect(events.at(-1)?.error).toMatchObject({ provider: "opencode-go" });
    }
  });

  it("never hops an aborted request and never revisits a route", async () => {
    const controller = new AbortController();
    const runtime = chainRuntime({
      models: [goPrimary, sol, mimoFlash],
      scripts: { "opencode-go": (model) => [routeStart(model), routeFail(model, "429 rate limit")] },
      chain: DEFAULT_TEXT_WORKER_CHAIN,
      approve: () => true,
    });
    controller.abort();
    await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goPrimary, context(), session(controller.signal) as never));
    expect(runtime.calls.get("opencode-go")!.mock.calls).toHaveLength(1);
    expect(runtime.fallbacks).toHaveLength(0);
  });

  it("classifies chain hops as the Go retry class plus proven plan exhaustion only", () => {
    for (const message of ["429 rate limit", "503 service unavailable", "temporarily overloaded", "subscription_quota_exceeded", "quota exhausted"]) {
      expect(eligibleChainFallback(message)).toBe(true);
    }
    for (const message of ["401 auth failed", "403 permission denied", "region unsupported", "context length exceeded", "400 invalid request", "cancelled", "unknown failure", "404 model not found"]) {
      expect(eligibleChainFallback(message)).toBe(false);
    }
    // OpenRouter's own pre-output refusals: a spent balance or a request no provider endpoint can serve.
    for (const message of [
      "402 Insufficient credits",
      "HTTP 402: this request requires more credits",
      "No endpoints found matching your data policy",
      "404 No endpoints found for deepseek/deepseek-v4.1-flash-1017:exacto",
      "0 endpoints out of 3 requested are available",
    ]) {
      expect(eligibleChainFallback(message), message).toBe(true);
    }
    // A plan that was not renewed is over like a spent one, although the provider calls it a permission error.
    const ended = '403: {"type":"permission_error","message":"The OpenCode Go subscription for this API key\'s workspace has ended."}';
    expect(eligibleChainFallback(ended)).toBe(true);
    expect(eligibleChainFallback(`cancelled after ${ended}`)).toBe(false);
    expect(eligibleChainFallback('403: {"type":"permission_error","message":"This API key may not use the subscription models."}')).toBe(false);
    // Auth still never hops, whatever credits wording sits beside it.
    expect(eligibleChainFallback("401 auth failed after 402 Insufficient credits")).toBe(false);
    // Same-plan Go retry still refuses the exhaustion signal; only the chain may leave.
    expect(eligibleGoFallback("subscription_quota_exceeded")).toBe(false);
    expect(eligibleChainFallback("subscription_quota_exceeded")).toBe(true);
  });

  it("hops on a 400 only when it names a content-inspection code, never on a bare 400 or a provider name", () => {
    expect(eligibleChainFallback('400: {"code":"data_inspection_failed","type":"data_inspection_failed"}')).toBe(true);
    expect(eligibleChainFallback('400 {"error":{"type":"content_policy_violation"}}')).toBe(true);
    for (const message of ["400 bad request: malformed JSON", "400 invalid_request_error: messages too long", "400 context length exceeded", "data_inspection_failed from alibaba"]) {
      expect(eligibleChainFallback(message), message).toBe(false);
    }
    // Auth still never hops, even beside a content-filter code.
    expect(eligibleChainFallback("401 auth failed after 400 data_inspection_failed")).toBe(false);
  });
});

describe("synthetic: shipped MiMo Token Plan -> Codex OAuth Terra subscription stream chain", () => {
  it("passes multimodal MiMo failure through unchanged without trying Terra or Z.ai", async () => {
    const failure = routeFail(chainModels.mimoFlash, "503 service unavailable");
    const runtime = chainRuntime({
      models: [chainModels.mimoFlash, { ...chainModels.sol, input: ["text", "image"] } as Model, chainModels.zaiGlm],
      scripts: { xiaomi: model => [routeStart(model), failure] },
      chain: DEFAULT_MULTIMODAL_WORKER_CHAIN, approve: () => true,
    });
    const events = await drain(runtime.registry.getProvider("xiaomi")!.streamSimple(chainModels.mimoFlash, emptyContext()));
    expect(events.at(-1)).toBe(failure);
    expect(runtime.calls.get("xiaomi")!.mock.calls).toHaveLength(1);
    expect(runtime.calls.get("openai-codex")!.mock.calls).toHaveLength(0);
    expect(runtime.calls.get("zai")!.mock.calls).toHaveLength(0);
    expect(runtime.fallbacks).toHaveLength(0);
  });

  it("streams the prepaid primary without a paid-route grant", async () => {
    const runtime = chainRuntime({
      models: [chainModels.mimoFlash, chainModels.sol, chainModels.zaiGlm],
      scripts: { xiaomi: model => [routeStart(model), ...routeText(model, "primary"), routeDone(model)] },
      chain: workerChainFor({ provider: "xiaomi", id: "mimo-v2.6-flash" }, false), approve: () => false,
    });
    const events = await drain(runtime.registry.getProvider("xiaomi")!.streamSimple(chainModels.mimoFlash, emptyContext(), { sessionId: "prepaid" } as never));
    expect(events.at(-1)?.message).toMatchObject({ provider: "xiaomi", model: "mimo-v2.6-flash" });
    expect(runtime.fallbacks).toHaveLength(0);
    expect(runtime.calls.get("zai")!.mock.calls).toHaveLength(0);
  });

  it.each(["503 service unavailable", "subscription_quota_exceeded"])("falls back to Codex OAuth Terra before output on %s", async message => {
    const runtime = chainRuntime({
      models: [chainModels.mimoFlash, chainModels.sol, chainModels.zaiGlm, chainModels.goPrimary],
      scripts: {
        xiaomi: model => [routeStart(model), routeFail(model, message)],
        "openai-codex": model => [routeStart(model), ...routeText(model, "subscription fallback"), routeDone(model)],
      },
      chain: workerChainFor({ provider: "xiaomi", id: "mimo-v2.6-flash" }, false), approve: () => false,
    });
    const events = await drain(runtime.registry.getProvider("xiaomi")!.streamSimple(chainModels.mimoFlash, emptyContext(), { sessionId: "fallback" } as never));
    expect(events.at(-1)?.message).toMatchObject({ provider: "openai-codex", model: "gpt-6.1-terra" });
    expect(events.find(e => e.type === "text_delta")?.partial).toMatchObject({ provider: "openai-codex", model: "gpt-6.1-terra" });
    expect(runtime.fallbacks.map(h => `${h.from.provider}->${h.to.provider}`)).toEqual(["xiaomi->openai-codex"]);
    expect(runtime.calls.get("zai")!.mock.calls).toHaveLength(0);
    expect(runtime.calls.get("opencode-go")!.mock.calls).toHaveLength(0);
  });
});

describe("synthetic: per-profile Token Plan chain heads (0.8.1)", () => {
  const flash = { provider: "xiaomi", id: "mimo-v2.6-flash" };
  const pro = { provider: "xiaomi", id: "mimo-v2.6-pro" };
  const sol = { provider: "openai-codex", id: "gpt-6.1-terra" };
  it("leads routine workers with Go DeepSeek, then OpenRouter DeepSeek, then Terra, and keeps a Pro head for Pro profiles", () => {
    expect(DEFAULT_TEXT_WORKER_CHAIN).toEqual([GO_STEP, TERRA_STEP, { ...OPENROUTER_STEP, onlyWhen: { provider: "claude", everyAccount: { remainingBelow: 20, behindPaceAbove: 15 } } }]);
    expect(DEFAULT_MULTIMODAL_WORKER_CHAIN).toEqual([sol, flash]);
    expect(workerChainFor(pro, true)).toEqual([pro]);
    expect(workerChainFor(undefined, false)).toBe(DEFAULT_TEXT_WORKER_CHAIN);
    // An explicit MiMo Flash profile keeps its own image route; only the automatic text default leads with Go.
    expect(workerChainFor(flash, true)).toEqual([flash]);
    expect(workerChainFor(sol, true)).toBe(DEFAULT_MULTIMODAL_WORKER_CHAIN);
    expect(workerChainFor(pro, false)).toEqual([pro, sol]);
    // Non-Token-Plan heads never become chain steps (no Go, Astra or PAYG route).
    expect(workerChainFor({ provider: "opencode-go", id: "deepseek-v4.1-flash" }, false)).toBe(DEFAULT_TEXT_WORKER_CHAIN);
    expect(workerChainFor({ provider: "openai-codex", id: "gpt-6-astra" }, false)).toBe(DEFAULT_TEXT_WORKER_CHAIN);
  });
  it("rebuilds only chains this policy produces from a run's recorded routes", () => {
    expect(recordedWorkerChain(["xiaomi/mimo-v2.6-pro", "openai-codex/gpt-6.1-terra"], false)).toEqual([pro, sol]);
    expect(recordedWorkerChain(undefined, false)).toBe(DEFAULT_TEXT_WORKER_CHAIN);
    expect(recordedWorkerChain(["xiaomi/mimo-v2.6-pro", "zai/glm-5.3-flash"], false)).toBe(DEFAULT_TEXT_WORKER_CHAIN);
    expect(recordedWorkerChain(["xiaomi/mimo-v2.6-flash", "zai/glm-5.3-flash"], true)).toBe(DEFAULT_MULTIMODAL_WORKER_CHAIN);
    // Tampered or foreign recordings fall back to the default chain, never widen it.
    expect(recordedWorkerChain(["xiaomi/mimo-v2.6-pro", "opencode-go/deepseek-v4.1-flash"], false)).toBe(DEFAULT_TEXT_WORKER_CHAIN);
    expect(recordedWorkerChain(["openrouter/gpt-6-astra", "zai/glm-5.3-flash"], false)).toBe(DEFAULT_TEXT_WORKER_CHAIN);
  });
  it("lets a Pro-headed reviewer run hop Pro -> Terra before output, and nothing else", () => {
    const proModel = { provider: "xiaomi", id: "mimo-v2.6-pro" } as never;
    const reviewer = workerChainFallback({ source: "chain", images: false, chainRoutes: ["xiaomi/mimo-v2.6-pro", "openai-codex/gpt-6.1-terra"] }, proModel);
    expect(reviewer?.chain).toEqual([pro, sol]);
    // A Pro-served run recorded on the Flash chain is not a step of it: no hop.
    expect(workerChainFallback({ source: "chain", images: false, chainRoutes: ["xiaomi/mimo-v2.6-flash", "openai-codex/gpt-6.1-terra"] }, proModel)).toBeUndefined();
    expect(workerChainFallback({ source: "override", images: false }, proModel)).toBeUndefined();
  });
});

describe("project policy carried into every mid-run hop (0.23.18)", () => {
  const goModel = chainModels.goPrimary;
  const terra = chainModels.sol;
  const openRouter = chainModels.openRouter;
  const claude = { ...chainModels.sol, provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" } as Model;
  const failing = (model: Model) => [routeStart(model), routeFail(model, "503 service unavailable")];
  const ok = (model: Model) => [routeStart(model), ...routeText(model, "served"), routeDone(model)];

  it("a planOnly dispatch never hops from a failed plan route to the paid OpenRouter step", async () => {
    const policy = { planOnly: "planOnlyProjects entry" };
    const fallback = workerChainFallback({ source: "chain", images: false }, goModel as never, undefined, policy)!;
    // The hop's approval is the policy's refusal, not the shared automatic grant, and it denies the paid step outright.
    expect(fallback.approvePaidRoute).not.toBe(workerChainFallback({ source: "chain", images: false }, goModel as never)!.approvePaidRoute);
    expect(fallback.approvePaidRoute!(openRouter as never)).toBe(false);
    const runtime = chainRuntime({
      models: [goModel, terra, openRouter],
      scripts: { "opencode-go": failing, "openai-codex": failing, openrouter: ok },
      chain: fallback.chain, approve: () => true, extra: { approvePaidRoute: fallback.approvePaidRoute as never },
    });
    const events = await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goModel, emptyContext(), { sessionId: "plan-only" } as never));
    expect(runtime.calls.get("openrouter")!.mock.calls).toHaveLength(0);
    expect(runtime.fallbacks.map((h) => h.to.provider)).toEqual(["openai-codex"]);
    expect(events.at(-1)?.type).toBe("error");
    // Control: with the paid step approved (an operator grant, no planOnly policy) the same run does reach it.
    const open = { ...workerChainFallback({ source: "chain", images: false }, goModel as never)!, approvePaidRoute: () => true };
    const unrestricted = chainRuntime({
      models: [goModel, terra, openRouter],
      scripts: { "opencode-go": failing, "openai-codex": failing, openrouter: ok },
      chain: open.chain, approve: () => true, extra: { approvePaidRoute: open.approvePaidRoute as never },
    });
    await drain(unrestricted.registry.getProvider("opencode-go")!.streamSimple(goModel, emptyContext(), { sessionId: "open" } as never));
    expect(unrestricted.calls.get("openrouter")!.mock.calls).toHaveLength(1);
  });

  it("a noClaude dispatch never hops onto a Claude route", async () => {
    const base = workerChainFallback({ source: "chain", images: false }, goModel as never, undefined, { noClaude: "noClaudeProjects entry" })!;
    expect(base.skipRoute?.({ provider: "anthropic", id: "claude-opus-5-5" })).toBe(true);
    expect(base.skipRoute?.({ provider: "opencode-go", id: "deepseek-v4.1-flash" })).toBe(false);
    const chain = [GO_STEP, { provider: "anthropic", id: "claude-opus-5-5" }];
    const run = async (extra: { skipRoute?: (step: WorkerRouteStep) => boolean }) => {
      const runtime = chainRuntime({ models: [goModel, claude], scripts: { "opencode-go": failing, anthropic: ok }, chain, approve: () => true, extra });
      await drain(runtime.registry.getProvider("opencode-go")!.streamSimple(goModel, emptyContext(), { sessionId: "no-claude" } as never));
      return runtime.calls.get("anthropic")!.mock.calls.length;
    };
    expect(await run({ skipRoute: base.skipRoute as never })).toBe(0);
    expect(await run({})).toBe(1);
  });
});
