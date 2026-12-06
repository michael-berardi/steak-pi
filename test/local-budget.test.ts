import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Coordinator } from "../src/subagents/coordinator.ts";
import { Scheduler } from "../src/subagents/scheduler.ts";
import { NoopSlots } from "../src/subagents/machine-slots.ts";
import { workerTurnBudget } from "../src/subagents/pi-worker.ts";
import {
  LOCAL_MIN_MAX_TURNS,
  LOCAL_MIN_TIMEOUT_MS,
  MAX_LOCAL_CONTINUATIONS,
  budgetFloorNote,
  normalizeDispatch,
} from "../src/subagents/policy.ts";
import { renderSubagentResult } from "../src/subagents/render.ts";
import { clampResumeBudget } from "../src/subagents/local-budget.ts";
import { MIN_RESUME_BUDGET_MS } from "../src/subagents/auto-resume.ts";
import { USAP_VERSION, emptyUsage, type RunRecord, type UsageTotals, type WorkerResult } from "../src/subagents/types.ts";

const LOCAL = "local/my-model";
const HOSTED = "anthropic/claude-sonnet-5-5";
const dirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function cwd(): string {
  const dir = mkdtempSync(join(tmpdir(), "steak-local-budget-"));
  dirs.push(dir);
  return dir;
}

function dispatch(model: string, budgets: { maxTurns?: number; timeoutMs?: number }): RunRecord {
  return normalizeDispatch({ goal: "g", tasks: [{ label: "a", task: "t" }], ...budgets }, cwd(), model, "medium");
}

describe("local route budget floors", () => {
  it("raises a local run's smaller asked budgets to the floor and records it", () => {
    const run = dispatch(LOCAL, { maxTurns: 16, timeoutMs: 900_000 });
    expect(run.maxTurns).toBe(LOCAL_MIN_MAX_TURNS);
    expect(run.timeoutMs).toBe(LOCAL_MIN_TIMEOUT_MS);
    expect(LOCAL_MIN_MAX_TURNS).toBe(96);
    expect(LOCAL_MIN_TIMEOUT_MS).toBe(60 * 60_000);
    expect(run.budgetFloor).toMatchObject({
      maxTurns: { asked: 16, applied: 96 },
      timeoutMs: { asked: 900_000, applied: 3_600_000 },
    });
    expect(run.budgetFloor!.reason).toContain(LOCAL);
    const note = budgetFloorNote(run.budgetFloor);
    expect(note).toContain("maxTurns 16 -> 96");
    expect(note).toContain("timeoutMs 900000 -> 3600000 (60 min)");
  });

  it("keeps larger explicit local budgets and records no floor", () => {
    const run = dispatch(LOCAL, { maxTurns: 200, timeoutMs: 2 * 60 * 60_000 });
    expect(run.maxTurns).toBe(200);
    expect(run.timeoutMs).toBe(2 * 60 * 60_000);
    expect(run.budgetFloor).toBeUndefined();
    expect(budgetFloorNote(run.budgetFloor)).toBe("");
  });

  it("raises only the budget that is below the floor", () => {
    const run = dispatch(LOCAL, { maxTurns: 300, timeoutMs: 600_000 });
    expect(run.maxTurns).toBe(300);
    expect(run.timeoutMs).toBe(LOCAL_MIN_TIMEOUT_MS);
    expect(run.budgetFloor).toMatchObject({ maxTurns: { asked: 300, applied: 300 }, timeoutMs: { asked: 600_000, applied: LOCAL_MIN_TIMEOUT_MS } });
    expect(budgetFloorNote(run.budgetFloor)).not.toContain("maxTurns");
  });

  it("a resume clamps to the checkpoint's budgets and records the clamped values as applied", () => {
    const run = dispatch(LOCAL, { maxTurns: 16, timeoutMs: 900_000 }); // floor: 96 turns, 60 min
    clampResumeBudget(run, { maxTurns: 48, timeoutMs: 30 * 60_000 });
    expect(run.maxTurns).toBe(48);
    expect(run.timeoutMs).toBe(30 * 60_000);
    expect(run.budgetFloor).toMatchObject({ maxTurns: { asked: 16, applied: 48 }, timeoutMs: { asked: 900_000, applied: 30 * 60_000 } });
    expect(budgetFloorNote(run.budgetFloor)).toContain("maxTurns 16 -> 48");
    expect(budgetFloorNote(run.budgetFloor)).toContain("timeoutMs 900000 -> 1800000 (30 min)");

    // A checkpoint from before the floor: nothing is raised any more, so no floor is recorded.
    const old = dispatch(LOCAL, { maxTurns: 16, timeoutMs: 900_000 });
    clampResumeBudget(old, { maxTurns: 16, timeoutMs: 900_000 });
    expect(old).toMatchObject({ maxTurns: 16, timeoutMs: 900_000 });
    expect(old.budgetFloor).toBeUndefined();
  });

  it("budgetFloorNote reports only axes where applied exceeds asked (mixed-axis clamp)", () => {
    // Resume asked maxTurns=120 (clamped down to 64 < asked) and timeoutMs=600_000 (raised to 30 min > asked).
    const turnsClamped = dispatch(LOCAL, { maxTurns: 120, timeoutMs: 600_000 });
    clampResumeBudget(turnsClamped, { maxTurns: 64, timeoutMs: 30 * 60_000 });
    expect(turnsClamped.budgetFloor).toMatchObject({
      maxTurns: { asked: 120, applied: 64 },
      timeoutMs: { asked: 600_000, applied: 30 * 60_000 },
    });
    const note1 = budgetFloorNote(turnsClamped.budgetFloor);
    expect(note1).toContain("timeoutMs 600000 -> 1800000 (30 min)");
    expect(note1).not.toContain("maxTurns");

    // Symmetric: maxTurns raised above asked, timeoutMs clamped below asked.
    const timeClamped = dispatch(LOCAL, { maxTurns: 16, timeoutMs: 90 * 60_000 });
    clampResumeBudget(timeClamped, { maxTurns: 48, timeoutMs: 30 * 60_000 });
    expect(timeClamped.budgetFloor).toMatchObject({
      maxTurns: { asked: 16, applied: 48 },
      timeoutMs: { asked: 90 * 60_000, applied: 30 * 60_000 },
    });
    const note2 = budgetFloorNote(timeClamped.budgetFloor);
    expect(note2).toContain("maxTurns 16 -> 48");
    expect(note2).not.toContain("timeoutMs");

    // Neither axis raised -> empty note.
    expect(budgetFloorNote({
      reason: "test",
      maxTurns: { asked: 64, applied: 48 },
      timeoutMs: { asked: 1000, applied: 1000 },
    })).toBe("");
  });

  it("leaves hosted routes untouched", () => {
    const run = dispatch(HOSTED, { maxTurns: 16, timeoutMs: 900_000 });
    expect(run.maxTurns).toBe(16);
    expect(run.timeoutMs).toBe(900_000);
    expect(run.budgetFloor).toBeUndefined();
    // A model id that only contains "local" is not the local provider.
    expect(dispatch("openrouter/local-ish", { maxTurns: 16 }).maxTurns).toBe(16);
  });
});

function usage(tokens: number): UsageTotals {
  return { ...emptyUsage(), input: tokens, totalTokens: tokens };
}

function runRecord(id: string, model: string, maxTurns: number, timeoutMs: number): RunRecord {
  return {
    version: USAP_VERSION, id, goal: id, constraints: [], cwd: "/tmp", model, thinkingLevel: "off",
    concurrency: 1, timeoutMs, maxTurns, background: true, state: "running", createdAt: Date.now(),
    tasks: [{
      id: `${id}-t1`, label: "leaf", task: "do", role: "worker", mayEdit: false, ownedPaths: [], allowBash: true,
      state: "queued", output: "", turns: 0, usage: emptyUsage(), relaySent: 0, relayReceived: 0, truncated: false,
    }],
    usage: emptyUsage(),
  };
}

const turnLimit = (turns: number): WorkerResult => ({
  state: "failed", output: "partial", turns, usage: usage(turns),
  error: `Child exceeded the ${turns}-turn limit; the partial report above is evidence, not acceptance`,
});

describe("local route continuation after a budget stop", () => {
  function turnBudgetCoordinator(session: boolean, budgets: number[], sessions: Array<string | undefined>, finishOn = Infinity) {
    return new Coordinator(async ({ run, task, onProgress }) => {
      const budget = workerTurnBudget(run);
      budgets.push(budget);
      sessions.push(task.sessionFile);
      if (session) onProgress({ sessionFile: "/tmp/local-worker.jsonl" });
      return budgets.length >= finishOn ? { state: "done", output: "finished", turns: 3, usage: usage(3) } : turnLimit(budget);
    }, { scheduler: new Scheduler(1), machineSlots: new NoopSlots() });
  }

  it("continues a local turn-budget stop in the same session up to the limit with a fresh allowance each time", async () => {
    const budgets: number[] = [];
    const sessions: Array<string | undefined> = [];
    const coordinator = turnBudgetCoordinator(true, budgets, sessions);
    coordinator.start(runRecord("local-turns", LOCAL, 4, 30 * 60_000));
    const settled = await coordinator.wait("local-turns", "all");
    expect(MAX_LOCAL_CONTINUATIONS).toBe(2);
    // Original attempt plus two continuations, each with a fresh 4-turn allowance.
    expect(budgets).toEqual([4, 4, 4]);
    expect(sessions).toEqual([undefined, "/tmp/local-worker.jsonl", "/tmp/local-worker.jsonl"]);
    const task = settled.tasks[0];
    expect(task.continuations).toBe(2);
    expect(task.continuationReasons).toEqual(["turn_budget after 4 turns", "turn_budget after 8 turns"]);
    expect(task.turns).toBe(12);
    expect(task.state).toBe("failed");
    expect(task.partialReason).toBe("turn_budget");
    expect(task.partialSummary).toContain("12/12 turns");
    expect(task.autoResumes).toBeUndefined();
    await coordinator.shutdown();
  });

  it("finishes after a continuation and shows it in status", async () => {
    const budgets: number[] = [];
    const coordinator = turnBudgetCoordinator(true, budgets, [], 2);
    coordinator.start(runRecord("local-done", LOCAL, 4, 30 * 60_000));
    const settled = await coordinator.wait("local-done", "all");
    expect(budgets).toEqual([4, 4]);
    expect(settled.tasks[0].state).toBe("done");
    expect(settled.tasks[0].continuations).toBe(1);
    expect(settled.tasks[0].turns).toBe(7);
    const rendered = renderSubagentResult({ details: { run: { ...settled, runId: settled.id } } }, { expanded: true }).render(160).join("\n");
    expect(rendered).toContain("continued 1x (turn_budget after 4 turns)");
    await coordinator.shutdown();
  });

  it("a transient failure on the turn that used the last of the allowance continues after backoff like a turn-budget stop", async () => {
    vi.useFakeTimers();
    const budgets: number[] = [];
    const coordinator = new Coordinator(async ({ run, onProgress }) => {
      const budget = workerTurnBudget(run);
      budgets.push(budget);
      onProgress({ sessionFile: "/tmp/local-worker.jsonl" });
      if (budgets.length === 1) return { state: "failed", output: "partial", turns: budget, usage: usage(budget), error: "Connection error." };
      return { state: "done", output: "finished", turns: 2, usage: usage(2) };
    }, { scheduler: new Scheduler(1), machineSlots: new NoopSlots() });
    coordinator.start(runRecord("local-transient-limit", LOCAL, 4, 30 * 60_000));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(budgets).toEqual([4]); // still waiting out the 10 s network-drop backoff
    await vi.advanceTimersByTimeAsync(1);
    const settled = await coordinator.wait("local-transient-limit", "all");
    expect(budgets).toEqual([4, 4]);
    expect(settled.tasks[0].state).toBe("done");
    expect(settled.tasks[0].continuations).toBe(1);
    expect(settled.tasks[0].continuationReasons).toEqual(["turn_budget after 4 turns"]);
    expect(settled.tasks[0].autoResumes).toBeUndefined();
    await coordinator.shutdown();
  });

  it("transientAtLimit scales backoff with prior transient attempts and stops once MAX_AUTO_RESUMES is reached", async () => {
    // 1) One prior transient auto-resume -> transientAtLimit uses attempt 1's 30 s delay, not attempt 0's 10 s.
    vi.useFakeTimers();
    const budgets: number[] = [];
    const coordinator = new Coordinator(async ({ run, onProgress }) => {
      const budget = workerTurnBudget(run);
      budgets.push(budget);
      onProgress({ sessionFile: "/tmp/local-worker.jsonl" });
      if (budgets.length === 1) return { state: "failed", output: "partial", turns: 2, usage: usage(2), error: "Connection error." };
      if (budgets.length === 2) return { state: "failed", output: "partial", turns: budget, usage: usage(budget), error: "Connection error." };
      return { state: "done", output: "finished", turns: 1, usage: usage(1) };
    }, { scheduler: new Scheduler(1), machineSlots: new NoopSlots() });
    coordinator.start(runRecord("local-transient-backoff", LOCAL, 4, 30 * 60_000));
    await vi.advanceTimersByTimeAsync(10_000); // first auto-resume completes, hits transientAtLimit on attempt 1
    expect(budgets).toEqual([4, 2]);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(budgets).toEqual([4, 2]); // still waiting out attempt 1's 30 s delay
    await vi.advanceTimersByTimeAsync(1);
    const settled = await coordinator.wait("local-transient-backoff", "all");
    expect(budgets).toEqual([4, 2, 4]);
    expect(settled.tasks[0].state).toBe("done");
    expect(settled.tasks[0].autoResumes).toHaveLength(1);
    expect(settled.tasks[0].continuations).toBe(1);
    await coordinator.shutdown();

    // 2) Two prior transient auto-resumes -> attempt - budgetContinuations === MAX_AUTO_RESUMES, so transientAtLimit does not continue.
    const exhaustedBudgets: number[] = [];
    const exhausted = new Coordinator(async ({ run, onProgress }) => {
      const budget = workerTurnBudget(run);
      exhaustedBudgets.push(budget);
      onProgress({ sessionFile: "/tmp/local-worker.jsonl" });
      if (exhaustedBudgets.length < 3) return { state: "failed", output: "partial", turns: 1, usage: usage(1), error: "Connection error." };
      return { state: "failed", output: "partial", turns: budget, usage: usage(budget), error: "Connection error." };
    }, { scheduler: new Scheduler(1), machineSlots: new NoopSlots() });
    exhausted.start(runRecord("local-transient-cap", LOCAL, 4, 30 * 60_000));
    await vi.advanceTimersByTimeAsync(10_000 + 30_000);
    const failed = await exhausted.wait("local-transient-cap", "all");
    expect(exhaustedBudgets).toEqual([4, 3, 2]);
    expect(failed.tasks[0].state).toBe("failed");
    expect(failed.tasks[0].autoResumes).toHaveLength(2);
    expect(failed.tasks[0].continuations).toBeUndefined();
    await exhausted.shutdown();
  });

  it("transientAtLimit requires remainingRunBudgetMs >= delayMs + MIN_RESUME_BUDGET_MS", async () => {
    const budgets: number[] = [];
    const coordinator = new Coordinator(async ({ run, onProgress }) => {
      const budget = workerTurnBudget(run);
      budgets.push(budget);
      onProgress({ sessionFile: "/tmp/local-worker.jsonl" });
      return { state: "failed", output: "partial", turns: budget, usage: usage(budget), error: "Connection error." };
    }, { scheduler: new Scheduler(1), machineSlots: new NoopSlots() });
    // Enough for MIN_RESUME_BUDGET_MS alone, but short of delayMs (10 s) + MIN_RESUME_BUDGET_MS.
    coordinator.start(runRecord("local-transient-tight", LOCAL, 4, MIN_RESUME_BUDGET_MS + 5_000));
    const settled = await coordinator.wait("local-transient-tight", "all");
    expect(budgets).toEqual([4]);
    expect(settled.tasks[0].state).toBe("failed");
    expect(settled.tasks[0].continuations).toBeUndefined();
    expect(settled.tasks[0].error).toMatch(/exhausted the 4-turn limit; automatic resume refused after Connection error/);
    await coordinator.shutdown();
  });

  it("cancelling during transientAtLimit backoff stops without starting the continuation", async () => {
    vi.useFakeTimers();
    const budgets: number[] = [];
    const coordinator = new Coordinator(async ({ run, onProgress }) => {
      const budget = workerTurnBudget(run);
      budgets.push(budget);
      onProgress({ sessionFile: "/tmp/local-worker.jsonl" });
      return { state: "failed", output: "partial", turns: budget, usage: usage(budget), error: "Connection error." };
    }, { scheduler: new Scheduler(1), machineSlots: new NoopSlots() });
    coordinator.start(runRecord("local-transient-abort", LOCAL, 4, 30 * 60_000));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(budgets).toEqual([4]);
    coordinator.cancel("local-transient-abort");
    const settled = await coordinator.wait("local-transient-abort", "all");
    expect(budgets).toEqual([4]);
    expect(settled.tasks[0].state).toBe("aborted");
    expect(settled.tasks[0].continuations).toBeUndefined();
    await coordinator.shutdown();
  });

  it("a hosted transient failure at the turn limit still ends with the refused auto-resume", async () => {
    const coordinator = new Coordinator(async ({ run, onProgress }) => {
      onProgress({ sessionFile: "/tmp/hosted-worker.jsonl" });
      const budget = workerTurnBudget(run);
      return { state: "failed", output: "partial", turns: budget, usage: usage(budget), error: "Connection error." };
    }, { scheduler: new Scheduler(1), machineSlots: new NoopSlots() });
    coordinator.start(runRecord("hosted-transient-limit", HOSTED, 4, 30 * 60_000));
    const settled = await coordinator.wait("hosted-transient-limit", "all");
    expect(settled.tasks[0].state).toBe("failed");
    expect(settled.tasks[0].continuations).toBeUndefined();
    expect(settled.tasks[0].error).toMatch(/exhausted the 4-turn limit; automatic resume refused after Connection error/);
    await coordinator.shutdown();
  });

  it("does not continue a hosted turn-budget stop", async () => {
    const budgets: number[] = [];
    const coordinator = turnBudgetCoordinator(true, budgets, []);
    coordinator.start(runRecord("hosted-turns", HOSTED, 4, 30 * 60_000));
    const settled = await coordinator.wait("hosted-turns", "all");
    expect(budgets).toEqual([4]);
    expect(settled.tasks[0].continuations).toBeUndefined();
    expect(settled.tasks[0].partialReason).toBe("turn_budget");
    await coordinator.shutdown();
  });

  it("does not continue a local turn-budget stop without a persisted session", async () => {
    const budgets: number[] = [];
    const coordinator = turnBudgetCoordinator(false, budgets, []);
    coordinator.start(runRecord("local-nosession", LOCAL, 4, 30 * 60_000));
    const settled = await coordinator.wait("local-nosession", "all");
    expect(budgets).toEqual([4]);
    expect(settled.tasks[0].continuations).toBeUndefined();
    await coordinator.shutdown();
  });

  it("does not continue when less than the minimum resume budget is left", async () => {
    const budgets: number[] = [];
    const coordinator = turnBudgetCoordinator(true, budgets, []);
    coordinator.start(runRecord("local-short", LOCAL, 4, 60_000));
    const settled = await coordinator.wait("local-short", "all");
    expect(budgets).toEqual([4]);
    expect(settled.tasks[0].continuations).toBeUndefined();
    await coordinator.shutdown();
  });

  function deadlineCoordinator(session: boolean, calls: { count: number; aborted: number }) {
    return new Coordinator(async ({ signal, onProgress }) => {
      calls.count += 1;
      if (session) onProgress({ sessionFile: "/tmp/local-worker.jsonl" });
      onProgress({ turns: 5 });
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      calls.aborted += 1;
      return { state: "timed_out", output: "partial", turns: 5, usage: usage(5), error: "Run deadline exceeded" };
    }, { scheduler: new Scheduler(1), machineSlots: new NoopSlots() });
  }

  it("extends a local run's deadline for a running worker with a session, up to the limit, without restarting it", async () => {
    vi.useFakeTimers();
    const calls = { count: 0, aborted: 0 };
    const coordinator = deadlineCoordinator(true, calls);
    const timeoutMs = 10 * 60_000;
    coordinator.start(runRecord("local-time", LOCAL, 96, timeoutMs));
    await vi.advanceTimersByTimeAsync(timeoutMs);
    let task = coordinator.snapshot("local-time")!.tasks[0];
    expect(task.state).toBe("running");
    expect(task.continuations).toBe(1);
    expect(task.continuationReasons).toEqual(["time_budget after 5 turns"]);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    task = coordinator.snapshot("local-time")!.tasks[0];
    expect(task.state).toBe("running");
    expect(task.continuations).toBe(2);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    const settled = await coordinator.wait("local-time", "all");
    expect(calls).toEqual({ count: 1, aborted: 1 });
    expect(settled.tasks[0].state).toBe("timed_out");
    expect(settled.tasks[0].partialReason).toBe("time_budget");
    expect(settled.tasks[0].continuations).toBe(2);
    await coordinator.shutdown();
  });

  it("stops a hosted or session-less worker at the deadline as before", async () => {
    vi.useFakeTimers();
    for (const [id, model, session] of [["hosted-time", HOSTED, true], ["local-time-nosession", LOCAL, false]] as const) {
      const calls = { count: 0, aborted: 0 };
      const coordinator = deadlineCoordinator(session, calls);
      coordinator.start(runRecord(id, model, 96, 10 * 60_000));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const settled = await coordinator.wait(id, "all");
      expect(settled.tasks[0].state, id).toBe("timed_out");
      expect(settled.tasks[0].continuations, id).toBeUndefined();
      expect(calls.aborted, id).toBe(1);
      await coordinator.shutdown();
    }
  });
});
