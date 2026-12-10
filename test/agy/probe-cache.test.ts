// The `agy models` probe storm regression: one probe per binary no matter how many callers or Pi processes ask.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearModelCache, listAgyModels, probeAgyModels } from "../../extensions/agy/models.ts";
import {
  claimPath, CLAIM_STALE_MS, decide, FAILURE_BACKOFF_CAP_MS, FAILURE_BACKOFF_START_MS, forgetInProcessProbes, MODELS_CACHE_ENV,
  modelsCachePath, nextEntry, PROBE_FLOOR_MS, resolveAgyBinary, SUCCESS_TTL_MS, THROTTLE_FLOOR_MS,
} from "../../extensions/agy/probe-cache.ts";
import { agyStatus, createAgyProvider } from "../../extensions/agy/provider.ts";
import { AgyError } from "../../extensions/agy/errors.ts";
import agyExtension from "../../extensions/agy/index.ts";

const run = promisify(execFile);
const FAKE = new URL("./fake-agy.mjs", import.meta.url).pathname;
const CHILD = new URL("./probe-child.mjs", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "agy-probe-test-"));
let dir = "", log = "", cwdLog = "", cacheFile = "";
const saved = { ...process.env };
let clock = 0;
const spawns = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]).filter((a) => a[0] === "models").length;
const check = () => (createAgyProvider() as any).auth.apiKey.check({ signal: new AbortController().signal });
const readCache = () => JSON.parse(readFileSync(cacheFile, "utf8")) as { entries: Record<string, any> };
const entry = () => readCache().entries[resolveAgyBinary(FAKE)];
/** Move this test's clock; every probe-cache decision reads Date.now(). */
const advance = (ms: number) => { clock += ms; };

beforeEach(() => {
  dir = mkdtempSync(join(root, "case-"));
  log = join(dir, "argv.log"); cwdLog = join(dir, "cwd.log"); cacheFile = join(dir, "state", "models-cache.json");
  writeFileSync(log, ""); writeFileSync(cwdLog, "");
  Object.assign(process.env, { STEAK_PI_AGY_BIN: FAKE, FAKE_AGY_LOG: log, FAKE_AGY_CWD: cwdLog, [MODELS_CACHE_ENV]: cacheFile });
  delete process.env.FAKE_AGY_SCENARIO; delete process.env.FAKE_AGY_MODELS_DELAY_MS;
  clearModelCache();
  clock = Date.UTC(2026, 10, 30, 12);
  vi.spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => {
  vi.restoreAllMocks();
  forgetInProcessProbes();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

describe("single flight", () => {
  it("N concurrent callers (check, fetchModels, listAgyModels) share exactly one `agy models` process", async () => {
    process.env.FAKE_AGY_MODELS_DELAY_MS = "300";
    const provider = createAgyProvider() as any;
    const refresh = () => provider.refreshModels({ credential: undefined, allowNetwork: true, signal: new AbortController().signal, publish: async () => true });
    const calls = [
      ...Array.from({ length: 20 }, () => listAgyModels()),
      ...Array.from({ length: 10 }, () => check()),
      ...Array.from({ length: 5 }, () => refresh()),
    ];
    const results = await Promise.all(calls);
    expect(spawns()).toBe(1);
    expect(results.slice(0, 20).every((r: any) => r.length === 3)).toBe(true);
    expect(results.slice(20, 30).every((r: any) => r?.type === "api_key")).toBe(true);
  });

  it("a caller's abort ends only its own wait; the shared probe still answers the others", async () => {
    process.env.FAKE_AGY_MODELS_DELAY_MS = "300";
    const controller = new AbortController();
    const aborted = listAgyModels(process.env, controller.signal);
    const other = listAgyModels();
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ kind: "cancelled" });
    expect((await other).length).toBe(3);
    expect(spawns()).toBe(1);
  });

  it("regression: 1,000 sequential check() calls within the TTL spawn at most one process", async () => {
    for (let i = 0; i < 1000; i++) {
      expect(await check()).toMatchObject({ type: "api_key" });
      advance(500); // 1,000 calls over 500 s: well inside the 10-minute TTL
    }
    expect(spawns()).toBeLessThanOrEqual(1);
  });

  it("probes from the home directory, never the session's cwd", async () => {
    await listAgyModels();
    const cwds = readFileSync(cwdLog, "utf8").split("\n").filter(Boolean);
    expect(cwds).toEqual([realpathSync(homedir())]);
  });
});

describe("negative caching and backoff", () => {
  it("a failure is cached and not re-probed inside its backoff, which doubles on the next failure", async () => {
    process.env.FAKE_AGY_SCENARIO = "models-crash";
    const first = await agyStatus();
    expect(!first.ok && first.error.kind).toBe("failed");
    expect(!first.ok && first.error.message).toContain("`agy models` failed (exit 2)");
    for (let i = 0; i < 50; i++) expect(await check()).toMatchObject({ type: "api_key" });
    expect(spawns()).toBe(1);
    const cached = await agyStatus();
    expect(!cached.ok && cached.error.message).toMatch(/cached from a failed `agy models` \d+ s ago \(1 in a row\); next probe in \d+ s/);
    expect(entry()).toMatchObject({ ok: false, failures: 1, error: { kind: "failed" } });
    expect(entry().nextProbeAt - entry().at).toBe(FAILURE_BACKOFF_START_MS);
    advance(FAILURE_BACKOFF_START_MS + 1);
    expect(await check()).toMatchObject({ type: "api_key" });
    expect(spawns()).toBe(2);
    expect(entry().failures).toBe(2);
    expect(entry().nextProbeAt - entry().at).toBe(2 * FAILURE_BACKOFF_START_MS);
    advance(FAILURE_BACKOFF_START_MS + 1); // inside the doubled backoff
    expect(await check()).toMatchObject({ type: "api_key" });
    expect(spawns()).toBe(2);
    advance(FAILURE_BACKOFF_START_MS); // past it
    process.env.FAKE_AGY_SCENARIO = "success";
    expect(await check()).toMatchObject({ type: "api_key" });
    expect(spawns()).toBe(3);
    expect(entry()).toMatchObject({ ok: true, failures: 0 });
  });

  it("backoff grows from about a minute to a 30-minute cap", () => {
    const fail = { ok: false as const, error: new AgyError("failed", "x"), throttled: false };
    let e = nextEntry(undefined, fail, 0);
    const waits = [e.nextProbeAt - e.at];
    for (let i = 0; i < 10; i++) { e = nextEntry(e, fail, e.at + 1); waits.push(e.nextProbeAt - e.at); }
    expect(waits[0]).toBe(60_000);
    expect(waits[1]).toBe(120_000);
    expect(Math.max(...waits)).toBe(FAILURE_BACKOFF_CAP_MS);
    expect(FAILURE_BACKOFF_CAP_MS).toBe(30 * 60_000);
  });

  it("a throttled failure gets the long floor, names its cause, and stores no URL; even /agy-status waits it out", async () => {
    process.env.FAKE_AGY_SCENARIO = "throttled";
    const first = await agyStatus(undefined, { force: true });
    expect(!first.ok && first.error.kind).toBe("throttled");
    expect(!first.ok && first.error.message).toContain("HARD_THROTTLE");
    expect(entry()).toMatchObject({ ok: false, throttled: true, error: { kind: "throttled" } });
    expect(entry().nextProbeAt - entry().at).toBeGreaterThanOrEqual(THROTTLE_FLOOR_MS);
    expect(readFileSync(cacheFile, "utf8")).not.toMatch(/https?:|token=/);
    process.env.FAKE_AGY_SCENARIO = "success";
    advance(THROTTLE_FLOOR_MS - 60_000);
    const forced = await agyStatus(undefined, { force: true });
    expect(!forced.ok && forced.error.message).toMatch(/agy reported throttling \d+ s ago; Steak Pi will not run `agy models` again for \d+ s, not even for \/agy-status/);
    expect(await check()).toMatchObject({ type: "api_key" });
    expect(spawns()).toBe(1);
    advance(60_001);
    expect(await check()).toMatchObject({ type: "api_key" });
    expect(spawns()).toBe(2);
  });

  it("a missing binary is a cached, named failure too", async () => {
    process.env.STEAK_PI_AGY_BIN = join(dir, "no-agy-here");
    const status = await agyStatus();
    expect(!status.ok && status.error.kind).toBe("missing");
    const again = await agyStatus();
    expect(!again.ok && again.error.message).toContain("curl -fsSL https://antigravity.google/cli/install.sh | bash");
    expect(readFileSync(cacheFile, "utf8")).not.toContain("https://");
    expect(!again.ok && again.error.message).toContain("cached from a failed");
  });
});

describe("the 30 s hard floor and /agy-status", () => {
  it("/agy-status bypasses the success TTL only after the floor, and says when it used the cached answer", async () => {
    const notes: string[][] = [];
    const commands: Record<string, any> = {};
    agyExtension({ registerProvider: () => {}, registerCommand: (n: string, c: any) => { commands[n] = c; }, on: () => {} } as never);
    const ctx = { signal: undefined, ui: { notify: (m: string, l: string) => notes.push([m, l]) } };
    await commands["agy-status"].handler("", ctx);
    expect(spawns()).toBe(1);
    advance(5_000);
    await commands["agy-status"].handler("", ctx);
    expect(spawns()).toBe(1);
    expect(notes[1][0]).toMatch(/3 models on this plan; `agy models` ran 5 s ago; Steak Pi runs it at most once per 30 s per agy binary, so this is that answer \(next probe allowed in 25 s\)/);
    advance(PROBE_FLOOR_MS);
    await commands["agy-status"].handler("", ctx); // still inside the 10-minute TTL, but explicit
    expect(spawns()).toBe(2);
    expect(notes[2][0]).not.toContain("ran ");
    advance(1_000);
    expect(await check()).toMatchObject({ type: "api_key" });
    expect(spawns()).toBe(2);
  });

  it("the floor holds after a failure even for a forced check", async () => {
    process.env.FAKE_AGY_SCENARIO = "signed-out";
    await agyStatus(undefined, { force: true });
    process.env.FAKE_AGY_SCENARIO = "success";
    advance(PROBE_FLOOR_MS - 1);
    const held = await agyStatus(undefined, { force: true });
    expect(!held.ok && held.error.kind).toBe("signed-out");
    expect(!held.ok && held.error.message).toContain("at most once per 30 s");
    expect(spawns()).toBe(1);
    advance(2); // the ordinary backoff is 60 s, but an explicit check may retry after the floor (the user just signed in)
    expect((await agyStatus(undefined, { force: true })).ok).toBe(true);
    expect(spawns()).toBe(2);
  });

  it("decide(): the floor beats force, a fresh success is reused, a throttle beats force", () => {
    const ok = nextEntry(undefined, { ok: true, models: [{ id: "m", name: "M" }] }, 0);
    expect(decide(ok, PROBE_FLOOR_MS - 1, true)).toMatchObject({ reason: "floor" });
    expect(decide(ok, PROBE_FLOOR_MS, true)).toEqual({ probe: true });
    expect(decide(ok, SUCCESS_TTL_MS - 1)).toMatchObject({ reason: "fresh" });
    expect(decide(ok, SUCCESS_TTL_MS)).toEqual({ probe: true });
    const throttled = nextEntry(undefined, { ok: false, error: new AgyError("throttled", "t"), throttled: true }, 0);
    expect(decide(throttled, THROTTLE_FLOOR_MS - 1, true)).toMatchObject({ reason: "throttle" });
    expect(decide(throttled, THROTTLE_FLOOR_MS, true)).toEqual({ probe: true });
  });
});

describe("the shared file", () => {
  it("a second process reads the file and spawns nothing; the file is 0600 in a 0700 dir, keyed by the resolved binary", async () => {
    await listAgyModels();
    expect(spawns()).toBe(1);
    forgetInProcessProbes(); // a fresh Pi process: nothing in memory
    advance(SUCCESS_TTL_MS - 1_000);
    expect((await listAgyModels()).length).toBe(3);
    expect(spawns()).toBe(1);
    expect(statSync(cacheFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "state")).mode & 0o777).toBe(0o700);
    expect(Object.keys(readCache().entries)).toEqual([realpathSync(FAKE)]);
    expect(existsSync(claimPath(cacheFile))).toBe(false); // the claim is released
  });

  it("two real Pi processes asking at once spawn one `agy models`, and a third later spawns none", async () => {
    vi.restoreAllMocks(); // child processes use the real clock
    const env = { ...process.env, FAKE_AGY_MODELS_DELAY_MS: "400" };
    const outputs = await Promise.all([run(process.execPath, [CHILD], { env }), run(process.execPath, [CHILD], { env })]);
    const answers = outputs.map((o) => JSON.parse(o.stdout));
    expect(answers.every((a) => a.ok && a.models === 3)).toBe(true);
    expect(spawns()).toBe(1);
    const third = JSON.parse((await run(process.execPath, [CHILD, "--force"], { env })).stdout);
    expect(third).toMatchObject({ ok: true, models: 3, cached: true }); // forced, but inside the 30 s floor
    expect(spawns()).toBe(1);
  }, 20_000);

  it("a corrupt or foreign-shaped cache file is tolerated and replaced", async () => {
    mkdirSync(join(dir, "state"), { recursive: true, mode: 0o700 });
    for (const junk of ["{not json", "[]", JSON.stringify({ entries: { [realpathSync(FAKE)]: { at: "x", ok: true } } })]) {
      clearModelCache(); writeFileSync(cacheFile, junk, { mode: 0o600 });
      expect((await listAgyModels()).length).toBe(3);
      expect(entry()).toMatchObject({ ok: true, failures: 0 });
      advance(PROBE_FLOOR_MS + 1);
    }
    expect(spawns()).toBe(3);
  });

  it("a far-future nextProbeAt in a damaged file cannot block probing beyond the backoff cap", async () => {
    mkdirSync(join(dir, "state"), { recursive: true, mode: 0o700 });
    const at = clock - FAILURE_BACKOFF_CAP_MS - 1;
    writeFileSync(cacheFile, JSON.stringify({ version: 1, entries: { [realpathSync(FAKE)]: { at, ok: false, failures: 3, nextProbeAt: at + 1e12, error: { kind: "failed", message: "old" } } } }));
    expect((await listAgyModels()).length).toBe(3);
    expect(spawns()).toBe(1);
  });

  it("a probe that throws is recorded as a failure, so it is not retried inside the backoff", async () => {
    const { sharedModelsProbe } = await import("../../extensions/agy/probe-cache.ts");
    let runs = 0;
    const boom = async () => { runs += 1; throw new Error("spawn exploded"); };
    await expect(sharedModelsProbe("/synthetic/agy", boom)).rejects.toMatchObject({ kind: "failed", message: expect.stringContaining("could not be run: spawn exploded") });
    await expect(sharedModelsProbe("/synthetic/agy", boom)).rejects.toMatchObject({ message: expect.stringContaining("cached from a failed") });
    expect(runs).toBe(1);
    expect(readCache().entries["/synthetic/agy"]).toMatchObject({ ok: false, failures: 1 });
  });

  it("the cache path follows the env override, else the Pi agent dir", () => {
    expect(modelsCachePath({ [MODELS_CACHE_ENV]: "/x/y.json" })).toBe("/x/y.json");
    expect(modelsCachePath({ PI_CODING_AGENT_DIR: "/agent" })).toBe("/agent/agy/models-cache.json");
  });
});

describe("the cross-process claim", () => {
  const writeClaim = (pid: number, at: number) => {
    mkdirSync(join(dir, "state"), { recursive: true, mode: 0o700 });
    writeFileSync(claimPath(cacheFile), JSON.stringify({ pid, at, token: "someone-else" }), { mode: 0o600 });
  };
  const deadPid = async () => { const child = execFile(process.execPath, ["-e", ""]); await new Promise((r) => child.once("exit", r)); return child.pid!; };

  it("a stale claim from a dead process expires and is taken over", async () => {
    writeClaim(await deadPid(), clock - PROBE_FLOOR_MS - 1);
    expect((await listAgyModels()).length).toBe(3);
    expect(spawns()).toBe(1);
    expect(existsSync(claimPath(cacheFile))).toBe(false);
  });

  it("a live claim older than the expiry is taken over too", async () => {
    writeClaim(process.ppid, clock - CLAIM_STALE_MS - 1);
    expect((await listAgyModels()).length).toBe(3);
    expect(spawns()).toBe(1);
  });

  it("while another process holds a live claim, a stale cached answer is returned at once and nothing spawns", async () => {
    await listAgyModels();
    advance(SUCCESS_TTL_MS + 1);
    forgetInProcessProbes();
    writeClaim(process.ppid, clock - 1_000);
    const status = await agyStatus();
    expect(status).toMatchObject({ ok: true, cached: true });
    expect(status.ok && status.note).toContain("another Pi process is running `agy models` now");
    expect(spawns()).toBe(1);
  });

  it("a dead process's claim still counts toward the 30 s floor", async () => {
    await listAgyModels();
    advance(SUCCESS_TTL_MS + 1);
    forgetInProcessProbes();
    writeClaim(await deadPid(), clock - 5_000); // died 5 s into a probe
    expect((await agyStatus()).ok).toBe(true);
    expect(spawns()).toBe(1);
  });

  it("an unwritable cache directory is a named error and no probe runs", async () => {
    process.env[MODELS_CACHE_ENV] = join(FAKE, "cannot", "models-cache.json"); // under a file: mkdir fails
    const status = await agyStatus();
    expect(!status.ok && status.error.message).toMatch(/did not run `agy models`: it could not claim the shared probe lock .* \(ENOTDIR\)/);
    expect(!status.ok && status.error.message).toContain(MODELS_CACHE_ENV);
    expect(spawns()).toBe(0);
  });

  it("preserves lastModels across transient probe failures and reads them synchronously", async () => {
    const { readCachedModels, resolveAgyBinary } = await import("../../extensions/agy/probe-cache.ts");
    const key = resolveAgyBinary(FAKE, process.env);
    await listAgyModels();
    expect(readCachedModels(key, process.env).map((m) => m.id)).toEqual(["gemini-x-high", "gemini-x-low", "other-model"]);
    advance(SUCCESS_TTL_MS + 1);
    forgetInProcessProbes();
    process.env.FAKE_AGY_SCENARIO = "throttled";
    await expect(listAgyModels()).rejects.toThrow();
    forgetInProcessProbes();
    expect(readCachedModels(key, process.env).map((m) => m.id)).toEqual(["gemini-x-high", "gemini-x-low", "other-model"]);
  });
});
