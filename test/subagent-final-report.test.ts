import { describe, expect, it } from "vitest";
import { buildPiWorkerSystemPrompt } from "../src/subagents/pi-worker.ts";
import { SubagentCoordinator, workerJournal } from "../src/subagents/coordinator.ts";
import { renderCompletionMessage, renderRunProgress, renderRunResult } from "../extensions/ultraterm-subagents.ts";
import { TURN_BUDGET_NOTICE_REMAINING, turnBudgetNotice, turnBudgetNoticeAt, turnBudgetPromptLine } from "../src/subagents/turn-budget.ts";
import { USAP_VERSION, emptyUsage, type RunRecord, type TaskRecord } from "../src/subagents/types.ts";
import { NoopSlots } from "../src/subagents/machine-slots.ts";

function fixture(): RunRecord {
  const task: TaskRecord = {
    id: "report-task", label: "report", task: "Edit owned file", role: "worker",
    mayEdit: true, ownedPaths: ["/repo/owned.ts"], allowBash: false,
    state: "queued", output: "", turns: 0, usage: emptyUsage(),
    relaySent: 0, relayReceived: 0, truncated: false,
  };
  return {
    version: USAP_VERSION, id: "report-run", goal: "report", constraints: [], cwd: "/repo",
    model: "test/model", thinkingLevel: "low", concurrency: 1, timeoutMs: 10_000, maxTurns: 64,
    background: false, state: "running", createdAt: 1, tasks: [task], usage: emptyUsage(),
  };
}

describe("guaranteed final reports", () => {
  it("settles turn exhaustion with incomplete status and the worker edit journal", async () => {
    const coordinator = new SubagentCoordinator(async ({ task }) => {
      const journal = workerJournal(task);
      journal.changedPaths.add("/repo/owned.ts");
      journal.lastStep = "edit";
      return { state: "failed", error: "Child exceeded the 12-turn limit", output: "", turns: 12, usage: emptyUsage() };
    }, { machineSlots: new NoopSlots() });
    coordinator.start(fixture());
    const result = (await coordinator.wait("report-run", "all")).tasks[0];
    expect(result.output).toContain("Status: incomplete: turn budget exhausted");
    expect(result.output).toContain('Changed paths: ["/repo/owned.ts"]');
    expect(result.output).toContain("last step: edit");
    await coordinator.shutdown();
  });

  it("synthesizes cancellation output even when the worker throws", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const coordinator = new SubagentCoordinator(async ({ task, signal }) => {
      workerJournal(task).changedPaths.add("/repo/owned.ts");
      workerJournal(task).lastStep = "write";
      started();
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      throw new Error("unreachable");
    }, { machineSlots: new NoopSlots() });
    coordinator.start(fixture());
    await ready;
    coordinator.cancel("report-run");
    const result = (await coordinator.wait("report-run", "all")).tasks[0];
    expect(result.output).toContain("Status: incomplete:");
    expect(result.output).toContain("cancelled");
    expect(result.output).toContain('Changed paths: ["/repo/owned.ts"]');
    expect(result.output).not.toContain("(no output)");
    await coordinator.shutdown();
  });

  it.each([false, true])("states the exact toolset for allowBash=%s", (allowBash) => {
    const run = fixture();
    run.tasks[0].allowBash = allowBash;
    expect(buildPiWorkerSystemPrompt(run, run.tasks[0])).toContain(allowBash
      ? "Toolset: bash available (unsandboxed); stay within owned paths."
      : "Toolset: no shell tool; run tests/typechecks only if the task grants bash — otherwise report and let the parent validate.");
  });
});

describe("turn budget notices and prompt guidance", () => {
  it("uses singular/plural grammar and sensible low-budget guidance", () => {
    expect(turnBudgetNotice(1)).toContain("only 1 assistant request remains.");
    expect(turnBudgetNotice(2)).toContain("only 2 assistant requests remain.");
    expect(turnBudgetNotice(0)).toContain("only 1 assistant request remains.");
    expect(turnBudgetNotice(Number.NaN)).toContain("only 1 assistant request remains.");

    expect(turnBudgetNoticeAt(64)).toBe(64 - TURN_BUDGET_NOTICE_REMAINING);
    expect(turnBudgetNoticeAt(1)).toBe(1);
    expect(turnBudgetNoticeAt(Number.NaN)).toBe(1);

    const oneTurn = turnBudgetPromptLine(1);
    expect(oneTurn).toContain("at most 1 assistant request (");
    expect(oneTurn).not.toContain("1 assistant requests");
    expect(oneTurn).not.toContain("when about 2 remain");
    expect(oneTurn).toContain("Use this request directly");

    const twoTurns = turnBudgetPromptLine(2);
    expect(twoTurns).toContain("at most 2 assistant requests (");
    expect(twoTurns).not.toContain("when about 2 remain");
    expect(twoTurns).toContain("Use these requests directly");

    const normal = turnBudgetPromptLine(64);
    expect(normal).toContain("at most 64 assistant requests");
    expect(normal).toContain(`when about ${TURN_BUDGET_NOTICE_REMAINING} remain`);
  });
});

describe("aggregate run report and completion message quality", () => {
  it("surfaces failures plainly at the top even when earlier outputs truncate the aggregate report", () => {
    const run = fixture();
    run.state = "failed";
    run.tasks = [
      { ...run.tasks[0], id: "t1", label: "large-ok", state: "done", output: "x".repeat(4_000), turns: 2, toolErrors: 1 },
      { ...run.tasks[0], id: "t2", label: "compile-fail", state: "failed", error: "tsc exited 2 in src/app.ts", note: "retained edit journal", output: "partial", turns: 3, toolErrors: 2 },
      { ...run.tasks[0], id: "t3", label: "slow-leaf", state: "timed_out", error: "run timeout exceeded", output: "", turns: 4 },
    ];
    const progress = renderRunProgress(run);
    expect(progress).toContain("1 failed");
    expect(progress).toContain("1 timed out");

    // Even under a tight limit where task #2 and #3 blocks are truncated, their failures remain visible.
    const truncated = renderRunResult(run, 600);
    expect(truncated.length).toBeLessThanOrEqual(600);
    expect(truncated).toContain("Failures (2):");
    expect(truncated).toContain("[compile-fail] failed (tsc exited 2 in src/app.ts)");
    expect(truncated).toContain("[slow-leaf] timed_out (run timeout exceeded)");
    expect(truncated).toContain("[Aggregate content truncated;");

    const full = renderRunResult(run);
    expect(full).toContain("1 tool error");
    expect(full).not.toContain("1 tool errors");
    expect(full).toContain("2 tool errors");
    expect(full).toContain("error: tsc exited 2 in src/app.ts\nnote: retained edit journal");

    const completion = renderCompletionMessage(run);
    expect(completion).toContain('t2=failed("compile-fail": tsc exited 2 in src/app.ts)');
    expect(completion).toContain('t3=timed_out("slow-leaf": run timeout exceeded)');
    expect(completion).not.toContain("x".repeat(50));
  });
});
