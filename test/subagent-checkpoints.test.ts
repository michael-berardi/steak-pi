import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckpointStore, diagnoseRun, recoveredRun } from "../src/subagents/checkpoints.ts";
import { normalizeDispatch } from "../src/subagents/policy.ts";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync), fsyncSync: vi.fn(fs.fsyncSync), closeSync: vi.fn(fs.closeSync) };
});

const dirs: string[] = [];
const stores: CheckpointStore[] = [];
function setup() {
  const root = mkdtempSync(join(tmpdir(), "usap-checkpoint-")); dirs.push(root);
  const store = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(store);
  const run = normalizeDispatch({ goal: "private task", tasks: [{ label: "one", task: "private instruction" }], background: true }, root, "zai/glm-5.3-flash", "medium", Date.now(), () => "checkpoint-test");
  return { root, store, run };
}
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("durable USAP checkpoints", () => {
  const subscriptionReceipt = () => ({ kind: "claude-subscription" as const, account: "primary" as const, configMode: "default" as const,
    identityHash: "a".repeat(64), subscriptionType: "max" as const, attested: { preflight: true as const, init: false } });

  it("synthetic: persists account receipts immediately and forbids switching account or identity on resume", () => {
    const { root, store, run } = setup();
    run.model = "claude-code/claude-sonnet-5-6"; run.harness = "claude-code"; run.thinkingLevel = "xhigh"; run.claudeAccount = "primary";
    run.tasks[0].subscriptionReceipt = subscriptionReceipt();
    store.save(run, true);
    run.tasks[0].subscriptionReceipt.attested.init = true;
    expect(store.save(run)).toBe(true);
    expect(store.get(run.id)!.run.tasks[0].subscriptionReceipt?.attested.init).toBe(true);
    const successor = structuredClone(run); successor.id = "run-successor"; successor.resumedFrom = run.id;
    successor.tasks[0].resumedFrom = run.tasks[0].id;
    successor.claudeAccount = "b";
    expect(() => store.prepareResume(run.id, successor)).toThrow(/original Claude subscription account/);
    successor.claudeAccount = "primary";
    successor.tasks[0].subscriptionReceipt!.identityHash = "b".repeat(64);
    expect(() => store.prepareResume(run.id, successor)).toThrow(/receipt must be preserved/);
    successor.tasks[0].subscriptionReceipt = structuredClone(run.tasks[0].subscriptionReceipt);
    store.prepareResume(run.id, successor);
    store.close();
    const reopened = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(reopened);
    expect(reopened.warnings).toEqual([]);
    expect(reopened.get(successor.id)!.run.claudeAccount).toBe("primary");
    expect(reopened.get(successor.id)!.run.tasks[0].subscriptionReceipt).toEqual(run.tasks[0].subscriptionReceipt);
  });

  it("synthetic: a saved run on a route that is no longer pinned stays readable", () => {
    const { root, store, run } = setup();
    run.model = "claude-code/claude-opus-5-5"; run.harness = "claude-code"; run.claudeAccount = "primary";
    run.tasks[0].subscriptionReceipt = subscriptionReceipt(); store.save(run, true); store.close();
    const reopened = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(reopened);
    expect(reopened.warnings).toEqual([]);
    expect(reopened.get(run.id)!.run.model).toBe("claude-code/claude-opus-5-5");
  });

  it.each([
    { identityHash: "raw-email@example.test" }, { configMode: "default", configDir: "/synthetic/.claude" },
    { configMode: "explicit", configDir: "relative" }, { account: "unknown" }, { email: "raw@example.test" },
    { attested: { preflight: false, init: true } },
  ])("synthetic: quarantines malformed or unsanitized account receipts %#", (invalid) => {
    const { root, store, run } = setup();
    run.model = "claude-code/claude-sonnet-5-6"; run.harness = "claude-code"; run.claudeAccount = "primary";
    run.tasks[0].subscriptionReceipt = subscriptionReceipt(); store.save(run, true);
    const path = join(store.directory, `${run.id}.json`);
    const checkpoint = JSON.parse(readFileSync(path, "utf8"));
    Object.assign(checkpoint.run.tasks[0].subscriptionReceipt, invalid);
    writeFileSync(path, JSON.stringify(checkpoint), { mode: 0o600 }); store.close();
    const reopened = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(reopened);
    expect(reopened.get(run.id)).toBeUndefined();
    expect(reopened.warnings.join(" ")).toContain(`Unreadable checkpoint: ${run.id}.json`);
  });

  const extraAccountRun = () => {
    const made = setup();
    made.run.model = "claude-code/claude-sonnet-5-6"; made.run.harness = "claude-code"; made.run.claudeAccount = "team-2";
    made.run.tasks[0].subscriptionReceipt = { ...subscriptionReceipt(), account: "team-2", configMode: "explicit", configDir: "/synthetic/home/.claude-team-2" };
    return made;
  };

  it("synthetic: keeps a registry-defined account (team-2) across a reopen", () => {
    const { root, store, run } = extraAccountRun();
    store.save(run, true); store.close();
    const reopened = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(reopened);
    expect(reopened.warnings).toEqual([]);
    expect(reopened.get(run.id)!.run.claudeAccount).toBe("team-2");
    expect(reopened.get(run.id)!.run.tasks[0].subscriptionReceipt?.account).toBe("team-2");
  });

  it.each(["Team-2", "team-2-", "../b", "team_2", "x".repeat(25)])("synthetic: quarantines the invalid Claude account id %j", (invalid) => {
    const { root, store, run } = extraAccountRun();
    store.save(run, true);
    const path = join(store.directory, `${run.id}.json`);
    const checkpoint = JSON.parse(readFileSync(path, "utf8"));
    checkpoint.run.claudeAccount = invalid; checkpoint.run.tasks[0].subscriptionReceipt.account = invalid;
    writeFileSync(path, JSON.stringify(checkpoint), { mode: 0o600 }); store.close();
    const reopened = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(reopened);
    expect(reopened.get(run.id)).toBeUndefined();
    expect(reopened.warnings.join(" ")).toContain(`Unreadable checkpoint: ${run.id}.json`);
  });

  const queue = () => ({ tier: "machine" as const, provider: "anthropic", reason: "provider_capacity", since: 1_000, deadlineAt: 5_000,
    capacity: { provider: "anthropic", providerBucket: { cap: 1, held: 1, owners: [{ index: 0, pid: 123, born: 500, runId: "run-peer", taskId: "task-peer", sessionId: "session-peer", kind: "lease" as const, status: "live" as const }] },
      globalBucket: { cap: 2, held: 1, owners: [{ index: 1, kind: "claim" as const, status: "unknown" as const }] } } });

  it.each(["machine", "session"] as const)("diagnoses an active %s queue immediately without worker content", (tier) => {
    const { run } = setup();
    run.tasks[0].state = "starting";
    run.tasks[0].launchQueue = { ...queue(), tier };
    run.tasks[0].task = "PRIVATE instruction"; run.tasks[0].output = "PRIVATE output";
    const diagnostic = diagnoseRun(run, 2_000).tasks[0];
    expect(diagnostic).toMatchObject({ reason: tier === "machine" ? "launch_capacity" : "session_capacity",
      launchQueue: { tier, elapsedMs: 1_000, remainingMs: 3_000, capacity: queue().capacity } });
    expect(JSON.stringify(diagnostic)).not.toContain("PRIVATE");
    expect(diagnoseRun(run, 500).tasks[0].launchQueue?.elapsedMs).toBe(0);
    expect(diagnoseRun(run, 6_000).tasks[0].launchQueue?.remainingMs).toBe(0);
  });

  it("persists static queue transitions immediately without defeating unchanged-write throttling", () => {
    const { root, store, run } = setup();
    const clock = vi.spyOn(Date, "now").mockReturnValue(2_000);
    try {
      const task = run.tasks[0];
      task.state = "starting";
      expect(store.save(run)).toBe(true);
      task.launchQueue = queue();
      expect(store.save(run)).toBe(true);
      expect(store.get(run.id)!.run.tasks[0].launchQueue).toEqual(queue());
      clock.mockReturnValue(2_100);
      expect(diagnoseRun(run).tasks[0].launchQueue?.elapsedMs).toBe(1_100);
      expect(store.save(run)).toBe(false);
      task.launchQueue.capacity!.globalBucket.held = 2;
      task.launchQueue.reason = "provider and global capacity unavailable";
      expect(store.save(run)).toBe(true);
      task.launchQueue.capacity!.providerBucket.owners[0].pid = 456;
      expect(store.save(run)).toBe(true);
      task.lastLaunchQueue = structuredClone(task.launchQueue);
      delete task.launchQueue;
      expect(store.save(run)).toBe(true);
      expect(store.save(run)).toBe(false);
      store.close();
      const reopened = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(reopened);
      expect(reopened.warnings).toEqual([]);
      expect(reopened.get(run.id)!.run.tasks[0].launchQueue).toBeUndefined();
      expect(reopened.get(run.id)!.run.tasks[0].lastLaunchQueue).toEqual(task.lastLaunchQueue);
    } finally { clock.mockRestore(); }
  });

  it("retains queue evidence through checkpoints and interruption without claiming an active queue", () => {
    const { root, store, run } = setup();
    run.tasks[0].state = "starting"; run.tasks[0].launchQueue = queue(); run.tasks[0].lastLaunchQueue = queue();
    store.save(run, true); store.close();
    const next = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(next);
    expect(next.warnings).toEqual([]);
    expect(next.get(run.id)!.run.tasks[0].launchQueue).toEqual(queue());
    const recovered = recoveredRun(next.get(run.id)!);
    expect(recovered.tasks[0].launchQueue).toBeUndefined();
    expect(diagnoseRun(recovered).tasks[0]).toMatchObject({ reason: "host_interrupted", lastLaunchQueue: { tier: "machine" } });
  });

  it.each([null, {}, { ...queue(), tier: "other" }, { ...queue(), since: -1 }, { ...queue(), deadlineAt: 999 },
    { ...queue(), capacity: { ...queue().capacity, providerBucket: { cap: 1, held: 1, owners: [{ index: 0, kind: "lease", status: "guess" }] } } },
    { ...queue(), nonce: "PRIVATE" },
    { ...queue(), capacity: { ...queue().capacity, providerBucket: { cap: 1, held: 1, owners: [{ index: 0, kind: "lease", status: "live", nonce: "PRIVATE" }] } } },
    { ...queue(), capacity: { ...queue().capacity, providerBucket: { cap: 129, held: 0, owners: [] } } },
  ])("quarantines invalid optional queue metadata %#", (invalid) => {
    const { root, store, run } = setup(); store.save(run, true);
    const path = join(store.directory, `${run.id}.json`);
    const checkpoint = JSON.parse(readFileSync(path, "utf8"));
    checkpoint.run.tasks[0].lastLaunchQueue = invalid;
    writeFileSync(path, JSON.stringify(checkpoint), { mode: 0o600 }); store.close();
    const next = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(next);
    expect(next.get(run.id)).toBeUndefined(); expect(next.warnings).toHaveLength(1);
  });

  it("classifies reviewer launch queue budget exhaustion before timeout or worker failure", () => {
    const { run } = setup(); run.tasks[0].role = "reviewer"; run.tasks[0].state = "timed_out";
    run.tasks[0].lastLaunchQueue = queue(); run.tasks[0].error = "Reviewer launch queue budget exceeded PRIVATE";
    const diagnostic = diagnoseRun(run, 6_000).tasks[0];
    expect(diagnostic).toMatchObject({ reason: "launch_capacity", lastLaunchQueue: { remainingMs: 0 } });
    expect(JSON.stringify(diagnostic)).not.toContain("PRIVATE");
  });

  it.each(["write", "fsync", "close"])("preserves the first %s failure and prior evidence when close fails", async (stage) => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const { root, store, run } = setup();
    store.save(run, true);
    const file = join(store.directory, `${run.id}.json`);
    const before = readFileSync(file, "utf8");
    const foreignTemp = join(store.directory, ".another-owner.tmp");
    writeFileSync(foreignTemp, "untouched");
    run.state = "done";
    run.tasks[0].state = "done";
    const primary = Object.assign(new Error("injected first failure"), { code: stage === "close" ? "EIO" : "ENOSPC", syscall: stage });
    const write = vi.spyOn(await import("node:fs"), "writeFileSync");
    const sync = vi.spyOn(await import("node:fs"), "fsyncSync");
    const close = vi.spyOn(await import("node:fs"), "closeSync").mockClear().mockImplementationOnce((fd) => {
      fs.closeSync(fd); // Release the real fixture descriptor before simulating EIO.
      throw stage === "close" ? primary : Object.assign(new Error("secondary close failure"), { code: "EIO", syscall: "close" });
    });
    if (stage === "write") write.mockImplementationOnce(() => { throw primary; });
    if (stage === "fsync") sync.mockImplementationOnce(() => { throw primary; });
    try {
      let caught: unknown;
      try { store.save(run, true); } catch (error) { caught = error; }
      expect(caught).toBe(primary);
      expect(close).toHaveBeenCalledTimes(1);
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(store.get(run.id)!.run.state).toBe("running");
      expect(readdirSync(store.directory).filter((name) => name.endsWith(".tmp"))).toEqual([".another-owner.tmp"]);
      expect(readFileSync(foreignTemp, "utf8")).toBe("untouched");
    } finally { write.mockRestore(); sync.mockRestore(); close.mockRestore(); }
    expect(store.save(run, true)).toBe(true);
    store.close();
    const reopened = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(reopened);
    expect(reopened.get(run.id)!.run.tasks[0].state).toBe("done");
  });

  it("retains the prior validated snapshot after a failed terminal write and commits a later retry", () => {
    const { store, run } = setup();
    store.save(run, true);
    const file = join(store.directory, `${run.id}.json`);
    const before = readFileSync(file, "utf8");
    run.state = "done";
    run.tasks[0].state = "done";
    run.tasks[0].output = "terminal evidence";
    const atomic = vi.spyOn(store as any, "atomic").mockImplementationOnce(() => { throw Object.assign(new Error("ENOSPC /secret"), { code: "ENOSPC" }); });
    try {
      expect(() => store.save(run, true)).toThrow(/ENOSPC/);
      expect(store.get(run.id)!.run.state).toBe("running");
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(store.save(run, true)).toBe(true);
      expect(store.get(run.id)!.run.tasks[0]).toMatchObject({ state: "done", output: "terminal evidence" });
      const terminal = readFileSync(file, "utf8");
      store.close();
      const recovered = new CheckpointStore(join(run.cwd, "parent.jsonl"), join(run.cwd, "checkpoints")); stores.push(recovered);
      expect(recoveredRun(recovered.get(run.id)!).tasks[0].state).toBe("done");
      expect(readFileSync(file, "utf8")).toBe(terminal);
    } finally { atomic.mockRestore(); }
  });

  it("does not promise native resume for an interrupted Claude CLI task", () => {
    const { store, run } = setup();
    run.harness = "claude-code";
    run.model = "claude-code/claude-opus-5-6";
    run.state = "running";
    run.tasks[0].state = "running";
    run.tasks[0].startedAt = Date.now();
    store.save(run, true);
    const recovered = recoveredRun(store.get(run.id)!);
    expect(recovered.tasks[0].error).toMatch(/Claude CLI.*new dispatch/);
    expect(recovered.tasks[0].error).not.toMatch(/explicitly resume/);
    expect(recovered.tasks[0].sessionFile).toBeUndefined();
  });

  it("separates native identities even when their session filename is reused", () => {
    const { root, run } = setup();
    const parent = join(root, "reused.jsonl"), checkpoints = join(root, "scoped");
    const a = new CheckpointStore(parent, checkpoints, "session-A"); stores.push(a);
    a.save(run, true);
    const owned = a.get(run.id)!.run;
    expect(owned.ownerSessionId).toBe("session-A");
    a.close();
    const b = new CheckpointStore(parent, checkpoints, "session-B"); stores.push(b);
    expect(b.directory).not.toBe(a.directory);
    expect(b.list()).toEqual([]);
    expect(() => b.save(owned, true)).toThrow(/Foreign-session/);
    writeFileSync(join(b.directory, `${run.id}.json`), readFileSync(join(a.directory, `${run.id}.json`)), { mode: 0o600 });
    b.close();
    const reopened = new CheckpointStore(parent, checkpoints, "session-B"); stores.push(reopened);
    expect(reopened.get(run.id)).toBeUndefined();
    expect(reopened.warnings).toHaveLength(1);
  });

  it("canonicalizes aliases before claiming an owner namespace", () => {
    const { root } = setup();
    const parent = join(root, "native.jsonl"), alias = join(root, "alias.jsonl");
    writeFileSync(parent, "{}\n"); symlinkSync(parent, alias);
    const a = new CheckpointStore(parent, join(root, "scoped"), "session-A"); stores.push(a);
    expect(() => new CheckpointStore(alias, join(root, "scoped"), "session-A")).toThrow();
  });

  it("adopts legacy checkpoints only with matching native filename and header identity", () => {
    const { root, run } = setup();
    const id = "11111111-1111-4111-8111-111111111111";
    const parent = join(root, `2026-09-19T00-00-00-000Z_${id}.jsonl`);
    writeFileSync(parent, JSON.stringify({ type: "session", id }) + "\n");
    const legacy = new CheckpointStore(parent, join(root, "legacy")); stores.push(legacy);
    legacy.save(run, true); legacy.close();
    const verified = new CheckpointStore(parent, join(root, "legacy"), id); stores.push(verified);
    expect(verified.directory).toBe(legacy.directory);
    expect(verified.get(run.id)?.run.ownerSessionId).toBe(id);
    verified.close();
    writeFileSync(parent, JSON.stringify({ type: "session", id: "different-session" }) + "\n");
    const replacement = new CheckpointStore(parent, join(root, "legacy"), "different-session"); stores.push(replacement);
    expect(replacement.list()).toEqual([]);
  });

  it("does not attach ambiguous path-only legacy data to a new native identity", () => {
    const { root, store, run } = setup();
    store.save(run, true); store.close();
    const scoped = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints"), "session-A"); stores.push(scoped);
    expect(scoped.list()).toEqual([]);
    expect(readFileSync(join(store.directory, `${run.id}.json`), "utf8")).toContain(run.id);
  });
  it("atomically persists private snapshots and reopens interrupted work without launching anything", () => {
    const { root, store, run } = setup();
    run.tasks[0].state = "running"; run.tasks[0].changedPaths = ["src/a.ts"]; run.tasks[0].lastStep = "write";
    store.save(run, true);
    const path = join(store.directory, `${run.id}.json`);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(store.directory).mode & 0o777).toBe(0o700);
    expect(readdirSync(store.directory).some((file) => file.endsWith(".tmp"))).toBe(false);
    store.close();
    const next = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(next);
    const recovered = recoveredRun(next.get(run.id)!);
    expect(recovered.state).toBe("aborted");
    expect(recovered.tasks[0]).toMatchObject({ state: "aborted", changedPaths: ["src/a.ts"], lastStep: "write" });
    expect(recovered.tasks[0].error).toContain("Host interrupted");
    expect(next.get(run.id)!.run.state).toBe("running");
  });
  it("refuses a second live host and separates parent histories", () => {
    const { root, store } = setup();
    expect(() => new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints"))).toThrow(/live host/);
    const other = new CheckpointStore(join(root, "different.jsonl"), join(root, "checkpoints")); stores.push(other);
    expect(other.directory).not.toBe(store.directory);
  });
  it("retains receipt and successor identity so completion and resume are not replayed", () => {
    const { store, run } = setup(); store.save(run, true);
    store.markDelivered(run.id); store.markResumed(run.id, "run-successor"); store.save(run, true);
    expect(store.get(run.id)).toMatchObject({ delivered: true, resumedAs: "run-successor" });
    expect(() => store.markResumed(run.id, "run-duplicate")).toThrow(/Already resumed/);
    expect(JSON.parse(readFileSync(join(store.directory, `${run.id}.json`), "utf8")).resumedAs).toBe("run-successor");
  });
  it("rejects unsafe session paths and symlinks", () => {
    const { root, store } = setup(); const outside = join(root, "outside.jsonl"); writeFileSync(outside, "history");
    expect(() => store.validateSession(outside)).toThrow(/escaped/);
    const link = join(store.sessionsDirectory, "link.jsonl"); symlinkSync(outside, link);
    expect(() => store.validateSession(link)).toThrow();
    const safe = join(store.sessionsDirectory, "safe.jsonl"); writeFileSync(safe, "history"); store.validateSession(safe);
    expect(statSync(safe).mode & 0o777).toBe(0o600);
    const linkedRoot = join(root, "linked"); symlinkSync(store.directory, linkedRoot);
    expect(() => new CheckpointStore("parent", linkedRoot)).toThrow(/Unsafe/);
  });
  it("quarantines malformed checkpoints and bounds diagnostics to metadata", () => {
    const { root, store, run } = setup(); run.state = "failed"; run.tasks[0].state = "failed";
    run.tasks[0].error = "Child exceeded the 12-turn limit private instruction";
    run.tasks[0].output = "private output"; store.save(run, true);
    writeFileSync(join(store.directory, "run-corrupt.json"), "{", { mode: 0o600 }); store.close();
    const next = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(next);
    expect(next.warnings).toHaveLength(1);
    const diagnostics = diagnoseRun(run);
    expect(diagnostics.tasks[0].reason).toBe("turn_budget");
    expect(JSON.stringify(diagnostics)).not.toContain("private");
  });
  it.each([
    ["Cannot find package PRIVATE imported from PRIVATE", "initialization_dependency"],
    ["Launch slots exhausted", "launch_capacity"],
    ["429 rate limit PRIVATE", "provider_rate_limit"],
    ["usage limit reached PRIVATE", "provider_quota"],
    ["Claude CLI synthetic error: quota limit reached PRIVATE", "provider_quota"],
    ["quota exhausted (429 rate limit) PRIVATE", "provider_quota"],
    ["quota exceeded PRIVATE", "provider_quota"],
    ["usage limit reached (429) PRIVATE", "provider_quota"],
    ["Unsupported model/account PRIVATE", "provider_configuration"],
    ["Request payload too large PRIVATE", "context_budget"],
    ["fetch failed PRIVATE", "transport"],
    ["401 authentication PRIVATE", "provider_auth"],
  ])("classifies historical error %s without exporting provider payloads", (error, reason) => {
    const { run } = setup(); run.tasks[0].state = "failed"; run.tasks[0].error = error;
    const diagnostics = diagnoseRun(run);
    expect(diagnostics.tasks[0].reason).toBe(reason);
    expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE");
  });

  it("preserves Claude quota reset in status and gives content-free recovery in diagnostics", () => {
    const { root, store, run } = setup();
    run.harness = "claude-code"; run.model = "claude-code/claude-opus-5-6";
    run.state = "failed"; run.tasks[0].state = "failed";
    const error = "Claude CLI synthetic error: quota limit reached; resets Oct 7 at 5pm (America/New_York); PRIVATE";
    run.tasks[0].error = error; store.save(run, true); store.close();
    const reopened = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(reopened);
    const restored = reopened.get(run.id)!.run;
    expect(restored.tasks[0].error).toBe(error);
    const diagnostic = diagnoseRun(restored);
    expect(diagnostic.tasks[0]).toMatchObject({ state: "failed", reason: "provider_quota", recovery: expect.stringContaining("retry the same route only after the usage reset") });
    expect(JSON.stringify(diagnostic)).not.toMatch(/PRIVATE|Oct 7|America/);
    restored.harness = "pi";
    expect(diagnoseRun(restored).tasks[0]).not.toHaveProperty("recovery");
  });

  it.each(["medium", "high", "xhigh"])("keeps a Claude Code run's recorded %s effort through a reload and refuses a resume at any other effort", (effort) => {
    const { root, store, run } = setup();
    run.model = "claude-code/claude-sonnet-5-6"; run.harness = "claude-code"; run.thinkingLevel = effort;
    store.save(run, true); store.close();
    const reopened = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(reopened);
    expect(reopened.get(run.id)!.run.thinkingLevel).toBe(effort);
    const successor = (thinkingLevel: string) => ({ ...structuredClone(reopened.get(run.id)!.run), id: "run-successor", resumedFrom: run.id, thinkingLevel });
    for (const other of ["medium", "high", "xhigh"].filter((level) => level !== effort)) {
      expect(() => reopened.prepareResume(run.id, successor(other))).toThrow(/original route/);
    }
    expect(reopened.get(run.id)!.resumedAs).toBeUndefined();
    expect(reopened.get(run.id)!.pendingResume).toBeUndefined();
    reopened.prepareResume(run.id, successor(effort));
    expect(reopened.get("run-successor")!.run.thinkingLevel).toBe(effort);
  });

  it("enforces the bounded-resume contract at the reservation: once, same budget, same route", () => {
    const { store, run } = setup(); store.save(run, true);
    const successor = (overrides: Partial<typeof run> = {}) => ({ ...structuredClone(run), id: "run-successor", resumedFrom: run.id, ...overrides });
    // Each refusal happens before any reservation is written, so none burns the one resume.
    expect(() => store.prepareResume(run.id, successor({ resumedFrom: undefined }))).toThrow(/does not record the run it resumes/);
    expect(() => store.prepareResume(run.id, successor({ maxTurns: run.maxTurns + 1 }))).toThrow(/never raises the original turn or time budget/);
    expect(() => store.prepareResume(run.id, successor({ timeoutMs: run.timeoutMs + 1 }))).toThrow(/never raises/);
    expect(() => store.prepareResume(run.id, successor({ model: "xiaomi/mimo-v2.6-pro" }))).toThrow(/original route/);
    expect(() => store.prepareResume(run.id, successor({ thinkingLevel: "xhigh" }))).toThrow(/original route/);
    expect(() => store.prepareResume(run.id, successor({ harness: "claude-code" }))).toThrow(/original route/);
    expect(store.get(run.id)).toMatchObject({ resumedAs: undefined, pendingResume: undefined });
    store.prepareResume(run.id, successor({ maxTurns: run.maxTurns - 1 }));
    expect(store.get(run.id)!.resumedAs).toBe("run-successor");
    expect(store.get("run-successor")!.run.resumedFrom).toBe(run.id);
    // A second resume of the same run, and a resume of the resumed attempt, are both refused.
    expect(() => store.prepareResume(run.id, successor({ id: "run-again" }))).toThrow(/already resumed or reserved/);
    expect(() => store.prepareResume("run-successor", { ...successor({ id: "run-third" }), resumedFrom: "run-successor" })).toThrow(/already a resumed attempt of .* at most once/);
  });

  it("reports role, label and the explicit partial outcome in diagnostics without worker content", () => {
    const { run } = setup();
    Object.assign(run.tasks[0], { role: "reviewer", state: "failed", error: "Child exceeded the 12-turn limit", outcome: "partial", partialReason: "turn_budget", partialSummary: "Turn budget reached after 12/12 turns", resumedFrom: "run-before-task-1", output: "private output" });
    const [task] = diagnoseRun(run).tasks;
    expect(task).toMatchObject({ label: "one", role: "reviewer", state: "failed", reason: "turn_budget", outcome: "partial", partialReason: "turn_budget", resumedFrom: "run-before-task-1" });
    expect(JSON.stringify(task)).not.toContain("private");
  });

  it("recovers a write-ahead resume reservation without replaying either run", () => {
    const { root, store, run } = setup(); store.save(run, true);
    const successor = structuredClone(run); successor.id = "run-successor";
    const originalPath = join(store.directory, `${run.id}.json`);
    const original = JSON.parse(readFileSync(originalPath, "utf8"));
    original.pendingResume = successor.id;
    writeFileSync(originalPath, JSON.stringify(original), { mode: 0o600 });
    store.save(successor, true); store.close();
    const next = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(next);
    expect(next.get(run.id)).toMatchObject({ resumedAs: successor.id });
    expect(next.get(run.id)!.pendingResume).toBeUndefined();
    expect(recoveredRun(next.get(successor.id)!).state).toBe("aborted");
  });

  it("clears a reservation interrupted before its successor was committed", () => {
    const { root, store, run } = setup(); store.save(run, true);
    const path = join(store.directory, `${run.id}.json`);
    const original = JSON.parse(readFileSync(path, "utf8")); original.pendingResume = "run-never-created";
    writeFileSync(path, JSON.stringify(original), { mode: 0o600 }); store.close();
    const next = new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints")); stores.push(next);
    expect(next.get(run.id)!.resumedAs).toBeUndefined();
    expect(next.get(run.id)!.pendingResume).toBeUndefined();
  });

  it("fails closed while another host owns the atomic claim gate", () => {
    const { root, store } = setup(); store.close();
    mkdirSync(join(store.directory, ".claim"));
    expect(() => new CheckpointStore(join(root, "parent.jsonl"), join(root, "checkpoints"))).toThrow(/claim is busy/);
  });

  it("preserves in-memory checkpoint cache when prepareResume or markResumed fails on disk", () => {
    const { store, run } = setup();
    store.save(run, true);
    const successor = { ...structuredClone(run), id: "run-retry-succ", resumedFrom: run.id };
    const atomic = vi.spyOn(store as any, "atomic").mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    });
    try {
      expect(() => store.prepareResume(run.id, successor)).toThrow(/ENOSPC/);
      expect(store.get(run.id)!.pendingResume).toBeUndefined();
      expect(store.get(run.id)!.resumedAs).toBeUndefined();
    } finally {
      atomic.mockRestore();
    }
    const atomic2 = vi.spyOn(store as any, "atomic").mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    });
    try {
      expect(() => store.markResumed(run.id, "run-retry-succ")).toThrow(/ENOSPC/);
      expect(store.get(run.id)!.resumedAs).toBeUndefined();
    } finally {
      atomic2.mockRestore();
    }
    // Retry succeeds cleanly once disk space returns.
    store.prepareResume(run.id, successor);
    expect(store.get(run.id)!.resumedAs).toBe("run-retry-succ");
  });

  it("prunes only retained terminal snapshots and exclusive child sessions", () => {
    const { store, run } = setup(); run.state = "done"; run.tasks[0].state = "done";
    const session = join(store.sessionsDirectory, "old.jsonl"); writeFileSync(session, "history", { mode: 0o600 });
    for (let index = 0; index < 53; index++) {
      run.id = `run-retained-${index}`; run.tasks[0].sessionFile = index === 0 ? session : undefined; store.save(run, true);
    }
    expect(store.list()).toHaveLength(50);
    expect(readdirSync(store.sessionsDirectory)).not.toContain("old.jsonl");
  });
});
