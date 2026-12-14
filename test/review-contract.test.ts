import { describe, expect, it } from "vitest";
import { buildClaudeWorkerPrompt } from "../src/subagents/claude-worker.ts";
import { buildPiWorkerSystemPrompt } from "../src/subagents/pi-worker.ts";
import { REVIEW_CONTRACT_HEADING, reviewContractLines } from "../src/subagents/review-contract.ts";
import { emptyUsage, USAP_VERSION, type RunRecord, type TaskRecord } from "../src/subagents/types.ts";

// Every fixture here is synthetic: the prompt builders are pure functions and
// nothing spawns a model, a CLI or a shell.

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    version: USAP_VERSION, id: "run-review-contract", goal: "Review the finished change", constraints: [],
    cwd: "/repo", model: "claude-code/claude-opus-5-5", harness: "claude-code", thinkingLevel: "xhigh",
    concurrency: 1, timeoutMs: 60_000, maxTurns: 8, background: false, state: "running",
    createdAt: 0, tasks: [], usage: emptyUsage(), ...overrides,
  };
}

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "run-review-contract-task-1", label: "Review the guard", task: "Review the shipped regex against the staged evidence.",
    role: "reviewer", mayEdit: false, ownedPaths: [], allowBash: false, state: "running", output: "",
    turns: 0, usage: emptyUsage(), relaySent: 0, relayReceived: 0, truncated: false, ...overrides,
  };
}

const REQUIRED = [REVIEW_CONTRACT_HEADING, "Changed-code diff at the pinned commit", "git show <pinned>^..<pinned>",
  "clean read-only worktree", "BOTH directions", "must be flagged", "must not be",
  "A validator without both-direction probes is unreviewed", "missing changed-code diff at the pinned commit"];

describe("read-only review contract (synthetic)", () => {
  it("is assembled into the Claude reviewer prompt even when the requesting worker scoped the contract to its evidence bundle", () => {
    const prompt = buildClaudeWorkerPrompt(
      run({ contract: "The evidence bundle is authoritative; do not read the repository." }),
      task({ allowBash: true }), // a shell request is still withheld from a read-only reviewer
    );
    for (const required of REQUIRED) expect(prompt).toContain(required);
    expect(prompt).toMatch(/May use bash: no/);
  });

  it("is assembled into the Pi reviewer prompt the same way", () => {
    const prompt = buildPiWorkerSystemPrompt(
      run({ harness: "pi", model: "opencode-go/deepseek-v4.1-flash" }),
      task({ allowBash: false }),
    );
    for (const required of REQUIRED) expect(prompt).toContain(required);
  });

  it("adds nothing to workers, scouts or an explicitly editable reviewer", () => {
    for (const leaf of [task({ role: "worker", mayEdit: true, allowBash: true }), task({ role: "scout" }),
      task({ role: "reviewer", mayEdit: true })]) {
      expect(reviewContractLines(leaf)).toEqual([]);
      expect(buildClaudeWorkerPrompt(run(), leaf)).not.toContain(REVIEW_CONTRACT_HEADING);
      expect(buildPiWorkerSystemPrompt(run(), leaf)).not.toContain(REVIEW_CONTRACT_HEADING);
    }
  });

  it("fails closed on a missing or malformed mayEdit, like the shell policy", () => {
    for (const mayEdit of [undefined, false, "true", 1, null] as unknown as boolean[]) {
      expect(reviewContractLines({ role: " reviewer\n", mayEdit })).toContain(REVIEW_CONTRACT_HEADING);
    }
  });
});
