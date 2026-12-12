import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sdkPiAiUrl } from "./helpers/pi-sdk-dependencies.ts";
import { catalogModels, configRevision } from "../extensions/ultraterm-ui.ts";
import { httpStatusOf, recordProviderError, reconcileProviderCatalog, removalCause, retiredRoutes, retirementStatePath } from "../src/model-retirement.ts";
import { checkPublicListings, observeCatalog, observePublicListing } from "../src/model-retirement-catalog.ts";
import { guardProvider, nextChainRoute, selectChainedWorkerModel, type ChainRegistry } from "../src/model-route-policy.ts";
import { createInteractiveChainRoute } from "../src/interactive-chain-model.ts";
import { resolveWorkerSelection } from "../src/subagents/model-selection.ts";
import { resolveTaskClassWalk } from "../src/subagents/task-class.ts";
import { routingConfig } from "../src/routing-config.ts";

const { createAssistantMessageEventStream } = await import(/* @vite-ignore */ sdkPiAiUrl);
type Provider = Parameters<typeof guardProvider>[0];
type Model = Parameters<Provider["streamSimple"]>[0];
const deprecated = '410: {"type":"ModelDeprecated","message":"Model beam-free has been deprecated. Use beam-contributor instead."}';
const missing = '404: {"error":{"message":"model not found","type":"invalid_request_error","code":"model_not_found"}}';
const quota = '429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly, resets in 16d 17h)."}';
const route = "alpha/beam-free";
let dir: string;
let config: string;
const models = ["beam-free", "beam", "other"].map(id => ({ provider: "alpha", id, name: id,
  baseUrl: "http://localhost:1234", api: "openai-completions", input: ["text", "image"] } as Model));
const [beam, paid, other] = models;
const registry = {
  find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
  getAvailable: () => models, getAll: () => models, hasConfiguredAuth: () => true, isUsingOAuth: () => false,
  getProvider: () => ({ streamSimple() {} }),
} as unknown as ChainRegistry;
const read = () => JSON.parse(readFileSync(retirementStatePath(), "utf8")).routes;
const entries = [route, "alpha/beam", "alpha/other"];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-retirement-"));
  config = join(dir, "routing.json");
  vi.stubEnv("STEAK_PI_MODEL_RETIREMENT", join(dir, "state.json"));
  vi.stubEnv("STEAK_PI_ROUTING_CONFIG", config);
  vi.stubEnv("ULTRATERM_HARNESS_DIR", dir);
  vi.stubEnv("ULTRATERM_HARNESS_RESOURCES", dir);
  vi.stubEnv("ULTRATERM_HARNESS_ID", "steak-pi");
  writeFileSync(config, JSON.stringify({
    hiddenProfiles: ["steak-pi/other"], textWorkerChain: entries, multimodalWorkerChain: entries,
    workerProfiles: [{ id: "steak-pi/promo", model: route }],
    freeRoutes: [{ route, source: "public", evidence: "catalog" }],
    taskClasses: { build: { chain: ["steak-pi/promo", "alpha/beam"] } },
    interactiveChainModel: { provider: "virtual", id: "auto", name: "Auto" },
  }));
  writeFileSync(join(dir, "steak-pi.json"), JSON.stringify({ schemaVersion: 1, id: "steak-pi", name: "Steak Pi",
    description: "test", executable: "steak-pi", launcher: "generic", profileSource: "static",
    profiles: models.map(model => ({ id: model.id, name: model.name, description: "choice",
      args: ["--model", "alpha/" + model.id, "--thinking", "high"] })) }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

describe("confirmed provider diagnostics", () => {
  it.each([
    [deprecated, "model-deprecated"], [missing, "model-not-found"], ["HTTP 410: Model alpha/one.v1 does not exist", "model-not-found"],
    ["Model foo-bar has been deprecated. Use foo-baz instead.", "model-deprecated"],
    ["This model is no longer available.", "model-removed"], ["The free period for this model has ended.", "free-tier-ended"],
    ['429: {"error":"the free tier for this model has ended"}', "free-tier-ended"],
    ["404 No endpoints found for deepseek/deepseek-v4.1-flash-1017:exacto", "no-endpoints"], ["No endpoints found", "no-endpoints"],
  ])("accepts %s", (message, cause) => expect(removalCause("alpha", message)).toBe(cause));
  it.each([
    quota, "429 Too Many Requests", "429 model no longer available", "HTTP 429: Every configured shared Claude account is limited or signed out",
    "429: Model has been retired, quota exceeded", "429: the free tier for this model has ended, retry after 30s",
    "429 free period ended, usage cap exceeded", "429 your free trial has ended",
    "429 Model temporarily no longer available", "429 quota exceeded, model no longer available until tomorrow",
    "503 Model has been retired", "503 Service unavailable", "The model is temporarily unavailable. Please try again later.",
    "404 No endpoints found matching your tool use", "404 No endpoints found matching your data policy",
    "404 No endpoints found for your privacy settings", "404 model not found or you do not have access to it",
    "404 model metadata not found", "404 resource not found", "410 Gone", "400 invalid model parameter",
    "Your discount is no longer available", "The API version is no longer supported", "Model name was removed from the request",
    "400: Model beam-free isn't included in OpenCode Go.", "403 Model deprecated", "401 Model not found",
    "Model will be deprecated next month", "The model is no longer available in your region", "Model is no longer available on your plan",
  ])("ignores %s", message => expect(removalCause("alpha", message)).toBeUndefined());
  it("checks named subjects against the failing id and allows an unnamed model", () => {
    expect(removalCause("alpha", "This model is no longer available.", "beam")).toBe("model-removed");
    expect(removalCause("alpha", "HTTP 404: The model was not found.", "beam")).toBe("model-not-found");
    expect(removalCause("alpha", "Model is deprecated", "beam")).toBe("model-deprecated");
    expect(removalCause("alpha", deprecated, "beam")).toBeUndefined();
    expect(removalCause("alpha", "429 free period for model beam-free has ended", "beam")).toBeUndefined();
    expect(removalCause("alpha", "429 free period for model beam-free has ended", "beam-free")).toBe("free-tier-ended");
    expect(removalCause("alpha", "404 No endpoints found for vendor/b", "vendor/a")).toBeUndefined();
    expect(removalCause("alpha", "404 unknown model vendor/b", "vendor/a")).toBeUndefined();
    expect(removalCause("alpha", "404 unknown model vendor/b", "vendor/b")).toBe("model-not-found");
    expect(removalCause("alpha", "Model beam has been removed from your request", "beam")).toBeUndefined();
  });
  it("never converts subscription 429s to retirement or reads a status from a request id", () => {
    for (const provider of ["openai-codex", "claude-code", "agy", "google-ai-ultra"]) {
      expect(removalCause(provider, "429 free tier has ended")).toBeUndefined();
    }
    expect(httpStatusOf("id=resp_410abc done")).toBeUndefined();
    expect(httpStatusOf("status code 404 from the provider")).toBe(404);
  });
});

function fakeProvider(error: string, reported = beam, aborted = false): Provider {
  const stream = () => {
    const result = createAssistantMessageEventStream();
    result.push({ type: "error", reason: "error", error: { role: "assistant", provider: reported.provider,
      model: reported.id, stopReason: aborted ? "aborted" : "error", errorMessage: error } });
    result.end();
    return result;
  };
  return { id: "alpha", getModels: () => models, stream, streamSimple: stream } as unknown as Provider;
}

describe("provider → routing → picker", () => {
  it("handles a standalone error without a hop, preserves the actual stream and restores the same chains", async () => {
    const original = readFileSync(config, "utf8");
    const { textWorkerChain: chain, multimodalWorkerChain: images, taskClasses, workerProfiles, interactiveChainModel } = routingConfig();
    const walk = resolveTaskClassWalk("build", taskClasses!.build, workerProfiles!);
    const pickClass = () => resolveWorkerSelection(other, "high", { tasks: [] }, registry as never, workerProfiles!, undefined, { taskClass: walk }, {}).model;
    const provider = guardProvider(fakeProvider(deprecated + " private-body-marker"), () => false);
    const choices = () => provider.filterModels!(models, undefined);
    const composer = () => catalogModels({ modelRegistry: { ...registry, getAvailable: choices }, scopedModels: [] } as never).map(m => m.id);
    expect(choices()).toEqual([beam, paid]);
    expect(pickClass()).toBe(beam);
    const before = configRevision(dir, []);
    const result = await provider.streamSimple(beam, {} as never).result();
    expect(result.errorMessage).toContain("private-body-marker");
    expect(read()[route]).toMatchObject({ status: "active", cause: "model-deprecated" });
    expect(readFileSync(retirementStatePath(), "utf8")).not.toContain("private-body-marker");
    expect(statSync(retirementStatePath()).mode & 0o777).toBe(0o600);
    expect(configRevision(dir, [])).not.toBe(before);
    expect(choices()).toEqual([paid]);
    expect(composer()).toEqual([paid.id]);
    expect(provider.getModels()).toEqual(models);
    expect(selectChainedWorkerModel(registry, chain!)).toBe(paid);
    expect(selectChainedWorkerModel(registry, images!, { requireImages: true })).toBe(paid);
    expect(pickClass()).toBe(paid);
    expect(nextChainRoute(registry, [other, beam, paid], other)).toBe(paid);
    expect(() => provider.streamSimple(beam, {} as never)).toThrow(/withdrew/);
    const interactive = createInteractiveChainRoute({ registry, config: interactiveChainModel });
    expect((await interactive({ reason: "retry", failed: { model: beam, message: { errorMessage: deprecated } } } as never)).model).toBe(paid);
    await reconcileProviderCatalog("alpha", ["beam"], [], Date.now());
    await reconcileProviderCatalog("alpha", models.map(m => m.id), [], Date.now());
    expect(read()[route].status).toBe("restored");
    expect(selectChainedWorkerModel(registry, chain!)).toBe(beam);
    expect(pickClass()).toBe(beam);
    expect(composer()).toEqual([beam.id, paid.id]);
    expect(readFileSync(config, "utf8")).toBe(original);
  });
  it("records the actual failed provider even when a pre-output hop succeeds", async () => {
    const onFallback = vi.fn();
    const success = { streamSimple(model: Model) {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message: { provider: model.provider, model: model.id, stopReason: "stop" } });
      stream.end();
      return stream;
    } } as unknown as Provider;
    const source = guardProvider(fakeProvider(deprecated), () => false, undefined, undefined, undefined, undefined, {
      registry: { ...registry, getProvider: () => success }, chain: [beam, paid], onFallback,
    });
    const result = await source.streamSimple(beam, {} as never).result();
    expect(result.model).toBe(paid.id);
    expect(onFallback).toHaveBeenCalledOnce();
    expect(retiredRoutes()).toEqual(new Set([route]));
  });
  it("ignores a mismatched response id, an aborted request and a quota response", async () => {
    for (const provider of [fakeProvider(missing, other), fakeProvider(missing, beam, true), fakeProvider(quota)]) {
      await guardProvider(provider, () => false).stream(beam, {} as never).result();
    }
    expect(retiredRoutes().size).toBe(0);
  });
  it("keeps exact variants, concurrent withdrawals, manual hides applied during retirement and stable cause", async () => {
    await Promise.all(["vendor/one:free", "other"].map(id => recordProviderError("alpha", id, missing)));
    await recordProviderError("alpha", "other", deprecated);
    expect(read()["alpha/other"].cause).toBe("model-not-found");
    expect(retiredRoutes()).toEqual(new Set(["alpha/vendor/one:free", "alpha/other"]));
    const manual = JSON.stringify({ hiddenProfiles: ["steak-pi/other", "steak-pi/beam"] });
    writeFileSync(config, manual);
    await reconcileProviderCatalog("alpha", ["vendor/one"], [], Date.now());
    await reconcileProviderCatalog("alpha", ["vendor/one", "other"], [], Date.now());
    expect(retiredRoutes()).toEqual(new Set(["alpha/vendor/one:free"]));
    expect(guardProvider(fakeProvider(""), () => false).filterModels!(models, undefined)).toEqual([beam]);
    expect(readFileSync(config, "utf8")).toBe(manual);
  });
  it("does not overwrite corrupt state or edit an alternate user's routing", async () => {
    writeFileSync(retirementStatePath(), "broken");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await recordProviderError("alpha", beam.id, missing);
    expect(retiredRoutes().size).toBe(0);
    expect(readFileSync(retirementStatePath(), "utf8")).toBe("broken");
    vi.stubEnv("STEAK_PI_MODEL_RETIREMENT", undefined);
    expect(await recordProviderError("alpha", beam.id, missing)).toBeUndefined();
    expect(retiredRoutes().size).toBe(0);
  });
});

describe("live catalogs", () => {
  it("ignores stale, empty, malformed, partial, duplicate and foreign listings and protects account-scoped absences", async () => {
    const start = Date.now() - 100;
    await recordProviderError("alpha", beam.id, missing);
    await reconcileProviderCatalog("alpha", [beam.id], [], start);
    await reconcileProviderCatalog("beta", [beam.id], [], Date.now());
    for (const provider of ["claude-code", "openai-codex", "agy", "google-ai-ultra"]) await reconcileProviderCatalog(provider, ["x"], ["y"], Date.now());
    for (const body of [{}, { data: [] }, { data: [{ id: beam.id }, {}] }, { data: [{ id: beam.id }], has_more: true },
      { data: [{ id: beam.id }], next_page_token: "next" }, { data: [{ id: beam.id }], links: { next: "url" } },
      { data: [{ id: beam.id }], meta: { has_more: true } }, { data: [{ id: beam.id }], success: false },
      { data: [{ id: beam.id }], total: 2 }, { data: [{ id: beam.id }], next: "p2" }, { data: [{ id: beam.id }, { id: beam.id }] }]) {
      await observePublicListing("alpha", body, ["other"], Date.now());
    }
    expect(retiredRoutes()).toEqual(new Set([route]));
  });
  it("keeps an ended promotion out while its paid id remains listed, then recovers after a real return", async () => {
    await recordProviderError("alpha", beam.id, "429 free period for this model has ended");
    const listed = [beam.id, paid.id];
    await reconcileProviderCatalog("alpha", listed, [], Date.now());
    expect(retiredRoutes()).toEqual(new Set([route]));
    await reconcileProviderCatalog("alpha", [paid.id], [], Date.now());
    await reconcileProviderCatalog("alpha", listed, [], Date.now());
    expect(retiredRoutes().size).toBe(0);
  });
  it("accepts only a fresh successful generation for a dynamic provider", async () => {
    let accepted = false, remote = false, failed = false;
    let listing = [paid];
    const refresh = observeCatalog({ id: "alpha", refreshModels: async context => {
      await context.publish({ persist: { checkedAt: Date.now(), models: listing } });
      if (failed) throw new Error("partial");
    } } as Provider);
    const run = () => refresh({ allowNetwork: remote, signal: new AbortController().signal, stored: { models },
      publish: async () => accepted });
    await run();
    accepted = true;
    await run();
    remote = true; failed = true;
    await expect(run()).rejects.toThrow("partial");
    expect(retiredRoutes().size).toBe(0);
    failed = false;
    await run();
    expect(read()[route].cause).toBe("missing-from-catalog");
    listing = models;
    await run();
    expect(retiredRoutes().size).toBe(0);
  });
  it("checks a configured public listing without credentials, ignores failed responses and restores a missing id", async () => {
    vi.stubEnv("PI_OFFLINE", undefined);
    const id = "vendor/one:free";
    writeFileSync(config, JSON.stringify({ freeRoutes: [{ route: "openrouter/" + id, source: "public", evidence: "catalog" }] }));
    let status = 429, listed = false;
    const fetcher = vi.fn(async (_url: unknown, _options: RequestInit | undefined) =>
      Response.json({ data: [{ id: "vendor/one" }, ...(listed ? [{ id }] : [])] }, { status }));
    await checkPublicListings(fetcher);
    expect(retiredRoutes().size).toBe(0);
    status = 206;
    await checkPublicListings(fetcher);
    expect(retiredRoutes().size).toBe(0);
    status = 200;
    await checkPublicListings(async () => Response.json({ data: [{ id: "other" }] },
      { headers: { link: '<https://example.org/more>; rel="next"' } }));
    expect(retiredRoutes().size).toBe(0);
    await checkPublicListings(fetcher);
    expect(retiredRoutes()).toEqual(new Set(["openrouter/" + id]));
    expect(fetcher.mock.calls[0]).toEqual(["https://openrouter.ai/api/v1/models",
      { redirect: "error", credentials: "omit", headers: { Accept: "application/json" }, signal: expect.anything() }]);
    listed = true;
    await checkPublicListings(fetcher);
    expect(retiredRoutes().size).toBe(0);
    vi.stubEnv("PI_OFFLINE", "1");
    await checkPublicListings(fetcher);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
});

describe("withdrawal recovery regressions", () => {
  it("F1 retries an unlisted provider on expiry, invalidates the picker and can withdraw again", async () => {
    const start = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await recordProviderError("alpha", beam.id, missing);
    const revision = configRevision(dir, []);
    clock.mockReturnValue(start + 86_400_000 - 1);
    expect(retiredRoutes().has(route)).toBe(true);
    clock.mockReturnValue(start + 86_400_000);
    expect(retiredRoutes().has(route)).toBe(false);
    expect(configRevision(dir, [])).not.toBe(revision);
    expect(selectChainedWorkerModel(registry, [beam, paid])).toBe(beam);
    await recordProviderError("alpha", beam.id, missing);
    expect(read()[route].at).toBe(Date.now());
    expect(retiredRoutes().has(route)).toBe(true);
  });

  it("F1 renews the timeout on fresh absence but never on an older observation", async () => {
    const start = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await reconcileProviderCatalog("alpha", [paid.id], [beam.id], start);
    clock.mockReturnValue(start + 80_000_000);
    await reconcileProviderCatalog("alpha", [paid.id], [beam.id], Date.now());
    await reconcileProviderCatalog("alpha", [beam.id], [], start + 100);
    clock.mockReturnValue(start + 86_400_000);
    expect(retiredRoutes().has(route)).toBe(true);
    clock.mockReturnValue(start + 166_400_000);
    expect(retiredRoutes().has(route)).toBe(false);
    await reconcileProviderCatalog("alpha", [paid.id], [beam.id], Date.now());
    expect(retiredRoutes().has(route)).toBe(true);
  });

  it.each([missing, deprecated, "This model was removed", "404 No endpoints found", "Free period ended"])(
    "F2 requires absence then return for %s", async message => {
      await recordProviderError("alpha", beam.id, message);
      const start = read()[route].at;
      await reconcileProviderCatalog("alpha", [beam.id], [], start + 1);
      expect(retiredRoutes().has(route)).toBe(true);
      await reconcileProviderCatalog("alpha", [paid.id], [], start + 3);
      await reconcileProviderCatalog("alpha", [beam.id], [], start + 2);
      expect(retiredRoutes().has(route)).toBe(true);
      await reconcileProviderCatalog("alpha", [beam.id], [], start + 4);
      expect(retiredRoutes().has(route)).toBe(false);
    });

  it("F4 takes an exact pre-output hop despite a failed write and rejects unrelated evidence", async () => {
    writeFileSync(retirementStatePath(), "broken");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onFallback = vi.fn();
    const chain = { registry: { ...registry, getProvider: () => fakeProvider("terminal", paid) }, chain: [beam, paid], onFallback };
    for (const source of [fakeProvider(missing, other), fakeProvider(missing, { ...beam, provider: "beta" }),
      fakeProvider(deprecated, beam, true), fakeProvider("404 model vendor/other not found")]) {
      await guardProvider(source, () => false, undefined, undefined, undefined, undefined, chain).streamSimple(beam, {} as never).result();
    }
    expect(onFallback).not.toHaveBeenCalled();
    const source = guardProvider(fakeProvider(deprecated), () => false, undefined, undefined, undefined, undefined, chain);
    expect((await source.streamSimple(beam, {} as never).result()).model).toBe(paid.id);
    expect(onFallback).toHaveBeenCalledOnce();
    expect(readFileSync(retirementStatePath(), "utf8")).toBe("broken");
  });

  it("F4 retries an exact interactive error without a persisted record", async () => {
    const interactive = createInteractiveChainRoute({ registry, config: routingConfig().interactiveChainModel });
    const retry = (model: Model) => interactive({ reason: "retry", failed: { model: beam, message: {
      provider: model.provider, model: model.id, stopReason: "error", errorMessage: deprecated } } } as never);
    expect((await retry(other)).model).toBe(beam);
    expect((await retry(beam)).model).toBe(paid);
  });

  it("F6 rejects the whole mixed file and preserves its bytes on a write", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const active = { cause: "model-not-found", status: "active", at: Date.now() };
    for (const [key, row] of [["bad", active], ["a/b", { ...active, at: -1 }], ["a/b", { ...active, at: true }],
      ["a/b", { ...active, absentAt: "bad" }], ["a/b", { ...active, status: "restored", restoredAt: -1 }],
      ["a/b", { ...active, cause: "other" }], ["a/b", { ...active, at: 2 ** 53 }]] as const) {
      const body = JSON.stringify({ v: 1, routes: { [route]: active, [key]: row } });
      writeFileSync(retirementStatePath(), body);
      expect(retiredRoutes(), body).toEqual(new Set());
      await recordProviderError("beta", "other", missing);
      expect(readFileSync(retirementStatePath(), "utf8")).toBe(body);
    }
  });
});
