// A free route is launchable without a paid-route approval: the operator listed it in `freeRoutes`, its registry price
// is explicitly zero and its raw models.json row types every price as 0. A metered route without that proof is still
// refused exactly as before. Every name here is synthetic.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardProvider, NoChainRouteError, selectChainedWorkerModel } from "../src/model-route-policy.ts";
import { setRoutingConfigOverride } from "../src/routing-config.ts";
import { clearRawModels, writeRawModels, ZERO_COST } from "./helpers/raw-models.ts";

const model = { provider: "prov-free", id: "m1", name: "Free", api: "openai-completions", baseUrl: "https://free.example/v1", input: ["text"], cost: { ...ZERO_COST } } as never;
const registryOf = (m: unknown) => ({
  find: (provider: string, id: string) => (m as { provider: string; id: string }).provider === provider && (m as { id: string }).id === id ? m : undefined,
  getAll: () => [m], getAvailable: () => [m],
  getProvider: () => ({ streamSimple() {} }), hasConfiguredAuth: () => true, isUsingOAuth: () => false,
}) as never;
const registry = registryOf(model);
const listed = { freeRoutes: [{ route: "prov-free/m1", source: "price page", evidence: "checked" }] };
const dirs: string[] = [];
const saved = { paid: process.env.STEAK_PI_PAID_ROUTES };
afterEach(() => {
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  clearRawModels();
  setRoutingConfigOverride(undefined);
  vi.unstubAllEnvs();
  if (saved.paid === undefined) delete process.env.STEAK_PI_PAID_ROUTES; else process.env.STEAK_PI_PAID_ROUTES = saved.paid;
});
/** An empty operator paid-route file, so the test never reads this machine's real one. */
function emptyPaidRoutes(): void {
  const dir = mkdtempSync(join(tmpdir(), "free-admission-")); dirs.push(dir);
  const path = join(dir, "paid-routes.json");
  writeFileSync(path, JSON.stringify({ version: 2, reviewed: [], allow: [] }));
  process.env.STEAK_PI_PAID_ROUTES = path;
}

describe("a free chain route needs no paid-route approval", () => {
  it("launches a listed zero-price route with an empty paid-route table", () => {
    emptyPaidRoutes();
    setRoutingConfigOverride(listed);
    writeRawModels([{ provider: "prov-free", id: "m1", cost: ZERO_COST }]);
    expect(selectChainedWorkerModel(registry, [{ provider: "prov-free", id: "m1" }])).toBe(model);
  });
  it("still refuses an unlisted route without a paid approval", () => {
    emptyPaidRoutes();
    writeRawModels([{ provider: "prov-free", id: "m1", cost: ZERO_COST }]);
    expect(() => selectChainedWorkerModel(registry, [{ provider: "prov-free", id: "m1" }])).toThrow(NoChainRouteError);
  });
  it("accepts a listed free route whose raw entry names the same endpoint", () => {
    emptyPaidRoutes();
    setRoutingConfigOverride(listed);
    writeRawModels([{ provider: "prov-free", id: "m1", cost: ZERO_COST, baseUrl: "https://free.example/v1" }]);
    expect(selectChainedWorkerModel(registry, [{ provider: "prov-free", id: "m1" }])).toBe(model);
  });
  it("refuses a listed free route pointed at another endpoint, at the model or provider level", () => {
    emptyPaidRoutes();
    setRoutingConfigOverride(listed);
    writeRawModels([{ provider: "prov-free", id: "m1", cost: ZERO_COST, baseUrl: "https://other.example/v1" }]);
    expect(() => selectChainedWorkerModel(registry, [{ provider: "prov-free", id: "m1" }])).toThrow(NoChainRouteError);
    writeRawModels([{ provider: "prov-free", id: "m1", cost: ZERO_COST, providerBaseUrl: "https://other.example/v1" }]);
    expect(() => selectChainedWorkerModel(registry, [{ provider: "prov-free", id: "m1" }])).toThrow(NoChainRouteError);
  });
  it("still refuses a listed route whose raw models.json entry has no cost row", () => {
    emptyPaidRoutes();
    setRoutingConfigOverride(listed);
    writeRawModels([{ provider: "prov-free", id: "m1" }]);
    expect(() => selectChainedWorkerModel(registry, [{ provider: "prov-free", id: "m1" }])).toThrow(NoChainRouteError);
  });

  it("serves a proven free route at the request gate even with subscription-first configured", async () => {
    emptyPaidRoutes();
    setRoutingConfigOverride({ ...listed, subscriptionFirstProvider: "prov-free" });
    writeRawModels([{ provider: "prov-free", id: "m1", cost: ZERO_COST }]);
    const provider = {
      id: "prov-free", getModels: () => [model],
      streamSimple: () => (async function* () { yield { type: "done" as const }; })(),
    };
    // No paid approval at all: the zero-price proof alone must open both the chain and the request gate.
    const guarded = guardProvider(provider as never, () => false, async () => "synthetic-go-key");
    const events: unknown[] = [];
    for await (const event of guarded.streamSimple(model, { messages: [] } as never, undefined)) events.push(event);
    expect(events[0]).toMatchObject({ type: "done" });
  });
  it("skips an OpenRouter :free chain step when no temporary free route is active", () => {
    emptyPaidRoutes();
    const emptyHome = mkdtempSync(join(realpathSync(tmpdir()), "free-home-")); dirs.push(emptyHome);
    vi.stubEnv("HOME", emptyHome);
    setRoutingConfigOverride({ freeRoutes: [{ route: "openrouter/free/model:free", source: "test fixture", evidence: "synthetic zero price" }] });
    writeRawModels([{ provider: "openrouter", id: "free/model:free", cost: ZERO_COST }]);
    const orModel = { ...(model as unknown as Record<string, unknown>), provider: "openrouter", id: "free/model:free", baseUrl: "https://openrouter.ai/api/v1" };
    // Skipped like any unlaunchable step (the zero-price wire guard has no lease), never a dispatch failure.
    expect(() => selectChainedWorkerModel(registryOf(orModel), [{ provider: "openrouter", id: "free/model:free" }])).toThrow(NoChainRouteError);
  });

  const FREE_MODEL_ID = "free/model:free";
  const freeUrl = "https://openrouter.ai/api/v1";
  const orModel = { ...(model as unknown as Record<string, unknown>), provider: "openrouter", id: FREE_MODEL_ID, baseUrl: freeUrl, cost: { ...ZERO_COST }, contextWindow: 128_000, maxTokens: 8_000 };
  const temporaryConfig = { temporaryFreeExclusions: [], workerProfiles: [{ id: "steak-pi/preferred-free", model: `openrouter/${FREE_MODEL_ID}` }] };
  const lease = () => ({
    schemaVersion: 1, provider: "openrouter", model: FREE_MODEL_ID, harness: "steak-pi", profile: "preferred-free",
    startsAt: new Date(Date.now() - 3_600_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    fallbackHarness: "steak-pi", fallbackProfile: "preferred-free", zeroPriceOnly: true,
    source: "synthetic test", evidence: "synthetic test",
  });
  /** A private HOME whose temporary-worker-route.json holds this text (a lease, or a malformed file). */
  function leaseHome(text: string): void {
    const home = mkdtempSync(join(realpathSync(tmpdir()), "free-lease-")); dirs.push(home);
    const directory = join(home, ".config", "ultraterm"); mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, "temporary-worker-route.json"), text, { mode: 0o600 });
    vi.stubEnv("HOME", home);
  }
  it("admits a temporary free step on the Pi harness but not on steak-dsh", () => {
    emptyPaidRoutes();
    leaseHome(JSON.stringify(lease()));
    vi.stubEnv("STEAK_DSH_BIN", process.execPath);
    setRoutingConfigOverride(temporaryConfig);
    const reg = registryOf(orModel);
    expect(selectChainedWorkerModel(reg, [{ provider: "openrouter", id: FREE_MODEL_ID }])).toBe(orModel);
    // The separate CLI harness has no zero-price wire guard, so only a proven free route is exempt there.
    expect(() => selectChainedWorkerModel(reg, [{ provider: "openrouter", id: FREE_MODEL_ID, harness: "steak-dsh" }])).toThrow(NoChainRouteError);
    setRoutingConfigOverride({ ...temporaryConfig, freeRoutes: [{ route: `openrouter/${FREE_MODEL_ID}`, source: "synthetic", evidence: "synthetic" }] });
    writeRawModels([{ provider: "openrouter", id: FREE_MODEL_ID, cost: ZERO_COST }]);
    expect(selectChainedWorkerModel(reg, [{ provider: "openrouter", id: FREE_MODEL_ID, harness: "steak-dsh" }])).toBe(orModel);
  });
  it("skips a chain step when the temporary lease file is malformed", () => {
    emptyPaidRoutes();
    leaseHome("{ not json");
    setRoutingConfigOverride(temporaryConfig);
    expect(() => selectChainedWorkerModel(registryOf(orModel), [{ provider: "openrouter", id: FREE_MODEL_ID }])).toThrow(NoChainRouteError);
  });
});
