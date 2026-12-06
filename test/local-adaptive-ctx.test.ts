// Adaptive context: a start whose profile context does not fit steps down by halves to a floor instead of refusing, and the
// context it chose is recorded, logged and shown. A server started small is never restarted under its users.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/local/cli.ts";
import { chooseContext, contextSteps, DEFAULT_MIN_CTX } from "../src/local/memory.ts";
import { ctxText, ensure, estimateStart, launchFromEnv, LAUNCH_ENV, manualHolder, pidHolder, Refused, release, type Launch, type ServerRecord } from "../src/local/runtime.ts";
import { readJson } from "../src/local/store.ts";
import { fakeMachine, GIB, seedProfile, tempDir, type Fake } from "./helpers/local-fixture.ts";
import type { LaunchProfile } from "../src/local/profile.ts";

const dirs: Array<{ cleanup(): void }> = [];
afterEach(() => { while (dirs.length) dirs.pop()?.cleanup(); });

/** A 262144-token profile on the fake machine; every supervisor spawn records the launch it was given. */
function setup(overrides: Partial<LaunchProfile> = {}): { dir: string; fake: Fake; profile: LaunchProfile; launches: Array<Launch | undefined> } {
  const dir = tempDir();
  dirs.push(dir);
  const profile = seedProfile(dir.path, { ctx: 262144, ...overrides });
  const launches: Array<Launch | undefined> = [];
  const fake = fakeMachine(dir.path);
  let nextPid = 6000;
  fake.deps.spawnSupervisor = (id, _adopt, launch) => { fake.calls.push(`supervisor:${id}`); launches.push(launch); const pid = nextPid++; fake.alive.add(pid); return pid; };
  fake.state.healthy = true;
  return { dir: dir.path, fake, profile, launches };
}
const need = (profile: LaunchProfile, ctx: number): number => estimateStart(profile, ctx).total;
const record = (dir: string) => readJson<ServerRecord>(join(dir, "server.json"));
/** Memory like a real machine's: `total` is free while nothing runs; a running server holds what it was started with. */
const machineMemory = (fake: Fake, dir: string, profile: LaunchProfile, total: () => number): void => {
  fake.deps.availableBytes = () => { const running = record(dir); return total() - (running ? estimateStart(profile, running.ctx).held : 0); };
};

describe("the context steps", () => {
  it("halves down to the floor, and adds the floor when halving steps over it", () => {
    expect(DEFAULT_MIN_CTX).toBe(32768);
    expect(contextSteps(262144, 32768)).toEqual([262144, 131072, 65536, 32768]);
    expect(contextSteps(100000, 32768)).toEqual([100000, 50000, 32768]);
    expect(contextSteps(32768, 32768)).toEqual([32768]);
    expect(contextSteps(16384, 16384)).toEqual([16384]);
  });

  it("chooses the largest step that fits with the same margin", () => {
    const needAt = (ctx: number) => ({ total: 10 * GIB + ctx * 32 * 1024 }) as never; // 8 GiB at 262144, 1 GiB per 32768
    expect(chooseContext(262144, 32768, 20 * GIB, needAt)).toMatchObject({ fits: true, ctx: 262144 });
    expect(chooseContext(262144, 32768, 16 * GIB, needAt)).toMatchObject({ fits: true, ctx: 131072 });
    expect(chooseContext(262144, 32768, 11 * GIB, needAt)).toMatchObject({ fits: true, ctx: 32768 });
    expect(chooseContext(262144, 32768, 10.5 * GIB, needAt)).toMatchObject({ fits: false, floor: 32768, asked: 262144 });
  });
});

describe("adaptive context at ensure", () => {
  it("starts at the full context when it fits", async () => {
    const { dir, fake, profile, launches } = setup();
    fake.state.available = need(profile, 262144) + 0.1 * GIB;
    const result = await ensure(fake.deps, "model-a", manualHolder());
    expect(result).toMatchObject({ started: true, ctx: 262144, askedCtx: 262144 });
    expect(launches[0]).toMatchObject({ ctx: 262144, askedCtx: 262144 });
    expect(record(dir)).toMatchObject({ ctx: 262144, askedCtx: 262144 });
    expect(ctxText(result)).toBe("ctx 262144");
  });

  it("steps down to 131072 when only that fits (about 19 GiB available on the lean big-moe profile, see local-memory)", async () => {
    const { dir, fake, profile, launches } = setup();
    fake.state.available = (need(profile, 131072) + need(profile, 262144)) / 2;
    const result = await ensure(fake.deps, "model-a", manualHolder());
    expect(result).toMatchObject({ started: true, ctx: 131072, askedCtx: 262144, availableBytes: fake.state.available });
    expect(launches[0]).toEqual({ ctx: 131072, askedCtx: 262144, availableBytes: fake.state.available });
    expect(record(dir)).toMatchObject({ ctx: 131072, askedCtx: 262144 });
    expect(ctxText(result)).toMatch(/^ctx 131072 \(asked 262144; memory: \d+\.\d GiB available\)$/);
  });

  it("respects the floor: the default 32768, or the profile's minCtx", async () => {
    const low = setup();
    low.fake.state.available = need(low.profile, 32768) + 0.01 * GIB;
    expect(await ensure(low.fake.deps, "model-a", manualHolder())).toMatchObject({ ctx: 32768, askedCtx: 262144 });

    const floored = setup({ minCtx: 65536 });
    floored.fake.state.available = need(floored.profile, 32768) + 0.01 * GIB; // fits at 32768, but that is below the floor
    const error = await ensure(floored.fake.deps, "model-a", manualHolder()).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Refused);
    expect(error).toMatchObject({ code: "insufficient-memory", message: expect.stringMatching(/at 65536 tokens \(its context floor; .* at the asked 262144\) \[weights .*KV .*margin .*\] but only/) });
    expect(floored.fake.calls).toEqual([]);
  });

  it("refuses below the floor with the per-component message, starting nothing", async () => {
    const { fake, profile } = setup();
    fake.state.available = need(profile, 32768) - 0.2 * GIB;
    await expect(ensure(fake.deps, "model-a", manualHolder())).rejects.toMatchObject({
      code: "insufficient-memory",
      message: expect.stringMatching(/needs about \d+\.\d GiB at 32768 tokens \(its context floor; \d+\.\d GiB at the asked 262144\) \[weights \d+\.\d GiB resident .*KV \d+\.\d GiB \(32768 cells x 34816 B.*compute .*prompt cache .*margin 1\.0 GiB\] but only .* lower the context floor \(minCtx\)/),
    });
    expect(fake.calls).toEqual([]);
  });

  it("rejects a malformed minCtx by name", async () => {
    const { fake } = setup({ minCtx: 12.5 });
    await expect(ensure(fake.deps, "model-a", manualHolder())).rejects.toMatchObject({ code: "bad-profile", message: expect.stringMatching(/minCtx/) });
  });

  it("never restarts a reduced server under another user, even when memory came back", async () => {
    const { dir, fake, profile } = setup();
    fake.alive.add(301).add(302);
    fake.state.available = need(profile, 131072) + 0.1 * GIB;
    expect(await ensure(fake.deps, "model-a", pidHolder(301))).toMatchObject({ started: true, ctx: 131072 });
    fake.state.available = 64 * GIB; // the memory is back
    const second = await ensure(fake.deps, "model-a", pidHolder(302));
    expect(second).toMatchObject({ started: false, ctx: 131072, askedCtx: 262144 });
    expect(fake.calls).toEqual(["supervisor:model-a"]);
    expect(fake.signals).toEqual([]);
    expect(record(dir)?.ctx).toBe(131072);
  });

  it("restarts a reduced server at the larger context when nobody holds it", async () => {
    const { dir, fake, profile, launches } = setup();
    fake.alive.add(301);
    let total = need(profile, 131072) + 0.1 * GIB;
    machineMemory(fake, dir, profile, () => total);
    expect(await ensure(fake.deps, "model-a", pidHolder(301))).toMatchObject({ ctx: 131072 });
    await release(fake.deps, pidHolder(301));
    // Idle (inside the grace), and the rest of the machine has since let go of memory.
    total = need(profile, 262144) + 0.1 * GIB;
    const result = await ensure(fake.deps, "model-a", pidHolder(301));
    expect(result).toMatchObject({ started: true, ctx: 262144 });
    expect(fake.calls).toEqual(["supervisor:model-a", "supervisor:model-a"]);
    expect(launches.map((launch) => launch?.ctx)).toEqual([131072, 262144]);
    expect(record(dir)?.ctx).toBe(262144);
  });

  it("keeps a reduced server when a restart would not give it more", async () => {
    const { dir, fake, profile } = setup();
    machineMemory(fake, dir, profile, () => need(profile, 131072) + 0.1 * GIB);
    expect(await ensure(fake.deps, "model-a", manualHolder())).toMatchObject({ started: true, ctx: 131072 });
    expect(await ensure(fake.deps, "model-a", manualHolder())).toMatchObject({ started: false, ctx: 131072 });
    expect(fake.calls).toHaveLength(1);
  });
});

describe("the chosen context is visible", () => {
  it("status, ensure and check name it", async () => {
    const { fake, profile } = setup();
    fake.alive.add(100);
    fake.state.available = need(profile, 131072) + 0.1 * GIB;
    const out: string[] = [];
    const err: string[] = [];
    const options = { io: { out: (text: string) => out.push(text), err: (text: string) => err.push(text) }, deps: fake.deps, ppid: 100 };
    expect(await main(["check", "model-a"], options)).toBe(0);
    expect(out.at(-1)).toMatch(/^ok: local\/model-a fits at ctx 131072 \(asked 262144\) \(needs/);
    expect(await main(["ensure", "model-a"], options)).toBe(0);
    expect(out.at(-1)).toMatch(/^ready: local\/model-a at http:\/\/127\.0\.0\.1:18089\/v1 \(started, ctx 131072 \(asked 262144; memory: \d+\.\d GiB available\)\)$/);
    expect(await main(["status"], options)).toBe(0);
    expect(out.at(-1)).toMatch(/^server\s+local\/model-a on port 18089 \(pid starting\), healthy, ctx 131072 \(asked 262144; memory: \d+\.\d GiB available\)\n/);
    expect(err).toEqual([]);
  });

  it("the supervisor reads its launch back from the environment", () => {
    expect(launchFromEnv({ [LAUNCH_ENV.ctx]: "131072", [LAUNCH_ENV.askedCtx]: "262144", [LAUNCH_ENV.availableBytes]: String(19 * GIB) })).toEqual({ ctx: 131072, askedCtx: 262144, availableBytes: 19 * GIB });
    expect(launchFromEnv({})).toBeUndefined();
    expect(launchFromEnv({ [LAUNCH_ENV.ctx]: "nope" })).toBeUndefined();
  });
});
