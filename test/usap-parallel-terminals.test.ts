import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointStore, sweepDeadNamespaces } from "../src/subagents/checkpoints.ts";
import { SubagentCoordinator } from "../src/subagents/coordinator.ts";
import { MachineSlots, ownPidStart } from "../src/subagents/machine-slots.ts";
import { normalizeDispatch } from "../src/subagents/policy.ts";
import { SessionScheduler } from "../src/subagents/scheduler.ts";
import { emptyUsage, USAP_VERSION, type RunRecord } from "../src/subagents/types.ts";
import { finalizeTaskWorktree, prepareRunWorktrees, sweepOrphanWorktrees } from "../src/subagents/worktree.ts";
import type { CapacityConfig } from "../src/subagents/capacity.ts";

const tempDirs: string[] = [];
const activeChildren = new Set<ChildProcess>();

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(root: string, name: string): string {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "b.ts"), "export const b = 2;\n");
  execFileSync("git", ["add", "a.ts", "b.ts"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repo, stdio: "ignore" });
  return realpathSync(repo);
}

function spawnNodeScript(scriptPath: string, args: string[] = []): ChildProcess {
  const child = fork(scriptPath, args, {
    execPath: process.execPath,
    execArgv: ["--experimental-strip-types"],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  activeChildren.add(child);
  child.once("close", () => activeChildren.delete(child));
  return child;
}

function waitForMessageType(child: ChildProcess, expectedType: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: unknown) => {
      const msg = raw as Record<string, unknown>;
      if (msg && msg.type === expectedType) {
        cleanup();
        resolve(msg);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Child exited (code=${code}, signal=${signal}) before sending ${expectedType}`));
    };
    const cleanup = () => {
      child.off("message", onMessage);
      child.off("close", onExit);
    };
    child.on("message", onMessage);
    child.once("close", onExit);
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
  if (child.exitCode === null && child.signalCode === null) {
    await once(child, "close");
  }
}

afterEach(async () => {
  await Promise.all([...activeChildren].map((child) => stopChild(child)));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("USAP parallel terminals", () => {
  it("prevents double-booking and recovers all slots + dead queue tickets after SIGKILL across real processes", async () => {
    const dir = makeTempDir("usap-par-slots-");
    const slotsModule = new URL("../src/subagents/machine-slots.ts", import.meta.url).href;
    const config: CapacityConfig = {
      session: { providers: {}, global: 8 },
      machine: { providers: { "provider-a": 2, "provider-b": 2 }, global: 3 },
    };

    const holderScript = join(dir, "holder.mjs");
    writeFileSync(holderScript, `
import { MachineSlots } from ${JSON.stringify(slotsModule)};
const provider = process.argv[2];
const slots = new MachineSlots({ dir: ${JSON.stringify(dir)}, config: ${JSON.stringify(config)} });
let release;
const onWait = () => { process.send?.({ type: "waiting", pid: process.pid, provider }); };
release = await slots.acquire(provider, undefined, 20_000, {
  owner: { runId: "run-" + process.pid, taskId: "task-" + process.pid, sessionId: "session-" + process.pid },
  onWait,
});
process.send?.({ type: "acquired", pid: process.pid, provider });
process.on("message", (msg) => {
  if (msg === "release") {
    release();
    process.send?.({ type: "released", pid: process.pid });
    process.disconnect();
  }
});
`);

    // Launch 3 holders to saturate global cap (3/3): two on provider-a, one on provider-b.
    const h1 = spawnNodeScript(holderScript, ["provider-a"]);
    const h2 = spawnNodeScript(holderScript, ["provider-a"]);
    const h3 = spawnNodeScript(holderScript, ["provider-b"]);
    const acquired = await Promise.all([
      waitForMessageType(h1, "acquired"),
      waitForMessageType(h2, "acquired"),
      waitForMessageType(h3, "acquired"),
    ]);
    expect(acquired.map((m) => m.type)).toEqual(["acquired", "acquired", "acquired"]);

    const observer = new MachineSlots({ dir, config });
    expect(observer.inspect("provider-a").providerBucket.held).toBe(2);
    expect(observer.inspect("provider-b").providerBucket.held).toBe(1);
    expect(observer.inspect("provider-a").globalBucket.held).toBe(3);

    // Launch a 4th terminal that must block waiting (proving no double-booking).
    const waiter = spawnNodeScript(holderScript, ["provider-a"]);
    const waitMsg = await waitForMessageType(waiter, "waiting");
    expect(waitMsg.type).toBe("waiting");
    expect(readdirSync(join(dir, ".waiters")).some((f) => f.endsWith(".ticket"))).toBe(true);

    // SIGKILL both the queued waiter AND one live slot holder (h1) + another holder (h3).
    const waiterClosed = once(waiter, "close");
    const h1Closed = once(h1, "close");
    const h3Closed = once(h3, "close");
    waiter.kill("SIGKILL");
    h1.kill("SIGKILL");
    h3.kill("SIGKILL");
    await Promise.all([waiterClosed, h1Closed, h3Closed]);

    // Dead waiter left a ticket behind before the next acquisition sweeps it.
    expect(readdirSync(join(dir, ".waiters")).some((f) => f.endsWith(".ticket"))).toBe(true);

    // Two new terminals immediately reclaim the two SIGKILL'd slots (h2 still holds 1/3).
    const r1 = spawnNodeScript(holderScript, ["provider-a"]);
    const r2 = spawnNodeScript(holderScript, ["provider-b"]);
    const reclaimed = await Promise.all([
      waitForMessageType(r1, "acquired"),
      waitForMessageType(r2, "acquired"),
    ]);
    expect(reclaimed.map((m) => m.type)).toEqual(["acquired", "acquired"]);

    // Global cap is still enforced at 3/3 (h2 + r1 + r2); a 4th contender must not double-book.
    await expect(observer.acquire("provider-b", undefined, 0)).rejects.toThrow(/exhausted/);
    expect(observer.inspect("provider-a").globalBucket.held).toBe(3);

    // Dead waiter's ticket was swept cleanly without manual intervention.
    expect(readdirSync(join(dir, ".waiters"))).toEqual([]);
    expect(readdirSync(join(dir, ".admission"))).toEqual([]);

    // Release all three live holders cleanly -> 0 lost slots.
    for (const child of [h2, r1, r2]) {
      const closed = once(child, "close");
      child.send("release");
      await closed;
    }
    expect(observer.inspect("provider-a").providerBucket.held).toBe(0);
    expect(observer.inspect("provider-b").providerBucket.held).toBe(0);
    expect(observer.inspect("provider-a").globalBucket.held).toBe(0);
  }, 20_000);

  it("reclaims machine slots, queue tickets, and checkpoint locks when a dead owner PID is reused", async () => {
    const root = makeTempDir("usap-par-pid-reuse-");
    const slotDir = join(root, "slots");
    const config: CapacityConfig = {
      session: { providers: {}, global: 4 },
      machine: { providers: { "provider-a": 1 }, global: 1 },
    };
    const currentStart = ownPidStart();
    expect(currentStart).toBeTypeOf("number");
    const staleStart = Math.max(0, currentStart! - 3600);

    // Seed a slot lease, waiter ticket, and choosing doorway with OUR live PID
    // but an older kernel pidStart (simulating OS PID reuse after a crash).
    mkdirSync(join(slotDir, "provider-a"), { recursive: true });
    mkdirSync(join(slotDir, "global"), { recursive: true });
    mkdirSync(join(slotDir, ".waiters"), { recursive: true });
    mkdirSync(join(slotDir, ".admission"), { recursive: true });
    writeFileSync(
      join(slotDir, "provider-a", "0.lock"),
      JSON.stringify({ pid: process.pid, pidStart: staleStart, born: 1, nonce: "recycled-slot-p" }),
    );
    writeFileSync(
      join(slotDir, "global", "0.lock"),
      JSON.stringify({ pid: process.pid, pidStart: staleStart, born: 1, nonce: "recycled-slot-g" }),
    );
    const waiterNonce = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const doorwayNonce = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    writeFileSync(
      join(slotDir, ".waiters", `1-${waiterNonce}.ticket`),
      JSON.stringify({
        pid: process.pid,
        pidStart: staleStart,
        born: 1,
        nonce: waiterNonce,
        request: { bucket: "provider-a", providerCap: 1, globalCap: 1 },
      }),
    );
    writeFileSync(
      join(slotDir, ".admission", `${doorwayNonce}.choosing`),
      JSON.stringify({ pid: process.pid, pidStart: staleStart, born: 1, nonce: doorwayNonce }),
    );

    const slots = new MachineSlots({ dir: slotDir, config });
    expect(slots.inspect("provider-a").providerBucket.owners[0]?.status).toBe("dead");
    const release = await slots.acquire("provider-a", undefined, 0);
    expect(slots.inspect("provider-a").providerBucket.held).toBe(1);
    expect(readdirSync(join(slotDir, ".waiters"))).toEqual([]);
    expect(readdirSync(join(slotDir, ".admission"))).toEqual([]);
    release();
    expect(slots.inspect("provider-a").globalBucket.held).toBe(0);

    // CheckpointStore + sweepDeadNamespaces: recycled PID owner.json is reclaimed
    // while a live matching pidStart still fails closed.
    const cpRoot = join(root, "checkpoints");
    const parentFile = join(root, "parent.jsonl");
    const initial = new CheckpointStore(parentFile, cpRoot, "session-reuse");
    const nsDir = initial.directory;
    initial.close();

    // Live matching pidStart -> fail closed.
    writeFileSync(
      join(nsDir, "owner.json"),
      JSON.stringify({ pid: process.pid, pidStart: currentStart, token: "live-other-isolate" }),
      { mode: 0o600 },
    );
    expect(() => new CheckpointStore(parentFile, cpRoot, "session-reuse")).toThrow(/live host/);

    // Stale pidStart (PID reuse proven) -> safely reclaimed!
    writeFileSync(
      join(nsDir, "owner.json"),
      JSON.stringify({ pid: process.pid, pidStart: staleStart, token: "crashed-old-owner" }),
      { mode: 0o600 },
    );
    const reclaimed = new CheckpointStore(parentFile, cpRoot, "session-reuse");
    expect(reclaimed.warnings.join(" ")).toMatch(/reused/i);
    reclaimed.close();

    // Expired namespace with recycled PID in owner.json is cleaned by sweepDeadNamespaces.
    writeFileSync(
      join(nsDir, "owner.json"),
      JSON.stringify({ pid: process.pid, pidStart: staleStart, token: "crashed-old-owner" }),
      { mode: 0o600 },
    );
    const oldSec = (Date.now() - 10 * 86_400_000) / 1000;
    for (const p of [join(nsDir, "owner.json"), join(nsDir, "sessions"), nsDir]) {
      utimesSync(p, oldSec, oldSec);
    }
    expect(sweepDeadNamespaces(cpRoot, { maxAgeMs: 7 * 86_400_000 })).toBe(1);
    expect(existsSync(nsDir)).toBe(false);
  });

  it("isolates concurrent multi-process git worktrees on one repo with no branch clashes or cross-session cleanup", async () => {
    const root = makeTempDir("usap-par-wt-");
    const repo = initGitRepo(root, "shared-repo");
    const sharedWtRoot = join(root, "shared-worktrees");
    const worktreeModule = new URL("../src/subagents/worktree.ts", import.meta.url).href;
    const policyModule = new URL("../src/subagents/policy.ts", import.meta.url).href;

    const workerScript = join(root, "wt-terminal.mjs");
    writeFileSync(workerScript, `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { normalizeDispatch } from ${JSON.stringify(policyModule)};
import { prepareRunWorktrees, finalizeTaskWorktree, sweepOrphanWorktrees } from ${JSON.stringify(worktreeModule)};

const [sessionId, runId, mode] = process.argv.slice(2);
const repo = ${JSON.stringify(repo)};
const wtRoot = ${JSON.stringify(sharedWtRoot)};
const run = normalizeDispatch({
  goal: "Parallel terminal worktree test",
  workspace: "worktree",
  tasks: [
    { label: "w1", task: "edit a", mayEdit: true, ownedPaths: ["a.ts"] },
    { label: "w2", task: "edit b", mayEdit: true, ownedPaths: ["b.ts"] },
  ],
}, repo, "provider-a/model-1", "medium", Date.now(), () => runId.replace(/^run-/, ""));
run.id = runId;
run.tasks[0].id = runId + "-task-1";
run.tasks[1].id = runId + "-task-2";
run.ownerSessionId = sessionId;

const prepared = prepareRunWorktrees(run, { worktreeRoot: wtRoot });
process.send?.({
  type: "prepared",
  sessionId,
  pid: process.pid,
  branches: run.tasks.map((t) => t.worktree?.branch),
  paths: run.tasks.map((t) => t.worktree?.worktreePath),
});

process.on("message", (msg) => {
  if (msg === "sweep") {
    // Run both session-scoped AND unscoped orphan sweeps while peers are live!
    const sweptScoped = sweepOrphanWorktrees(wtRoot, { ownerSessionId: sessionId, activeRunIds: new Set([run.id]) });
    const sweptUnscoped = sweepOrphanWorktrees(wtRoot, { activeRunIds: new Set([run.id]) });
    process.send?.({
      type: "swept",
      sessionId,
      sweptScoped,
      sweptUnscoped,
      ownExist: run.tasks.map((t) => existsSync(t.worktree.worktreePath)),
    });
  } else if (msg === "finish") {
    if (mode === "dirty") {
      writeFileSync(join(run.tasks[0].cwd, "a.ts"), "export const a = " + JSON.stringify(sessionId) + ";\\n");
    } else if (mode === "commit") {
      writeFileSync(join(run.tasks[0].cwd, "a.ts"), "export const a = " + JSON.stringify(sessionId) + ";\\n");
      execFileSync("git", ["add", "a.ts"], { cwd: run.tasks[0].cwd, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "commit from " + sessionId], { cwd: run.tasks[0].cwd, stdio: "ignore" });
    }
    const r0 = finalizeTaskWorktree(prepared.repoRoot, run.tasks[0], { worktreeRoot: wtRoot, runId: run.id });
    const r1 = finalizeTaskWorktree(prepared.repoRoot, run.tasks[1], { worktreeRoot: wtRoot, runId: run.id });
    process.send?.({ type: "finished", sessionId, results: [r0, r1] });
    process.disconnect();
  }
});
`);

    // Four concurrent terminals targeting the SAME repo and SAME worktreeRoot:
    // t1 & t2 intentionally use the EXACT SAME runId to force branch/path disambiguation!
    // t3 uses a >64-char runId to exercise long-ID truncation disambiguation!
    const longRunId = `run-${"x".repeat(62)}`;
    const t1 = spawnNodeScript(workerScript, ["session-1", "run-shared-id", "dirty"]);
    const t2 = spawnNodeScript(workerScript, ["session-2", "run-shared-id", "commit"]);
    const t3 = spawnNodeScript(workerScript, ["session-3", longRunId, "clean"]);
    const t4 = spawnNodeScript(workerScript, ["session-4", "run-crash-me", "clean"]);

    const prepEvents = await Promise.all([
      once(t1, "message"),
      once(t2, "message"),
      once(t3, "message"),
      once(t4, "message"),
    ]);
    const preparedList = prepEvents.map(([m]) => m as { sessionId: string; branches: string[]; paths: string[] });
    const allBranches = preparedList.flatMap((p) => p.branches);
    const allPaths = preparedList.flatMap((p) => p.paths);

    // Every task across all 4 concurrent terminals got a distinct branch and distinct directory.
    expect(new Set(allBranches).size).toBe(8);
    expect(new Set(allPaths).size).toBe(8);
    for (const p of allPaths) expect(existsSync(p)).toBe(true);

    // While all 4 terminals hold live clean worktrees in sharedWtRoot, t1 & t2 run orphan sweeps:
    // ZERO live peers' worktrees may be deleted!
    const s1 = once(t1, "message");
    const s2 = once(t2, "message");
    t1.send("sweep");
    t2.send("sweep");
    const [[sw1], [sw2]] = await Promise.all([s1, s2]);
    expect(sw1).toMatchObject({ sweptScoped: 0, sweptUnscoped: 0, ownExist: [true, true] });
    expect(sw2).toMatchObject({ sweptScoped: 0, sweptUnscoped: 0, ownExist: [true, true] });
    for (const p of allPaths) expect(existsSync(p)).toBe(true);

    // SIGKILL t4 mid-run: its 2 clean worktrees become dead-process orphans.
    const t4Closed = once(t4, "close");
    t4.kill("SIGKILL");
    await t4Closed;

    // Finish t1 (dirty w1 + clean w2), t2 (committed w1 + clean w2), t3 (clean w1 + clean w2) concurrently.
    const f1 = once(t1, "message");
    const f2 = once(t2, "message");
    const f3 = once(t3, "message");
    t1.send("finish");
    t2.send("finish");
    t3.send("finish");
    const [[fin1], [fin2], [fin3]] = await Promise.all([f1, f2, f3]);
    const res1 = (fin1 as { results: Array<{ dirty: boolean; committed?: boolean; cleaned?: boolean; worktreePath: string; branch: string }> }).results;
    const res2 = (fin2 as { results: Array<{ dirty: boolean; committed?: boolean; cleaned?: boolean; worktreePath: string; branch: string }> }).results;
    const res3 = (fin3 as { results: Array<{ dirty: boolean; committed?: boolean; cleaned?: boolean; worktreePath: string; branch: string }> }).results;

    // Dirty & committed worktrees retained; own clean worktrees cleaned; zero cross-session interference.
    expect(res1[0]).toMatchObject({ dirty: true, cleaned: false });
    expect(existsSync(res1[0].worktreePath)).toBe(true);
    expect(res1[1]).toMatchObject({ dirty: false, cleaned: true });
    expect(existsSync(res1[1].worktreePath)).toBe(false);

    expect(res2[0]).toMatchObject({ dirty: false, committed: true, cleaned: false });
    expect(existsSync(res2[0].worktreePath)).toBe(true);
    expect(res2[1]).toMatchObject({ dirty: false, cleaned: true });
    expect(existsSync(res2[1].worktreePath)).toBe(false);

    expect(res3[0]).toMatchObject({ dirty: false, cleaned: true });
    expect(res3[1]).toMatchObject({ dirty: false, cleaned: true });

    // Now an orphan sweep cleans ONLY t4's 2 dead-process clean worktrees — never t1's dirty or t2's committed worktree!
    const sweptAfterCrash = sweepOrphanWorktrees(sharedWtRoot);
    expect(sweptAfterCrash).toBe(2);
    expect(existsSync(res1[0].worktreePath)).toBe(true);
    expect(existsSync(res2[0].worktreePath)).toBe(true);
    for (const crashedPath of preparedList[3].paths) {
      expect(existsSync(crashedPath)).toBe(false);
    }
  }, 25_000);

  it("enforces shared machine caps and DAG dependency cascades across parallel coordinators", async () => {
    const dir = makeTempDir("usap-par-coord-");
    const slotDir = join(dir, "slots");
    const config: CapacityConfig = {
      session: { providers: {}, global: 4 },
      machine: { providers: { "provider-a": 2 }, global: 2 },
    };

    let active = 0;
    let peak = 0;
    const executed: string[] = [];
    const runner = async ({ task }: { task: { id: string; label: string } }) => {
      active += 1;
      peak = Math.max(peak, active);
      executed.push(task.id);
      await new Promise((r) => setTimeout(r, 25));
      active -= 1;
      if (task.label === "fail-root") {
        return { state: "failed" as const, output: "", error: "boom", turns: 1, usage: emptyUsage() };
      }
      return { state: "done" as const, output: `ok:${task.label}`, turns: 1, usage: emptyUsage() };
    };

    const coordA = new SubagentCoordinator(runner, {
      scheduler: new SessionScheduler(4, config),
      machineSlots: new MachineSlots({ dir: slotDir, config }),
    });
    const coordB = new SubagentCoordinator(runner, {
      scheduler: new SessionScheduler(4, config),
      machineSlots: new MachineSlots({ dir: slotDir, config }),
    });

    const makeDagRun = (id: string, tasks: Array<{ id: string; label: string; dependsOn?: string[] }>): RunRecord => ({
      version: USAP_VERSION,
      id,
      goal: id,
      constraints: [],
      cwd: dir,
      model: "provider-a/model-1",
      thinkingLevel: "medium",
      concurrency: 4,
      timeoutMs: 30_000,
      maxTurns: 4,
      background: true,
      state: "running",
      createdAt: Date.now(),
      usage: emptyUsage(),
      ownerSessionId: `session-${id}`,
      tasks: tasks.map((t) => ({
        id: t.id,
        label: t.label,
        task: t.label,
        role: "worker" as const,
        mayEdit: false,
        ownedPaths: [],
        allowBash: false,
        ...(t.dependsOn ? { dependsOn: t.dependsOn } : {}),
        state: "queued" as const,
        output: "",
        turns: 0,
        usage: emptyUsage(),
        relaySent: 0,
        relayReceived: 0,
        truncated: false,
      })),
    });

    const runA = coordA.start(makeDagRun("run-a", [
      { id: "a-1", label: "a-1" },
      { id: "a-2", label: "a-2" },
      { id: "a-join", label: "a-join", dependsOn: ["a-1", "a-2"] },
    ]));
    const runB = coordB.start(makeDagRun("run-b", [
      { id: "b-root", label: "fail-root" },
      { id: "b-child", label: "b-child", dependsOn: ["b-root"] },
      { id: "b-grand", label: "b-grand", dependsOn: ["b-child"] },
      { id: "b-indep", label: "b-indep" },
    ]));

    const [settledA, settledB] = await Promise.all([
      coordA.wait(runA.id, "all"),
      coordB.wait(runB.id, "all"),
    ]);

    expect(peak).toBeLessThanOrEqual(2);
    expect(settledA.state).toBe("done");
    expect(settledA.tasks.map((t) => t.state)).toEqual(["done", "done", "done"]);
    expect(executed.indexOf("a-join")).toBeGreaterThan(executed.indexOf("a-1"));
    expect(executed.indexOf("a-join")).toBeGreaterThan(executed.indexOf("a-2"));

    expect(settledB.state).toBe("failed");
    expect(settledB.tasks.map((t) => t.state)).toEqual(["failed", "aborted", "aborted", "done"]);
    expect(executed).not.toContain("b-child");
    expect(executed).not.toContain("b-grand");

    const inspector = new MachineSlots({ dir: slotDir, config });
    expect(inspector.inspect("provider-a").providerBucket.held).toBe(0);
    expect(inspector.inspect("provider-a").globalBucket.held).toBe(0);

    await Promise.all([coordA.shutdown(), coordB.shutdown()]);
  });

  it("refuses post-close CheckpointStore mutations so a retired terminal cannot overwrite a live successor", () => {
    const root = makeTempDir("usap-par-cp-closed-");
    const cpRoot = join(root, "checkpoints");
    const parent = join(root, "parent.jsonl");

    const termA = new CheckpointStore(parent, cpRoot, "session-1");
    const run = normalizeDispatch(
      { goal: "test", tasks: [{ label: "t1", task: "do work" }], background: true },
      root,
      "provider-a/model-1",
      "medium",
      Date.now(),
      () => "closed-guard",
    );
    termA.save(run, true);
    termA.close();

    // Terminal B legitimately takes over the closed session.
    const termB = new CheckpointStore(parent, cpRoot, "session-1");
    try {
      const updated = termB.get(run.id)!.run;
      updated.state = "done";
      updated.tasks[0].state = "done";
      updated.tasks[0].output = "terminal B final result";
      termB.save(updated, true);

      // Late callbacks on closed termA MUST throw instead of overwriting termB's snapshot.
      expect(() => termA.save(run, true)).toThrow(/closed/);
      expect(() => termA.markDelivered(run.id)).toThrow(/closed/);
      expect(() => termA.markResumed(run.id, "run-stale")).toThrow(/closed/);
      const successor = { ...structuredClone(run), id: "run-stale-succ", resumedFrom: run.id };
      expect(() => termA.prepareResume(run.id, successor)).toThrow(/closed/);

      const onDisk = JSON.parse(readFileSync(join(termB.directory, `${run.id}.json`), "utf8")) as {
        delivered: boolean;
        resumedAs?: string;
        run: RunRecord;
      };
      expect(onDisk.delivered).toBe(false);
      expect(onDisk.resumedAs).toBeUndefined();
      expect(onDisk.run.state).toBe("done");
      expect(onDisk.run.tasks[0].output).toBe("terminal B final result");
    } finally {
      termB.close();
    }
  });

  it("fails closed when git status fails in finalizeTaskWorktree so unverified edits are never destroyed", () => {
    const root = makeTempDir("usap-par-wt-failclosed-");
    const repo = initGitRepo(root, "repo");
    const wtRoot = join(root, "worktrees");
    const run = normalizeDispatch({
      goal: "Fail closed finalize",
      workspace: "worktree",
      tasks: [{ label: "w1", task: "edit a", mayEdit: true, ownedPaths: ["a.ts"] }],
    }, repo, "provider-a/model-1", "medium", Date.now(), () => "failclosed");
    const prepared = prepareRunWorktrees(run, { worktreeRoot: wtRoot });
    const wtPath = run.tasks[0].worktree!.worktreePath;
    writeFileSync(join(wtPath, "a.ts"), "export const a = 42;\n");
    // Corrupt the worktree's .git pointer so `git status --porcelain` fails.
    writeFileSync(join(wtPath, ".git"), "gitdir: /nonexistent-git-dir\n");
    const receipt = finalizeTaskWorktree(prepared.repoRoot!, run.tasks[0], { worktreeRoot: wtRoot, runId: run.id })!;
    expect(receipt.dirty).toBe(true);
    expect(receipt.cleaned).toBe(false);
    expect(existsSync(wtPath)).toBe(true);
    expect(readFileSync(join(wtPath, "a.ts"), "utf8")).toBe("export const a = 42;\n");
  });
  it("recovers a repo worktree lock whose recovery claim was left by a dead process", () => {
    const root = makeTempDir("usap-par-wt-deadclaim-");
    const repo = initGitRepo(root, "repo");
    const wtRoot = join(root, "worktrees");
    const uid = process.getuid ? String(process.getuid()) : "user";
    const lockDir = join(tmpdir(), `steak-pi-wt-locks-${uid}`);
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const comparable = process.platform === "darwin" || process.platform === "win32" ? repo.normalize("NFC").toLowerCase() : repo;
    const key = createHash("sha256").update(comparable).digest("hex");
    const claimPath = join(lockDir, `${key}.lock.claim`);
    // A PID that cannot be live: the claim's owner died mid-recovery.
    writeFileSync(claimPath, JSON.stringify({ pid: 2 ** 22 + 12345, born: Date.now(), nonce: "dead-claim" }));
    try {
      const run = normalizeDispatch({
        goal: "Dead claim",
        workspace: "worktree",
        tasks: [{ label: "w1", task: "edit a", mayEdit: true, ownedPaths: ["a.ts"] }],
      }, repo, "provider-a/model-1", "medium", Date.now(), () => "deadclaim");
      const started = Date.now();
      prepareRunWorktrees(run, { worktreeRoot: wtRoot });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(existsSync(run.tasks[0].worktree!.worktreePath)).toBe(true);
      expect(existsSync(claimPath)).toBe(false);
    } finally {
      rmSync(claimPath, { force: true });
    }
  });
});
