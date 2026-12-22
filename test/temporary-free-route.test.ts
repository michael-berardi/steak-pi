import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createRequire, findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { activeTemporaryWorkerRoute, assertTemporaryFreeRequest, ensureTemporaryFreeMetadata, FREE_BASE_URL, protectTemporaryFreePayload, readTemporaryWorkerRoute, temporaryFreeOptions, temporaryFreeStartupProvider, TemporaryFreeRouteConfigError, TemporaryFreeRouteRequestError, TemporaryFreeRouteUnavailableError, TemporaryFreeRouteReturnToNormalError, TemporaryFreeRouteMetadataUnavailableError, RETURN_TO_NORMAL, validateTemporaryWorkerRoute, withTemporaryFreeCatalog, PREFERRED_FREE_PROFILE, selectPreferredFreePhysical } from "../src/temporary-free-route.ts";
import { resolveWorkerSelection } from "../src/subagents/model-selection.ts";
import { guardModelRuntime, guardProvider } from "../src/model-route-policy.ts";
import modelRoutePolicy from "../extensions/model-route-policy.ts";
import { FREE_MODEL, FREE_PROFILE, BUILTIN_WORKER_PROFILES } from "./helpers/routing-fixture.ts";
import { setRoutingConfigOverride } from "../src/routing-config.ts";
import { isSupportedTemporaryFreeIdentity, temporaryRouteForRegistration } from "../src/temporary-free-route.ts";
const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const now = Date.parse("2026-10-20T14:00:00Z");
const config = () => ({ schemaVersion: 1, provider: "openrouter", model: FREE_MODEL, harness: "steak-pi", profile: "preferred-free", startsAt: "2026-10-20T13:00:00Z", expiresAt: "2026-10-22T12:01:04Z", fallbackHarness: "steak-pi", fallbackProfile: "gpt-6-1-sol", zeroPriceOnly: true, source: "authenticated coordinator synthetic approval", evidence: "official synthetic fixture" });
function catalogEntry(id: string) { return { id, name: id, pricing: { prompt: "0", completion: "0", request: "0", image: "0", input_cache_read: "0" }, supported_parameters: ["tools", "tool_choice", "reasoning"], architecture: { input_modalities: ["text"], output_modalities: ["text"] }, context_length: 128000, top_provider: { max_completion_tokens: 8192 } }; }
function officialFetch(id: string, mutate: (m: any) => void = () => {}, mutateEndpoints: (e: any) => void = () => {}) {
  return vi.fn(async (url: string) => {
    const m = catalogEntry(id); mutate(m);
    const endpoints = { id, endpoints: [{ pricing: m.pricing, supported_parameters: m.supported_parameters }] }; mutateEndpoints(endpoints);
    if (url !== `${FREE_BASE_URL}/models` && url !== `${FREE_BASE_URL}/models/${id.split("/").map(encodeURIComponent).join("/")}/endpoints`) throw new Error("unexpected network URL");
    return new Response(JSON.stringify({ data: url.endsWith("/endpoints") ? endpoints : [m] }), { status: 200 });
  });
}
// The route reader refuses a config under any group- or world-writable folder (by design). A TMPDIR such as
// /tmp/x has one (/private/tmp), so every test here would fail with a bare config error; say why instead.
function safeTmp(): string {
  const base = realpathSync(tmpdir());
  for (let p = base; ; p = dirname(p)) {
    const s = lstatSync(p);
    if (s.mode & 0o022) throw new Error(`TMPDIR ${base} has a group/world-writable ancestor ${p}; the temporary route reader refuses that by design. Run with the default per-user TMPDIR.`);
    if (p === dirname(p)) return base;
  }
}
function fixture() {
  const home = mkdtempSync(join(safeTmp(), "steak-free-")); dirs.push(home);
  const directory = join(home, ".config", "ultraterm"); mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "temporary-worker-route.json"); writeFileSync(path, JSON.stringify(config()), { mode: 0o600 });
  vi.stubEnv("HOME", home); vi.useFakeTimers(); vi.setSystemTime(now);
  vi.stubGlobal("fetch", officialFetch(FREE_MODEL)); return { path, home };
}
type Model = Parameters<typeof assertTemporaryFreeRequest>[0];
const free = { provider: "openrouter", id: FREE_MODEL, name: "MiniMax free", api: "openai-completions", baseUrl: FREE_BASE_URL, reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 } as Model;
const sol = { ...free, provider: "openai-codex", id: "gpt-6.1-sol", name: "GPT-6.1 Sol", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" } as Model;
const terra = { ...sol, id: "gpt-6.1-terra", name: "GPT-6.1 Terra" };
const preferred = { ...free, provider: "steak-pi", id: "preferred-free", api: "pi-virtual" } as Model;
const registry = () => ({ find: (provider: string, id: string) => [free, sol, terra, preferred].find(m => m.provider === provider && m.id === id), getAll: () => [free, sol, terra, preferred], getAvailable: () => [free, sol, terra, preferred], hasConfiguredAuth: () => true, isUsingOAuth: () => true, getProvider: () => ({ streamSimple() {} }) });
const input = { tasks: [{ label: "leaf", task: "synthetic", role: "worker" as const }] };
function nativeStream() {
  const sdk = findPackageJSON(import.meta.resolve("@earendil-works/pi-coding-agent"))!;
  const ai = findPackageJSON("@earendil-works/pi-ai", pathToFileURL(sdk))!;
  return createRequire(sdk)(join(dirname(ai), "dist/utils/event-stream.js")).createAssistantMessageEventStream();
}
const receipt = (model: Model) => ({ role: "assistant", content: [{ type: "text", text: "synthetic" }], api: model.api, provider: model.provider, model: model.id, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: now });
describe("synthetic: bounded generic approved free route", () => {
  it("fails closed with a named configuration error when exclusions are unset", async () => {
    setRoutingConfigOverride({ workerProfiles: [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }] });
    try {
      for (const id of ["openai/gpt-6:free", "anthropic/claude:free", "z-ai/glm:free", "example/worker:free"]) {
        expect(() => isSupportedTemporaryFreeIdentity("openrouter", id)).toThrow(/temporaryFreeExclusions/);
        expect(() => protectTemporaryFreePayload({ model: id }, id)).toThrow(TemporaryFreeRouteConfigError);
        await expect(ensureTemporaryFreeMetadata(id)).rejects.toThrow(TemporaryFreeRouteConfigError);
      }
      expect(() => validateTemporaryWorkerRoute(config())).toThrow(TemporaryFreeRouteConfigError);
    } finally { setRoutingConfigOverride(undefined); }
  });
  it("installs session and worker guards when an existing temporary route lacks exclusions", () => {
    fixture();
    setRoutingConfigOverride({ workerProfiles: [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }] });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const handlers = new Map<string, Function>();
      const registerFlag = vi.fn(); const registerVirtualModel = vi.fn();
      modelRoutePolicy({ registerProvider: vi.fn(), registerVirtualModel, registerFlag, on: (name: string, handler: Function) => handlers.set(name, handler) } as never);
      expect(registerFlag).toHaveBeenCalled();
      expect(handlers.has("session_start")).toBe(true);
      expect(handlers.has("before_agent_start")).toBe(true);
      expect(registerVirtualModel).not.toHaveBeenCalled();
      const provider = { id: "openrouter", getModels: () => [free], stream: vi.fn(), streamSimple: vi.fn(), auth: {} };
      const registerNativeProvider = vi.fn();
      const runtime = { getModel: () => undefined, getModels: () => [free], getProvider: () => provider,
        getRegisteredNativeProvider: () => undefined, registerNativeProvider, isUsingOAuth: () => false };
      guardModelRuntime(runtime as never);
      expect(registerNativeProvider).toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(expect.stringContaining("temporaryFreeExclusions"));
      expect(() => assertTemporaryFreeRequest(free)).toThrow(TemporaryFreeRouteConfigError);
    } finally { log.mockRestore(); setRoutingConfigOverride(undefined); }
  });
  it("ignores an expired route without exclusions but denies active and cached reactivation", () => {
    const { path } = fixture();
    setRoutingConfigOverride({ workerProfiles: [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }] });
    try {
      expect(() => activeTemporaryWorkerRoute(path)).toThrow(/temporaryFreeExclusions/);
      vi.setSystemTime(Date.parse(config().expiresAt));
      expect(activeTemporaryWorkerRoute(path)).toBeUndefined();
      expect(() => activeTemporaryWorkerRoute(path, now)).toThrow(/temporaryFreeExclusions/);
    } finally { setRoutingConfigOverride(undefined); }
  });
  it("reports an uncached malformed routing file during registration without activating the route", () => {
    const { path, home } = fixture();
    const routingPath = join(home, "routing.json");
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", routingPath);
    writeFileSync(routingPath, "{");
    setRoutingConfigOverride(undefined);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(temporaryRouteForRegistration()).toBeUndefined();
      expect(log).toHaveBeenCalledWith(expect.stringContaining("RoutingConfigError"));
      expect(log).toHaveBeenCalledWith(expect.stringContaining("cannot be read or parsed"));
      expect(() => activeTemporaryWorkerRoute(path)).toThrow(/cannot be read or parsed/);
    } finally {
      writeFileSync(routingPath, JSON.stringify({ workerProfiles: [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }], temporaryFreeExclusions: [] }));
      temporaryRouteForRegistration(); // Clear the registration log deduplication state for subsequent tests.
      log.mockRestore();
    }
  });
  it("reports malformed profile configuration even for expired temporary routes", () => {
    const { path, home } = fixture();
    const routingPath = join(home, "routing.json");
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", routingPath);
    setRoutingConfigOverride(undefined);
    writeFileSync(routingPath, '{"workerProfiles":null}');
    vi.setSystemTime(Date.parse(config().expiresAt));
    expect(() => activeTemporaryWorkerRoute(path)).toThrow(/workerProfiles: expected an array/);
  });
  it("rejects a cached route when its configured fallback profile is removed", () => {
    const { path, home } = fixture();
    const routingPath = join(home, "routing.json");
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", routingPath);
    setRoutingConfigOverride(undefined);
    writeFileSync(routingPath, JSON.stringify({ workerProfiles: [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }], temporaryFreeExclusions: [] }));
    expect(activeTemporaryWorkerRoute(path)?.model).toBe(FREE_MODEL);
    writeFileSync(routingPath, JSON.stringify({ workerProfiles: [], temporaryFreeExclusions: [] }));
    expect(() => activeTemporaryWorkerRoute(path)).toThrow(TemporaryFreeRouteConfigError);
  });
  it("revalidates cached free-profile mapping and expired fallback consistently", () => {
    const { path, home } = fixture();
    const routingPath = join(home, "routing.json");
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", routingPath);
    setRoutingConfigOverride(undefined);
    const profiles = [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }, { id: "steak-pi/custom-free", model: `openrouter/${FREE_MODEL}` }];
    writeFileSync(routingPath, JSON.stringify({ workerProfiles: profiles, temporaryFreeExclusions: [] }));
    writeFileSync(path, JSON.stringify({ ...config(), profile: "custom-free" }));
    expect(activeTemporaryWorkerRoute(path)?.model).toBe(FREE_MODEL);
    profiles[1].model = "openrouter/example/other:free";
    writeFileSync(routingPath, JSON.stringify({ workerProfiles: profiles, temporaryFreeExclusions: [] }));
    expect(() => activeTemporaryWorkerRoute(path)).toThrow(TemporaryFreeRouteConfigError);
    profiles[1].model = `openrouter/${FREE_MODEL}`;
    writeFileSync(routingPath, JSON.stringify({ workerProfiles: profiles, temporaryFreeExclusions: [] }));
    expect(activeTemporaryWorkerRoute(path)?.model).toBe(FREE_MODEL);
    vi.setSystemTime(Date.parse(config().expiresAt));
    writeFileSync(routingPath, JSON.stringify({ workerProfiles: [profiles[1]], temporaryFreeExclusions: [] }));
    expect(() => activeTemporaryWorkerRoute(path)).toThrow(TemporaryFreeRouteConfigError);
  });
  it("fails closed through worker selection and transport after cached profile removal or remapping", () => {
    const { path, home } = fixture();
    const routingPath = join(home, "routing.json");
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", routingPath);
    setRoutingConfigOverride(undefined);
    const profiles = [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }, { id: "steak-pi/custom-free", model: `openrouter/${FREE_MODEL}` }];
    const save = () => writeFileSync(routingPath, JSON.stringify({ workerProfiles: profiles, temporaryFreeExclusions: [] }));
    writeFileSync(path, JSON.stringify({ ...config(), profile: "custom-free" })); save();
    expect(activeTemporaryWorkerRoute(path)).toBeDefined();
    const choose = () => resolveWorkerSelection(sol, "high", input as never, registry() as never, BUILTIN_WORKER_PROFILES, "", {}, {});
    const stream = vi.fn();
    const guarded = guardProvider({ id: "openrouter", getModels: () => [free], stream, streamSimple: stream, auth: {} } as never, () => false);
    profiles[1].model = "openrouter/example/other:free"; save();
    expect(() => choose()).toThrow(TemporaryFreeRouteConfigError);
    expect(() => guarded.streamSimple(free, { messages: [] } as never)).toThrow(TemporaryFreeRouteConfigError);
    profiles.splice(1); save();
    expect(() => choose()).toThrow(TemporaryFreeRouteConfigError);
    expect(() => guarded.streamSimple(free, { messages: [] } as never)).toThrow(TemporaryFreeRouteConfigError);
    vi.setSystemTime(Date.parse(config().expiresAt));
    profiles.splice(0); save();
    expect(() => choose()).toThrow(TemporaryFreeRouteConfigError);
    expect(stream).not.toHaveBeenCalled();
  });
  it("keeps guard registration available when routing becomes malformed after route caching", () => {
    const { path, home } = fixture();
    const routingPath = join(home, "routing.json");
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", routingPath);
    writeFileSync(routingPath, JSON.stringify({ workerProfiles: [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }], temporaryFreeExclusions: [] }));
    expect(activeTemporaryWorkerRoute(path)?.model).toBe(FREE_MODEL);
    writeFileSync(routingPath, "{");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(temporaryRouteForRegistration()).toBeUndefined();
      expect(temporaryRouteForRegistration()).toBeUndefined();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("RoutingConfigError"));
      expect(() => activeTemporaryWorkerRoute(path)).toThrow();
    } finally { log.mockRestore(); }
  });
  it("rejects malformed routing files and non-array exclusions", () => {
    const { home } = fixture();
    const path = join(home, "routing.json");
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", path);
    for (const text of ["{", '{"temporaryFreeExclusions":null}']) {
      writeFileSync(path, text);
      expect(() => isSupportedTemporaryFreeIdentity("openrouter", "example/worker:free")).toThrow();
    }
  });
  it("blocks guarded transport before a free request when exclusions disappear", () => {
    fixture();
    const stream = vi.fn();
    const guarded = guardProvider({ id: "openrouter", getModels: () => [free], stream, streamSimple: stream, auth: {} } as never, () => false);
    setRoutingConfigOverride({ workerProfiles: [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }] });
    try {
      expect(() => guarded.streamSimple(free, { messages: [] } as never)).toThrow(TemporaryFreeRouteConfigError);
      expect(stream).not.toHaveBeenCalled();
    } finally { setRoutingConfigOverride(undefined); }
  });
  it("respects an explicit empty list and case-insensitive configured exclusions", () => {
    try {
      setRoutingConfigOverride({ temporaryFreeExclusions: [] });
      expect(isSupportedTemporaryFreeIdentity("openrouter", "example/worker:free")).toBe(true);
      setRoutingConfigOverride({ temporaryFreeExclusions: [{ provider: "openrouter", pattern: "claude" }] });
      expect(isSupportedTemporaryFreeIdentity("openrouter", "example/worker:free", "CLAUDE")).toBe(false);
    } finally { setRoutingConfigOverride(undefined); }
  });
  it("normalizes canonical UTC milliseconds and admits generic data, retaining exact legacy alias", () => {
    expect(validateTemporaryWorkerRoute(config()).startsAt).toBe("2026-10-20T13:00:00.000Z");
    expect(validateTemporaryWorkerRoute({ ...config(), profile: "minimax-m3-1-flash-free" }).profile).toBe("minimax-m3-1-flash-free");
    expect(validateTemporaryWorkerRoute({ ...config(), model: "example/second-worker:free" }).model).toBe("example/second-worker:free");
  });
  it("checks inclusive start, exclusive expiry and absent files", () => {
    const { path } = fixture();
    expect(activeTemporaryWorkerRoute(path, Date.parse(config().startsAt) - 1)).toBeUndefined();
    expect(activeTemporaryWorkerRoute(path, Date.parse(config().startsAt))?.model).toBe(FREE_MODEL);
    expect(activeTemporaryWorkerRoute(path, Date.parse(config().expiresAt))).toBeUndefined();
    expect(readTemporaryWorkerRoute(path + ".missing")).toBeUndefined();
  });
  it.each([{ schemaVersion: 2 }, { unknown: true }, { provider: "other" }, { model: "minimax/minimax-m3.1-flash" }, { model: "openai/gpt-6.1-sol:free" }, { model: "vendor/gptfoo:free" }, { model: "vendor/gpt4:free" }, { model: "z-ai/glm-5.3:free" }, { model: "xiaomi/mimo-v2.6-flash:free" }, { model: "vendor/mimo-v3:free" }, { model: "openai/o3:free" }, { model: "anthropic/claude-sonnet-5.5:free" }, { model: "vendor/claude-free:free" }, { model: "deepseek/deepseek-v4.1-flash:free" }, { model: "deepseek/deepseek-flash-latest:free" }, { model: "https://evil.invalid/a:free" }, { zeroPriceOnly: false }, { expiresAt: "2026-10-24T14:00:00Z" }, { startsAt: "2026-02-30T13:00:00Z" }, { startsAt: "2026-10-20T13:00:00+00:00" }, { fallbackProfile: "paid" }, { evidence: "" }])("rejects malformed/forbidden fields %j", change => {
    expect(() => validateTemporaryWorkerRoute({ ...config(), ...change })).toThrow(TemporaryFreeRouteConfigError);
  });
  it("rejects duplicate/escaped keys, malformed, oversize, links and nonprivate file", () => {
    const { path, home } = fixture();
    for (const text of ["{", "x".repeat(16385), JSON.stringify(config()).replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'), JSON.stringify(config()).replace('"schemaVersion":1', '"schemaVersion":1,"schema\\u0056ersion":1')]) {
      writeFileSync(path, text); expect(() => readTemporaryWorkerRoute(path)).toThrow(TemporaryFreeRouteConfigError);
    }
    writeFileSync(path, JSON.stringify(config()));
    for (const mode of [0o644, 0o666, 0o400]) { chmodSync(path, mode); expect(() => readTemporaryWorkerRoute(path)).toThrow(TemporaryFreeRouteConfigError); }
    chmodSync(path, 0o600); const hard = join(home, "hard"); linkSync(path, hard); expect(() => readTemporaryWorkerRoute(path)).toThrow(TemporaryFreeRouteConfigError); rmSync(hard);
    const link = join(home, "link"); symlinkSync(path, link); expect(() => readTemporaryWorkerRoute(link)).toThrow(TemporaryFreeRouteConfigError);
    const dirlink = join(home, "dirlink"); symlinkSync(join(home, ".config"), dirlink); expect(() => readTemporaryWorkerRoute(join(dirlink, "ultraterm", "temporary-worker-route.json"))).toThrow(TemporaryFreeRouteConfigError);
  });
  it("observes atomic data replacement, never trusts a mutated cached object", () => {
    const { path } = fixture(); readTemporaryWorkerRoute(path)!.model = "tampered";
    expect(readTemporaryWorkerRoute(path)!.model).toBe(FREE_MODEL);
    const next = path + ".next"; writeFileSync(next, JSON.stringify({ ...config(), model: "example/atomic:free" }), { mode: 0o600 }); renameSync(next, path);
    expect(readTemporaryWorkerRoute(path)!.model).toBe("example/atomic:free");
    writeFileSync(path, "{"); expect(() => readTemporaryWorkerRoute(path)).toThrow(TemporaryFreeRouteConfigError);
  });
  it("selects implicit workers, preserves explicit/reviewer/harness/image rules and normal new-run selection", () => {
    fixture(); const choose = (extra = {}) => resolveWorkerSelection(sol, "high", { ...input, ...extra } as never, registry() as never, BUILTIN_WORKER_PROFILES, "", {}, {});
    expect(choose().selection).toMatchObject({ profile: PREFERRED_FREE_PROFILE, source: "profile-default", modelId: "preferred-free" });
    expect(choose({ model: "openai-codex/gpt-6.1-sol" }).selection).toMatchObject({ source: "override", modelId: sol.id });
    expect(choose({ profile: FREE_PROFILE }).model.id).toBe(FREE_MODEL);
    for (const extra of [{ harness: "pi" }, { tasks: [{ ...input.tasks[0], role: "reviewer" }] }]) expect(choose(extra).model.id).toBe(terra.id);
    expect(() => choose({ requireImages: true })).toThrow();
    vi.setSystemTime(Date.parse(config().expiresAt)); expect(choose().model.id).toBe(terra.id);
    expect(() => choose({ profile: FREE_PROFILE })).toThrow(TemporaryFreeRouteUnavailableError);
  });
  it("preserves malformed routing causes during metadata and final request checks", async () => {
    const { path, home } = fixture();
    const routingPath = join(home, "routing.json");
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", routingPath);
    setRoutingConfigOverride(undefined);
    const valid = JSON.stringify({ workerProfiles: [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }], temporaryFreeExclusions: [] });
    writeFileSync(routingPath, valid);
    const id = "example/routing-race:free";
    writeFileSync(path, JSON.stringify({ ...config(), model: id }));
    const fetcher = officialFetch(id);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { const response = await fetcher(url); writeFileSync(routingPath, "{"); return response; }));
    await expect(selectPreferredFreePhysical(registry())).rejects.toThrow(/cannot be read or parsed/);
    writeFileSync(routingPath, valid);
    vi.stubGlobal("fetch", officialFetch(id));
    const r = registry();
    r.find = () => { writeFileSync(routingPath, "{"); return { ...free, id }; };
    await expect(selectPreferredFreePhysical(r)).rejects.toThrow(/cannot be read or parsed/);
  });
  it("preserves missing-exclusions errors after endpoints and during final request races", async () => {
    const { path, home } = fixture();
    const routingPath = join(home, "routing.json");
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", routingPath);
    setRoutingConfigOverride(undefined);
    const profiles = [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }];
    const valid = JSON.stringify({ workerProfiles: profiles, temporaryFreeExclusions: [] });
    const missing = JSON.stringify({ workerProfiles: profiles });
    const id = "example/exclusion-race:free";
    writeFileSync(path, JSON.stringify({ ...config(), model: id }));
    writeFileSync(routingPath, valid);
    const fetcher = officialFetch(id);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { const response = await fetcher(url); if (url.endsWith("/endpoints")) writeFileSync(routingPath, missing); return response; }));
    await expect(selectPreferredFreePhysical(registry())).rejects.toThrow(/temporaryFreeExclusions/);
    writeFileSync(routingPath, valid);
    vi.stubGlobal("fetch", officialFetch(id));
    const r = registry();
    r.find = () => { writeFileSync(routingPath, missing); return { ...free, id }; };
    await expect(selectPreferredFreePhysical(r)).rejects.toThrow(/temporaryFreeExclusions/);
  });
  it("never routes unleased Sol: expiry/auth/price loss produce a named checkpoint-switch signal", async () => {
    const { path } = fixture(); const r = registry();
    expect((await selectPreferredFreePhysical(r)).model.id).toBe(FREE_MODEL);
    await expect(selectPreferredFreePhysical({ ...r, hasConfiguredAuth: () => false })).rejects.toThrow(RETURN_TO_NORMAL);
    const previous = r.find; r.find = (provider, id) => { const m = previous(provider, id); return m?.id === FREE_MODEL ? { ...m, cost: { ...m.cost, output: 1 } } : m; };
    await expect(selectPreferredFreePhysical(r)).rejects.toThrow(TemporaryFreeRouteReturnToNormalError);
    vi.setSystemTime(Date.parse(config().expiresAt)); await expect(selectPreferredFreePhysical(registry())).rejects.toThrow(RETURN_TO_NORMAL);
    writeFileSync(path, "{"); await expect(selectPreferredFreePhysical(registry())).rejects.toThrow(TemporaryFreeRouteConfigError);
  });
  it("requires exact model/endpoint/known zero price at dispatch", async () => {
    const { path } = fixture(); await ensureTemporaryFreeMetadata(FREE_MODEL);
    expect(() => assertTemporaryFreeRequest(free, path)).not.toThrow();
    for (const change of [{ baseUrl: FREE_BASE_URL + "/" }, { api: "anthropic-messages" }, { cost: undefined }, { cost: { ...free.cost, input: 1 } }]) expect(() => assertTemporaryFreeRequest({ ...free, ...change } as Model, path)).toThrow(TemporaryFreeRouteRequestError);
  });
  it("enforces all zero max prices after caller replacement and rechecks expiry", async () => {
    fixture(); await ensureTemporaryFreeMetadata(FREE_MODEL);
    const options = temporaryFreeOptions(free, { onPayload: (_payload: unknown, _model: Model) => ({ model: FREE_MODEL, provider: { allow_fallbacks: true, max_price: { prompt: 99 } } }) });
    const payload = await options.onPayload!({ model: FREE_MODEL }, free) as any;
    expect(payload.provider.allow_fallbacks).toBe(false); expect(payload.provider.require_parameters).toBe(true);
    expect(Object.values(payload.provider.max_price).every(p => p === 0)).toBe(true);
    expect(Object.keys(payload.provider.max_price)).toEqual(expect.arrayContaining(["prompt", "completion", "request", "image", "audio", "input_cache_read", "input_cache_write", "internal_reasoning", "web_search"]));
    expect(payload.reasoning).toEqual({ effort: "high" });
    vi.setSystemTime(Date.parse(config().expiresAt)); await expect(options.onPayload!({ model: FREE_MODEL }, free)).rejects.toThrow(TemporaryFreeRouteUnavailableError);
  });
  it.each([{ model: "minimax/minimax-m3.1-flash" }, { models: ["paid"] }, { route: "fallback" }, { plugins: [] }, { transforms: [] }, { tool_choice: "required" }, { tool_choice: "none" }, { web_search_options: {} }])("rejects alternate/paid payload %j", change => {
    expect(() => protectTemporaryFreePayload({ model: FREE_MODEL, ...change }, FREE_MODEL)).toThrow(TemporaryFreeRouteRequestError);
  });
  it.each(["paid", "missing-price", "unknown-price", "tools", "reasoning", "identity", "endpoints", "catalog-duplicate"])("refuses unsafe or unknown official metadata: %s", async kind => {
    fixture(); const id = `example/reject-${kind}:free`;
    const fetcher = officialFetch(id, m => {
      if (kind === "paid") m.pricing.completion = "0.001";
      if (kind === "missing-price") delete m.pricing.prompt;
      if (kind === "unknown-price") m.pricing.image = null;
      if (kind === "tools") m.supported_parameters = ["reasoning"];
      if (kind === "reasoning") m.supported_parameters = ["tools", "tool_choice"];
      if (kind === "identity") m.name = "GPT-6.1 Sol";
    }, e => { if (kind === "endpoints") e.endpoints = []; });
    const actual = kind === "catalog-duplicate" ? vi.fn(async () => new Response(JSON.stringify({ data: [catalogEntry(id), catalogEntry(id)] }))) : fetcher;
    await expect(ensureTemporaryFreeMetadata(id, actual as typeof fetch)).rejects.toThrow(TemporaryFreeRouteRequestError);
  });
  it("bounds metadata body/redirect/error handling and refuses unknown catalog entries", async () => {
    fixture();
    for (const [suffix, response] of [["unknown", new Response('{"data":[]}')], ["oversize", new Response("x".repeat(16 * 1024 * 1024 + 1))], ["http", new Response("", { status: 404 })]] as const) {
      await expect(ensureTemporaryFreeMetadata(`example/${suffix}:free`, vi.fn(async () => response) as typeof fetch)).rejects.toThrow(TemporaryFreeRouteRequestError);
    }
  });
  it.each([429, 503])("retains free preference on transient metadata HTTP %s without a normal-return signal", async status => {
    const { path } = fixture(); const id = `example/transient-${status}:free`;
    writeFileSync(path, JSON.stringify({ ...config(), model: id }));
    const fetcher = vi.fn(async () => new Response("", { status })); vi.stubGlobal("fetch", fetcher);
    await expect(selectPreferredFreePhysical(registry())).rejects.toThrow(TemporaryFreeRouteMetadataUnavailableError);
    expect(activeTemporaryWorkerRoute(path)?.model).toBe(id); expect(fetcher).toHaveBeenCalledTimes(1);
    const stream = vi.fn(); const physical = { ...free, id };
    const guarded = guardProvider({ id: "openrouter", getModels: () => [physical], stream, streamSimple: stream, auth: {} } as never, () => false);
    const result = await guarded.streamSimple(physical, { messages: [] } as never).result();
    expect(result.errorMessage).toContain(String(status)); expect(result.errorMessage).not.toContain(RETURN_TO_NORMAL); expect(stream).not.toHaveBeenCalled();
  });
  it("normalizes errors for all concurrent metadata callers", async () => {
    fixture();
    const id = "example/concurrent-invalid-json:free";
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fetcher = vi.fn(async () => { await gate; return new Response("{"); });
    const first = ensureTemporaryFreeMetadata(id, fetcher as typeof fetch);
    const second = ensureTemporaryFreeMetadata(id, fetcher as typeof fetch);
    release();
    const results = await Promise.allSettled([first, second]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") expect(result.reason).toBeInstanceOf(TemporaryFreeRouteRequestError);
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(["503", "missing-exclusions", "malformed-routing"])("preserves %s errors for concurrent metadata callers", async kind => {
    const { home } = fixture();
    const routingPath = join(home, "routing.json");
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", routingPath);
    setRoutingConfigOverride(undefined);
    const valid = JSON.stringify({ workerProfiles: [{ id: "steak-pi/gpt-6-1-sol", model: "example/worker" }], temporaryFreeExclusions: [] });
    writeFileSync(routingPath, valid);
    const id = `example/concurrent-${kind}:free`;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fetcher = vi.fn(async () => {
      await gate;
      if (kind === "503") return new Response("", { status: 503 });
      writeFileSync(routingPath, kind === "malformed-routing" ? "{" : JSON.stringify({ workerProfiles: [] }));
      return new Response(JSON.stringify({ data: [catalogEntry(id)] }));
    });
    const first = ensureTemporaryFreeMetadata(id, fetcher as typeof fetch);
    const second = ensureTemporaryFreeMetadata(id, fetcher as typeof fetch);
    release();
    const results = await Promise.allSettled([first, second]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") {
        expect(result.reason.name).toBe(kind === "503" ? "TemporaryFreeRouteMetadataUnavailableError" : kind === "malformed-routing" ? "RoutingConfigError" : "TemporaryFreeRouteConfigError");
        expect(result.reason.message).toMatch(kind === "503" ? /503/ : kind === "malformed-routing" ? /cannot be read or parsed/ : /temporaryFreeExclusions/);
      }
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("deduplicates concurrent lazy metadata, caches it and refreshes only after TTL", async () => {
    fixture(); const id = "example/concurrent:free"; const fetcher = officialFetch(id);
    const models = await Promise.all([ensureTemporaryFreeMetadata(id, fetcher as typeof fetch), ensureTemporaryFreeMetadata(id, fetcher as typeof fetch)]);
    expect(models[0]).toBe(models[1]); expect(fetcher).toHaveBeenCalledTimes(2);
    await ensureTemporaryFreeMetadata(id, fetcher as typeof fetch); expect(fetcher).toHaveBeenCalledTimes(2);
    vi.setSystemTime(now + 300001); await ensureTemporaryFreeMetadata(id, fetcher as typeof fetch); expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[0][0]).toBe(`${FREE_BASE_URL}/models`);
  });
  it.each(["revocation", "expiry"])("refuses %s races during lazy metadata without any model dispatch", async kind => {
    const { path } = fixture(); const id = `example/racing-${kind}:free`;
    writeFileSync(path, JSON.stringify({ ...config(), model: id }));
    const real = officialFetch(id); vi.stubGlobal("fetch", vi.fn(async (url: string) => { const response = await real(url); if (url.endsWith("/endpoints")) { if (kind === "revocation") rmSync(path); else vi.setSystemTime(Date.parse(config().expiresAt)); } return response; }));
    await expect(selectPreferredFreePhysical(registry())).rejects.toThrow(RETURN_TO_NORMAL);
  });
  it("startup virtual route rechecks continuation/retry/direct without reloading or falling back on 429/5xx", async () => {
    fixture(); let definition: any; const registerProvider = vi.fn();
    modelRoutePolicy({ registerProvider, registerVirtualModel: (value: unknown) => { definition = value; }, registerFlag: vi.fn(), on: vi.fn() } as never);
    expect(registerProvider).toHaveBeenCalledTimes(2); expect(definition.id).toBe("preferred-free");
    const ctx = { modelRegistry: registry() };
    for (const reason of ["user", "continuation", "retry", "direct"]) expect((await definition.route({ reason, failed: { message: { errorMessage: "429 503" } } }, ctx)).model.id).toBe(FREE_MODEL);
    vi.setSystemTime(Date.parse(config().expiresAt));
    for (const reason of ["continuation", "retry", "direct"]) await expect(definition.route({ reason }, ctx)).rejects.toThrow(RETURN_TO_NORMAL);
  });
  it("preserves built-in models/auth/transport and dynamic complete-provider metadata", () => {
    fixture(); const native = temporaryFreeStartupProvider(); expect(native.id).toBe("openrouter");
    expect(native.getModels().some(m => m.id === FREE_MODEL)).toBe(true); expect(native.getModels().some(m => m.id !== FREE_MODEL)).toBe(true);
    expect(native.auth).toBeDefined(); expect(withTemporaryFreeCatalog(native)).toBe(native);
    const auth = {}; const stream = () => undefined; const provider = { id: "openrouter", auth, stream, getModels: () => [sol] } as never;
    const augmented = withTemporaryFreeCatalog(provider); expect(augmented.auth).toBe(auth); expect(augmented.stream).toBe(stream); expect(augmented.getModels()[0]).toBe(sol);
  });
  it("proves second-model data hot-swap through native SDK with actual physical per-call receipts", async () => {
    const { path, home } = fixture(); vi.useRealTimers(); vi.stubEnv("OPENROUTER_API_KEY", "synthetic-non-secret");
    // Use a future-safe bounded synthetic permission relative to the real clock.
    const permission = { ...config(), startsAt: new Date(Date.now() - 60000).toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString() };
    writeFileSync(path, JSON.stringify(permission));
    const native = temporaryFreeStartupProvider();
    const transport = vi.fn((model: Model, _context: unknown, options: any) => {
      const output = nativeStream();
      void (async () => { try { await options.onPayload({ model: model.id }, model); const message = receipt(model); output.push({ type: "done", reason: "stop", message }); } catch (error) { output.push({ type: "error", reason: "error", error: { ...receipt(model), stopReason: "error", errorMessage: String(error) } }); } finally { output.end(); } })();
      return output;
    });
    const runtime = await ModelRuntime.create({ authPath: join(home, "auth.json"), modelsPath: null, modelsStorePath: join(home, "models-cache"), refreshOnCreate: false });
    runtime.registerNativeProvider({ ...native, stream: transport, streamSimple: transport } as never);
    guardModelRuntime(runtime); await runtime.setRuntimeApiKey("openrouter", "synthetic-non-secret");
    expect(await runtime.checkAuth("openrouter")).toBeDefined();
    await runtime.getAvailable();
    expect(runtime.hasConfiguredAuth("openrouter")).toBe(true);
    expect(runtime.getModel("openrouter", FREE_MODEL)?.id).toBe(FREE_MODEL);
    const guardedNative = runtime.getRegisteredNativeProvider("openrouter");
    for (let turn = 0; turn < 3; turn++) { guardModelRuntime(runtime); expect(runtime.getRegisteredNativeProvider("openrouter")).toBe(guardedNative); }
    const virtual = runtime.getModel("steak-pi", "preferred-free")!;
    const answer = async (reason: "user" | "continuation" | "retry" | "direct") => {
      const routed = await runtime.resolveModel(virtual, [], { reason, thinkingLevel: "high" });
      const message = await runtime.completeSimple(routed.model, { messages: [] });
      expect(message.provider).toBe("openrouter"); expect(message.model).toBe(routed.model.id); return message.model;
    };
    expect(await answer("user")).toBe(FREE_MODEL);
    const second = "example/second-native-worker:free"; vi.stubGlobal("fetch", officialFetch(second));
    writeFileSync(path, JSON.stringify({ ...permission, model: second }));
    for (const reason of ["continuation", "retry", "direct"] as const) expect(await answer(reason)).toBe(second);
    expect(runtime.getModel("openrouter", second)?.id).toBe(second);
    expect(transport).toHaveBeenCalledTimes(4);
    rmSync(path); await expect(runtime.resolveModel(virtual, [], { reason: "continuation", thinkingLevel: "high" })).rejects.toThrow(RETURN_TO_NORMAL);
    expect(transport).toHaveBeenCalledTimes(4); // Never dispatched Sol under the virtual worker's unleased namespace.
  }, 30_000); // Loads the real model runtime: over the default 5 s on a busy machine.
  it("direct free dispatch lazily verifies metadata and refuses revocation before transport", async () => {
    const { path } = fixture(); const id = "example/direct-worker:free";
    writeFileSync(path, JSON.stringify({ ...config(), model: id })); vi.stubGlobal("fetch", officialFetch(id));
    const physical = { ...free, id }; const stream = vi.fn((m: Model) => { const s = nativeStream(); s.push({ type: "done", reason: "stop", message: receipt(m) }); s.end(); return s; });
    const provider = { id: "openrouter", getModels: () => [physical], stream, streamSimple: stream, auth: {} } as never;
    const guarded = guardProvider(provider, () => false, async () => { throw new Error("must not read Go credentials"); });
    const result = await guarded.streamSimple(physical, { messages: [] } as never).result(); expect(result.model).toBe(id); expect(stream).toHaveBeenCalledTimes(1);
    rmSync(path); expect(() => guarded.streamSimple(physical, { messages: [] } as never)).toThrow(TemporaryFreeRouteUnavailableError); expect(stream).toHaveBeenCalledTimes(1);
  });
});
