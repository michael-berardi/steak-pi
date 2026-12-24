import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Coordinator, workerJournal } from "../src/subagents/coordinator.ts";
import { Scheduler } from "../src/subagents/scheduler.ts";
import { NoopSlots } from "../src/subagents/machine-slots.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertClaudeSubscriptionStatus,
  buildClaudeWorkerContinuationPrompt,
  buildClaudeWorkerPrompt,
  claudeUsage,
  claudeWorkerArgs,
  claudeWorkerEnv,
  CLAUDE_CODE_WORKER_ENV,
  CLAUDE_CODE_ALLOWED_TOOLS,
  CLAUDE_CODE_MODEL,
  CLAUDE_CODE_ROUTE,
  createClaudeWorkerRunner,
  parseClaudeStreamLine,
  type ClaudeSpawnHandle,
} from "../src/subagents/claude-worker.ts";
import { ClaudeCodeEffortError } from "../src/subagents/claude-code-models.ts";
import { diagnoseRun } from "../src/subagents/checkpoints.ts";
import { TEAM_REGISTRY, stageClaudeHome } from "./helpers/claude-registry-fixture.ts";
import { emptyUsage, USAP_VERSION, type RunRecord, type TaskRecord, type WorkerProgress, type WorkerRunner } from "../src/subagents/types.ts";

const OUTPUT_LIMIT = 20_000;

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    version: USAP_VERSION, id: "run-claude-test", goal: "Inspect the leaf", constraints: ["No writes"],
    cwd: "/repo", model: CLAUDE_CODE_ROUTE, harness: "claude-code", thinkingLevel: "medium",
    concurrency: 1, timeoutMs: 60_000, maxTurns: 8, background: false, state: "running",
    createdAt: 0, tasks: [], usage: emptyUsage(), ...overrides,
  };
}

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "run-claude-test-task-1", label: "Inspect", task: "Report the routing entrypoint", role: "scout",
    mayEdit: false, ownedPaths: [], allowBash: false, state: "running", output: "",
    turns: 0, usage: emptyUsage(), relaySent: 0, relayReceived: 0, truncated: false, ...overrides,
  };
}

class FakeClaudeProcess implements ClaudeSpawnHandle {
  private static nextPid = 4200;
  pid = FakeClaudeProcess.nextPid++;
  exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
  errorListeners: Array<(error: Error) => void> = [];
  stdoutListeners: Array<(chunk: string) => void> = [];
  stderrListeners: Array<(chunk: string) => void> = [];
  stdinChunks: string[] = [];
  stdinEnded = false;
  signals: string[] = [];

  onExit(listener: (code: number | null, signal: string | null) => void) { this.exitListeners.push(listener); }
  onError(listener: (error: Error) => void) { this.errorListeners.push(listener); }
  onStdout(listener: (chunk: string) => void) { this.stdoutListeners.push(listener); }
  onStderr(listener: (chunk: string) => void) { this.stderrListeners.push(listener); }
  writeStdin(text: string) { this.stdinChunks.push(text); }
  endStdin() { this.stdinEnded = true; }
  kill(signal?: string) {
    this.signals.push(signal ?? "SIGTERM");
    if (signal === "SIGKILL") queueMicrotask(() => this.exit(null, "SIGKILL"));
    return true;
  }

  stdout(chunk: string) { for (const listener of this.stdoutListeners) listener(chunk); }
  stderr(chunk: string) { for (const listener of this.stderrListeners) listener(chunk); }
  exit(code: number | null = 0, signal: string | null = null) { for (const listener of this.exitListeners) listener(code, signal); }
  fail(error: Error) { for (const listener of this.errorListeners) listener(error); }
}

let messageSequence = 0;
function line(value: unknown): string {
  const record = value as { type?: string; message?: object };
  if (record?.type === "assistant" && record.message) {
    value = { ...record, message: { id: `test-message-${++messageSequence}`, model: CLAUDE_CODE_MODEL, ...record.message } };
  }
  return `${JSON.stringify(value)}\n`;
}

function successResult(text: string, usage: Record<string, number>, cost = 0.42): string {
  return line({
    type: "result", subtype: "success", is_error: false, result: text,
    usage: { input_tokens: usage.input ?? 0, output_tokens: usage.output ?? 0,
      cache_read_input_tokens: usage.cacheRead ?? 0, cache_creation_input_tokens: usage.cacheWrite ?? 0 },
    total_cost_usd: cost, num_turns: 1, modelUsage: { [CLAUDE_CODE_MODEL]: {} },
  });
}

interface SpawnRecord { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; child: FakeClaudeProcess }

/** Injected fake harness: scripts the synthetic process events. Never real inference. */
function fakeSpawn(script: (child: FakeClaudeProcess) => void): { spawn: NonNullable<Parameters<typeof createClaudeWorkerRunner>[0]>["spawn"]; calls: SpawnRecord[] } {
  const calls: SpawnRecord[] = [];
  return {
    calls,
    spawn: ({ command, args, env, cwd }) => {
      const child = new FakeClaudeProcess();
      calls.push({ command, args, env, cwd, child });
      queueMicrotask(() => script(child));
      return child;
    },
  };
}

const runnerOptions = (spawn: unknown, abortGraceMs = 20) =>
  ({ spawn: spawn as NonNullable<Parameters<typeof createClaudeWorkerRunner>[0]>["spawn"], abortGraceMs }) as Parameters<typeof createClaudeWorkerRunner>[0];

describe("claude-code worker CLI surface", () => {
  it("synthetic: native image prompt names the staged Read contract, not inline attachments", () => {
    const selected = run({ selection: { provider: "claude-code", modelId: CLAUDE_CODE_MODEL, source: "override", harness: "claude-code", images: true, tools: true } });
    expect(buildClaudeWorkerPrompt(selected, task())).toContain("Image inspection uses native Read on image files staged under the run cwd");
    expect(buildClaudeWorkerPrompt(selected, task())).toContain("inline attachments and image relay are unsupported");
  });

  it("synthetic: a long run streaming more than one frame's worth of complete frames is not killed by the frame bound", async () => {
    const { spawn, calls } = fakeSpawn((child) => {
      // 12 MiB of complete (newline-terminated) system frames: well past the old 8 MiB whole-run cap, each frame small.
      const frame = JSON.stringify({ type: "system", subtype: "status", padding: "x".repeat(64 * 1024) }) + "\n";
      for (let i = 0; i < 192; i++) child.stdout(frame);
      child.stdout(successResult("long run done", {})); child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.error ?? "").not.toMatch(/MiB/);
    expect(calls[0].child.signals).not.toContain("SIGKILL");
  });

  it.each(["stdout", "stderr"])("synthetic: %s diagnostic bound terminates the owned child", async (stream) => {
    const { spawn, calls } = fakeSpawn((child) => {
      if (stream === "stdout") child.stdout("x".repeat(8 * 1024 * 1024 + 1));
      else child.stderr("x".repeat(64_001));
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(stream === "stdout" ? /8 MiB frame bound/ : /bounded diagnostic limit/);
    expect(calls[0].child.signals).toContain("SIGKILL");
    expect(result.output).toBe("");
  });

  it.each([
    ["You have hit your session limit; resets 11pm (America/Port-au-Prince) secret-token", undefined, /quota limit reached; resets 11pm \(America\/Port-au-Prince\)/],
    ["resets 1pm (Etc/GMT+3) secret-token", "usage_limit_reached", /quota limit reached; resets 1pm \(Etc\/GMT\+3\)/],
    ["fetch failed secret-token", undefined, /transport failure/],
    ["unrecognized secret-token", undefined, /unrecognized CLI error/],
  ])("synthetic: error results retain only bounded safe cause for %s", async (text, error, expected) => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ type: "result", subtype: "error_during_execution", is_error: true, result: text, error, modelUsage: { [CLAUDE_CODE_MODEL]: {} } }));
      child.exit();
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed"); expect(result.error).toMatch(expected);
    expect(result.error).not.toContain("secret-token"); expect(result.output).toBe("");
    const diagnosed = diagnoseRun(run({ tasks: [task({ state: "failed", error: result.error })] })).tasks[0];
    expect(diagnosed.reason).toBe(text.includes("fetch failed") ? "transport" : text.includes("unrecognized") ? "worker_failure" : "provider_quota");
  });

  it("synthetic: read-only reviewers never get Bash even when requested, including resumed sessions", async () => {
    const reviewer = task({ role: "reviewer", allowBash: true });
    for (const resumed of [false, true]) {
      const leaf = { ...reviewer, ...(resumed ? { claudeSessionId: "0b5e1c2a-1111-4222-8333-944455556666" } : {}) };
      const { spawn, calls } = fakeSpawn((child) => { child.stdout(successResult("review complete", {})); child.exit(); });
      const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: leaf, signal: new AbortController().signal, onProgress: () => {} });
      expect(calls[0].args[calls[0].args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
      expect(calls[0].args).not.toContain("--allowedTools");
      expect(calls[0].child.stdinChunks.join("")).toContain("claude-review-shell-suppressed");
      expect(result.output).toContain("claude-review-shell-suppressed");
      expect(result.output).toContain("review complete");
      expect(result.state).toBe("done");
    }
    expect(claudeWorkerArgs(8, { role: "worker", allowBash: true })).toContain("Bash");
    expect(claudeWorkerArgs(8, { role: "reviewer", mayEdit: true, ownedPaths: ["/repo/owned"], allowBash: true })).toContain("Bash");
  });

  it("admits only an existing first-party subscription login", () => {
    const status = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "pro" };
    expect(() => assertClaudeSubscriptionStatus(status)).not.toThrow();
    for (const bad of [null, {}, { ...status, loggedIn: false }, { ...status, authMethod: "api_key" }, { ...status, apiProvider: "bedrock" }, { ...status, subscriptionType: null }]) {
      expect(() => assertClaudeSubscriptionStatus(bad)).toThrow(/subscription/);
    }
  });

  it("never reports success after a result followed by a failed exit or incomplete frame", async () => {
    for (const tail of ["failed-exit", "incomplete"]) {
      const { spawn } = fakeSpawn((child) => {
        child.stdout(successResult("report", { input: 1 }));
        if (tail === "incomplete") child.stdout('{"type":');
        child.exit(tail === "failed-exit" ? 9 : 0);
      });
      const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress: () => {} });
      expect(result.state).toBe("failed");
    }
  });

  it("does not duplicate final text and carries explicit truncation", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ type: "assistant", message: { content: [{ type: "text", text: "report" }] } }));
      child.stdout(successResult("z".repeat(OUTPUT_LIMIT + 1), {})); child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(result.state).toBe("done"); expect(result.truncated).toBe(true);
    expect(result.output).not.toContain("report"); expect(result.output.length).toBeLessThanOrEqual(OUTPUT_LIMIT);
  });

  it("pre-cancelled and mismatched routes never launch a process", async () => {
    const { spawn, calls } = fakeSpawn((child) => child.exit());
    const runner = createClaudeWorkerRunner(runnerOptions(spawn));
    const signal = new AbortController(); signal.abort();
    expect((await runner({ run: run(), task: task(), signal: signal.signal, onProgress: () => {} })).state).toBe("aborted");
    expect((await runner({ run: run({ model: "anthropic/other" }), task: task(), signal: new AbortController().signal, onProgress: () => {} })).state).toBe("failed");
    expect(calls).toHaveLength(0);
  });
  it("pins the exact operator-confirmed headless flags with the manifest model spelling", () => {
    expect(claudeWorkerArgs()).toEqual([
      "--print", "--output-format", "stream-json", "--input-format", "stream-json", "--replay-user-messages", "--verbose",
      "--model", "claude-opus-5-6", "--effort", "medium",
      "--no-session-persistence", "--permission-mode", "dontAsk",
      "--safe-mode", "--restricted", "--setting-sources", "", "--strict-mcp-config", "--tools", CLAUDE_CODE_ALLOWED_TOOLS,
    ]);
    // The read-only allowlist can never contain delegation, write or shell tools.
    for (const denied of ["Bash", "Write", "Edit", "NotebookEdit", "Task", "Agent", "WebFetch"]) {
      expect(CLAUDE_CODE_ALLOWED_TOOLS.split(",")).not.toContain(denied);
    }
    expect(CLAUDE_CODE_MODEL).toBe("claude-opus-5-6");
    expect(CLAUDE_CODE_ROUTE).toBe("claude-code/claude-opus-5-6");
  });

  it("defaults the CLI effort to medium and passes an explicit high or xhigh through", () => {
    const effort = (args: string[]) => args[args.indexOf("--effort") + 1];
    expect(effort(claudeWorkerArgs())).toBe("medium");
    expect(effort(claudeWorkerArgs(8, {}, undefined, "claude-sonnet-5-6", undefined, "medium"))).toBe("medium");
    expect(effort(claudeWorkerArgs(8, {}, undefined, "claude-sonnet-5-6", undefined, "high"))).toBe("high");
    expect(effort(claudeWorkerArgs(8, {}, undefined, "claude-opus-5-6", undefined, "xhigh"))).toBe("xhigh");
    for (const bad of ["low", "max", "minimal", "off", ""]) {
      expect(() => claudeWorkerArgs(8, {}, undefined, "claude-sonnet-5-6", undefined, bad as never)).toThrow(ClaudeCodeEffortError);
    }
  });

  it("launches at the run's recorded effort and refuses anything outside medium, high and xhigh by name", async () => {
    for (const level of ["medium", "high", "xhigh"]) {
      const { spawn, calls } = fakeSpawn((child) => child.exit(0));
      await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ thinkingLevel: level }), task: task(), signal: new AbortController().signal, onProgress: () => {} });
      expect(calls).toHaveLength(1);
      expect(calls[0].args.slice(calls[0].args.indexOf("--effort"), calls[0].args.indexOf("--effort") + 2)).toEqual(["--effort", level]);
    }
    for (const level of ["low", "max", "minimal", "off", ""]) {
      const { spawn, calls } = fakeSpawn((child) => child.exit(0));
      const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ thinkingLevel: level }), task: task(), signal: new AbortController().signal, onProgress: () => {} });
      expect(result.state).toBe("failed");
      expect(result.error).toMatch(/^ClaudeCodeEffortError: Claude Code effort must be medium, high, xhigh/);
      expect(calls).toHaveLength(0);
    }
  });

  it("resumes the cut-off session at the effort the run was recorded with", async () => {
    const id = "0b5e1c2a-1111-4222-8333-944455556666";
    for (const level of ["medium", "high", "xhigh"]) {
      const { spawn, calls } = fakeSpawn((child) => child.exit(0));
      await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ thinkingLevel: level, resumedFrom: "run-original" }), task: { ...task(), claudeSessionId: id }, signal: new AbortController().signal, onProgress: () => {} });
      const joined = calls[0].args.join(" ");
      expect(joined).toContain(`--resume ${id}`);
      expect(joined).toContain(`--effort ${level} `);
    }
  });

  it("resumes a cut-off worker's own Claude session with a continuation prompt, never the leaf prompt", async () => {
    const id = "0b5e1c2a-1111-4222-8333-944455556666";
    const progress: Array<{ claudeSessionId?: string }> = [];
    const { spawn, calls } = fakeSpawn((child) => child.exit(0));
    await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: { ...task(), claudeSessionId: id }, signal: new AbortController().signal, onProgress: (p) => progress.push(p) });
    const joined = calls[0].args.join(" ");
    expect(joined).toContain(`--resume ${id}`);
    expect(joined).not.toContain("--session-id");
    const prompt = calls[0].child.stdinChunks.join("");
    expect(prompt).toContain("was resumed from its history");
    expect(prompt).not.toContain("Report the routing entrypoint");
    // A shell-only leaf owns no paths; the resume must not tell it to stop writing (live test 2026-10-04).
    expect(prompt).not.toMatch(/read-only/i);
    expect(prompt).toContain("permissions are exactly those of the original assignment");
    expect(progress[0]).toEqual({ claudeSessionId: id });
    expect(() => claudeWorkerArgs(undefined, {}, undefined, "claude-sonnet-5-6", { id: "../../etc", resume: true })).toThrow(/lowercase UUID/);
  });

  it("passes the leaf prompt on stdin and never inherits API-key/billing override env", async () => {
    const { spawn, calls } = fakeSpawn((child) => child.exit(0));
    const runner = createClaudeWorkerRunner({ ...runnerOptions(spawn), env: {
      PATH: process.env.PATH, HOME: homedir(),
      ANTHROPIC_API_KEY: "synthetic-key", CLAUDE_CODE_USE_BEDROCK: "1",
    } });
    await runner({ run: run(), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(calls).toHaveLength(1);
    const { command, args, env, cwd, child } = calls[0];
    expect(command).toBe("claude");
    expect(cwd).toBe("/repo");
    const joined = args.join(" ");
    expect(joined).toMatch(/--session-id [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} /);
    expect(joined).not.toContain("--resume");
    expect(joined).toContain("--strict-mcp-config");
    expect(joined).toContain("--permission-mode dontAsk");
    expect(joined).not.toContain("bypassPermissions");
    // Prompt arrives as stream-json; a child exiting without a result was
    // never sent EOF by the host while it could still accept steering.
    expect(child.stdinEnded).toBe(false);
    const prompt = JSON.parse(child.stdinChunks[0]).message.content;
    expect(prompt).toContain("Report the routing entrypoint");
    expect(prompt).toContain("Read, Grep, Glob only");
    expect(prompt).toContain("No writes");
    // Explicit env allowlist: OAuth credentials ride HOME; billing overrides die.
    expect(env.PATH).toBeDefined();
    expect(env.HOME).toBeDefined();
    expect(Object.keys(env).some((key) => key.startsWith("ANTHROPIC_") || (key.startsWith("CLAUDE") && !(key in CLAUDE_CODE_WORKER_ENV)))).toBe(false);
  });

  it("claudeWorkerEnv strips every ANTHROPIC_/CLAUDE* override without mutating its input", () => {
    const base = { PATH: "/usr/bin", HOME: "/home/op", ANTHROPIC_API_KEY: "sk-leak",
      ANTHROPIC_BASE_URL: "https://evil.example", CLAUDE_CODE_USE_BEDROCK: "1", WEATHER: "rain" };
    const env = claudeWorkerEnv(base);
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/op", ...CLAUDE_CODE_WORKER_ENV });
    expect(base.ANTHROPIC_API_KEY).toBe("sk-leak");
  });
});

describe("headless worker settings", () => {
  it("the worker prompt says how to wait: in the foreground, never by ending the turn", () => {
    expect(buildClaudeWorkerPrompt(run(), task())).toMatch(/wait in the foreground with a bounded shell loop/);
  });

  it("a worker can never schedule a background wake-up after its final result", () => {
    expect(claudeWorkerEnv({ PATH: "/bin", HOME: "/h" }).CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect(claudeWorkerEnv({ PATH: "/bin", HOME: "/h", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "0" }).CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    // Leaf turns run back to back: the 5-minute prompt cache is cheaper per write and nothing a leaf does waits longer.
    expect(claudeWorkerEnv({ PATH: "/bin", HOME: "/h" }).FORCE_PROMPT_CACHING_5M).toBe("1");
  });
});

describe("claude-code synthetic CLI failures (offline stream envelopes)", () => {
  const sonnet = "claude-sonnet-5-6";
  const sonnetRun = () => run({ model: `claude-code/${sonnet}` });
  const synthetic = (text: string, extra: Record<string, unknown> = {}) => line({
    type: "assistant", session_id: "fixture-session", parent_tool_use_id: null, ...extra,
    message: { id: "synthetic-message", type: "message", role: "assistant", model: "<synthetic>",
      content: [{ type: "text", text }], stop_reason: "end_turn",
      usage: { input_tokens: 0, output_tokens: 0 } },
  });
  const final = (model?: string) => line({ type: "result", subtype: "success", is_error: false,
    result: "review", num_turns: 1, ...(model ? { modelUsage: { [model]: {} } } : {}) });

  it.each([
    ["You've hit your weekly limit · resets Oct 7 at 5pm (America/New_York)", /quota limit reached; resets Oct 7 at 5pm \(America\/New_York\)/],
    ["You've hit your session limit · resets 1pm (America/New_York)", /quota limit reached; resets 1pm \(America\/New_York\); check Claude usage/],
    ["You've hit your session limit · resets 11pm", /quota limit reached; resets 11pm; check Claude usage/],
    ["Session limit reached · resets 11:30pm (Europe/London)", /quota limit reached; resets 11:30pm \(Europe\/London\); check Claude usage/],
    ["You've hit your 5-hour limit", /quota limit reached; check Claude usage and retry the same route only after reset/],
    ["Session limit reached", /quota limit reached; check Claude usage and retry the same route only after reset/],
    ["API Error: 429 rate limit https://private.invalid?token=secret", /rate limit reached; retry with bounded backoff/],
    ["Invalid API key · Please run /login sk-ant-secret https://private.invalid?token=secret", /authentication failed/],
    ["Your subscription has expired or has an overdue payment", /subscription billing/],
    ["API Error: Connection error. ECONNRESET https://private.invalid?token=secret", /transport failure/],
    ["Unexpected local failure sk-ant-secret https://private.invalid?token=secret", /unrecognized synthetic error \(fail closed\)/],
  ])("reports bounded sanitized cause without treating %s as inference", async (text, cause) => {
    const { spawn, calls } = fakeSpawn((child) => {
      child.stdout(line({ type: "system", subtype: "init", model: sonnet }));
      child.stdout(synthetic(text)); child.exit(1);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: sonnetRun(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed"); expect(result.error).toMatch(cause);
    expect(result.error).toContain("synthetic frame is not a model response or approval");
    expect(result.reviewFallbackReason).toBe(/quota limit|rate limit/.test(result.error!) ? "quota" : /authentication failed|subscription billing/.test(result.error!) ? "auth" : undefined);
    expect(result.error).not.toMatch(/sk-ant-secret|private\.invalid|token=secret|not the pinned/);
    expect(result.error!.length).toBeLessThan(400);
    expect(result.output).toBe(""); expect(result.turns).toBe(0);
    expect(result.usage).toEqual(emptyUsage()); expect(calls).toHaveLength(1);
    expect(calls[0].args.join(" ")).toContain("--model claude-sonnet-5-6 --effort medium");
  });

  it("classifies oauth_org_refused / billing synthetic result frames as auth fallback", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ type: "system", subtype: "init", model: sonnet }));
      child.stdout(line({
        type: "result", subtype: "error_during_execution", is_error: true,
        error: "oauth_org_refused",
        result: "This organization does not have access to Claude",
        modelUsage: { "<synthetic>": {} },
      }));
      child.exit(1);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: sonnetRun(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(/subscription billing|authentication failed/);
    expect(result.reviewFallbackReason).toBe("auth");
  });

  it("keeps transient rate limits distinct from subscription quota exhaustion", async () => {
    const { spawn } = fakeSpawn((child) => { child.stdout(synthetic("Rate limit exceeded 429")); child.exit(1); });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: sonnetRun(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed");
    expect(result.error).toContain("rate limit reached; retry with bounded backoff");
    expect(result.error).not.toMatch(/quota|after reset/);
    expect(result.turns).toBe(0); expect(result.output).toBe("");
  });

  it("gives a usage-check action for unknown errors and a reset-only retry for quota", async () => {
    for (const [text, action] of [
      ["You've hit your weekly limit", "check Claude usage and retry the same route only after reset"],
      ["Unexpected local failure", "check Claude usage before debugging"],
    ]) {
      const { spawn } = fakeSpawn((child) => { child.stdout(synthetic(text)); child.exit(1); });
      const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: sonnetRun(), task: task(), signal: new AbortController().signal, onProgress() {} });
      expect(result.state).toBe("failed"); expect(result.error).toContain(action);
      expect(result.error).not.toContain("resets");
    }
  });

  it("does not echo controls, arbitrary diagnostic suffixes or oversized text", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(synthetic("You've hit your weekly limit · resets Oct 7 at 5pm (America/New_York)\u001b[31m " + "secret".repeat(2000)));
      child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: sonnetRun(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed"); expect(result.error).toContain("resets Oct 7 at 5pm (America/New_York)");
    expect(result.error).not.toMatch(/secret|\u001b/); expect(result.error!.length).toBeLessThan(400);
  });

  it.each(["same-chunk", "later-chunk"])("synthetic then genuine remains terminal FAILED (%s)", async (delivery) => {
    const genuine = line({ type: "assistant", message: { id: "genuine-message", model: sonnet, content: [{ type: "text", text: "approved" }] } }) + final(sonnet);
    const { spawn } = fakeSpawn((child) => {
      if (delivery === "same-chunk") child.stdout(synthetic("You've hit your weekly limit") + genuine);
      else { child.stdout(synthetic("You've hit your weekly limit")); child.stdout(genuine); }
      child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: sonnetRun(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed"); expect(result.error).toContain("quota limit reached");
    expect(result.output).toBe(""); expect(result.turns).toBe(0); expect(result.usage).toEqual(emptyUsage());
  });

  it("never authorizes fallback after a genuine model frame or malformed protocol", async () => {
    for (const prefix of [line({ type: "assistant", message: { id: "genuine", model: sonnet, content: [{ type: "thinking", thinking: "working" }] } }), "not-json\n"]) {
      const { spawn } = fakeSpawn(child => { child.stdout(prefix + synthetic("You've hit your weekly limit")); child.exit(1); });
      const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: sonnetRun(), task: task(), signal: new AbortController().signal, onProgress() {} });
      expect(result.state).toBe("failed"); expect(result.reviewFallbackReason).toBeUndefined();
    }
  });

  const quotaError = (reset = "") =>
    `Claude CLI synthetic error: quota limit reached${reset}; check Claude usage and retry the same route only after reset; synthetic frame is not a model response or approval`;
  const apiErrorMarker = { error: { type: "api_error", error: { type: "usage_limit_reached", message: "sk-ant-secret https://private.invalid?token=secret" } } };
  const failedSynthetic = async (frame: string, tail = "") => {
    const { spawn } = fakeSpawn((child) => { child.stdout(frame + tail); child.exit(1); });
    return createClaudeWorkerRunner(runnerOptions(spawn))({ run: sonnetRun(), task: task(), signal: new AbortController().signal, onProgress() {} });
  };

  it("parses usage-limit error metadata into a boolean marker without retaining raw error text", () => {
    const assistant = (extra: object, message: object = {}) => parseClaudeStreamLine(line({ type: "assistant", ...extra, message: { content: [], ...message } }));
    for (const marked of [
      assistant({ error: "usage_limit_reached" }),
      assistant({ error: "api_error usage_limit_reached" }),
      assistant(apiErrorMarker),
      assistant({}, { error: { type: "usage_limit_reached" } }),
    ]) {
      expect(marked).toMatchObject({ kind: "assistant", usageLimit: true });
      expect(JSON.stringify(marked)).not.toMatch(/sk-ant-secret|private\.invalid/);
    }
    for (const unmarked of [assistant({}), assistant({ error: "rate_limit" }), assistant({ error: { type: "api_error" } }),
      assistant({ error: "xusage_limit_reachedx" }), assistant({ error: ["usage_limit_reached"] }),
      assistant({ error: { error: { error: { error: { error: "usage_limit_reached" } } } } }), assistant({ error: `${"x ".repeat(200)}usage_limit_reached` })]) {
      expect(unmarked).not.toHaveProperty("usageLimit");
    }
  });

  it.each([
    ["string error", { error: "usage_limit_reached" }],
    ["api_error token", { error: "api_error usage_limit_reached" }],
    ["nested api_error object", apiErrorMarker],
  ])("reports a fixed quota cause from %s metadata when the text lacks limit words", async (_shape, extra) => {
    const result = await failedSynthetic(synthetic("Unexpected local failure sk-ant-secret https://private.invalid?token=secret", extra));
    expect(result.state).toBe("failed"); expect(result.error).toBe(quotaError());
    expect(result.error).not.toMatch(/secret|private\.invalid|unrecognized/);
    expect(result.output).toBe(""); expect(result.turns).toBe(0); expect(result.usage).toEqual(emptyUsage());
  });

  it("combines marker-only quota cause with a bounded reset in time-only or dated text", async () => {
    for (const [text, reset] of [
      ["resets 1pm (America/New_York)", "; resets 1pm (America/New_York)"],
      ["resets 11pm", "; resets 11pm"],
      ["resets Oct 7 at 5pm (America/New_York)", "; resets Oct 7 at 5pm (America/New_York)"],
    ]) {
      const result = await failedSynthetic(synthetic(text, { error: "usage_limit_reached" }));
      expect(result.state).toBe("failed"); expect(result.error).toBe(quotaError(reset));
    }
  });

  it.each([
    ["rate_limit", { error: "rate_limit" }],
    ["api_error without a limit token", { error: { type: "api_error", message: "overloaded" } }],
    ["near-miss token", { error: "xusage_limit_reachedx" }],
    ["array-wrapped token", { error: ["usage_limit_reached"] }],
  ])("does not claim quota exhaustion for unrelated %s metadata", async (_shape, extra) => {
    const result = await failedSynthetic(synthetic("Unexpected local failure", extra));
    expect(result.state).toBe("failed"); expect(result.error).toMatch(/unrecognized synthetic error \(fail closed\)/);
    expect(result.error).not.toMatch(/quota|after reset/);
  });

  it.each([
    ["trailing secrets after a zone", "resets 1pm (America/New_York) sk-ant-secret https://private.invalid?token=secret", "; resets 1pm (America/New_York)"],
    ["trailing secrets after a bare time", "resets 11pm sk-ant-secret https://private.invalid?token=secret", "; resets 11pm"],
    ["a non-zone parenthetical", "resets 11pm (Evil/Zone;curl https://private.invalid?token=secret)", ""],
    ["a path-traversal zone", "resets Oct 7 at 5pm (America/New_York/../../etc/passwd)", ""],
    ["a glued suffix", "resets 11pmsk-ant-secret", ""],
    ["an impossible hour", "resets 25pm (America/New_York)", ""],
    ["a control-character split", "resets\u001b[31m 1pm (America/New_York)", ""],
  ])("never echoes malicious reset text: %s", async (_shape, suffix, reset) => {
    const result = await failedSynthetic(synthetic(`You've hit your session limit · ${suffix}`));
    expect(result.state).toBe("failed"); expect(result.error).toBe(quotaError(reset));
    expect(result.error).not.toMatch(/secret|private\.invalid|token=|curl|passwd|\u001b/);
    expect(result.output).toBe(""); expect(result.turns).toBe(0); expect(result.usage).toEqual(emptyUsage());
  });

  it.each([
    ["marker-only", synthetic("Unexpected local failure", { error: "usage_limit_reached" }), ""],
    ["time-only reset", synthetic("You've hit your session limit · resets 1pm (America/New_York)"), "; resets 1pm (America/New_York)"],
    ["bare time reset", synthetic("You've hit your session limit · resets 11pm"), "; resets 11pm"],
    ["marker with reset", synthetic("resets 11pm (America/New_York)", apiErrorMarker), "; resets 11pm (America/New_York)"],
  ].flatMap(([name, frame, reset]) => ["same-chunk", "later-chunk"].map((delivery) => [`${name} ${delivery}`, delivery, frame, reset] as const)))(
    "quota synthetic then genuine success remains terminal FAILED (%s)", async (_name, delivery, frame, reset) => {
      const genuine = line({ type: "assistant", message: { id: "genuine-message", model: sonnet, content: [{ type: "text", text: "approved" }] } }) + final(sonnet);
      const { spawn } = fakeSpawn((child) => {
        if (delivery === "same-chunk") child.stdout(frame + genuine);
        else { child.stdout(frame); child.stdout(genuine); }
        child.exit(0);
      });
      const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: sonnetRun(), task: task(), signal: new AbortController().signal, onProgress() {} });
      expect(result.state).toBe("failed"); expect(result.error).toBe(quotaError(reset));
      expect(result.output).toBe(""); expect(result.turns).toBe(0); expect(result.usage).toEqual(emptyUsage());
    });

  it.each(["init-only", "init-and-success", "no-model-success", "synthetic-usage"])("never approves %s", async (shape) => {
    const { spawn } = fakeSpawn((child) => {
      if (shape.startsWith("init")) child.stdout(line({ type: "system", subtype: "init", model: sonnet }));
      if (shape !== "init-only") child.stdout(final(shape === "synthetic-usage" ? "<synthetic>" : undefined));
      child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: sonnetRun(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed");
  });

  it("accepts a genuine pinned assistant plus success but rejects a real different model", async () => {
    for (const servedModel of [sonnet, "claude-opus-5-6"]) {
      const { spawn } = fakeSpawn((child) => {
        child.stdout(line({ type: "assistant", message: { id: "real-message", model: servedModel, content: [{ type: "text", text: "review" }] } }));
        child.stdout(final()); child.exit(0);
      });
      const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: sonnetRun(), task: task(), signal: new AbortController().signal, onProgress() {} });
      expect(result.state).toBe(servedModel === sonnet ? "done" : "failed");
      if (servedModel !== sonnet) expect(result.error).toMatch(/claude-opus-5-6, not the pinned Sonnet 5.6 route/);
    }
  });
});

describe("claude-code worker report written instead of the work", () => {
  it.each([
    ["a one-request limit that left no room to act", { maxTurns: 1 }, { allowBash: true }, "No commands were run.", "failed"],
    ["a report the worker marks unfinished", { maxTurns: 8 }, {}, "TURN-BUDGET: unfinished\nRemaining: everything.", "failed"],
    ["a one-request answer that needs no tool", { maxTurns: 1 }, {}, "ok", "done"],
  ] as const)("%s", async (_name, budget, permissions, report, state) => {
    const { spawn, calls } = fakeSpawn((child) => { child.stdout(successResult(report, { num_turns: 1 })); child.exit(0); });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(budget), task: task(permissions), signal: new AbortController().signal, onProgress() {} });
    expect(calls).toHaveLength(1);
    expect(result.state).toBe(state);
    if (state === "failed") expect(result.error).toMatch(/Child exhausted the \d+-turn limit/);
  });
});

describe("claude-code worker automatic resume safety", () => {
  it.each(["wrong model", "missing ID", "turn limit", "error result"])("synthetic: later complete lines/chunks cannot replace terminal %s cause", async (kind) => {
    const { spawn } = fakeSpawn((child) => {
      const first = kind === "wrong model" ? line({ type: "system", subtype: "init", model: "claude-fable-5-1" })
        : kind === "missing ID" ? JSON.stringify({ type: "assistant", message: { model: CLAUDE_CODE_MODEL, content: [] } }) + "\n"
        : kind === "turn limit" ? line({ type: "assistant", message: { content: [] } }) + line({ type: "assistant", message: { content: [] } })
        : line({ type: "result", subtype: "error_during_execution", is_error: true, result: "fetch failed" });
      // An early terminal return leaves complete lines in the buffered tail.
      child.stdout(first + successResult("ignored-success-1", {}));
      child.stdout(successResult("ignored-success-2", {}));
      child.exit();
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ maxTurns: 1 }), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(kind === "wrong model" ? /not the pinned/ : kind === "missing ID" ? /stable message ID/ : kind === "turn limit" ? /exhausted the 1-turn limit/ : /transport failure/);
    expect(result.error).not.toContain("malformed stream-json");
    expect(result.output).not.toContain("ignored-success");
  });

  it("gives the resumed CLI only remaining --max-turns and retains the original run budget", async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const { spawn, calls } = fakeSpawn((child) => {
        if (++attempt === 1) {
          for (let turn = 0; turn < 3; turn += 1) child.stdout(line({ type: "assistant", message: { content: [] } }));
          child.stdout('{"type":'); child.exit(0);
        } else {
          child.stdout(successResult("finished", {})); child.exit(0);
        }
      });
      const coordinator = new Coordinator(createClaudeWorkerRunner(runnerOptions(spawn)), { scheduler: new Scheduler(1), machineSlots: new NoopSlots() });
      const record = run({ maxTurns: 4, timeoutMs: 30 * 60_000, tasks: [task({ state: "queued" })] });
      coordinator.start(record);
      await vi.advanceTimersByTimeAsync(10_000);
      const settled = await coordinator.wait(record.id, "all");
      expect(calls.map(({ args }) => args[args.indexOf("--max-turns") + 1])).toEqual(["4", "1"]);
      expect(calls[1].args).toContain("--resume");
      expect(settled.tasks[0].turns).toBe(4);
      expect(settled.tasks[0].state).toBe("done");
      expect(settled.maxTurns).toBe(4);
      expect(record.maxTurns).toBe(4);
      await coordinator.shutdown();
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ["wrong model", line({ type: "system", subtype: "init", model: "claude-sonnet-5-6" }), /pinned Opus/],
    ["malformed", "{bad-json}\n", /malformed stream-json/],
    ["missing message ID", JSON.stringify({ type: "assistant", message: { model: CLAUDE_CODE_MODEL, content: [] } }) + "\n", /stable message ID/],
  ])("never respawns after %s followed by a partial frame", async (_name, frame, error) => {
    vi.useFakeTimers();
    try {
      const { spawn, calls } = fakeSpawn((child) => {
        child.stdout(frame + '{"type":'); child.exit(null, "SIGTERM");
      });
      const coordinator = new Coordinator(createClaudeWorkerRunner(runnerOptions(spawn)), { scheduler: new Scheduler(1), machineSlots: new NoopSlots() });
      const record = run({ timeoutMs: 30 * 60_000, tasks: [task({ state: "queued" })] });
      coordinator.start(record);
      await vi.advanceTimersByTimeAsync(60_000);
      const settled = await coordinator.wait(record.id, "all");
      expect(calls).toHaveLength(1);
      expect(settled.tasks[0].state).toBe("failed");
      expect(settled.tasks[0].error).toMatch(error);
      expect(settled.tasks[0].autoResumes).toBeUndefined();
      await coordinator.shutdown();
    } finally { vi.useRealTimers(); }
  });

  it("reports explicit turn exhaustion instead of a kill-induced partial tail", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ type: "assistant", message: { content: [] } }));
      child.stdout(line({ type: "assistant", message: { content: [] } }) + '{"type":');
      child.exit(null, "SIGTERM");
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ maxTurns: 1 }), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(/exhausted the 1-turn limit/);
    expect(result.error).not.toMatch(/incomplete stream-json/);
  });
});

describe("claude-code worker stream handling", () => {
  it("counts streamed blocks from one response once and preserves cumulative usage", async () => {
    const { spawn, calls: records } = fakeSpawn((child) => {
      for (const usage of [{ input_tokens: 10, output_tokens: 1 }, { input_tokens: 10, output_tokens: 2 }, { output_tokens: 3 }]) {
        child.stdout(line({ type: "assistant", message: { id: "one-response", content: [{ type: "text", text: "fragment" }], usage } }));
      }
      child.stdout(successResult("final", { input: 10, output: 3 }));
      child.exit(0);
    });
    const progress: any[] = [];
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ maxTurns: 1 }), task: task(), signal: new AbortController().signal, onProgress: (p) => progress.push(p) });
    expect(result.state).toBe("done");
    expect(result.turns).toBe(1);
    expect(progress.filter((p) => p.usage).slice(0, 3).map((p) => [p.usage.input, p.usage.output])).toEqual([[10, 1], [10, 2], [10, 3]]);
    expect(records[0].args).toContain("--max-turns");
    expect(records[0].args[records[0].args.indexOf("--max-turns") + 1]).toBe("1");
  });

  it("retains observed tokens when a terminal result omits usage", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ type: "assistant", message: { content: [], usage: { input_tokens: 10, output_tokens: 3 } } }));
      const final = JSON.parse(successResult("final", {}, 0.25));
      delete final.usage;
      child.stdout(line(final)); child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("done");
    expect(result.usage).toMatchObject({ input: 10, output: 3, totalTokens: 13, cost: { total: 0.25 } });
  });

  it("uses the authoritative result turn count", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ ...JSON.parse(successResult("final", {})), num_turns: 3 }));
      child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ maxTurns: 4 }), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("done");
    expect(result.turns).toBe(3);
  });

  it.each(["init", "assistant", "result"])("refuses a different served model in %s metadata", async (kind) => {
    const { spawn } = fakeSpawn((child) => {
      const wrong = "claude-fable-5-1";
      child.stdout(line(kind === "init" ? { type: "system", subtype: "init", model: wrong }
        : kind === "assistant" ? { type: "assistant", message: { model: wrong, content: [] } }
        : { ...JSON.parse(successResult("untrusted", {})), modelUsage: { [wrong]: {} } }));
      child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(/claude-fable-5-1, not the pinned/);
  });

  it("spawns Sonnet 5.6 for a Sonnet route and refuses an Opus-attested stream on it", async () => {
    expect(claudeWorkerArgs(undefined, {}, undefined, "claude-sonnet-5-6")).toContain("claude-sonnet-5-6");
    const sonnet = run({ model: "claude-code/claude-sonnet-5-6" });
    const served = fakeSpawn((child) => {
      child.stdout(line({ ...JSON.parse(successResult("sonnet report", {})), modelUsage: { "claude-sonnet-5-6": {} } }));
      child.exit(0);
    });
    const ok = await createClaudeWorkerRunner(runnerOptions(served.spawn))({ run: sonnet, task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(ok.state).toBe("done");
    expect(served.calls[0].args.join(" ")).toContain("--model claude-sonnet-5-6 --effort medium");
    const swapped = fakeSpawn((child) => {
      child.stdout(line({ ...JSON.parse(successResult("opus report", {})), modelUsage: { "claude-opus-5-6": {} } }));
      child.exit(0);
    });
    const refused = await createClaudeWorkerRunner(runnerOptions(swapped.spawn))({ run: sonnet, task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(refused.state).toBe("failed");
    expect(refused.error).toMatch(/claude-opus-5-6, not the pinned Sonnet 5.6 route/);
  });

  it("accepts Claude's Haiku helper in the result usage and sidechain frames, never as the worker's own turn", async () => {
    const sonnet = run({ model: "claude-code/claude-sonnet-5-6" });
    const helper = "claude-haiku-4-5-20251001";
    // Real stream from a WebFetch run (2026-10-04): the summary call adds Haiku to modelUsage.
    const served = fakeSpawn((child) => {
      child.stdout(line({ type: "system", subtype: "init", model: "claude-sonnet-5-6" }));
      child.stdout(line({ type: "assistant", parent_tool_use_id: "toolu_1", message: { id: "m-side", model: helper, content: [] } }));
      child.stdout(line({ ...JSON.parse(successResult("title", {})), modelUsage: { "claude-sonnet-5-6": {}, [helper]: {} } }));
      child.exit(0);
    });
    const ok = await createClaudeWorkerRunner(runnerOptions(served.spawn))({ run: sonnet, task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(ok.state).toBe("done");
    const ownTurn = fakeSpawn((child) => {
      child.stdout(line({ type: "assistant", message: { id: "m1", model: helper, content: [] } }));
      child.exit(0);
    });
    const refused = await createClaudeWorkerRunner(runnerOptions(ownTurn.spawn))({ run: sonnet, task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(refused.state).toBe("failed");
    expect(refused.error).toMatch(/claude-haiku-4-5-20251001, not the pinned Sonnet 5.6 route/);
    const helperOnly = fakeSpawn((child) => {
      child.stdout(line({ ...JSON.parse(successResult("x", {})), modelUsage: { [helper]: {} } }));
      child.exit(0);
    });
    const noPinned = await createClaudeWorkerRunner(runnerOptions(helperOnly.spawn))({ run: sonnet, task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(noPinned.state).toBe("failed");
    expect(noPinned.error).toMatch(/usage shows no turn on the pinned Sonnet 5.6 route/);
  });

  it("refuses success with no served-model evidence", async () => {
    const { spawn } = fakeSpawn((child) => {
      const final = JSON.parse(successResult("unattested", {}));
      delete final.modelUsage;
      child.stdout(line(final)); child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(/did not attest/);
  });

  it("classifies a success run, maps real result usage, and counts tools", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ type: "system", subtype: "init" }));
      child.stdout(line({ type: "assistant", message: { content: [
        { type: "text", text: "Looking." }, { type: "tool_use", name: "Read", id: "t1" },
      ], usage: { input_tokens: 5, output_tokens: 2 } } }));
      child.stdout(line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false }] } }));
      child.stdout(successResult("Evidence: done\nChanged paths: none", { input: 11, output: 7, cacheRead: 3, cacheWrite: 1 }));
      child.exit(0);
    });
    const progress: unknown[] = [];
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress: (p) => progress.push(p) });
    expect(result.state).toBe("done");
    expect(result.output).toBe("Evidence: done\nChanged paths: none");
    expect(result.turns).toBe(1);
    expect(result.toolSuccesses).toBe(1);
    expect(result.toolErrors).toBe(0);
    expect(result.usage).toMatchObject({ input: 11, output: 7, cacheRead: 3, cacheWrite: 1, totalTokens: 22 });
    expect(result.usage.cost.total).toBeCloseTo(0.42, 6);
  });

  it("lets the terminal result usage replace accumulated assistant usage", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ type: "assistant", message: { content: [{ type: "text", text: "a" }], usage: { input_tokens: 100, output_tokens: 50 } } }));
      child.stdout(line({ type: "assistant", message: { content: [{ type: "text", text: "b" }], usage: { input_tokens: 100, output_tokens: 50 } } }));
      child.stdout(successResult("final", { input: 7, output: 3 }, 0.05));
      child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(result.usage.input).toBe(7);
    expect(result.usage.totalTokens).toBe(10);
    expect(result.usage.cost.total).toBeCloseTo(0.05, 6);
  });

  it("fails closed on malformed stream output, kills the child, and never respawns", async () => {
    const { spawn, calls } = fakeSpawn((child) => {
      child.stdout("not json at all\n");
      child.stdout(successResult("never", {}));
      child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(/malformed stream-json/);
    expect(calls[0].child.signals.length).toBeGreaterThan(0);
    expect(calls).toHaveLength(1);
  });

  it("fails on a nonzero exit without a result and on a silent zero exit", async () => {
    const crash = fakeSpawn((child) => { child.stderr("boom"); child.exit(3); });
    const crashed = await createClaudeWorkerRunner(runnerOptions(crash.spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(crashed.state).toBe("failed");
    expect(crashed.error).toContain("exited with code 3");

    const silent = fakeSpawn((child) => child.exit(0));
    const quiet = await createClaudeWorkerRunner(runnerOptions(silent.spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(quiet.state).toBe("failed");
    expect(quiet.error).toContain("no result event");
  });

  it("fails on an is_error result and on spawn failure", async () => {
    const errored = fakeSpawn((child) => {
      child.stdout(line({ type: "result", subtype: "error_max_turns", is_error: true }));
      child.exit(0);
    });
    const failed = await createClaudeWorkerRunner(runnerOptions(errored.spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(failed.state).toBe("failed");
    expect(failed.error).toContain("error_max_turns");

    const spawnFailure = fakeSpawn((child) => child.fail(new Error("spawn claude ENOENT")));
    const missing = await createClaudeWorkerRunner(runnerOptions(spawnFailure.spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(missing.state).toBe("failed");
    expect(missing.error).toContain("could not start");
  });

  it("reports cancel as aborted and deadline as timed_out, retaining bounded partial output", async () => {
    const cancelledByOperator = fakeSpawn((child) => {
      child.stdout(line({ type: "assistant", message: { content: [{ type: "text", text: "partial " }] } }));
    });
    const operator = new AbortController();
    const cancelled = createClaudeWorkerRunner(runnerOptions(cancelledByOperator.spawn))({ run: run(), task: task(), signal: operator.signal, onProgress: () => {} });
    await vi.waitFor(() => expect(cancelledByOperator.calls.length ? cancelledByOperator.calls[0].child.stdoutListeners.length : 0).toBeGreaterThan(0));
    operator.abort(new Error("Task aborted"));
    const cancelledResult = await cancelled;
    expect(cancelledResult.state).toBe("aborted");
    expect(cancelledResult.output).toContain("partial");

    const deadline = fakeSpawn(() => { /* never exits on its own */ });
    const timed = new AbortController();
    const timeoutRun = createClaudeWorkerRunner(runnerOptions(deadline.spawn, 5))({ run: run(), task: task(), signal: timed.signal, onProgress: () => {} });
    await vi.waitFor(() => expect(deadline.calls[0].child.exitListeners.length).toBeGreaterThan(0));
    timed.abort(Object.assign(new Error("Run deadline exceeded"), { name: "TimeoutError" }));
    const timedResult = await timeoutRun;
    expect(timedResult.state).toBe("timed_out");
    expect(deadline.calls[0].child.signals).toContain("SIGTERM");
    expect(deadline.calls[0].child.signals).toContain("SIGKILL");
  });

  it("enforces the run turn budget as a stable failed condition even if a success result follows", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ type: "assistant", message: { content: [{ type: "text", text: "t1" }] } }));
      child.stdout(line({ type: "assistant", message: { content: [{ type: "text", text: "t2" }] } }));
      child.stdout(successResult("pretend done", {}));
      child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ maxTurns: 1 }), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(result.state).toBe("failed");
    expect(result.error).toContain("1-turn limit");
    expect(result.output).toContain("t1");
  });

  it("truncates oversized final output at the USAP 20,000-character limit", async () => {
    const long = "x".repeat(OUTPUT_LIMIT + 500);
    const { spawn } = fakeSpawn((child) => {
      child.stdout(successResult(long, {}));
      child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(result.truncated).toBe(true);
    expect(result.output.length).toBeLessThanOrEqual(OUTPUT_LIMIT);
  });

  it("grants write and shell tools only with CLI-enforced ownership rules", async () => {
    const { spawn, calls } = fakeSpawn((child) => child.exit(0));
    const runner: WorkerRunner = createClaudeWorkerRunner(runnerOptions(spawn));
    await runner({ run: run(), task: task({ mayEdit: true, ownedPaths: ["/repo/a"] }), signal: new AbortController().signal, onProgress: () => {} });
    await runner({ run: run(), task: task({ allowBash: true }), signal: new AbortController().signal, onProgress: () => {} });
    expect(calls).toHaveLength(2);
    const [edit, bash] = calls.map((call) => call.args);
    expect(edit.slice(edit.indexOf("--tools") + 1, edit.indexOf("--tools") + 2)).toEqual(["Read,Grep,Glob,Edit,Write,NotebookEdit"]);
    expect(edit).toContain("Edit(//repo/a)");
    expect(edit).toContain("Edit(//repo/a/**)");
    expect(edit).not.toContain("Bash");
    expect(edit).toContain("dontAsk");
    expect(bash.slice(bash.indexOf("--tools") + 1, bash.indexOf("--tools") + 2)).toEqual(["Read,Grep,Glob,Bash"]);
    expect(bash.slice(bash.indexOf("--allowedTools") + 1)).toEqual(["Bash"]);
    expect(calls[0].child.stdinChunks.join("")).toContain("May edit: yes");
    expect(JSON.parse(calls[0].child.stdinChunks[0]).message.content).toContain("- /repo/a");
  });

  it("journals successful edits as changed paths and skips denied ones", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ type: "assistant", message: { content: [
        { type: "tool_use", id: "t-ok", name: "Write", input: { file_path: "/repo/a/out.txt", content: "x" } },
        { type: "tool_use", id: "t-denied", name: "Write", input: { file_path: "/repo/other.txt", content: "y" } },
        { type: "tool_use", id: "t-read", name: "Read", input: { file_path: "/repo/seed.txt" } },
      ] } }));
      child.stdout(line({ type: "user", message: { content: [
        { type: "tool_result", tool_use_id: "t-ok", is_error: false },
        { type: "tool_result", tool_use_id: "t-denied", is_error: true },
        { type: "tool_result", tool_use_id: "t-read", is_error: false },
      ] } }));
      child.stdout(successResult("report", {}));
      child.exit(0);
    });
    const leaf = task({ mayEdit: true, ownedPaths: ["/repo/a"] });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run(), task: leaf, signal: new AbortController().signal, onProgress: () => {} });
    expect(result.state).toBe("done");
    expect([...workerJournal(leaf).changedPaths]).toEqual(["/repo/a/out.txt"]);
    expect(result.toolErrors).toBe(1);
  });

  it("refuses ownership it cannot express exactly, without spawning anything", async () => {
    const { spawn, calls } = fakeSpawn((child) => child.exit(0));
    const runner: WorkerRunner = createClaudeWorkerRunner(runnerOptions(spawn));
    for (const hostile of [task({ mayEdit: true, ownedPaths: ["/repo/a?"] }), task({ mayEdit: true, ownedPaths: ["relative"] }),
      task({ mayEdit: true, ownedPaths: [] }), task({ ownedPaths: ["/repo/a"] }), task({ sessionFile: "/x.jsonl" })]) {
      const result = await runner({ run: run(), task: hostile, signal: new AbortController().signal, onProgress: () => {} });
      expect(result.state).toBe("failed");
    }
    expect(calls).toHaveLength(0);
    const { spawn: spawn2, calls: calls2 } = fakeSpawn((child) => child.exit(0));
    const runner2: WorkerRunner = createClaudeWorkerRunner(runnerOptions(spawn2));
    for (const foreign of [run({ harness: undefined }), run({ harness: "pi" })]) {
      await expect(runner2({ run: foreign, task: task(), signal: new AbortController().signal, onProgress: () => {} }))
        .rejects.toThrow(/harness 'claude-code'/);
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses to signal a process whose captured identity changed", async () => {
    const rebinding = fakeSpawn((child) => {
      child.stdout(line({ type: "assistant", message: { content: [{ type: "text", text: "partial" }] } }));
      // Simulate a handle rebinding to another process after launch.
      child.pid = 999_999;
    });
    const operator = new AbortController();
    const pending = createClaudeWorkerRunner(runnerOptions(rebinding.spawn, 5))({ run: run(), task: task(), signal: operator.signal, onProgress: () => {} });
    await vi.waitFor(() => expect(rebinding.calls[0].child.pid).toBe(999_999));
    operator.abort(new Error("Task aborted"));
    const result = await pending;
    expect(result.state).toBe("failed");
    expect(result.error).toContain("process identity");
    expect(rebinding.calls[0].child.signals).toHaveLength(0);
  });
});

describe("claude-code task-scoped subscription accounts (synthetic)", () => {
  const primaryDir = join(homedir(), ".claude");
  const bDir = join(homedir(), ".claude-b");
  const status = {
    loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max",
    email: " Synthetic.Worker@example.invalid ", orgId: "synthetic-org-not-for-receipts",
  };
  const identityHash = createHash("sha256")
    .update(JSON.stringify([status.email.trim().toLowerCase(), status.orgId])).digest("hex");
  function selectedAccount(id: "primary" | "b") {
    return { ok: true, provider: "claude", account: {
      id, label: id === "primary" ? "Claude 1" : "Claude 2", eligible: true,
      configDir: id === "primary" ? primaryDir : bDir,
      launchEnv: id === "primary" ? { unset: ["CLAUDE_CONFIG_DIR"] } : { set: { CLAUDE_CONFIG_DIR: bDir } },
    } };
  }
  function completed(child: FakeClaudeProcess) {
    child.stdout(line({ type: "system", subtype: "init", model: CLAUDE_CODE_MODEL, apiKeySource: "none" }));
    child.stdout(successResult("synthetic account report", {}));
    child.exit();
  }
  function invoke(runner: WorkerRunner, selected = run(), leaf = task(), onProgress: (p: WorkerProgress) => void = () => {}) {
    return runner({ run: selected, task: leaf, signal: new AbortController().signal, onProgress });
  }

  it.each(["primary", "b"] as const)("%s overrides inherited b using the same scrubbed preflight/spawn environment", async (id) => {
    const base = Object.freeze({
      PATH: "/synthetic/bin", HOME: homedir(), LANG: "en_US.UTF-8", CLAUDE_CONFIG_DIR: bDir,
      ULTRATERM_PROVIDER_ACCOUNT: "b", ANTHROPIC_API_KEY: "synthetic-secret",
      ANTHROPIC_AUTH_TOKEN: "synthetic-token", ANTHROPIC_BASE_URL: "https://billing.invalid",
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth", CLAUDE_CODE_API_KEY_HELPER: "synthetic-helper",
      CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CODE_USE_FOUNDRY: "1",
      AWS_ACCESS_KEY_ID: "synthetic-aws", GOOGLE_APPLICATION_CREDENTIALS: "/synthetic/credentials",
      NODE_OPTIONS: "--require=/synthetic/inject", WEATHER: "rain",
    });
    const { spawn, calls } = fakeSpawn(completed);
    const accountCommand = vi.fn(async () => selectedAccount(id));
    const subscriptionAuthStatus = vi.fn(async (_env: NodeJS.ProcessEnv) => status);
    const progress: WorkerProgress[] = [];
    const result = await invoke(createClaudeWorkerRunner({ spawn, env: base, accountCommand, subscriptionAuthStatus }),
      run({ claudeAccount: id }), task(), (p) => progress.push(p));
    expect(result.state).toBe("done");
    expect(accountCommand.mock.calls).toEqual([[ ["select", "--provider", "claude", "--account", id] ]]);
    expect(calls).toHaveLength(1);
    expect(subscriptionAuthStatus).toHaveBeenCalledTimes(1);
    expect(subscriptionAuthStatus.mock.calls[0][0]).toBe(calls[0].env);
    expect(calls[0].env).toEqual({ PATH: base.PATH, HOME: base.HOME, LANG: base.LANG,
      ULTRATERM_PROVIDER_ACCOUNT: id, ...(id === "b" ? { CLAUDE_CONFIG_DIR: bDir } : {}), ...CLAUDE_CODE_WORKER_ENV });
    expect(calls[0].env).not.toBe(base);
    expect(base.CLAUDE_CONFIG_DIR).toBe(bDir);
    expect(base.ULTRATERM_PROVIDER_ACCOUNT).toBe("b");
    const receipt = {
      kind: "claude-subscription", account: id, configMode: id === "primary" ? "default" : "explicit",
      ...(id === "b" ? { configDir: bDir } : {}), identityHash, subscriptionType: "max",
      attested: { preflight: true, init: true },
    };
    expect(result.subscriptionReceipt).toEqual(receipt);
    expect(progress.filter((p) => p.subscriptionReceipt).map((p) => p.subscriptionReceipt)).toEqual([
      { ...receipt, attested: { preflight: true, init: false } }, receipt,
    ]);
    const serialized = JSON.stringify({ result, progress });
    for (const privateValue of [status.email.trim(), status.email.trim().toLowerCase(), status.orgId,
      base.ANTHROPIC_API_KEY, base.CLAUDE_CODE_OAUTH_TOKEN]) expect(serialized).not.toContain(privateValue);
  });

  it("distinguishes inherited unset from explicit ~/.claude and never falls back after auth failure", async () => {
    const { spawn, calls } = fakeSpawn(completed);
    const accountCommand = vi.fn(async () => { throw new Error("unexpected router call"); });
    const subscriptionAuthStatus = vi.fn(async (env: NodeJS.ProcessEnv) =>
      env.CLAUDE_CONFIG_DIR === undefined ? status : { ...status, loggedIn: false });
    const unset = await invoke(createClaudeWorkerRunner({ spawn, env: { HOME: homedir() }, accountCommand, subscriptionAuthStatus }));
    const explicit = await invoke(createClaudeWorkerRunner({ spawn, env: { HOME: homedir(), CLAUDE_CONFIG_DIR: primaryDir }, accountCommand, subscriptionAuthStatus }));
    expect(unset.state).toBe("done");
    expect(unset.subscriptionReceipt).toEqual({ kind: "claude-subscription", configMode: "default",
      identityHash, subscriptionType: "max", attested: { preflight: true, init: true } });
    expect(explicit.state).toBe("failed");
    expect(explicit.error).toMatch(/subscription login/);
    expect(explicit.subscriptionReceipt).toBeUndefined();
    expect(accountCommand).not.toHaveBeenCalled();
    expect(subscriptionAuthStatus).toHaveBeenCalledTimes(2);
    expect(subscriptionAuthStatus.mock.calls[0][0]).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(subscriptionAuthStatus.mock.calls[1][0].CLAUDE_CONFIG_DIR).toBe(primaryDir);
    expect(calls).toHaveLength(1);
  });

  it.each(["missing-frame", "missing-source", "apiKeyHelper"] as const)("does not attest a receipt after %s init", async (mode) => {
    const { spawn, calls } = fakeSpawn((child) => {
      if (mode !== "missing-frame") child.stdout(line({ type: "system", subtype: "init", model: CLAUDE_CODE_MODEL,
        ...(mode === "apiKeyHelper" ? { apiKeySource: "apiKeyHelper" } : {}) }));
      child.stdout(successResult("must not succeed", {}));
      child.exit();
    });
    const progress: WorkerProgress[] = [];
    const result = await invoke(createClaudeWorkerRunner({ spawn, env: {}, subscriptionAuthStatus: async () => status }),
      run(), task(), (p) => progress.push(p));
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(/did not attest subscription authentication/);
    expect(result.subscriptionReceipt).toEqual({ kind: "claude-subscription", configMode: "default", identityHash,
      subscriptionType: "max", attested: { preflight: true, init: false } });
    expect(progress.filter((p) => p.subscriptionReceipt)).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify({ result, progress })).not.toContain(status.orgId);
    expect(JSON.stringify({ result, progress })).not.toContain(status.email.trim());
  });

  it.each([
    { name: "logged out", value: { ...status, loggedIn: false } },
    { name: "API key auth", value: { ...status, authMethod: "api_key" } },
    { name: "alternate provider", value: { ...status, apiProvider: "bedrock" } },
    { name: "no subscription", value: { ...status, subscriptionType: null } },
    { name: "missing identity", value: { ...status, email: undefined } },
  ])("rejects $name before inference", async ({ value }) => {
    const { spawn, calls } = fakeSpawn(completed);
    const result = await invoke(createClaudeWorkerRunner({ spawn, env: {}, subscriptionAuthStatus: async () => value }));
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(/subscription|login identity/);
    expect(result.subscriptionReceipt).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it.each(["primary", "b"] as const)("rejects account %s on an API route before any router/auth/spawn", async (id) => {
    const { spawn, calls } = fakeSpawn(completed);
    const accountCommand = vi.fn(async () => selectedAccount(id));
    const subscriptionAuthStatus = vi.fn(async () => status);
    const apiAuthStatus = vi.fn(async () => ({}));
    const result = await invoke(createClaudeWorkerRunner({ spawn, env: {}, accountCommand, subscriptionAuthStatus, apiAuthStatus }),
      run({ model: `claude-code-api/${CLAUDE_CODE_MODEL}`, claudeAccount: id }));
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(/claudeAccount cannot select API billing/);
    expect(accountCommand).not.toHaveBeenCalled();
    expect(subscriptionAuthStatus).not.toHaveBeenCalled();
    expect(apiAuthStatus).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it.each(["router-error", "ineligible", "wrong-account", "wrong-namespace", "top-level-launch-env", "extra-launch-key"] as const)(
    "refuses %s router selection without auth or spawn", async (mode) => {
      const good = selectedAccount("b");
      const accountCommand = vi.fn(async () => {
        if (mode === "router-error") throw new Error("synthetic router refused");
        if (mode === "ineligible") return { ...good, account: { ...good.account, eligible: false } };
        if (mode === "wrong-account") return selectedAccount("primary");
        if (mode === "wrong-namespace") return { ...good, account: { ...good.account, launchEnv: { set: { CLAUDE_CONFIG_DIR: primaryDir } } } };
        if (mode === "top-level-launch-env") {
          const { launchEnv, ...account } = good.account;
          return { ...good, account, launchEnv };
        }
        return { ...good, account: { ...good.account, launchEnv: { set: { CLAUDE_CONFIG_DIR: bDir, ANTHROPIC_API_KEY: "synthetic" } } } };
      });
      const { spawn, calls } = fakeSpawn(completed);
      const subscriptionAuthStatus = vi.fn(async () => status);
      const result = await invoke(createClaudeWorkerRunner({ spawn, env: {}, accountCommand, subscriptionAuthStatus }), run({ claudeAccount: "b" }));
      expect(result.state).toBe("failed");
      expect(result.error).toMatch(/router refused|Unsafe Claude provider account selection/);
      expect(accountCommand).toHaveBeenCalledTimes(1);
      expect(subscriptionAuthStatus).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
    });

  describe("registry-defined account team-2", () => {
    const cleanups: Array<() => void> = [];
    afterEach(() => { vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0)) cleanup(); });
    function stageTeam(registry: unknown = TEAM_REGISTRY) {
      const staged = stageClaudeHome(registry, [".claude-team-2"]);
      cleanups.push(staged.remove);
      vi.stubEnv("HOME", staged.home);
      const teamDir = join(staged.home, ".claude-team-2");
      const answer = { ok: true, provider: "claude", account: {
        id: "team-2", label: "Claude (Team)", eligible: true, configDir: teamDir, launchEnv: { set: { CLAUDE_CONFIG_DIR: teamDir } },
      } };
      return { home: staged.home, teamDir, answer };
    }

    it("runs in its own folder under its own id, with the same scrubbed preflight/spawn environment", async () => {
      const { home, teamDir, answer } = stageTeam();
      const base = Object.freeze({ PATH: "/synthetic/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude-b"), ULTRATERM_PROVIDER_ACCOUNT: "b", ANTHROPIC_API_KEY: "synthetic-secret" });
      const { spawn, calls } = fakeSpawn(completed);
      const accountCommand = vi.fn(async () => answer);
      const subscriptionAuthStatus = vi.fn(async (_env: NodeJS.ProcessEnv) => status);
      const result = await invoke(createClaudeWorkerRunner({ spawn, env: base, accountCommand, subscriptionAuthStatus }), run({ claudeAccount: "team-2" }));
      expect(result.state).toBe("done");
      expect(accountCommand.mock.calls).toEqual([[ ["select", "--provider", "claude", "--account", "team-2"] ]]);
      expect(calls).toHaveLength(1);
      expect(subscriptionAuthStatus.mock.calls[0][0]).toBe(calls[0].env);
      expect(calls[0].env).toEqual({ PATH: base.PATH, HOME: home, ULTRATERM_PROVIDER_ACCOUNT: "team-2", CLAUDE_CONFIG_DIR: teamDir, ...CLAUDE_CODE_WORKER_ENV });
      expect(result.subscriptionReceipt).toEqual({
        kind: "claude-subscription", account: "team-2", configMode: "explicit", configDir: teamDir, identityHash,
        subscriptionType: "max", attested: { preflight: true, init: true },
      });
    });

    it("refuses an account the registry does not define before any router, auth or spawn", async () => {
      stageTeam();
      const { spawn, calls } = fakeSpawn(completed);
      const accountCommand = vi.fn(async () => selectedAccount("b"));
      const subscriptionAuthStatus = vi.fn(async () => status);
      const result = await invoke(createClaudeWorkerRunner({ spawn, env: {}, accountCommand, subscriptionAuthStatus }), run({ claudeAccount: "kx" }));
      expect(result.state).toBe("failed");
      expect(result.error).toMatch(/Unknown Claude account ID "kx"/);
      expect(accountCommand).not.toHaveBeenCalled();
      expect(subscriptionAuthStatus).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
    });

    it("refuses a router answer that picked another account's folder", async () => {
      const { home, answer } = stageTeam();
      const accountCommand = vi.fn(async () => ({ ...answer, account: { ...answer.account, configDir: join(home, ".claude-b"), launchEnv: { set: { CLAUDE_CONFIG_DIR: join(home, ".claude-b") } } } }));
      const { spawn, calls } = fakeSpawn(completed);
      const subscriptionAuthStatus = vi.fn(async () => status);
      const result = await invoke(createClaudeWorkerRunner({ spawn, env: {}, accountCommand, subscriptionAuthStatus }), run({ claudeAccount: "team-2" }));
      expect(result.state).toBe("failed");
      expect(result.error).toMatch(/Unsafe Claude provider account selection/);
      expect(subscriptionAuthStatus).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
    });
  });

  it("refuses legacy subscription resume without authenticated identity before any probe or spawn", async () => {
    const { spawn, calls } = fakeSpawn(completed);
    const subscriptionAuthStatus = vi.fn(async () => status);
    const result = await invoke(createClaudeWorkerRunner({ spawn, env: {}, subscriptionAuthStatus }), run(),
      task({ claudeSessionId: "0b5e1c2a-1111-4222-8333-944455556666" }));
    expect(result.state).toBe("failed"); expect(result.error).toMatch(/no authenticated account receipt/);
    expect(subscriptionAuthStatus).not.toHaveBeenCalled(); expect(calls).toHaveLength(0);
  });

  it.each(["account", "config-mode", "config-dir", "email", "organization"] as const)(
    "refuses changed prior receipt %s before respawning a resumed leaf", async (changed) => {
      const { spawn, calls } = fakeSpawn(completed);
      const accountCommand = vi.fn(async () => selectedAccount("b"));
      const subscriptionAuthStatus = vi.fn(async () => status);
      const runner = createClaudeWorkerRunner({ spawn, env: {}, accountCommand, subscriptionAuthStatus });
      const first = await invoke(runner, run({ claudeAccount: "b" }));
      expect(first.state).toBe("done");
      const previous = first.subscriptionReceipt!;
      const priorReceipt = changed === "account" ? { ...previous, account: "primary" as const }
        : changed === "config-mode" ? { ...previous, configMode: "default" as const }
        : changed === "config-dir" ? { ...previous, configDir: primaryDir } : previous;
      if (changed === "email" || changed === "organization") subscriptionAuthStatus.mockResolvedValueOnce({ ...status,
        ...(changed === "email" ? { email: "other-worker@example.invalid" } : { orgId: "other-synthetic-org" }) });
      const retried = await invoke(runner, run({ claudeAccount: "b" }), task({ subscriptionReceipt: priorReceipt,
        claudeSessionId: "0b5e1c2a-1111-4222-8333-944455556666", retryAttempt: 1 }));
      expect(retried.state).toBe("failed");
      expect(retried.error).toMatch(changed === "email" || changed === "organization" ? /login identity changed/ : /namespace changed/);
      expect(retried.subscriptionReceipt).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(accountCommand).toHaveBeenCalledTimes(2);
      expect(subscriptionAuthStatus).toHaveBeenCalledTimes(changed === "email" || changed === "organization" ? 2 : 1);
      expect(first.subscriptionReceipt).toEqual(previous);
    });

  it("keeps parallel primary/b selections isolated without mutating process.env", async () => {
    const ambient = { ...process.env };
    const base = Object.freeze({ HOME: homedir(), PATH: "/synthetic/bin", CLAUDE_CONFIG_DIR: bDir, ULTRATERM_PROVIDER_ACCOUNT: "b" });
    const { spawn, calls } = fakeSpawn(completed);
    const accountCommand = vi.fn(async (args: string[]) => {
      await Promise.resolve();
      return selectedAccount(args[args.length - 1] as "primary" | "b");
    });
    const subscriptionAuthStatus = vi.fn(async (_env: NodeJS.ProcessEnv) => { await Promise.resolve(); return status; });
    const runner = createClaudeWorkerRunner({ spawn, env: base, accountCommand, subscriptionAuthStatus });
    const results = await Promise.all([
      invoke(runner, run({ claudeAccount: "primary" }), task({ id: "parallel-primary" })),
      invoke(runner, run({ claudeAccount: "b" }), task({ id: "parallel-b" })),
    ]);
    expect(results.map((result) => result.state)).toEqual(["done", "done"]);
    expect(calls).toHaveLength(2);
    const primary = calls.find((call) => call.env.ULTRATERM_PROVIDER_ACCOUNT === "primary")!;
    const secondary = calls.find((call) => call.env.ULTRATERM_PROVIDER_ACCOUNT === "b")!;
    expect(primary.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(secondary.env.CLAUDE_CONFIG_DIR).toBe(bDir);
    expect(primary.env).not.toBe(secondary.env);
    for (const call of calls) expect(subscriptionAuthStatus.mock.calls.some(([env]) => env === call.env)).toBe(true);
    expect(accountCommand.mock.calls.map(([args]) => args)).toEqual([
      ["select", "--provider", "claude", "--account", "primary"], ["select", "--provider", "claude", "--account", "b"],
    ]);
    expect(base).toEqual({ HOME: homedir(), PATH: "/synthetic/bin", CLAUDE_CONFIG_DIR: bDir, ULTRATERM_PROVIDER_ACCOUNT: "b" });
    expect(process.env).toEqual(ambient);
  });
});

describe("claude-code stream-json parsing", () => {
  it("maps assistant, tool_result, result and foreign events", () => {
    const assistant = parseClaudeStreamLine(line({ type: "assistant", message: { content: [{ type: "text", text: "a" }, { type: "tool_use", name: "Grep" }], usage: { input_tokens: 1 } } }));
    expect(assistant).toMatchObject({ kind: "assistant", text: "a", toolUses: ["Grep"] });
    const toolResult = parseClaudeStreamLine(line({ type: "user", message: { content: [{ type: "tool_result", is_error: true }] } }));
    expect(toolResult).toEqual({ kind: "tool_result", isError: true, results: [] });
    const result = parseClaudeStreamLine(line({ type: "result", subtype: "success", is_error: false, result: "r", total_cost_usd: 1, num_turns: 2 }));
    expect(result).toMatchObject({ kind: "result", subtype: "success", isError: false, result: "r", totalCostUsd: 1, numTurns: 2 });
    expect(parseClaudeStreamLine(line({ type: "stream_event" }))).toEqual({ kind: "other" });
    expect(parseClaudeStreamLine("}}{{")).toEqual({ kind: "malformed" });
    expect(parseClaudeStreamLine("[1,2]")).toEqual({ kind: "malformed" });
    // Synthetic malformed shape: missing subtype never reaches classification.
    expect(parseClaudeStreamLine(JSON.stringify({ type: "result", is_error: false, result: "unattested" }))).toEqual({ kind: "malformed" });
  });

  it("collapses unknown usage fields to zero instead of inventing numbers", () => {
    expect(claudeUsage({ input_tokens: -5, output_tokens: "x" })).toEqual({
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    expect(claudeUsage(undefined, 1.5).cost.total).toBe(1.5);
  });

  it("tells a Claude child its request budget up front, since stdin closes after the prompt", () => {
    const budgeted = { ...run(), maxTurns: 9 };
    const prompt = buildClaudeWorkerPrompt(budgeted, task());
    expect(prompt).toContain("at most 9 assistant requests");
    expect(prompt).toMatch(/when about 2 remain, stop gathering evidence and write your findings so far plus a precise remaining-work list/);
    expect(prompt).toContain("cannot interrupt you mid-run");
    expect(buildClaudeWorkerContinuationPrompt(task(), 9)).toContain("at most 9 assistant requests");
    expect(buildClaudeWorkerContinuationPrompt(task())).not.toContain("assistant requests");
  });

  it("keeps the leaf prompt bounded and role-complete", () => {
    const prompt = buildClaudeWorkerPrompt(run(), task());
    expect(prompt).toContain("Run ID: run-claude-test");
    expect(prompt).toContain("Role: scout");
    expect(prompt).toContain("no relay tool");
    expect(prompt).toContain("Required final report");
  });
});

describe("claude-code first-turn signal and the Haiku fallback tier (offline stream envelopes)", () => {
  const haiku = "claude-haiku-5-5";
  const genuine = (model: string) => line({ type: "assistant", message: { id: `turn-${model}`, model, content: [{ type: "text", text: "report" }] } });
  const final = (model: string) => line({ type: "result", subtype: "success", is_error: false, result: "report", num_turns: 1, modelUsage: { [model]: {} } });

  it("reports first model output through progress as soon as the CLI starts its first turn, so a dispatch can tell a launched worker from a dead one", async () => {
    const progress: WorkerProgress[] = [];
    const { spawn } = fakeSpawn((child) => { child.stdout(genuine("claude-sonnet-5-6")); child.stdout(final("claude-sonnet-5-6")); child.exit(0); });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ model: "claude-code/claude-sonnet-5-6" }), task: task(), signal: new AbortController().signal, onProgress: (value) => progress.push(value) });
    expect(result.state).toBe("done");
    expect(progress.filter((value) => value.turns !== undefined)).toEqual([{ turns: 1, outputStarted: true }]);
  });

  it("never reports a turn for a worker that dies before its first one", async () => {
    const progress: WorkerProgress[] = [];
    const { spawn } = fakeSpawn((child) => { child.exit(1); });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ model: "claude-code/claude-sonnet-5-6" }), task: task(), signal: new AbortController().signal, onProgress: (value) => progress.push(value) });
    expect(result.state).toBe("failed");
    expect(result.turns).toBe(0);
    expect(progress.some((value) => value.turns !== undefined || value.outputStarted !== undefined)).toBe(false);
  });

  it("runs the Haiku tier on its exact pinned route at the same effort and accepts only Haiku turns", async () => {
    const { spawn, calls } = fakeSpawn((child) => { child.stdout(genuine(haiku)); child.stdout(final(haiku)); child.exit(0); });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ model: `claude-code/${haiku}` }), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("done");
    expect(calls[0].args.join(" ")).toContain(`--model ${haiku} --effort medium`);
    expect(calls[0].args.join(" ")).not.toContain("--bare");
    const other = fakeSpawn((child) => { child.stdout(genuine("claude-sonnet-5-6")); child.stdout(final("claude-sonnet-5-6")); child.exit(0); });
    const wrong = await createClaudeWorkerRunner(runnerOptions(other.spawn))({ run: run({ model: `claude-code/${haiku}` }), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(wrong.state).toBe("failed");
    expect(wrong.error).toMatch(/claude-sonnet-5-6, not the pinned Haiku 5\.5 route/);
  });

  it("does not let the paid API route address Haiku", async () => {
    const { spawn, calls } = fakeSpawn((child) => { child.exit(0); });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ model: `claude-code-api/${haiku}` }), task: task(), signal: new AbortController().signal, onProgress() {} });
    expect(result.state).toBe("failed");
    expect(calls).toHaveLength(0);
  });
});

describe("claude-code worker turn budget (hard bound and complete final report)", () => {
  const report = "FINAL REPORT body: findings, changed paths, checks, risks.";
  const finalResult = (turns: number) => line({ ...JSON.parse(successResult(report, {})), num_turns: turns });

  it("synthetic: a worker that ran past its budget but returned a complete final report is done, with a note", async () => {
    const { spawn } = fakeSpawn((child) => {
      for (let i = 0; i < 3; i++) child.stdout(line({ type: "assistant", message: { content: [{ type: "text", text: `step ${i}` }] } }));
      child.stdout(finalResult(71)); child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ maxTurns: 64 }), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(result.state).toBe("done");
    expect(result.error).toBeUndefined();
    expect(result.note).toBe("turn budget reached (71 of 64); final report complete");
    expect(result.output).toContain(report);
    expect(result.turns).toBe(71);
  });

  it("synthetic: hitting the budget without a complete report stays failed and names the cause", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } }));
      child.stdout(line({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 3 }));
      child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ maxTurns: 2 }), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(/exhausted the 2-turn limit/);
    expect(result.note).toBeUndefined();
    expect(result.turns).toBeLessThanOrEqual(2);
  });

  it("synthetic: the stop is at the budget, not later: extra assistant messages are neither counted nor read", async () => {
    const { spawn, calls } = fakeSpawn((child) => {
      let burst = "";
      for (let i = 0; i < 10; i++) burst += line({ type: "assistant", message: { content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: {} }] } });
      child.stdout(burst); child.exit(null, "SIGTERM");
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ maxTurns: 3 }), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(result.state).toBe("failed");
    expect(result.turns).toBe(3);
    expect(calls[0].child.signals).toContain("SIGTERM");
    expect(result.error).toMatch(/exhausted the 3-turn limit/);
  });

  it("synthetic: the CLI's own stop marker (num_turns = budget + 1 on error_max_turns) is not reported as an overrun", async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout(line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } }));
      child.stdout(line({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 4 }));
      child.exit(0);
    });
    const result = await createClaudeWorkerRunner(runnerOptions(spawn))({ run: run({ maxTurns: 3 }), task: task(), signal: new AbortController().signal, onProgress: () => {} });
    expect(result.state).toBe("failed");
    expect(result.turns).toBe(3);
  });

  it("synthetic: the prompt states the hard stop and that no grace requests exist", () => {
    const text = buildClaudeWorkerPrompt(run({ maxTurns: 64 }), task());
    expect(text).toContain("You have at most 64 assistant requests");
    expect(text).toMatch(/stopped at request 64; there is no grace/);
  });
});

describe("claude-code worker: escape self-test wiring", () => {
  const escaped = ["/repo/app/[id]"];
  const refusing = (calls: string[]) => async (executable: string) => { calls.push(executable); return { ok: false, version: "9.9", cause: "synthetic refusal" }; };
  const launch = (options: Parameters<typeof createClaudeWorkerRunner>[0], leaf: TaskRecord, signal: AbortSignal = new AbortController().signal, wave: TaskRecord[] = [leaf]) =>
    createClaudeWorkerRunner(options)({ run: run({ tasks: wave }), task: leaf, signal, onProgress: () => {} });

  it("an injected spawn no longer skips the proof: an unproven escaped rule refuses the dispatch before any spawn", async () => {
    const { spawn, calls } = fakeSpawn((child) => child.exit(0));
    const proved: string[] = [];
    const leaf = task({ mayEdit: true, ownedPaths: escaped });
    const result = await launch({ ...runnerOptions(spawn), executable: "/bin/sh", escapeSelfTest: { prove: refusing(proved) } }, leaf);
    expect(result.state).toBe("failed");
    expect(result.error).toMatch(/did not pass the escape self-test: synthetic refusal/);
    expect(calls).toHaveLength(0);
    expect(proved).toHaveLength(1);
  });

  it("only the explicit test seam { skip: true } skips it", async () => {
    const { spawn, calls } = fakeSpawn((child) => child.exit(0));
    const proved: string[] = [];
    await launch({ ...runnerOptions(spawn), escapeSelfTest: { skip: true, prove: refusing(proved) } }, task({ mayEdit: true, ownedPaths: escaped }));
    expect(proved).toHaveLength(0);
    expect(calls).toHaveLength(1);
  });

  it("one unprovable sibling path refuses every worker of the wave; plain paths never run the proof", async () => {
    const { spawn, calls } = fakeSpawn((child) => child.exit(0));
    const proved: string[] = [];
    const plain = task({ id: "t1", mayEdit: true, ownedPaths: ["/repo/plain"] });
    const sibling = task({ id: "t2", mayEdit: true, ownedPaths: escaped });
    const refused = await launch({ ...runnerOptions(spawn), executable: "/bin/sh", escapeSelfTest: { prove: refusing(proved) } }, plain, undefined, [plain, sibling]);
    expect(refused.state).toBe("failed");
    expect(calls).toHaveLength(0);
    const fine = await launch({ ...runnerOptions(spawn), escapeSelfTest: { prove: refusing(proved) } }, plain);
    expect(fine.error ?? "").not.toMatch(/escape self-test/);
    expect(calls).toHaveLength(1);
    expect(proved).toHaveLength(1);
  });

  it("an escape that appears only in a path's physical form still requires the proof", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-escape-")));
    try {
      mkdirSync(join(root, "real[1]"));
      symlinkSync(join(root, "real[1]"), join(root, "link"));
      const { spawn, calls } = fakeSpawn((child) => child.exit(0));
      const proved: string[] = [];
      const result = await launch({ ...runnerOptions(spawn), executable: "/bin/sh", escapeSelfTest: { prove: refusing(proved) } }, task({ mayEdit: true, ownedPaths: [join(root, "link")] }));
      expect(result.error).toMatch(/did not pass the escape self-test/);
      expect(calls).toHaveLength(0);
      expect(proved).toHaveLength(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("proves and spawns one absolute PATH candidate (a shim keeps its own name), found on the worker's own environment PATH", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-exe-")));
    try {
      writeFileSync(join(root, "real-cli"), "#!/bin/sh\n"); chmodSync(join(root, "real-cli"), 0o755);
      mkdirSync(join(root, "bin"));
      symlinkSync(join(root, "real-cli"), join(root, "bin", "claude-x"));
      const { spawn, calls } = fakeSpawn((child) => child.exit(0));
      const proved: string[] = [];
      const ok = async (executable: string) => { proved.push(executable); return { ok: true, version: "9.9" }; };
      await launch({ ...runnerOptions(spawn), executable: "claude-x", env: { PATH: join(root, "bin"), HOME: root }, escapeSelfTest: { prove: ok } }, task({ mayEdit: true, ownedPaths: escaped }));
      expect(proved).toEqual([join(root, "bin", "claude-x")]);
      expect(calls.map((call) => call.command)).toEqual([join(root, "bin", "claude-x")]);
      // A command the worker's PATH cannot find is not proven and not launched.
      const missing = await launch({ ...runnerOptions(spawn), executable: "claude-x", env: { PATH: join(root, "none"), HOME: root }, escapeSelfTest: { prove: ok } }, task({ mayEdit: true, ownedPaths: escaped }));
      expect(missing.state).toBe("failed");
      expect(missing.error).toMatch(/not found/);
      expect(calls).toHaveLength(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("an aborted run stops the proof and is not launched: the self-test receives the run's own signal", async () => {
    const { spawn, calls } = fakeSpawn((child) => child.exit(0));
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const prove = (_executable: string, received: { signal?: AbortSignal }) => new Promise<{ ok: boolean; version: string; cause: string }>((resolve) => {
      seen = received.signal;
      received.signal?.addEventListener("abort", () => resolve({ ok: false, version: "9", cause: "the escape self-test was cancelled" }), { once: true });
    });
    const pending = launch({ ...runnerOptions(spawn), executable: "/bin/sh", escapeSelfTest: { prove } },
      task({ mayEdit: true, ownedPaths: escaped }), controller.signal);
    await vi.waitFor(() => expect(seen).toBeDefined());
    expect(seen).toBe(controller.signal);
    controller.abort(new Error("Task aborted"));
    const result = await pending;
    expect(result.state).toBe("aborted");
    expect(calls).toHaveLength(0);
  });
});
