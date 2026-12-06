// A llama-server whose Metal backend is poisoned (every request a 500 "Compute error", /health still green) is restarted in
// place by its supervisor, within a bounded rate; fake clock, fake server processes, a real server.log in a temp dir.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backendErrorOf, BackendWatch, ensure, estimateStart, pidHolder, readRestarts, RESTART_LIMIT, RESTART_WINDOW_MS, status, supervise, type Deps, type LeaseFile, type ServerRecord } from "../src/local/runtime.ts";
import { restartLines } from "../src/local/cli.ts";
import { readJson, readProfile } from "../src/local/store.ts";
import { fakeMachine, seedProfile, tempDir, type Fake } from "./helpers/local-fixture.ts";

const dirs: Array<{ cleanup(): void }> = [];
afterEach(() => { while (dirs.length) dirs.pop()?.cleanup(); });

const POISON = [
  "ggml_metal_synchronize: error: command buffer 2 failed with status 5",
  "error: Insufficient Memory (00000008:kIOGPUCommandBufferCallbackErrorOutOfMemory)",
];
const ERROR_STATE = "ggml_metal_graph_compute: backend is in error state from a previous command buffer failure - recreate the backend to recover";

interface World { dir: string; fake: Fake; log: string; spawned: Array<{ pid: number; args: string[] }>; write(...lines: string[]): void }

function setup(profile = {}, deps: Partial<Deps> = {}): World {
  const temp = tempDir();
  dirs.push(temp);
  seedProfile(temp.path, profile);
  const fake = fakeMachine(temp.path, deps);
  const log = join(temp.path, "server.log");
  writeFileSync(log, "");
  const spawned: World["spawned"] = [];
  const children = new Map<number, (code: number | null) => void>();
  let nextPid = 7000;
  fake.deps.spawnServer = (_binary, args) => {
    const pid = nextPid++;
    fake.alive.add(pid);
    spawned.push({ pid, args });
    const exited = new Promise<number | null>((resolve) => { children.set(pid, resolve); });
    return { pid, exited };
  };
  const signal = fake.deps.signal;
  fake.deps.signal = (pid, name, group) => { signal(pid, name, group); if (name === "SIGTERM" || name === "SIGKILL") children.get(pid)?.(143); };
  return { dir: temp.path, fake, log, spawned, write: (...lines) => appendFileSync(log, lines.map((line) => `${line}\n`).join("")) };
}

/** Run `step` on every supervisor poll (each fake sleep), with the poll number. */
function onTick(world: World, step: (tick: number) => void | Promise<void>): void {
  let ticks = 0;
  const sleep = world.fake.deps.sleep;
  world.fake.deps.sleep = async (ms) => { await sleep(ms); await step(++ticks); };
}

const ctxArg = (args: string[]): number => Number(args[args.indexOf("-c") + 1]);
const record = (world: World) => readJson<ServerRecord>(join(world.dir, "server.json"));
const leases = (world: World) => readJson<LeaseFile>(join(world.dir, "leases.json"))?.holders ?? {};

describe("recognising a poisoned backend", () => {
  it("names a failed Metal command buffer and the error state; ignores the supervisor's own lines", () => {
    expect(backendErrorOf(POISON[1])).toEqual({ cause: "Metal command buffer failed: kIOGPUCommandBufferCallbackErrorOutOfMemory", fatal: true });
    expect(backendErrorOf(ERROR_STATE)).toEqual({ cause: "Metal backend in error state", fatal: true });
    expect(backendErrorOf("slot update_slots: id  0 | task 12 | decode() failed: Compute error")).toMatchObject({ fatal: false });
    expect(backendErrorOf("supervisor: backend error (Metal backend in error state); restarting")).toBeUndefined();
    expect(backendErrorOf("srv  update_slots: all slots are idle")).toBeUndefined();
  });

  it("reads only what the log gained since the server started, across partial lines", () => {
    const world = setup();
    world.write(ERROR_STATE); // before this server: not its problem
    const watch = new BackendWatch(world.log, world.fake.deps.now);
    expect(watch.poll()).toBeUndefined();
    appendFileSync(world.log, "ggml_metal_graph_compute: backend is in err");
    expect(watch.poll()).toBeUndefined();
    appendFileSync(world.log, "or state from a previous command buffer failure\n");
    expect(watch.poll()).toBe("Metal backend in error state");
  });

  it("decode() compute errors count only when they repeat within the window", () => {
    const world = setup();
    const watch = new BackendWatch(world.log, world.fake.deps.now);
    const failure = "slot update_slots: id  0 | task 1 | decode() failed: Compute error";
    world.write(failure, failure);
    expect(watch.poll()).toBeUndefined();
    world.fake.clock.t += 10 * 60_000; // the first two are stale now
    world.write(failure, failure);
    expect(watch.poll()).toBeUndefined();
    world.write(failure);
    expect(watch.poll()).toBe("repeated decode() failed: Compute error");
  });
});

describe("the supervisor restarts a poisoned server in place", () => {
  it("restarts with the same arguments, keeps the leases, updates the record and logs a named line", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    let finish!: () => void;
    const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
    onTick(world, (tick) => {
      if (tick === 3) world.write(...POISON, ERROR_STATE, ERROR_STATE);
      if (tick === 40) finish();
    });
    const result = await supervise(world.fake.deps, "model-a", stopRequested);
    expect(result.reason).toBe("signal");
    expect(world.spawned.map((entry) => entry.pid)).toEqual([7000, 7001]); // one restart for the whole burst
    expect(world.spawned[1].args).toEqual(world.spawned[0].args);
    expect(world.fake.signals.filter((entry) => entry.pid === 7000)).toEqual([{ pid: 7000, signal: "SIGTERM", group: true }]);
    const text = readFileSync(world.log, "utf8");
    expect(text).toContain("supervisor: backend error (Metal command buffer failed: kIOGPUCommandBufferCallbackErrorOutOfMemory); restarting");
    expect(text).toMatch(/supervisor: local\/model-a restarted llama-server at ctx 32768 \(restart 1 of 3 in 30 min\)/);
    expect(readRestarts(world.fake.deps).history).toEqual([expect.objectContaining({ cause: "Metal command buffer failed: kIOGPUCommandBufferCallbackErrorOutOfMemory", ctx: 32768 })]);
    expect(leases(world)["pid:301"]).toMatchObject({ count: 1 });
  });

  it("the record names the new server while it runs, and status names the last restart's cause", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    let seen: ServerRecord | undefined;
    let lines: string[] = [];
    let finish!: () => void;
    const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
    onTick(world, async (tick) => {
      if (tick === 2) world.write(ERROR_STATE);
      if (tick === 30) {
        seen = record(world);
        const state = await status(world.fake.deps);
        lines = restartLines(state);
        finish();
      }
    });
    await supervise(world.fake.deps, "model-a", stopRequested);
    expect(seen).toMatchObject({ serverPid: 7001, serverStart: "start-7001", restartCause: "Metal backend in error state", restarts: 1, ctx: 32768 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^restart  last .* UTC after backend error \(Metal backend in error state\), ctx 32768; 1 of 3 in the last 30 min$/);
  });

  it("re-runs the memory admission: a restart under memory pressure steps the context down", async () => {
    const world = setup({ ctx: 131072, minCtx: 32768 });
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    let finish!: () => void;
    const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
    onTick(world, (tick) => {
      if (tick === 2) {
        // Another process took GPU memory: only a 65536-token context fits now.
        world.fake.state.available = estimateStart(readProfile(world.dir, "model-a")!, 65536).total + 1024;
        world.write(...POISON);
      }
      if (tick === 30) finish();
    });
    await supervise(world.fake.deps, "model-a", stopRequested, undefined, { ctx: 131072 });
    expect(world.spawned.map((entry) => ctxArg(entry.args))).toEqual([131072, 65536]);
    expect(readRestarts(world.fake.deps).history.at(-1)).toMatchObject({ ctx: 65536, askedCtx: 131072 });
  });

  it("past the restart limit it stops the server and records the cause, and status names it", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    onTick(world, (tick) => { if (tick % 20 === 0) world.write(ERROR_STATE); });
    const result = await supervise(world.fake.deps, "model-a");
    expect(result.reason).toBe("backend-error");
    expect(result.cause).toMatch(/^Metal backend in error state; restart limit reached \(3 in the last 30 min\)$/);
    expect(world.spawned).toHaveLength(1 + RESTART_LIMIT);
    expect(world.fake.alive.has(world.spawned.at(-1)!.pid)).toBe(false);
    expect(existsSync(join(world.dir, "server.json"))).toBe(false);
    expect(readFileSync(world.log, "utf8")).toContain("supervisor: backend error (Metal backend in error state); not restarting: restart limit reached");
    const state = await status(world.fake.deps);
    expect(state.restarts).toMatchObject({ recent: 3, gaveUp: { cause: "Metal backend in error state" } });
    expect(restartLines(state).at(-1)).toMatch(/^stopped  .* UTC after backend error \(Metal backend in error state\): restart limit reached/);
  });

  it("restarts older than the window do not count toward the limit", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    const old = world.fake.clock.t - RESTART_WINDOW_MS - 1;
    writeFileSync(join(world.dir, "restarts.json"), JSON.stringify({ history: [1, 2, 3].map((n) => ({ at: old - n, cause: "Metal backend in error state" })) }));
    let finish!: () => void;
    const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
    onTick(world, (tick) => { if (tick === 2) world.write(ERROR_STATE); if (tick === 20) finish(); });
    expect((await supervise(world.fake.deps, "model-a", stopRequested)).reason).toBe("signal");
    expect(world.spawned).toHaveLength(2);
  });

  it("a restart the admission refuses stops the server and names the refusal", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    onTick(world, (tick) => { if (tick === 2) { world.fake.state.available = 1024; world.write(ERROR_STATE); } });
    const result = await supervise(world.fake.deps, "model-a");
    expect(result.reason).toBe("backend-error");
    expect(result.cause).toMatch(/^Metal backend in error state; restart refused \(insufficient-memory\)/);
    expect(world.spawned).toHaveLength(1);
    expect(readRestarts(world.fake.deps).gaveUp?.detail).toMatch(/^restart refused \(insufficient-memory\)/);
    expect(leases(world)["pid:301"]).toMatchObject({ count: 1 }); // the lease stays: the next ensure starts afresh
  });

  it("a healthy log never restarts anything", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    let finish!: () => void;
    const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
    onTick(world, (tick) => { world.write(`srv  log_server_r: request: POST /v1/chat/completions 127.0.0.1 200 (${tick})`); if (tick === 50) finish(); });
    await supervise(world.fake.deps, "model-a", stopRequested);
    expect(world.spawned).toHaveLength(1);
    expect(existsSync(join(world.dir, "restarts.json"))).toBe(false);
  });
});
