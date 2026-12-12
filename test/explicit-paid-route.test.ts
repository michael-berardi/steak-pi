import modelRoutePolicy from "../extensions/model-route-policy.ts";
import * as paidRoute from "../src/explicit-paid-route.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";
import { createAllowlistApproval, createExplicitPaidApproval, createSelectedRouteApproval, isAllowlistedPaidRoute, PAID_ROUTE_FLAG, readApprovedPaidRoutes } from "../src/explicit-paid-route.ts";
import { assertSubscriptionRequest, guardProvider, createRegistryGuard } from "../src/model-route-policy.ts";
import { beginGoAttempt, observeGoQuota, hasConfirmedGoExhaustion, isFlatPlanRoute, isSubscriptionOrLocalRoute, SUBSCRIPTION_FIRST_ERROR } from "../src/subscription-first-routing.ts";
import { OPENROUTER_BASE_URL, OPENROUTER_DEEPSEEK_ID, PAID_INCO_BASE_URL, PAID_ROUTES } from "./helpers/routing-fixture.ts";

const sdk = findPackageJSON(import.meta.resolve("@earendil-works/pi-coding-agent"))!;
const ai = dirname(findPackageJSON("@earendil-works/pi-ai", pathToFileURL(sdk))!);
const { createAssistantMessageEventStream } = await import(pathToFileURL(join(ai, "dist/utils/event-stream.js")).href);
const { isRetryableAssistantError } = await import(pathToFileURL(join(ai, "dist/utils/retry.js")).href);
const { normalizeContext } = await import(pathToFileURL(join(ai, "dist/index.js")).href);
function emptyContext(): Parameters<Parameters<typeof guardProvider>[0]["streamSimple"]>[1] {
  const normalize = typeof normalizeContext === "function" ? normalizeContext : (context: { messages: never[] }) => context;
  return normalize({ messages: [] });
}
type Model = Parameters<Parameters<typeof guardProvider>[0]["streamSimple"]>[0];
const model = { provider: "inco", id: "deepseek-v4.1-flash:fast", name: "DeepSeek Fast", api: "openai-completions", baseUrl: "https://api.inco.ai/v1" } as Model;
const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
function approval() {
  return approvalFor("inco/deepseek-v4.1-flash:fast", model);
}
function approvalFor(flag: string, target: Model, allow: unknown[] = [{ provider: target.provider, model: target.id, baseUrl: target.baseUrl }]) {
  const dir = mkdtempSync(join(tmpdir(), "paid-route-test-")); dirs.push(dir);
  const path = join(dir, "paid-routes.json");
  writeFileSync(path, JSON.stringify({ version: 1, allow }));
  return { path, approve: createExplicitPaidApproval(flag, target, path) };
}
function providerFor(target: Model) {
  const stream = vi.fn(() => {
    const output = createAssistantMessageEventStream();
    output.push({ type: "done", reason: "stop", message: { role: "assistant", stopReason: "stop", content: [], provider: target.provider, model: target.id } });
    output.end(); return output;
  });
  return { id: target.provider, name: "Inco", getModels: () => [target], auth: {}, stream, streamSimple: stream } as unknown as Parameters<typeof guardProvider>[0];
}
function provider() {
  return providerFor(model);
}
const drain = async (stream: ReturnType<Parameters<typeof guardProvider>[0]["streamSimple"]>) => { const events = []; for await (const event of stream) events.push(event); return events; };
/** A denial after a paid-route approval was consulted and its reviewed table/allowlist refused the route. */
const ALLOWLIST_DENIAL = expect.stringContaining(SUBSCRIPTION_FIRST_ERROR);
/** A denial with no paid-route approval at all: the subscription-first veto, never blaming the unconsulted allowlist. */
const VETO_ONLY = expect.stringMatching(/^Paid route denied for \S+: subscription-first: opencode-go is configured \(subscriptionFirstProvider in ~\/\.config\/ultraterm\/routing\.json\) and has not reported quota exhaustion in this process\. This request carried no paid-route approval, so the paid-route allowlist was not consulted/);
describe("native Google AI Ultra subscription", () => {
  const ultra = { ...model, id: "gemini-4-neon", name: "Gemini 4 Neon", provider: "google-ai-ultra",
    api: "google-interactions", baseUrl: "https://generativelanguage.googleapis.com/v1beta" } as Model;
  const headers = { Authorization: "Bearer fixture-only" };
  const proof = { source: "OAuth", auth: { headers } };
  function setup(target = ultra, options: { oauth?: boolean; subscription?: boolean; source?: string } = {}) {
    const base = { ...providerFor(target), baseUrl: ultra.baseUrl,
      auth: { oauth: { isSubscription: options.subscription ?? true } } } as Parameters<typeof guardProvider>[0];
    let current = base;
    const getProviderAuth = vi.fn(async (id: string) => id === ultra.provider
      ? { ...proof, source: options.source ?? proof.source }
      : { source: "env", auth: { apiKey: "unrelated-fixture" } });
    const approval = vi.fn(() => false);
    createRegistryGuard(approval)({ getAll: () => [target], getRegisteredNativeProvider: () => undefined,
      getProvider: () => current, registerProvider: next => { current = next; },
      getProviderAuth, isUsingOAuth: () => options.oauth ?? true });
    return { current, base, getProviderAuth, approval };
  }
  it("classifies native OAuth before the paid allowlist, including Pi's header-only resolution", async () => {
    expect(() => assertSubscriptionRequest(ultra, true)).not.toThrow();
    expect(isSubscriptionOrLocalRoute(ultra, true)).toBe(true);
    expect(isFlatPlanRoute(ultra, true)).toBe(true);
    const { current, base, getProviderAuth, approval } = setup();
    for (const method of ["stream", "streamSimple"] as const) {
      expect((await drain(current[method](ultra, emptyContext(), { headers: { authorization: headers.Authorization } })))[0].type).toBe("done");
    }
    expect(base.stream).toHaveBeenCalledTimes(2);
    expect(getProviderAuth.mock.calls.map(([id]) => id)).toEqual([ultra.provider, ultra.provider]);
    expect(approval).not.toHaveBeenCalled();
  });
  it("does not infer a subscription from an id, a loopback, an API key or a different transport", () => {
    for (const change of [{ api: "google-generative-ai" }, { api: undefined }, { provider: "google" },
      { provider: "google-ai-plan" }, { baseUrl: ultra.baseUrl + "?proxy=1" }, { baseUrl: ultra.baseUrl + "/other" },
      { baseUrl: "http://localhost:1234" }, { baseUrl: "https://generativelanguage.googleapis.com.example/v1beta" }]) {
      const changed = { ...ultra, ...change };
      expect(isSubscriptionOrLocalRoute(changed, true)).toBe(false);
      expect(isFlatPlanRoute(changed, true)).toBe(false);
    }
    expect(() => assertSubscriptionRequest(ultra, false)).toThrow(/verified OAuth/);
    expect(() => assertSubscriptionRequest({ ...ultra, headers: { "x-goog-api-key": "fixture" } }, true)).toThrow(/verified OAuth/);
    expect(isSubscriptionOrLocalRoute(ultra, false)).toBe(false);
    expect(isFlatPlanRoute(ultra, false)).toBe(false);
  });
  it("rejects missing or overridden proof without invoking the delegate, even with a claimed paid approval", async () => {
    for (const options of [{}, { headers: { Authorization: "Bearer different" } }, { apiKey: "different", headers },
      { headers: { ...headers, "x-goog-api-key": "different" } }, { headers: { ...headers, authorization: headers.Authorization } }]) {
      const { base } = setup();
      const guarded = guardProvider(base, () => true, async () => undefined, undefined, async () => proof, () => true);
      expect((await drain(guarded.streamSimple(ultra, emptyContext(), options)))[0].type).toBe("error");
      expect(base.streamSimple).not.toHaveBeenCalled();
    }
    const unproven = setup().base;
    const legacy = guardProvider(unproven, () => true, async () => undefined);
    expect((await drain(legacy.streamSimple(ultra, emptyContext(), { headers })))[0].type).toBe("error");
    expect(unproven.streamSimple).not.toHaveBeenCalled();
    for (const options of [{ source: "env" }, { oauth: false }, { subscription: false }]) {
      const { current, base } = setup(ultra, options);
      expect((await drain(current.streamSimple(ultra, emptyContext(), { headers })))[0].type).toBe("error");
      expect(base.streamSimple).not.toHaveBeenCalled();
    }
  });
});

describe("explicit paid route permission", () => {
  it("requires launch intent, selected model and persistent exact route; revocation is immediate", () => {
    const { path, approve } = approval();
    expect(approve(model)).toBe(true);
    for (const changed of [{ provider: "openrouter" }, { id: "glm-5.3-flash" }, { baseUrl: model.baseUrl + "/" }, { baseUrl: model.baseUrl + "?proxy=1" }]) expect(approve({ ...model, ...changed })).toBe(false);
    expect(createExplicitPaidApproval(undefined, model, path)(model)).toBe(false);
    expect(createExplicitPaidApproval("inco/deepseek-v4.1-flash:fast", { ...model, provider: "openrouter" }, path)(model)).toBe(false);
    writeFileSync(path, "{}"); expect(approve(model)).toBe(false);
    writeFileSync(path, "invalid"); expect(approve(model)).toBe(false);
  });
  it("allows explicit Inco with Go available, creates no quota evidence, and blocks automatic requests", async () => {
    beginGoAttempt(); const key = "synthetic-test-key";
    const base = provider(); const { approve } = approval();
    const allowed = guardProvider(base, () => false, async () => key, undefined, undefined, approve);
    expect((await drain(allowed.streamSimple(model, emptyContext())))[0].type).toBe("done");
    expect(hasConfirmedGoExhaustion(key)).toBe(false);
    const denied = guardProvider(base, () => false, async () => key);
    const events = await drain(denied.streamSimple(model, emptyContext()));
    expect(events[0]).toMatchObject({ type: "error", error: { errorMessage: VETO_ONLY } });
    expect((events[0] as any).error.errorMessage).not.toContain("not in the operator's reviewed paid-route table");
    expect(base.streamSimple).toHaveBeenCalledTimes(1);
    expect(isRetryableAssistantError((events[0] as any).error)).toBe(false);
    expect(isRetryableAssistantError({ stopReason: "error", errorMessage: "HTTP 429" })).toBe(true);
  });
  it("rebinds parent guards without carrying paid approval into a worker registry", async () => {
    const base = provider(); let current = base;
    const registry = { getAll: () => [model], getProvider: () => current,
      getRegisteredNativeProvider: () => current, registerProvider: (p: typeof base) => { current = p; },
      isUsingOAuth: () => false, getProviderAuth: async () => ({ source: "env", auth: { apiKey: "synthetic-go" } }) };
    const { approve } = approval();
    createRegistryGuard(approve)(registry as never);
    await drain(current.streamSimple(model, emptyContext()));
    createRegistryGuard()(registry as never);
    expect((await drain(current.streamSimple(model, emptyContext())))[0].type).toBe("error");
    expect(base.streamSimple).toHaveBeenCalledTimes(1);
  });
  it("paid approval never overrides GPT endpoint policy", () => {
    const guarded = guardProvider(provider(), () => false, async () => "go", undefined, undefined, () => true);
    expect(() => guarded.streamSimple({ ...model, id: "gpt-6-astra" }, emptyContext())).toThrow(/pinned to its configured subscription route/);
  });
  it("requires structured quota evidence and revokes stale/concurrent grants", () => {
    const now = Date.now(); const key = "unit-test-only";
    const attempt = beginGoAttempt();
    observeGoQuota(key, "error", "429 temporary rate limit", now, attempt);
    expect(hasConfirmedGoExhaustion(key, now)).toBe(false);
    const evidence = JSON.stringify({ error: { status: 429, code: "subscription_quota_exceeded", scope: "subscription", remaining: 0, reset_at: new Date(now + 600_000).toISOString() } });
    observeGoQuota(key, "error", evidence, now, attempt);
    expect(hasConfirmedGoExhaustion(key, now)).toBe(true);
    expect(hasConfirmedGoExhaustion("other-credential", now)).toBe(false);
    expect(hasConfirmedGoExhaustion(key, now + 300_001)).toBe(false);
    observeGoQuota(key, "error", evidence, now, attempt);
    beginGoAttempt();
    observeGoQuota(key, "error", evidence, now, attempt);
    expect(hasConfirmedGoExhaustion(key, now)).toBe(false);
  });

  const deepseek = { provider: "inco", id: "deepseek-v4.1-flash:fast", name: "DeepSeek V4.1 Flash Fast", api: "openai-completions", baseUrl: PAID_INCO_BASE_URL } as Model;
  const deepseekFlag = "inco/deepseek-v4.1-flash:fast";
  const xiaomi = { ...model, provider: "xiaomi", id: "mimo-v2.6-pro", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1" } as Model;

  it("requires the exact flag, model and verified https://api.inco.ai/v1 endpoint for Inco DeepSeek", () => {
    expect(PAID_ROUTES).toEqual([
      { provider: "openrouter", id: OPENROUTER_DEEPSEEK_ID, baseUrl: OPENROUTER_BASE_URL },
      { provider: "inco", id: "deepseek-v4.1-flash:fast", baseUrl: PAID_INCO_BASE_URL },
      { provider: "xiaomi", id: "mimo-v2.6-pro", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1" },
      { provider: "xiaomi", id: "mimo-v2.6-flash", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1" },
    ]);
    const { path, approve } = approvalFor(deepseekFlag, deepseek);
    expect(approve(deepseek)).toBe(true);
    for (const changed of [
      { provider: "openrouter" }, { provider: "opencode-go" }, { provider: "inco", id: "deepseek-v4.1-flash" },
      { id: "deepseek-v4.1-flash:fast:extra" }, { id: "deepseek-v4.1-flash:fast " }, { id: "openrouter/deepseek-v4.1-flash:fast" },
      { baseUrl: "https://api.inco.ai/v1/" }, { baseUrl: "https://api.inco.ai/v1?proxy=1" }, { baseUrl: "https://api.inco.ai/v1#x" },
      { baseUrl: "http://api.inco.ai/v1" }, { baseUrl: "https://api.inco.ai" }, { baseUrl: "https://api.inco.ai:443/v1" },
      { baseUrl: "https://user:secret@api.inco.ai/v1" }, { baseUrl: "https://inco.ai/v1" }, { baseUrl: "https://evil.example/v1" },
    ]) expect(approve({ ...deepseek, ...changed }), JSON.stringify(changed)).toBe(false);
    // Launch intent alone, a mismatched selection, or another product's flag never grants this route.
    expect(createExplicitPaidApproval(undefined, deepseek, path)(deepseek)).toBe(false);
    expect(createExplicitPaidApproval(deepseekFlag, undefined, path)(deepseek)).toBe(false);
    expect(createExplicitPaidApproval(deepseekFlag, { ...deepseek, baseUrl: "https://api.inco.ai/v1/" }, path)(deepseek)).toBe(false);
    expect(createExplicitPaidApproval("inco/glm-5.3-flash:fast", deepseek, path)(deepseek)).toBe(false);
    expect(createExplicitPaidApproval(deepseekFlag, xiaomi, path)(deepseek)).toBe(false);
    expect(createExplicitPaidApproval(deepseekFlag, { provider: "opencode-go", id: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/go" }, path)(deepseek)).toBe(false);
    expect(createExplicitPaidApproval(`${deepseekFlag}\u00a0`, deepseek, path)(deepseek)).toBe(false);
    // The user allowlist must carry this exact route; a retired entry does not satisfy it.
    expect(approvalFor(deepseekFlag, deepseek, [{ provider: "inco", model: "glm-5.3-flash:fast", baseUrl: PAID_INCO_BASE_URL }]).approve(deepseek)).toBe(false);
    expect(approvalFor(deepseekFlag, deepseek, [{ provider: "inco", model: "deepseek-v4.1-flash:fast", baseUrl: "https://api.inco.ai/v1/" }]).approve(deepseek)).toBe(false);
    // Revocation is immediate for this route too.
    writeFileSync(path, "{}"); expect(approve(deepseek)).toBe(false);
  });

  it("refuses retired Inco GLM even with an exact launch flag and persistent allowlist", async () => {
    const glm = { ...model, id: "glm-5.3-flash:fast", name: "Retired GLM" };
    const { path, approve } = approvalFor("inco/glm-5.3-flash:fast", glm);
    expect(readApprovedPaidRoutes(path)).toEqual([]);
    expect(isAllowlistedPaidRoute(glm, path)).toBe(false);
    expect(createAllowlistApproval(path)(glm)).toBe(false);
    expect(createSelectedRouteApproval(() => glm, path)(glm)).toBe(false);
    expect(approve(glm)).toBe(false);
    const base = providerFor(glm);
    const guarded = guardProvider(base, () => false, async () => "synthetic-glm-key", undefined, undefined, approve);
    expect((await drain(guarded.streamSimple(glm, emptyContext())))[0]).toMatchObject({ type: "error", error: { errorMessage: ALLOWLIST_DENIAL } });
    expect(base.streamSimple).not.toHaveBeenCalled();
  });

  it("pins Xiaomi Token Plan approvals to Singapore and never grants PAYG or automatic routing", () => {
    for (const id of ["mimo-v2.6-pro", "mimo-v2.6-flash"]) {
      const selected = { ...model, provider: "xiaomi", id, baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1" } as Model;
      const { path, approve } = approvalFor(`xiaomi/${id}`, selected);
      expect(approve(selected)).toBe(true);
      expect(createExplicitPaidApproval(undefined, selected, path)(selected)).toBe(false);
      for (const baseUrl of ["https://api.xiaomimimo.com/v1", "https://token-plan-cn.xiaomimimo.com/v1", "https://token-plan-sgp.xiaomimimo.com/v1/"]) expect(approve({ ...selected, baseUrl })).toBe(false);
      expect(approve({ ...selected, id: "mimo-v2.6-pro-ultraspeed" })).toBe(false);
      writeFileSync(path, "{}"); expect(approve(selected)).toBe(false);
    }
  });

  it("never crosses the two paid products or widens into automatic routing", async () => {
    beginGoAttempt(); const key = "synthetic-deepseek-key";
    const base = providerFor(deepseek); const { approve } = approvalFor(deepseekFlag, deepseek);
    const allowed = guardProvider(base, () => false, async () => key, undefined, undefined, approve);
    expect((await drain(allowed.streamSimple(deepseek, emptyContext())))[0].type).toBe("done");
    expect(hasConfirmedGoExhaustion(key)).toBe(false);
    // No approval, and an approval for the sibling product, both stay blocked.
    for (const [approvalFn, denial] of [[undefined, VETO_ONLY], [approvalFor("xiaomi/mimo-v2.6-pro", xiaomi).approve, ALLOWLIST_DENIAL]] as const) {
      const guarded = guardProvider(base, () => false, async () => key, undefined, undefined, approvalFn);
      expect((await drain(guarded.streamSimple(deepseek, emptyContext())))[0]).toMatchObject({ type: "error", error: { errorMessage: denial } });
    }
    expect(base.streamSimple).toHaveBeenCalledTimes(1);
    // A Xiaomi grant and the Inco grant cannot authorize one another.
    const mimo = approvalFor("xiaomi/mimo-v2.6-pro", xiaomi);
    expect(mimo.approve(xiaomi)).toBe(true);
    expect(mimo.approve(deepseek)).toBe(false);
    expect(approve(deepseek)).toBe(true);
    expect(approve(xiaomi)).toBe(false);
  });
});


describe("operator /model paid authorization across all approved profiles", () => {
  const go = { ...model, provider: "opencode-go", id: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/go" };
  const launchFlag = "inco/deepseek-v4.1-flash:fast";
  const transitions = [
    ["model_select", "set"],
    ["model_select", "cycle"],
    ["model_select", "restore"],
    ["before_agent_start", undefined],
    ["session_before_compact", undefined],
  ] as const;
  afterEach(() => vi.restoreAllMocks());

  function setup(flag: string | undefined, initialModel: Model, allow: unknown[] = [{ provider: model.provider, model: model.id, baseUrl: model.baseUrl }], target: Model = model) {
    const { path } = approvalFor(launchFlag, model, allow);
    const createLaunch = paidRoute.createExplicitPaidApproval;
    const createSelected = paidRoute.createSelectedRouteApproval;
    const factory = vi.spyOn(paidRoute, "createExplicitPaidApproval")
      .mockImplementation((intent, selected) => createLaunch(intent, selected, path));
    vi.spyOn(paidRoute, "createSelectedRouteApproval")
      .mockImplementation(getSelected => createSelected(getSelected, path));
    const base = providerFor(target);
    let current = base;
    const registry = {
      getAll: () => [target], getProvider: () => current,
      getRegisteredNativeProvider: () => current,
      registerProvider: (next: typeof base) => { current = next; },
      isUsingOAuth: () => false,
      getProviderAuth: vi.fn(async () => ({ source: "env", auth: { apiKey: "synthetic-extension-go" } })),
    };
    const handlers = new Map<string, (event: any, ctx: any) => unknown>();
    const registerFlag = vi.fn();
    const getFlag = vi.fn(() => flag);
    modelRoutePolicy({ registerFlag, getFlag, registerProvider: vi.fn(), registerVirtualModel: vi.fn(),
      on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers.set(name, handler),
    } as any);
    const ctx = { mode: "tui", hasUI: true, model: initialModel, sessionManager: {},
      isIdle: () => true, modelRegistry: registry, ui: { confirm: vi.fn(async () => true) } };
    const emit = async (name: string, source?: string) => {
      expect(handlers.has(name)).toBe(true);
      await handlers.get(name)!({ model: ctx.model, source }, ctx);
    };
    const dispatch = async (expected: "done" | "error") => {
      for (const method of ["stream", "streamSimple"] as const) {
        const events = await drain(current[method](target, emptyContext()));
        if (expected === "error") {
          expect(events[0]).toMatchObject({ type: "error", error: { errorMessage: ALLOWLIST_DENIAL } });
          expect(isRetryableAssistantError((events[0] as any).error)).toBe(false);
        } else expect(events[0].type).toBe("done");
      }
    };
    expect(registerFlag).toHaveBeenCalledWith(PAID_ROUTE_FLAG, expect.objectContaining({ type: "string" }));
    return { base, ctx, emit, dispatch, factory, getFlag, path, current: () => current,
      replaceProvider: () => { current = base; } };
  }

  it("authorizes an allowlisted route switched in through /model without any launch flag", async () => {
    const h = setup(undefined, go);
    await h.emit("session_start");
    expect(h.getFlag).toHaveBeenCalledWith(PAID_ROUTE_FLAG);
    expect(h.factory).toHaveBeenCalledWith(undefined, go);
    // The launch route is not the allowlisted paid route, so dispatch stays blocked.
    await h.dispatch("error");
    h.ctx.model = model;
    for (const [event, source] of transitions) {
      h.replaceProvider();
      await h.emit(event, source);
      await h.dispatch("done");
    }
    expect(h.base.streamSimple).toHaveBeenCalledTimes(10);
    expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
    expect(hasConfirmedGoExhaustion("synthetic-extension-go")).toBe(false);
  });

  const openRouter = { ...model, provider: "openrouter", id: OPENROUTER_DEEPSEEK_ID, name: "DeepSeek V4.1 Flash (Exacto)",
    api: "openai-completions", baseUrl: OPENROUTER_BASE_URL } as Model;
  const openRouterAllow = [{ provider: "openrouter", model: OPENROUTER_DEEPSEEK_ID, baseUrl: OPENROUTER_BASE_URL }];

  it("admits the exact OpenRouter default-worker route from the allowlist with no launch flag", async () => {
    const h = setup(undefined, openRouter, openRouterAllow, openRouter);
    await h.emit("session_start");
    // No launch flag: the reviewed-route allowlist entry alone is the spending grant for this exact route.
    expect(h.factory).toHaveBeenCalledWith(undefined, openRouter);
    expect(isAllowlistedPaidRoute(openRouter)).toBe(false); // hermetic HOME: no operator file in tests
    expect(isAllowlistedPaidRoute(openRouter, h.path)).toBe(true);
    await h.dispatch("done");
    expect(h.base.streamSimple).toHaveBeenCalledTimes(2);
    expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
  });

  // A sibling OpenRouter model without :exacto, or the reviewed id at another baseUrl, is a different
  // billing target: allowlisting it grants nothing and the dispatch stays blocked.
  it.each([
    ["a sibling id", { id: "deepseek/deepseek-v4.1-flash" }],
    ["the dated id without :exacto", { id: "deepseek/deepseek-v4.1-flash-1017" }],
    ["another baseUrl", { baseUrl: "https://openrouter.ai/api/v2" }],
    ["a trailing slash on the baseUrl", { baseUrl: `${OPENROUTER_BASE_URL}/` }],
  ])("refuses the reviewed OpenRouter route behind %s even when that entry is allowlisted", async (_label, change) => {
    const sibling = { ...openRouter, ...change } as Model;
    const h = setup(undefined, sibling, [{ provider: "openrouter", model: sibling.id, baseUrl: sibling.baseUrl }], sibling);
    expect(isAllowlistedPaidRoute(sibling, h.path)).toBe(false);
    await h.emit("session_start");
    await h.dispatch("error");
    expect(h.base.streamSimple).not.toHaveBeenCalled();
    expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
  });

  it("never authorizes a selected route the user allowlist does not carry", async () => {
    const h = setup(undefined, model, []);
    await h.emit("session_start");
    await h.dispatch("error");
    h.ctx.model = model;
    for (const [event, source] of transitions) {
      h.replaceProvider();
      await h.emit(event, source);
      await h.dispatch("error");
    }
    expect(h.factory).toHaveBeenCalledTimes(1);
    expect(h.base.streamSimple).not.toHaveBeenCalled();
  });

  it("requires the exact reviewed endpoint, not a sibling entry or a near miss", async () => {
    const h = setup(undefined, model, [
      { provider: "inco", model: "deepseek-v4.1-flash:fast", baseUrl: `${PAID_INCO_BASE_URL}/` },
    ]);
    await h.emit("session_start");
    await h.dispatch("error");
    h.ctx.model = model;
    for (const [event, source] of transitions) {
      await h.emit(event, source);
      await h.dispatch("error");
    }
    expect(h.base.streamSimple).not.toHaveBeenCalled();
  });

  it("keeps a launch-flag grant while the flagged route stays selected, and honors revocation", async () => {
    const h = setup(launchFlag, model);
    await h.emit("session_start");
    await h.dispatch("done");
    expect(h.base.streamSimple).toHaveBeenCalledTimes(2);
    vi.mocked(h.base.streamSimple).mockClear();
    // The user revokes the route; the re-launched session re-reads the file.
    writeFileSync(h.path, JSON.stringify({ version: 1, allow: [] }));
    await h.emit("session_start");
    await h.dispatch("error");
    h.ctx.model = model;
    for (const [event, source] of transitions) {
      await h.emit(event, source);
      await h.dispatch("error");
    }
    expect(h.factory).toHaveBeenCalledTimes(2);
    expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
    expect(h.base.streamSimple).not.toHaveBeenCalled();
  });
});

describe("reviewed-route allowlist reads", () => {
  const xiaomi = { ...model, provider: "xiaomi", id: "mimo-v2.6-flash", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1" };
  function tempAllow(allow: unknown, version = 1) {
    const dir = mkdtempSync(join(tmpdir(), "paid-route-allow-")); dirs.push(dir);
    const path = join(dir, "paid-routes.json");
    writeFileSync(path, JSON.stringify({ version, allow }));
    return path;
  }

  it("fails closed on missing, malformed, wrong-version, or unreviewed allowlists", () => {
    const missing = join(tmpdir(), "paid-routes-absent.json");
    expect(readApprovedPaidRoutes(missing)).toEqual([]);
    expect(isAllowlistedPaidRoute(model, missing)).toBe(false);
    expect(createAllowlistApproval(missing)(model)).toBe(false);
    expect(readApprovedPaidRoutes(tempAllow([{ provider: "inco", model: "deepseek-v4.1-flash:fast", baseUrl: PAID_INCO_BASE_URL }], 2))).toEqual([]);
    // Entries outside the reviewed table are never promoted into reviewed routes.
    expect(readApprovedPaidRoutes(tempAllow([
      { provider: "openai-codex", model: "gpt-6-astra", baseUrl: "https://chatgpt.com/backend-api" },
      { provider: "inco", model: "deepseek-v4.1-flash:fast", baseUrl: `${PAID_INCO_BASE_URL}/` },
    ]))).toEqual([]);
  });

  it("resolves only exact reviewed identities into the allowlist", () => {
    const openRouter = { ...model, provider: "openrouter", id: OPENROUTER_DEEPSEEK_ID, baseUrl: OPENROUTER_BASE_URL } as Model;
    const path = tempAllow([
      { provider: "inco", model: "deepseek-v4.1-flash:fast", baseUrl: PAID_INCO_BASE_URL },
      { provider: "xiaomi", model: "mimo-v2.6-pro", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1" },
      { provider: "inco", model: "deepseek-v4.1-flash:fast", baseUrl: "https://api.inco.ai/v2" },
      { provider: "openrouter", model: OPENROUTER_DEEPSEEK_ID, baseUrl: OPENROUTER_BASE_URL },
      { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash", baseUrl: OPENROUTER_BASE_URL },
    ]);
    expect(readApprovedPaidRoutes(path)).toEqual([
      { provider: "inco", id: "deepseek-v4.1-flash:fast", baseUrl: PAID_INCO_BASE_URL },
      { provider: "xiaomi", id: "mimo-v2.6-pro", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1" },
      { provider: "openrouter", id: OPENROUTER_DEEPSEEK_ID, baseUrl: OPENROUTER_BASE_URL },
    ]);
    expect(isAllowlistedPaidRoute(model, path)).toBe(true);
    expect(createAllowlistApproval(path)(model)).toBe(true);
    expect(isAllowlistedPaidRoute(xiaomi, path)).toBe(false);
    expect(isAllowlistedPaidRoute(openRouter, path)).toBe(true);
    expect(createAllowlistApproval(path)(openRouter)).toBe(true);
    // The sibling without :exacto never resolves to the reviewed default worker route.
    expect(isAllowlistedPaidRoute({ ...openRouter, id: "deepseek/deepseek-v4.1-flash" }, path)).toBe(false);
  });

  it("scopes selection approval to the exact allowlisted route currently selected", () => {
    const path = tempAllow([{ provider: "inco", model: "deepseek-v4.1-flash:fast", baseUrl: PAID_INCO_BASE_URL }]);
    let selected: typeof model | undefined = model;
    const approve = createSelectedRouteApproval(() => selected, path);
    expect(approve(model)).toBe(true);
    expect(approve(xiaomi)).toBe(false);
    expect(approve({ ...model, baseUrl: `${PAID_INCO_BASE_URL}/` })).toBe(false);
    selected = xiaomi;
    expect(approve(model)).toBe(false);
    selected = undefined;
    expect(approve(model)).toBe(false);
    expect(createSelectedRouteApproval(() => model, tempAllow([]))(model)).toBe(false);
  });
});

