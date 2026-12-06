// A llama-server whose Metal backend is poisoned (every request a 500 "Compute error", /health still green) is restarted in
// place by its supervisor, within a bounded rate; fake clock, fake server processes, a real server.log in a temp dir.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backendErrorOf, BackendWatch, ensure, estimateStart, pidHolder, readRestarts, RESTART_LIMIT, RESTART_LOCK_WAIT_MS, RESTART_WINDOW_MS, status, stop, supervise, type Deps, type LeaseFile, type ServerRecord } from "../src/local/runtime.ts";
import { KV_BYTES_PER_ELEMENT, KV_ELEMENT_BYTES } from "../src/local/hardware.ts";
import { restartLines } from "../src/local/cli.ts";
import { readJson, readProfile, tryLockSync, writeAtomic } from "../src/local/store.ts";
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

// Real lines from a poisoned server's server.log (llama.cpp with timestamps and levels).
const REAL = {
  status: "10.52.188.314 E ggml_metal_synchronize: error: command buffer 2 failed with status 5",
  buffer: "10.52.188.338 E error: Insufficient Memory (00000008:kIOGPUCommandBufferCallbackErrorOutOfMemory)",
  errorState: "10.52.200.748 E ggml_metal_graph_compute: backend is in error state from a previous command buffer failure - recreate the backend to recover",
  decode: "10.52.204.047 E srv  update_slots: decode() failed: Compute error.",
};

describe("only llama.cpp's own diagnostic lines count", () => {
  it("matches the real log lines", () => {
    expect(backendErrorOf(REAL.buffer)).toEqual({ cause: "Metal command buffer failed: kIOGPUCommandBufferCallbackErrorOutOfMemory", fatal: true });
    expect(backendErrorOf(REAL.errorState)).toEqual({ cause: "Metal backend in error state", fatal: true });
    expect(backendErrorOf(REAL.decode)).toEqual({ cause: "repeated decode() failed: Compute error", fatal: false });
    expect(backendErrorOf(REAL.status)).toBeUndefined();
  });

  it("matches timestamp-only and level-only prefixes independently, and still rejects non-error levels", () => {
    const bare = {
      buffer: REAL.buffer.slice(16),
      errorState: REAL.errorState.slice(16),
      decode: REAL.decode.slice(16),
    };
    // Timestamp only (no level).
    expect(backendErrorOf(`10.52.188.338 ${bare.buffer}`)).toEqual({ cause: "Metal command buffer failed: kIOGPUCommandBufferCallbackErrorOutOfMemory", fatal: true });
    expect(backendErrorOf(`10.52.200.748 ${bare.errorState}`)).toEqual({ cause: "Metal backend in error state", fatal: true });
    expect(backendErrorOf(`10.52.204.047 ${bare.decode}`)).toEqual({ cause: "repeated decode() failed: Compute error", fatal: false });
    // Level only (no timestamp).
    expect(backendErrorOf(`E ${bare.buffer}`)).toEqual({ cause: "Metal command buffer failed: kIOGPUCommandBufferCallbackErrorOutOfMemory", fatal: true });
    expect(backendErrorOf(`E ${bare.errorState}`)).toEqual({ cause: "Metal backend in error state", fatal: true });
    expect(backendErrorOf(`E ${bare.decode}`)).toEqual({ cause: "repeated decode() failed: Compute error", fatal: false });
    // Non-error level without a timestamp is rejected.
    expect(backendErrorOf(`I ${bare.buffer}`)).toBeUndefined();
    expect(backendErrorOf(`W ${bare.errorState}`)).toBeUndefined();
    expect(backendErrorOf(`D ${bare.decode}`)).toBeUndefined();
  });

  it("a prompt or request dump that quotes those strings never triggers a restart", () => {
    const prompts = [
      `10.53.001.000 I srv  log_server_r: request:  {"messages":[{"role":"user","content":"why does my log say ${REAL.buffer} and backend is in error state?"}]}`,
      `10.53.001.001 D srv  params_from_: prompt: "error: Insufficient Memory (00000008:kIOGPUCommandBufferCallbackErrorOutOfMemory)"`,
      `10.53.001.002 I slot launch_slot_: id  0 | task 5 | prompt: ggml_metal_graph_compute: backend is in error state from a previous command buffer failure`,
      `10.53.001.003 E srv  log_server_r: request:  {"prompt":"srv  update_slots: decode() failed: Compute error."}`,
      `10.53.001.004 I ${REAL.errorState.slice(16)}`, // the right shape, but not at error level
      `user pasted: ${REAL.buffer}`,
      `{"content":"ggml_metal_graph_compute: backend is in error state"}`,
      `  "error: Insufficient Memory (00000008:kIOGPUCommandBufferCallbackErrorOutOfMemory)",`,
      `srv  update_slots: decode() failed: Compute error. and also "{json}"`,
    ];
    for (const line of prompts) expect(backendErrorOf(line), line).toBeUndefined();
  });

  it("a server whose log only quotes the strings in requests keeps running", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    let finish!: () => void;
    const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
    onTick(world, (tick) => {
      world.write(`10.53.0${tick % 10}.000 I srv  log_server_r: request:  {"content":"${REAL.buffer} / backend is in error state / decode() failed: Compute error"}`);
      if (tick === 30) finish();
    });
    await supervise(world.fake.deps, "model-a", stopRequested);
    expect(world.spawned).toHaveLength(1);
    expect(existsSync(join(world.dir, "restarts.json"))).toBe(false);
  });
});

describe("a restart racing the lock", () => {
  it("waits for a lock held past ten seconds (an ensure) instead of giving up, and the ensure attaches to the new server", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    let unlock: (() => void) | undefined;
    let lockedAt = 0;
    let finish!: () => void;
    const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
    let attached: Promise<unknown> | undefined;
    const spawn = world.fake.deps.spawnServer;
    world.fake.deps.spawnServer = (binary, args, log) => { const child = spawn(binary, args, log); world.fake.state.healthy = true; return child; };
    onTick(world, (tick) => {
      if (tick === 2) { world.fake.state.healthy = false; world.write(REAL.errorState); unlock = tryLockSync(world.dir); lockedAt = world.fake.clock.t; }
      if (unlock && world.fake.clock.t - lockedAt > 20_000) {
        unlock(); unlock = undefined;
        attached = ensure(world.fake.deps, "model-a", pidHolder(302));
      }
      if (tick === 2000) finish();
    });
    const result = await supervise(world.fake.deps, "model-a", stopRequested);
    expect(await attached).toMatchObject({ started: false });
    expect(result.reason).toBe("signal");
    expect(world.spawned.map((entry) => entry.pid)).toEqual([7000, 7001]);
    expect(readRestarts(world.fake.deps).gaveUp).toBeUndefined();
    expect(readFileSync(world.log, "utf8")).not.toContain("lock-busy");
    expect(leases(world)).toMatchObject({ "pid:301": { count: 1 }, "pid:302": { count: 1 } });
  });

  it("a stop asked for while the restart waits for the lock ends it as a stop, at once, not as a backend error", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    let unlock: (() => void) | undefined;
    let finish!: () => void;
    const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
    onTick(world, (tick) => {
      if (tick === 2) { world.write(REAL.errorState); unlock = tryLockSync(world.dir); }
      if (tick === 50) finish();
    });
    const result = await supervise(world.fake.deps, "model-a", stopRequested);
    // The lock is still held (by whoever asked for the stop): the supervisor did not wait for it.
    expect(existsSync(join(world.dir, "lock"))).toBe(true);
    unlock?.();
    expect(result).toMatchObject({ reason: "signal" });
    expect(result.cause).toBeUndefined();
    expect(world.spawned).toHaveLength(1);
    expect(readRestarts(world.fake.deps)).toEqual({ history: [] });
  });

  it("a real `local stop` racing the restart: the stop finishes, the supervisor ends as a stop and nothing is restarted", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    const supervisorPid = record(world)!.supervisorPid;
    let finish!: () => void;
    const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
    // SIGTERM to the supervisor is its stop request; it is alive until supervise returns.
    const signal = world.fake.deps.signal;
    world.fake.deps.signal = (pid, name, group) => { if (pid === supervisorPid) { finish(); return; } signal(pid, name, group); };
    let stopping: Promise<unknown> | undefined;
    let unlock: (() => void) | undefined;
    onTick(world, (tick) => {
      if (tick === 2) { world.write(REAL.errorState); unlock = tryLockSync(world.dir); }
      if (tick === 40) { unlock?.(); unlock = undefined; stopping = stop(world.fake.deps); }
    });
    const result = await supervise(world.fake.deps, "model-a", stopRequested);
    world.fake.alive.delete(supervisorPid);
    expect(await stopping).toMatchObject({ stopped: true, id: "model-a" });
    expect(result.reason).toBe("signal");
    expect(world.spawned).toHaveLength(1);
    expect(readRestarts(world.fake.deps)).toEqual({ history: [] });
    expect(existsSync(join(world.dir, "server.json"))).toBe(false);
  });

  it("a lock that stays busy past the bound gives up by name", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    let unlock: (() => void) | undefined;
    onTick(world, (tick) => { if (tick === 2) { world.write(REAL.errorState); unlock = tryLockSync(world.dir); } });
    const started = world.fake.clock.t;
    const result = await supervise(world.fake.deps, "model-a");
    unlock?.();
    expect(world.fake.clock.t - started).toBeGreaterThanOrEqual(RESTART_LOCK_WAIT_MS);
    expect(result).toMatchObject({ reason: "backend-error" });
    expect(result.cause).toMatch(/restart refused \(lock-busy\)/);
  });
});

describe("the restart only acts on its own record", () => {
  it("does not start a server when server.json names another one, and leaves that record in place", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    let other: ServerRecord | undefined;
    onTick(world, (tick) => {
      if (tick === 2) {
        other = { ...record(world)!, serverPid: 9999, serverStart: "start-9999", supervisorPid: 9998 };
        writeAtomic(join(world.dir, "server.json"), `${JSON.stringify(other)}\n`);
        world.write(REAL.errorState);
      }
    });
    const result = await supervise(world.fake.deps, "model-a");
    expect(result.reason).toBe("signal");
    expect(result.cause).toMatch(/server\.json no longer names this server/);
    expect(world.spawned).toHaveLength(1);
    expect(record(world)).toEqual(other);
    expect(readRestarts(world.fake.deps).gaveUp).toBeUndefined();
  });

  it("never writes gaveUp when displaced by a replacement that holds the port (portTaken=true)", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    let other: ServerRecord | undefined;
    // Simulate displacement arriving mid-waitPortFree while the replacement already holds the port.
    let portChecks = 0;
    const origPortFree = world.fake.deps.portFree;
    world.fake.deps.portFree = async (port) => {
      portChecks += 1;
      if (portChecks === 2 && !other) {
        other = { ...record(world)!, serverPid: 9999, serverStart: "start-9999", supervisorPid: 9998 };
        writeAtomic(join(world.dir, "server.json"), `${JSON.stringify(other)}\n`);
      }
      return origPortFree(port);
    };
    onTick(world, (tick) => {
      if (tick === 2) {
        world.fake.state.portTaken = true;
        world.write(REAL.errorState);
      }
    });
    const result = await supervise(world.fake.deps, "model-a");
    expect(result.reason).toBe("signal");
    expect(result.cause).toMatch(/server\.json no longer names this server/);
    expect(world.spawned).toHaveLength(1);
    expect(record(world)).toEqual(other);
    expect(readRestarts(world.fake.deps).gaveUp).toBeUndefined();
  });

  it("never writes gaveUp when displaced at the restart limit", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    writeFileSync(
      join(world.dir, "restarts.json"),
      JSON.stringify({ history: Array.from({ length: RESTART_LIMIT }, (_, i) => ({ at: world.fake.clock.t - (i + 1) * 1000, cause: "Metal backend in error state" })) }),
    );
    let other: ServerRecord | undefined;
    onTick(world, (tick) => {
      if (tick === 2) {
        other = { ...record(world)!, serverPid: 9999, serverStart: "start-9999", supervisorPid: 9998 };
        writeAtomic(join(world.dir, "server.json"), `${JSON.stringify(other)}\n`);
        world.write(REAL.errorState);
      }
    });
    const result = await supervise(world.fake.deps, "model-a");
    expect(result.reason).toBe("signal");
    expect(result.cause).toMatch(/server\.json no longer names this server/);
    expect(world.spawned).toHaveLength(1);
    expect(record(world)).toEqual(other);
    expect(readRestarts(world.fake.deps).gaveUp).toBeUndefined();
  });

  it("a stop asked during stopChild, waitPortFree, or preflight ends as a signal without spawning or writing gaveUp", async () => {
    // 1) Stop asked during stopChild at RESTART_LIMIT.
    {
      const world = setup();
      world.fake.alive.add(301);
      world.fake.state.healthy = true;
      await ensure(world.fake.deps, "model-a", pidHolder(301));
      writeFileSync(
        join(world.dir, "restarts.json"),
        JSON.stringify({ history: Array.from({ length: RESTART_LIMIT }, (_, i) => ({ at: world.fake.clock.t - (i + 1) * 1000, cause: "Metal backend in error state" })) }),
      );
      let finish!: () => void;
      const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
      const origSignal = world.fake.deps.signal;
      world.fake.deps.signal = (pid, name, group) => { finish(); origSignal(pid, name, group); };
      onTick(world, (tick) => { if (tick === 2) world.write(REAL.errorState); });
      const result = await supervise(world.fake.deps, "model-a", stopRequested);
      expect(result).toMatchObject({ reason: "signal" });
      expect(result.cause).toBeUndefined();
      expect(readRestarts(world.fake.deps).gaveUp).toBeUndefined();
    }

    // 2) Stop asked during waitPortFree (portTaken=true) before giveUp.
    {
      const world = setup();
      world.fake.alive.add(301);
      world.fake.state.healthy = true;
      await ensure(world.fake.deps, "model-a", pidHolder(301));
      let finish!: () => void;
      const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
      let portChecks = 0;
      world.fake.deps.portFree = async () => {
        portChecks += 1;
        if (portChecks === 2) finish();
        return false;
      };
      onTick(world, (tick) => { if (tick === 2) { world.fake.state.portTaken = true; world.write(REAL.errorState); } });
      const result = await supervise(world.fake.deps, "model-a", stopRequested);
      expect(result).toMatchObject({ reason: "signal" });
      expect(result.cause).toBeUndefined();
      expect(world.spawned).toHaveLength(1);
      expect(readRestarts(world.fake.deps).gaveUp).toBeUndefined();
    }

    // 3) Stop asked during await preflight before spawnServer.
    {
      const world = setup();
      world.fake.alive.add(301);
      world.fake.state.healthy = true;
      await ensure(world.fake.deps, "model-a", pidHolder(301));
      let finish!: () => void;
      const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
      // waitPortFree calls portFree first (call 1); preflight calls portFree next (call 2).
      let portChecks = 0;
      world.fake.deps.portFree = async () => {
        portChecks += 1;
        if (portChecks === 2) finish();
        return true;
      };
      onTick(world, (tick) => { if (tick === 2) world.write(REAL.errorState); });
      const result = await supervise(world.fake.deps, "model-a", stopRequested);
      expect(result).toMatchObject({ reason: "signal" });
      expect(result.cause).toBeUndefined();
      expect(world.spawned).toHaveLength(1);
      expect(readRestarts(world.fake.deps)).toEqual({ history: [] });
    }

    // 4) Stop asked during stopChild on a normal restart ends before waitPortFree/lock/spawn.
    {
      const world = setup();
      world.fake.alive.add(301);
      world.fake.state.healthy = true;
      await ensure(world.fake.deps, "model-a", pidHolder(301));
      let finish!: () => void;
      const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
      let portChecksDuringRestart = 0;
      const origSignal = world.fake.deps.signal;
      let restartStarted = false;
      world.fake.deps.signal = (pid, name, group) => {
        if (restartStarted) finish();
        origSignal(pid, name, group);
      };
      world.fake.deps.portFree = async () => {
        if (restartStarted) portChecksDuringRestart += 1;
        return false;
      };
      onTick(world, (tick) => { if (tick === 2) { restartStarted = true; world.fake.state.portTaken = true; world.write(REAL.errorState); } });
      const result = await supervise(world.fake.deps, "model-a", stopRequested);
      expect(result).toMatchObject({ reason: "signal" });
      expect(result.cause).toBeUndefined();
      expect(world.spawned).toHaveLength(1);
      expect(readRestarts(world.fake.deps).gaveUp).toBeUndefined();
      // Only supervise's final waitPortFree ran, not restartServer's (no gaveUp).
      expect(portChecksDuringRestart).toBeGreaterThan(0);
    }
  });

  it("never writes gaveUp when displaced while waiting on a busy lock", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    let unlock: (() => void) | undefined;
    let other: ServerRecord | undefined;
    onTick(world, (tick) => {
      if (tick === 2) { world.write(REAL.errorState); unlock = tryLockSync(world.dir); }
      if (tick === 10 && !other) {
        other = { ...record(world)!, serverPid: 9999, serverStart: "start-9999", supervisorPid: 9998 };
        writeAtomic(join(world.dir, "server.json"), `${JSON.stringify(other)}\n`);
      }
    });
    const result = await supervise(world.fake.deps, "model-a");
    unlock?.();
    expect(result.reason).toBe("signal");
    expect(result.cause).toMatch(/server\.json no longer names this server/);
    expect(world.spawned).toHaveLength(1);
    expect(record(world)).toEqual(other);
    expect(readRestarts(world.fake.deps).gaveUp).toBeUndefined();
  });

  it("keeps the last give-up when a later restart is saved", async () => {
    const world = setup();
    world.fake.alive.add(301);
    world.fake.state.healthy = true;
    await ensure(world.fake.deps, "model-a", pidHolder(301));
    const gaveUp = { at: world.fake.clock.t - 1000, cause: "Metal backend in error state", detail: "restart limit reached" };
    writeFileSync(join(world.dir, "restarts.json"), JSON.stringify({ history: [], gaveUp }));
    let finish!: () => void;
    const stopRequested = new Promise<void>((resolve) => { finish = resolve; });
    onTick(world, (tick) => { if (tick === 2) world.write(REAL.errorState); if (tick === 20) finish(); });
    await supervise(world.fake.deps, "model-a", stopRequested);
    const file = readRestarts(world.fake.deps);
    expect(file.history).toHaveLength(1);
    expect(file.gaveUp).toEqual(gaveUp);
  });
});

describe("the fallback size follows the KV cache types", () => {
  it("scales an unreadable model's KV exactly for symmetric and asymmetric cache types", () => {
    const world = setup();
    const profile = readProfile(world.dir, "model-a")!;
    const need = (ctk: string, ctv: string) => estimateStart({ ...profile, extraArgs: ["-ctk", ctk, "-ctv", ctv] });
    const expectedCell = (ctk: string, ctv: string) =>
      Math.ceil(profile.kvBytesPerToken * Math.max(KV_ELEMENT_BYTES[ctk]!, KV_ELEMENT_BYTES[ctv]!) / KV_BYTES_PER_ELEMENT);
    const q8 = estimateStart(profile);
    expect(q8.kvCellBytes).toBe(profile.kvBytesPerToken);
    expect(q8.kv).toBe(profile.ctx * profile.kvBytesPerToken);

    for (const [ctk, ctv] of [
      ["q8_0", "q8_0"],
      ["f16", "f16"],
      ["q4_0", "q4_0"],
      ["f16", "q4_0"],
      ["q4_0", "f16"],
      ["q8_0", "q4_0"],
      ["q4_0", "q8_0"],
    ] as const) {
      const got = need(ctk, ctv);
      const cell = expectedCell(ctk, ctv);
      expect(got.kvCellBytes, `${ctk}/${ctv}`).toBe(cell);
      expect(got.kv, `${ctk}/${ctv}`).toBe(profile.ctx * cell);
      expect(got.total - q8.total, `${ctk}/${ctv}`).toBe(got.kv - q8.kv);
    }

    expect(need("f16", "q4_0").total).toBe(need("f16", "f16").total);
    expect(need("q4_0", "f16").total).toBe(need("f16", "f16").total);
    expect(need("q8_0", "q4_0").total).toBe(q8.total);
    expect(need("q4_0", "q8_0").total).toBe(q8.total);
  });
});
