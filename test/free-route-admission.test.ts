// A free route is launchable without a paid-route approval: the operator listed it in `freeRoutes`, its registry price
// is explicitly zero and its raw models.json row types every price as 0. A metered route without that proof is still
// refused exactly as before. Every name here is synthetic.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoChainRouteError, selectChainedWorkerModel } from "../src/model-route-policy.ts";
import { setRoutingConfigOverride } from "../src/routing-config.ts";
import { clearRawModels, writeRawModels, ZERO_COST } from "./helpers/raw-models.ts";

const model = { provider: "prov-free", id: "m1", name: "Free", api: "openai-completions", baseUrl: "https://free.example/v1", input: ["text"], cost: { ...ZERO_COST } } as never;
const registry = {
  find: () => model, getAll: () => [model], getAvailable: () => [model],
  getProvider: () => ({ streamSimple() {} }), hasConfiguredAuth: () => true, isUsingOAuth: () => false,
} as never;
const listed = { freeRoutes: [{ route: "prov-free/m1", source: "price page", evidence: "checked" }] };
const dirs: string[] = [];
const saved = { paid: process.env.STEAK_PI_PAID_ROUTES };
afterEach(() => {
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  clearRawModels();
  setRoutingConfigOverride(undefined);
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
  it("still refuses a listed route whose raw models.json entry has no cost row", () => {
    emptyPaidRoutes();
    setRoutingConfigOverride(listed);
    writeRawModels([{ provider: "prov-free", id: "m1" }]);
    expect(() => selectChainedWorkerModel(registry, [{ provider: "prov-free", id: "m1" }])).toThrow(NoChainRouteError);
  });
});
