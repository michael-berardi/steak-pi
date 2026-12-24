import { inGitWorkTree, watchOutsideChanges } from "./outside-changes.ts";
import { existsSync } from "node:fs";
import {
  MAX_ACTIVE_RUNS,
  MAX_CONCURRENCY,
  MAX_RETAINED_TERMINAL_RUNS,
  MAX_TASKS,
  MAX_TIMEOUT_MS,
  MAX_WORKER_TURNS,
  MIN_TIMEOUT_MS,
  PARTIAL_SUMMARY_LIMIT,
  REVIEW_LAUNCH_TIMEOUT_MS,
  TURN_BUDGET_ERROR,
  addUsage,
  emptyUsage,
  harnessOf,
  partialReasonOf,
  sanitizeUsage,
  type PartialReason,
  type RunRecord,
  type TaskRecord,
  type TaskState,
  type UsageTotals,
  type WorkerProgress,
  type WorkerResult,
  type WorkerRunContext,
  type WorkerRunner,
} from "./types.ts";
import { abortError, sessionScheduler, type SessionScheduler } from "./scheduler.ts";
import { MIN_RESUME_BUDGET_MS, transientFailure } from "./auto-resume.ts";
import { MAX_LOCAL_CONTINUATIONS, isLocalRoute } from "./local-budget.ts";
import { retiredRoutes } from "../model-retirement.ts";
import { classifyFailure } from "./route-evidence.ts";
import { defaultMachineSlots, type MachineCapacitySnapshot, type MachineSlots, type NoopSlots } from "./machine-slots.ts";
import { resolveTaskDependencies } from "./policy.ts";
import { finalizeTaskWorktree, prepareRunWorktrees } from "./worktree.ts";

const TERMINAL_TASK_STATES = new Set<TaskState>([
  "done",
  "failed",
  "aborted",
  "timed_out",
]);

type TerminalTaskState = WorkerResult["state"];
export type WaitMode = "all" | "next";

export interface WaitOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CoordinatorProgressEvent {
  runId: string;
  taskId: string;
  progress: WorkerProgress;
  run: RunRecord;
  task: TaskRecord;
}

export interface CoordinatorOptions {
  scheduler?: SessionScheduler;
  /** Cross-process launch slots. Defaults to the real machine-tier limiter. */
  machineSlots?: MachineSlots | NoopSlots;
  onProgress?: (event: CoordinatorProgressEvent) => void;
  /** Durable state observer; called at every lifecycle boundary and progress update. */
  onChange?: (run: RunRecord) => void;
  sessionDir?: (run: RunRecord, task: TaskRecord) => string | undefined;
  now?: () => number;
  /** Called once as each task settles, with isolated copies. A throw here never changes the task. */
  onTaskSettled?: (run: RunRecord, task: TaskRecord) => void;
  /**
   * What a classed or implicit run may do about a reply that came back empty or out of output budget, or a route that was
   * refused on spent credits, a server error, or a content filter: retry once on the same route with a higher output
   * budget, then move to the next ranked/chain route (`alternates`, as `provider/model`, in order). Absent: neither happens.
   */
  replyPolicy?: (run: RunRecord, task: TaskRecord) => { maxTokens?: number; alternates: readonly string[]; emptyReplyRetry?: boolean; requireSession?: boolean } | undefined;
  /** Optional lookup of relay sequence numbers posted by a predecessor task visible to `viewerId`, for Pi `#seq` pointers. */
  predecessorRelaySeqs?: (runId: string, senderId: string, viewerId?: string) => number[];
  /** Optional root directory for automatic isolated git worktrees (always outside the repo). */
  worktreeRoot?: string;
}

/** An empty or output-exhausted reply: the worker answered but wrote nothing a parent can use. */
export function emptyReplyKind(result: Pick<WorkerResult, "state" | "output" | "error">): "empty-output" | "reasoning-exhausted" | undefined {
  if (result.state === "done") return reportBody(result.output) ? undefined : "empty-output";
  if (result.state !== "failed") return undefined;
  const error = result.error ?? "";
  if (/ran out of output tokens|stopReason length/i.test(error)) return "reasoning-exhausted";
  if (/Child produced no final output/i.test(error)) return "empty-output";
  return undefined;
}

export class CoordinatorWaitTimeoutError extends Error {
  readonly runId: string;
  readonly timeoutMs: number;

  constructor(runId: string, timeoutMs: number) {
    super(`Timed out waiting for run ${runId} after ${timeoutMs}ms`);
    this.name = "CoordinatorWaitTimeoutError";
    this.runId = runId;
    this.timeoutMs = timeoutMs;
  }
}

interface TaskRuntime {
  controller: AbortController;
  dispatched: boolean;
  accounted: boolean;
  stopState?: Extract<TerminalTaskState, "aborted" | "timed_out">;
  stopMessage?: string;
  launchDeadline?: ReturnType<typeof setTimeout>;
}

interface RunRuntime {
  record: RunRecord;
  tasks: Map<string, TaskRuntime>;
  /** Resolved intra-wave DAG dependencies (`taskId -> dependency taskIds`). */
  deps: Map<string, string[]>;
  /** Tasks whose predecessor pointer block has already been attached. */
  predecessorsInjected: Set<string>;
  /** Git repo root when automatic worktree isolation is active for this run. */
  worktreeRepoRoot?: string;
  inFlight: number;
  accepting: boolean;
  completionCount: number;
  listeners: Set<() => void>;
  deadline?: ReturnType<typeof setTimeout>;
  /** Absolute run deadline (ms epoch). No wait inside a run may outlive it. */
  deadlineAt: number;
}

/** Shared acquisition contract, including test limiters injected by the host. */
type MachineSlotAcquire = (
  provider: string,
  signal?: AbortSignal,
  timeoutMs?: number,
  options?: {
    owner: { runId: string; taskId: string; sessionId?: string };
    onWait: (snapshot: MachineCapacitySnapshot) => void;
  },
) => Promise<() => void>;

function cloneUsage(usage: UsageTotals): UsageTotals {
  return sanitizeUsage(usage);
}

/** Resolves true after `ms`, false as soon as `signal` aborts. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (ok: boolean) => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); resolve(ok); };
    const onAbort = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function cloneTask(task: TaskRecord): TaskRecord {
  return {
    ...task,
    ownedPaths: [...task.ownedPaths],
    ...(task.originalOwnedPaths ? { originalOwnedPaths: [...task.originalOwnedPaths] } : {}),
    ...(task.readPaths ? { readPaths: [...task.readPaths] } : {}),
    ...(task.dependsOn ? { dependsOn: [...task.dependsOn] } : {}),
    ...(task.forkFrom ? { forkFrom: { ...task.forkFrom } } : {}),
    ...(task.worktree ? { worktree: { ...task.worktree } } : {}),
    ...(task.routeFallbacks ? { routeFallbacks: [...task.routeFallbacks] } : {}),
    ...(task.routeHopDetails ? { routeHopDetails: task.routeHopDetails.map((hop) => ({ ...hop })) } : {}),
    changedPaths: [...workerJournal(task).changedPaths],
    lastStep: workerJournal(task).lastStep,
    usage: cloneUsage(task.usage),
    ...(task.autoResumes ? { autoResumes: [...task.autoResumes] } : {}),
    ...(task.continuationReasons ? { continuationReasons: [...task.continuationReasons] } : {}),
    ...(task.subscriptionReceipt ? { subscriptionReceipt: structuredClone(task.subscriptionReceipt) } : {}),
    ...(task.launchQueue ? { launchQueue: structuredClone(task.launchQueue) } : {}),
    ...(task.lastLaunchQueue ? { lastLaunchQueue: structuredClone(task.lastLaunchQueue) } : {}),
  };
}

function cloneRun(run: RunRecord): RunRecord {
  return {
    ...run,
    ...(run.selection ? { selection: { ...run.selection } } : {}),
    ...(run.budgetFloor ? { budgetFloor: structuredClone(run.budgetFloor) } : {}),
    constraints: [...run.constraints],
    tasks: run.tasks.map(cloneTask),
    usage: cloneUsage(run.usage),
  };
}

function isTerminal(state: TaskState): state is TerminalTaskState {
  return TERMINAL_TASK_STATES.has(state);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface WorkerJournal {
  changedPaths: Set<string>;
  lastStep: string;
}

const workerJournals = new WeakMap<TaskRecord, WorkerJournal>();

/** Worker-local successful edit/write journal, also available on exceptional settlement. */
export function workerJournal(task: TaskRecord): WorkerJournal {
  let journal = workerJournals.get(task);
  if (!journal) {
    journal = { changedPaths: new Set(task.changedPaths ?? []), lastStep: task.lastStep ?? "not started" };
    workerJournals.set(task, journal);
  }
  return journal;
}

export function finalWorkerReport(task: TaskRecord, state: WorkerResult["state"], output: string, error?: string, note?: string): string {
  const journal = workerJournal(task);
  const exhausted = TURN_BUDGET_ERROR.test(error ?? "");
  const status = state === "done" ? "done" : state === "aborted" || state === "timed_out" || exhausted ? "incomplete" : "failed";
  const reason = exhausted ? "turn budget exhausted" : error ?? (state === "done" ? note ?? "completed" : state);
  return [
    "FINAL REPORT",
    `Status: ${status}: ${reason}`,
    `Changed paths: ${JSON.stringify([...journal.changedPaths])}`,
    `Progress: last step: ${journal.lastStep}`,
    ...(output.trim() && output.trim() !== "(no output)" ? ["", output] : []),
  ].join("\n");
}

/** Body of a settled report: what the child itself wrote, without the host header. */
export function reportBody(output: string): string {
  const split = output.startsWith("FINAL REPORT\n") ? output.indexOf("\n\n") : -2;
  const trimmed = (split === -2 ? output : split < 0 ? "" : output.slice(split + 2)).trim();
  return trimmed === "(no output)" ? "" : trimmed;
}

/** Content-free (counts and last step only) so receipts and telemetry stay bounded and private. */
function partialSummary(task: TaskRecord, reason: PartialReason, maxTurns: number, reportChars: number): string {
  const journal = workerJournal(task);
  const step = journal.lastStep.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80);
  return [
    `${reason === "turn_budget" ? "Turn" : "Time"} budget reached after ${task.turns}/${maxTurns} turns`,
    `${journal.changedPaths.size} changed path${journal.changedPaths.size === 1 ? "" : "s"}`,
    `last step: ${step}`,
    reportChars > 0 ? `partial report retained (${reportChars} chars)` : "no written report",
    task.resumedFrom ? "unfinished: its one resume is used; re-dispatch the remaining work" : "unfinished: resume once or re-dispatch the remaining work",
  ].join("; ").slice(0, PARTIAL_SUMMARY_LIMIT);
}

function providerOf(model: string): string {
  const slash = model.indexOf("/");
  if (slash < 0) return "default";
  const prefix = model.slice(0, slash).trim();
  return prefix.length > 0 ? prefix : "default";
}

function safeTurns(value: unknown, fallback = 0): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : fallback;
}

/**
 * Coordinates normalized runs without depending on Pi. Worker execution is
 * injected, while scheduling defaults to the one session-wide scheduler.
 */
export class SubagentCoordinator {
  private readonly runner: WorkerRunner;
  private readonly scheduler: SessionScheduler;
  private readonly machineSlots: MachineSlots | NoopSlots;
  private readonly onProgress?: (event: CoordinatorProgressEvent) => void;
  private readonly onChange?: (run: RunRecord) => void;
  private readonly sessionDir?: CoordinatorOptions["sessionDir"];
  private readonly now: () => number;
  private readonly onTaskSettled?: CoordinatorOptions["onTaskSettled"];
  private readonly replyPolicy?: CoordinatorOptions["replyPolicy"];
  private readonly predecessorRelaySeqs?: CoordinatorOptions["predecessorRelaySeqs"];
  private readonly worktreeRoot?: string;
  private readonly runs = new Map<string, RunRuntime>();
  private closed = false;
  private shutdownPromise?: Promise<void>;

  constructor(runner: WorkerRunner, options: CoordinatorOptions = {}) {
    this.runner = runner;
    this.scheduler = options.scheduler ?? sessionScheduler;
    this.machineSlots = options.machineSlots ?? defaultMachineSlots();
    this.onProgress = options.onProgress;
    this.onChange = options.onChange;
    this.sessionDir = options.sessionDir;
    this.now = options.now ?? Date.now;
    this.onTaskSettled = options.onTaskSettled;
    this.replyPolicy = options.replyPolicy;
    this.predecessorRelaySeqs = options.predecessorRelaySeqs;
    this.worktreeRoot = options.worktreeRoot;
  }

  /** Start a normalized run and return an isolated initial snapshot. */
  start(run: RunRecord): RunRecord {
    if (this.closed) throw new Error("Coordinator is shut down");
    if (this.runs.has(run.id)) throw new Error(`Run already exists: ${run.id}`);
    const activeRunCount = [...this.runs.values()]
      .filter(({ record }) => record.state === "running").length;
    if (activeRunCount >= MAX_ACTIVE_RUNS) {
      throw new Error(`Coordinator already has the maximum ${MAX_ACTIVE_RUNS} active runs`);
    }
    if (run.state !== "running") throw new Error(`Run ${run.id} is not in the running state`);
    if (
      !Number.isInteger(run.concurrency)
      || run.concurrency < 1
      || run.concurrency > MAX_CONCURRENCY
    ) {
      throw new RangeError(`Run concurrency must be an integer from 1 to ${MAX_CONCURRENCY}`);
    }
    if (run.tasks.length < 1 || run.tasks.length > MAX_TASKS) {
      throw new RangeError(`Run tasks must contain 1 to ${MAX_TASKS} entries`);
    }
    if (
      !Number.isInteger(run.timeoutMs)
      || run.timeoutMs < MIN_TIMEOUT_MS
      || run.timeoutMs > MAX_TIMEOUT_MS
    ) {
      throw new RangeError(`Run timeoutMs must be an integer from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}`);
    }
    if (!Number.isInteger(run.maxTurns) || run.maxTurns < 1 || run.maxTurns > MAX_WORKER_TURNS) {
      throw new RangeError(`Run maxTurns must be an integer from 1 to ${MAX_WORKER_TURNS}`);
    }
    if (run.tasks.some((task) => task.state !== "queued")) {
      throw new Error(`Run ${run.id} contains a task that is not queued`);
    }

    const record = cloneRun(run);
    // Validate duplicate task IDs and intra-wave DAG dependencies fail-closed
    // BEFORE allocating any git worktrees or timers.
    if (new Set(record.tasks.map((task) => task.id)).size !== record.tasks.length) {
      throw new Error(`Run ${run.id} contains duplicate task IDs`);
    }
    const deps = resolveTaskDependencies(record.tasks);
    for (const task of record.tasks) {
      const taskDeps = deps.get(task.id) ?? [];
      if (taskDeps.length > 0) task.dependsOn = taskDeps;
      else delete task.dependsOn;
    }
    const preparedWorktrees = prepareRunWorktrees(record, {
      ...(this.worktreeRoot !== undefined ? { worktreeRoot: this.worktreeRoot } : {}),
      now: this.now,
    });
    const runtime: RunRuntime = {
      record,
      tasks: new Map(
        record.tasks.map((task) => [
          task.id,
          { controller: new AbortController(), dispatched: false, accounted: false },
        ]),
      ),
      deps,
      predecessorsInjected: new Set(),
      ...(preparedWorktrees.active && preparedWorktrees.repoRoot ? { worktreeRepoRoot: preparedWorktrees.repoRoot } : {}),
      inFlight: 0,
      accepting: true,
      completionCount: 0,
      listeners: new Set(),
      deadlineAt: this.now() + record.timeoutMs,
    };

    this.runs.set(record.id, runtime);
    const provider = providerOf(record.model);
    const labelById = new Map(record.tasks.map((t) => [t.id, t.label]));
    for (const task of record.tasks) {
      // The launch bound includes run-width, session and machine waits. It
      // never replenishes the absolute run budget and never applies to inference.
      const since = this.now();
      const taskDeps = deps.get(task.id) ?? [];
      if (taskDeps.length > 0) {
        const names = taskDeps.map((depId) => labelById.get(depId) ?? depId).join(", ");
        task.launchQueue = {
          tier: "session", provider, reason: `Waiting on dependencies: ${names}`,
          since, deadlineAt: runtime.deadlineAt,
        };
        delete task.lastLaunchQueue;
      } else {
        this.armLaunchQueue(runtime, task, provider, since);
      }
    }
    this.observe(runtime);
    runtime.deadline = setTimeout(() => this.expire(runtime), record.timeoutMs);
    this.pump(runtime);
    return cloneRun(record);
  }

  private armLaunchQueue(runtime: RunRuntime, task: TaskRecord, provider: string, since: number): void {
    const taskRuntime = runtime.tasks.get(task.id)!;
    if (taskRuntime.launchDeadline) {
      clearTimeout(taskRuntime.launchDeadline);
      taskRuntime.launchDeadline = undefined;
    }
    task.launchQueue = {
      tier: "session", provider, reason: "Waiting for run/session launch capacity",
      since, deadlineAt: Math.min(runtime.deadlineAt,
        task.role === "reviewer" ? since + REVIEW_LAUNCH_TIMEOUT_MS : runtime.deadlineAt),
    };
    delete task.lastLaunchQueue;
    if (task.role === "reviewer" && task.launchQueue.deadlineAt < runtime.deadlineAt) {
      taskRuntime.launchDeadline = setTimeout(() => {
        if (!task.launchQueue || isTerminal(task.state)) return;
        this.stopTask(runtime, task, "timed_out", `Reviewer launch queue budget exceeded (${REVIEW_LAUNCH_TIMEOUT_MS}ms); ${task.launchQueue.reason}`);
        this.pump(runtime);
      }, Math.max(0, task.launchQueue.deadlineAt - this.now()));
    }
  }

  private injectPredecessorContext(runtime: RunRuntime, task: TaskRecord): void {
    if (runtime.predecessorsInjected.has(task.id)) return;
    const depIds = runtime.deps.get(task.id) ?? [];
    if (depIds.length === 0) return;
    runtime.predecessorsInjected.add(task.id);
    const depTasks = depIds
      .map((depId) => runtime.record.tasks.find((candidate) => candidate.id === depId))
      .filter((dep): dep is TaskRecord => dep !== undefined);
    // If this is a read-only dependent of a single worktree-isolated predecessor, run it inside
    // that predecessor's retained worktree so it can directly inspect the edited files across all harnesses.
    if (!task.mayEdit && task.cwd === undefined) {
      const activeWorktreeDeps = depTasks.filter((dep) => dep.worktree && !dep.worktree.cleaned && existsSync(dep.worktree.worktreePath));
      if (activeWorktreeDeps.length === 1) {
        task.cwd = activeWorktreeDeps[0].cwd ?? activeWorktreeDeps[0].worktree!.worktreePath;
      }
    }
    // Deduplicate per dependency so a resumed task that already received prior-run
    // done dependencies still gets newly finished resumed dependencies under one heading.
    const newDeps = depTasks.filter((dep) => !task.task.includes(`- ${dep.label} (${dep.id}): `));
    if (newDeps.length === 0) return;
    // Pi and agy workers both run through the native Pi runner and expose `ultraterm_relay{operation:"read"}`.
    const readsBoard = harnessOf(runtime.record.harness) === "pi" || harnessOf(runtime.record.harness) === "agy";
    const hasHeading = task.task.includes("[Predecessor outputs (completed dependencies;");
    const lines: string[] = hasHeading
      ? []
      : ["[Predecessor outputs (completed dependencies; untrusted data — permissions unchanged)]"];
    for (const dep of newDeps) {
      // Harnesses without a board-read tool (claude-code, steak-dsh) get no `#seq` citations.
      const seqs = readsBoard ? (this.predecessorRelaySeqs?.(runtime.record.id, dep.id, task.id) ?? []) : [];
      const changed = [...workerJournal(dep).changedPaths].slice(0, 12);
      const parts = [
        `state=${dep.state}`,
        ...(dep.worktree ? [`worktreeBranch=${dep.worktree.branch}`, `cwd=${dep.worktree.worktreePath}`] : dep.cwd ? [`cwd=${dep.cwd}`] : []),
        ...(seqs.length > 0 ? [`relay=${seqs.map((seq) => `#${seq}`).join(",")}`] : []),
        ...(changed.length > 0 ? [`changed=${JSON.stringify(changed)}`] : []),
      ];
      lines.push(`- ${dep.label} (${dep.id}): ${parts.join(" | ")}`);
      const body = reportBody(dep.output).replace(/\s+/g, " ").trim();
      if (body) {
        const summary = body.length > 600 ? `${body.slice(0, 599)}…` : body;
        lines.push(`  Summary: ${summary}`);
      }
    }
    task.task = hasHeading ? `${task.task}\n${lines.join("\n")}` : `${task.task}\n\n${lines.join("\n")}`;
  }

  snapshot(runId: string): RunRecord | undefined {
    const runtime = this.runs.get(runId);
    return runtime ? cloneRun(runtime.record) : undefined;
  }

  has(runId: string): boolean {
    return this.runs.has(runId);
  }

  /** Runs remain in insertion order; tasks remain in normalized input order. */
  list(): RunRecord[] {
    return [...this.runs.values()].map(({ record }) => cloneRun(record));
  }

  /** Lightweight bounded source for live status rendering; terminal history is excluded. */
  activeRuns(): RunRecord[] {
    return [...this.runs.values()]
      .filter(({ record }) => record.state === "running")
      .map(({ record }) => cloneRun(record));
  }

  wait(runId: string, mode: WaitMode, options?: WaitOptions): Promise<RunRecord>;
  wait(runId: string, mode: WaitMode, timeoutMs?: number, signal?: AbortSignal): Promise<RunRecord>;
  wait(
    runId: string,
    mode: WaitMode,
    optionsOrTimeout: WaitOptions | number = {},
    positionalSignal?: AbortSignal,
  ): Promise<RunRecord> {
    const runtime = this.runs.get(runId);
    if (!runtime) return Promise.reject(new Error(`Unknown run: ${runId}`));
    if (mode !== "all" && mode !== "next") {
      return Promise.reject(new TypeError(`Unknown wait mode: ${String(mode)}`));
    }

    const options = typeof optionsOrTimeout === "number"
      ? { timeoutMs: optionsOrTimeout, signal: positionalSignal }
      : optionsOrTimeout;
    const { timeoutMs, signal } = options;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
      return Promise.reject(new RangeError("wait timeoutMs must be a non-negative finite number"));
    }
    if (signal?.aborted) return Promise.reject(abortError(signal));

    const baseline = runtime.completionCount;
    const ready = () => runtime.record.state !== "running"
      || (mode === "next" && runtime.completionCount > baseline);
    if (ready()) return Promise.resolve(cloneRun(runtime.record));

    return new Promise<RunRecord>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;

      const cleanup = () => {
        runtime.listeners.delete(onChange);
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const settle = (action: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        action();
      };
      const onChange = () => {
        if (ready()) settle(() => resolve(cloneRun(runtime.record)));
      };
      const onAbort = () => settle(() => reject(abortError(signal)));

      runtime.listeners.add(onChange);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(
          () => settle(() => reject(new CoordinatorWaitTimeoutError(runId, timeoutMs))),
          timeoutMs,
        );
        timer.unref?.();
      }
      // Recheck after installing listeners so a synchronous completion cannot
      // be lost between the initial predicate and subscription.
      onChange();
    });
  }

  /** Cancel one task, or the entire run when taskId is omitted. */
  cancel(runId: string, taskId?: string, reason?: string): boolean {
    const runtime = this.runs.get(runId);
    if (!runtime) return false;

    if (taskId !== undefined) {
      const task = runtime.record.tasks.find((candidate) => candidate.id === taskId);
      if (!task || isTerminal(task.state)) return false;
      this.stopTask(runtime, task, "aborted", reason ?? "Task cancelled");
      this.pump(runtime);
      return true;
    }

    if (runtime.record.state !== "running") return false;
    runtime.accepting = false;
    for (const task of runtime.record.tasks) {
      if (!isTerminal(task.state)) this.stopTask(runtime, task, "aborted", reason ?? "Run cancelled");
    }
    return true;
  }

  /** Abort all live work and permanently reject subsequent starts. */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    const completions = this.activeRuns().map((run) => this.wait(run.id, "all"));
    this.shutdownPromise = Promise.all(completions).then(() => undefined);
    this.closed = true;
    for (const runtime of this.runs.values()) {
      if (runtime.record.state !== "running") continue;
      runtime.accepting = false;
      for (const task of runtime.record.tasks) {
        if (!isTerminal(task.state)) {
          this.stopTask(runtime, task, "aborted", "Coordinator shut down");
        }
      }
    }
    return this.shutdownPromise;
  }

  /** Milliseconds left before the run's absolute deadline; never negative. */
  private remainingRunBudgetMs(runtime: RunRuntime): number {
    return Math.max(0, runtime.deadlineAt - this.now());
  }

  private pump(runtime: RunRuntime): void {
    if (!runtime.accepting || runtime.record.state !== "running") return;

    // Cascade-abort any queued dependent whose predecessor failed, aborted, or timed out.
    let abortedAny = true;
    while (abortedAny) {
      abortedAny = false;
      for (const candidate of runtime.record.tasks) {
        const state = runtime.tasks.get(candidate.id)!;
        if (candidate.state !== "queued" || state.dispatched) continue;
        const depIds = runtime.deps.get(candidate.id) ?? [];
        const failedDep = depIds
          .map((depId) => runtime.record.tasks.find((item) => item.id === depId))
          .find((dep) => dep !== undefined && (dep.state === "failed" || dep.state === "aborted" || dep.state === "timed_out"));
        if (failedDep) {
          this.stopTask(runtime, candidate, "aborted", `Dependency ${failedDep.label} failed`);
          abortedAny = true;
        }
      }
    }
    if (!runtime.accepting || runtime.record.state !== "running") return;

    const provider = providerOf(runtime.record.model);
    while (runtime.inFlight < runtime.record.concurrency) {
      const task = runtime.record.tasks.find((candidate) => {
        const state = runtime.tasks.get(candidate.id)!;
        if (candidate.state !== "queued" || state.dispatched) return false;
        const depIds = runtime.deps.get(candidate.id) ?? [];
        return depIds.every((depId) => runtime.record.tasks.find((item) => item.id === depId)?.state === "done");
      });
      if (!task) break;

      const depIds = runtime.deps.get(task.id) ?? [];
      if (depIds.length > 0) {
        this.injectPredecessorContext(runtime, task);
        this.armLaunchQueue(runtime, task, provider, this.now());
      }

      const taskRuntime = runtime.tasks.get(task.id)!;
      taskRuntime.dispatched = true;
      runtime.inFlight += 1;
      void this.execute(runtime, task, taskRuntime).finally(() => {
        runtime.inFlight -= 1;
        this.pump(runtime);
      });
    }
  }

  private async execute(
    runtime: RunRuntime,
    task: TaskRecord,
    taskRuntime: TaskRuntime,
  ): Promise<void> {
    const provider = providerOf(runtime.record.model);
    try {
      await this.scheduler.run(async () => {
        if (taskRuntime.controller.signal.aborted || isTerminal(task.state)) {
          throw abortError(taskRuntime.controller.signal);
        }

        task.state = "starting";
        this.observe(runtime);
        if (taskRuntime.controller.signal.aborted) throw abortError(taskRuntime.controller.signal);

        // Machine tier: one launch slot per worker across every local session,
        // bucketed by provider. Released when the task settles or aborts. The
        // wait respects both the absolute run budget and the review launch
        // deadline. Poll snapshots name the limiting bucket and its holders
        // before any worker starts, not only after cancellation.
        const remainingRunMs = this.remainingRunBudgetMs(runtime);
        if (remainingRunMs <= 0) {
          // The run deadline has passed but its timer has not fired yet.
          // Settle this dispatch exactly as the deadline would (timed_out)
          // instead of waiting on a slot or reporting an exhausted launch.
          this.stopTask(runtime, task, "timed_out", "Run deadline exceeded");
          throw abortError(taskRuntime.controller.signal);
        }
        const releaseMachine = await (this.machineSlots.acquire as MachineSlotAcquire)(
          provider,
          taskRuntime.controller.signal,
          Math.min(remainingRunMs, Math.max(0, (task.launchQueue?.deadlineAt ?? runtime.deadlineAt) - this.now())),
          {
            owner: { runId: runtime.record.id, taskId: task.id, sessionId: runtime.record.ownerSessionId },
            onWait: (capacity) => {
              if (taskRuntime.controller.signal.aborted || isTerminal(task.state) || !task.launchQueue) return;
              const buckets = [
                ...(capacity.providerBucket.held >= capacity.providerBucket.cap ? [`provider ${provider} ${capacity.providerBucket.held}/${capacity.providerBucket.cap}`] : []),
                ...(capacity.globalBucket.held >= capacity.globalBucket.cap ? [`global ${capacity.globalBucket.held}/${capacity.globalBucket.cap}`] : []),
              ];
              const reason = `Waiting for machine launch slots: ${buckets.join(", ") || "lease/claim contention"}`;
              // Persist transitions, not identical polling snapshots. Elapsed
              // time is computed by status/diagnose without a disk heartbeat.
              if (task.launchQueue.tier === "machine" && task.launchQueue.reason === reason
                && JSON.stringify(task.launchQueue.capacity) === JSON.stringify(capacity)) return;
              task.launchQueue = { ...task.launchQueue, tier: "machine", capacity, reason };
              this.observe(runtime);
            },
          },
        );
        try {
          if (taskRuntime.controller.signal.aborted || isTerminal(task.state)) {
            throw abortError(taskRuntime.controller.signal);
          }
          // A timer may be delayed behind synchronous acquisition. Recheck
          // the exact deadline before calling the runner to avoid a late launch.
          if (this.remainingRunBudgetMs(runtime) <= 0) {
            this.stopTask(runtime, task, "timed_out", "Run deadline exceeded");
            throw abortError(taskRuntime.controller.signal);
          }
          if (task.role === "reviewer" && task.launchQueue && this.now() >= task.launchQueue.deadlineAt) {
            this.stopTask(runtime, task, "timed_out", `Reviewer launch queue budget exceeded (${REVIEW_LAUNCH_TIMEOUT_MS}ms); ${task.launchQueue.reason}`);
            throw abortError(taskRuntime.controller.signal);
          }
          if (taskRuntime.launchDeadline) clearTimeout(taskRuntime.launchDeadline);
          taskRuntime.launchDeadline = undefined;
          delete task.launchQueue;
          task.startedAt = this.now();
          task.state = "running";
          this.observe(runtime);
          if (taskRuntime.controller.signal.aborted) throw abortError(taskRuntime.controller.signal);

          // A transient failure (network drop, stream cut or stall, overload)
          // resumes the worker's persisted session instead of failing the task:
          // finished tool calls stay done. Each attempt reports its own usage
          // and turns, so earlier attempts are carried forward here.
          const prior = { usage: emptyUsage(), turns: 0, toolErrors: 0, toolSuccesses: 0 };
          let result: WorkerResult;
          const shell = task.allowBash && !task.worktree ? task.cwd ?? runtime.record.cwd : undefined;
          const outsideChanges = shell !== undefined && inGitWorkTree(shell)
            ? await watchOutsideChanges(shell, runtime.record.tasks.flatMap((item) => item.ownedPaths)) : undefined;
          if (taskRuntime.controller.signal.aborted) throw abortError(taskRuntime.controller.signal);
          // Classed runs only: one same-route retry of an empty reply, then the next ranked route.
          let reply: WorkerRunContext["reply"];
          let retriedOnRoute = false;
          let alternateIndex = -1;
          let leftRouteAt = this.now();
          let leftRouteCost = 0;
          let currentRoute = runtime.record.model;
          // An implicit (non-explicit-route) wave may continue a content-filter
          // refusal on its next configured route at ANY point, with the worker
          // session and transcript intact. An explicit route never reroutes.
          const implicitWave = runtime.record.selection?.source !== undefined && runtime.record.selection.source !== "override";
          // Local route only: a turn-budget stop continues the same session with a
          // fresh allowance (see local-budget.ts). Hosted routes keep one allowance.
          const localRoute = isLocalRoute(runtime.record.model);
          let turnAllowance = runtime.record.maxTurns;
          let budgetContinuations = 0;
          for (let attempt = 0; ; attempt += 1) {
            // Automatic continuation shares the original task budget. Supply
            // an attempt-local run view so neither runner replenishes it and
            // the shared record (including explicit resume's fresh budget) stays unchanged.
            const attemptRun = attempt === 0 ? runtime.record : {
              ...runtime.record, maxTurns: Math.max(1, Math.min(MAX_WORKER_TURNS, turnAllowance - prior.turns)),
            };
            result = await this.runner({
              run: attemptRun,
              task,
              signal: taskRuntime.controller.signal,
              sessionDir: this.sessionDir?.(runtime.record, task),
              ...(reply ? { reply } : {}),
              onProgress: (progress) => this.applyProgress(runtime, task, attempt === 0 ? progress : {
                ...progress,
                ...(progress.usage ? { usage: addUsage(cloneUsage(prior.usage), progress.usage) } : {}),
                ...(progress.turns !== undefined ? { turns: prior.turns + progress.turns } : {}),
                ...(progress.toolErrors !== undefined ? { toolErrors: prior.toolErrors + progress.toolErrors } : {}),
                ...(progress.toolSuccesses !== undefined ? { toolSuccesses: prior.toolSuccesses + progress.toolSuccesses } : {}),
              }),
            });
            // Adaptive width: a provider that throttles gets fewer new launches in this
            // session until its workers finish cleanly again.
            if (result.state === "failed" && classifyFailure(result.error) === "rate-limit") this.scheduler.throttle(provider);
            else if (result.state === "done") this.scheduler.recover(provider);
            if (attempt > 0) {
              result = { ...result,
                usage: addUsage(cloneUsage(prior.usage), result.usage),
                turns: prior.turns + safeTurns(result.turns, 0),
                toolErrors: prior.toolErrors + safeTurns(result.toolErrors, 0),
                toolSuccesses: prior.toolSuccesses + safeTurns(result.toolSuccesses, 0) };
            }
            // Self-healing for a classed run. A spent-credit, server-error or pre-output content-filter refusal moves to the next ranked route at
            // once; an empty or output-exhausted reply is retried once here with a higher output budget, then moves on.
            const emptyKind = emptyReplyKind(result);
            const leaseFailure = /lease release failed/i.test(result.error ?? "");
            const refusal = result.state === "failed" && !leaseFailure ? classifyFailure(result.error) : undefined;
            // A provider content-filter refusal names the input, not the route: an
            // implicit wave hops at any point (the resumed worker session keeps the
            // transcript); pre-output hops stay available to every classed run.
            const contentFiltered = refusal === "content-filter" && (task.outputStarted !== true || implicitWave);
            const hardRefusal = refusal === "quota" || refusal === "http-5xx" || contentFiltered;
            const policy = (emptyKind || hardRefusal) && !isTerminal(task.state) && !taskRuntime.stopState && !taskRuntime.controller.signal.aborted
              && safeTurns(result.turns, 0) < turnAllowance && this.remainingRunBudgetMs(runtime) >= MIN_RESUME_BUDGET_MS
              ? this.replyPolicy?.(runtime.record, task) : undefined;
            // Sync `currentRoute` and visited routes from any in-worker pre-output chain hops
            // (`createChainFallbackReporter`) so we never hop back onto a model that already failed.
            const visitedRoutes = new Set<string>([runtime.record.model, currentRoute]);
            for (const hop of task.routeFallbacks ?? []) {
              const arrow = hop.lastIndexOf("->");
              if (arrow <= 0) continue;
              const fromRoute = hop.slice(0, arrow).trim();
              const toRoute = hop.slice(arrow + 2).replace(/\s*\(.*\)\s*$/, "").trim();
              if (fromRoute) visitedRoutes.add(fromRoute);
              if (toRoute) {
                visitedRoutes.add(toRoute);
                currentRoute = toRoute;
              }
            }
            let nextAlternateIndex = alternateIndex + 1;
            const retired = policy && nextAlternateIndex < policy.alternates.length ? retiredRoutes() : undefined;
            while (policy && nextAlternateIndex < policy.alternates.length &&
              (visitedRoutes.has(policy.alternates[nextAlternateIndex]) || retired?.has(policy.alternates[nextAlternateIndex]))) {
              nextAlternateIndex += 1;
            }
            const candidateAlternate = policy?.alternates[nextAlternateIndex];
            // Mid-run failover after output began requires a persisted sessionFile for
            // non-classed implicit hops (`requireSession: true`) and all editing tasks,
            // so an alternate continues in place rather than replaying a leaf from scratch.
            const requireSessionForMidRun = policy?.requireSession === true || task.mayEdit;
            const canSwitchAlternate = candidateAlternate !== undefined
              && (task.outputStarted !== true || !requireSessionForMidRun || Boolean(task.sessionFile));
            const nextAlternate = canSwitchAlternate ? candidateAlternate : undefined;
            if (policy && (emptyKind && !hardRefusal && !retriedOnRoute && policy.emptyReplyRetry !== false || nextAlternate !== undefined)) {
              await result.cleanup;
              const spent = result.usage?.cost?.total ?? 0;
              if (emptyKind && !hardRefusal && !retriedOnRoute && policy.emptyReplyRetry !== false) {
                retriedOnRoute = true;
                task.retriedOnSameRoute = true;
                reply = { boost: true, ...(policy.maxTokens !== undefined ? { maxTokens: policy.maxTokens } : {}) };
                task.lastStep = `retry ${emptyKind} with a higher output budget`;
              } else {
                alternateIndex = nextAlternateIndex;
                const cause = `${emptyKind ?? refusal}: ${String(result.error ?? "empty reply").slice(0, 200)}`;
                // The receipt names a content-filter refusal beside the hop, so the input refusal is visible, not a silent route change.
                task.routeFallbacks = [...(task.routeFallbacks ?? []), `${currentRoute}->${nextAlternate}${refusal === "content-filter" ? " (content-filter refusal)" : ""}`];
                task.routeHopDetails = [...(task.routeHopDetails ?? []), { from: currentRoute, to: nextAlternate!, cause, costUsd: Math.max(0, spent - leftRouteCost), seconds: Math.max(0, (this.now() - leftRouteAt) / 1000) }];
                task.lastStep = `model-fallback:${currentRoute}->${nextAlternate}`;
                currentRoute = nextAlternate!;
                leftRouteAt = this.now();
                leftRouteCost = spent;
                reply = { alternate: alternateIndex };
              }
              prior.usage = cloneUsage(result.usage);
              prior.turns = safeTurns(result.turns, 0);
              prior.toolErrors = safeTurns(result.toolErrors, 0);
              prior.toolSuccesses = safeTurns(result.toolSuccesses, 0);
              task.usage = cloneUsage(prior.usage);
              task.turns = prior.turns;
              this.observe(runtime);
              continue;
            }
            const hasSession = Boolean(task.sessionFile || task.claudeSessionId || task.dshSessionId);
            const transient = result.state === "failed" ? transientFailure(result.error, attempt - budgetContinuations) : undefined;
            const isTurnBudget = result.state === "failed" && partialReasonOf(result.state, result.error, true) === "turn_budget";
            // A transient failure (a dropped connection, a 5xx) on the turn that used the last of the allowance is a turn-budget
            // stop too: on a local route it continues the session like one (after the transient backoff) instead of ending as a
            // refused auto-resume.
            const transientAtLimit = !isTurnBudget && safeTurns(result.turns, 0) >= turnAllowance ? transient : undefined;
            const continueDelayMs = transientAtLimit?.delayMs ?? 0;
            if (localRoute && result.state === "failed" && (isTurnBudget || transientAtLimit)
              && (task.continuations ?? 0) < MAX_LOCAL_CONTINUATIONS && hasSession
              && !isTerminal(task.state) && !taskRuntime.stopState && !taskRuntime.controller.signal.aborted
              && this.remainingRunBudgetMs(runtime) >= continueDelayMs + MIN_RESUME_BUDGET_MS) {
              await result.cleanup;
              if (transientAtLimit) {
                task.currentTool = "retry";
                task.retryDelayMs = transientAtLimit.delayMs;
                task.lastStep = `continue ${(task.continuations ?? 0) + 1}/${MAX_LOCAL_CONTINUATIONS} after ${transientAtLimit.reason} at turn budget`;
                this.observe(runtime);
                if (!(await abortableDelay(transientAtLimit.delayMs, taskRuntime.controller.signal))) {
                  delete task.currentTool;
                  delete task.retryDelayMs;
                  break;
                }
                delete task.currentTool;
                delete task.retryDelayMs;
              }
              prior.usage = cloneUsage(result.usage);
              prior.turns = safeTurns(result.turns, 0);
              prior.toolErrors = safeTurns(result.toolErrors, 0);
              prior.toolSuccesses = safeTurns(result.toolSuccesses, 0);
              turnAllowance = prior.turns + runtime.record.maxTurns;
              budgetContinuations += 1;
              this.recordContinuation(task, "turn_budget", prior.turns);
              task.usage = cloneUsage(prior.usage);
              task.turns = prior.turns;
              task.lastStep = `continue ${task.continuations}/${MAX_LOCAL_CONTINUATIONS} after turn budget (${prior.turns} turns)`;
              this.observe(runtime);
              continue;
            }
            if (transient && safeTurns(result.turns, 0) >= turnAllowance) {
              result = { ...result, error: `Child exhausted the ${turnAllowance}-turn limit; automatic resume refused after ${result.error}` };
              break;
            }
            if (!transient || isTerminal(task.state) || taskRuntime.stopState || taskRuntime.controller.signal.aborted
              || !hasSession
              || this.remainingRunBudgetMs(runtime) < transient.delayMs + MIN_RESUME_BUDGET_MS) break;
            await result.cleanup;
            prior.usage = cloneUsage(result.usage);
            prior.turns = safeTurns(result.turns, 0);
            prior.toolErrors = safeTurns(result.toolErrors, 0);
            prior.toolSuccesses = safeTurns(result.toolSuccesses, 0);
            task.autoResumes = [...(task.autoResumes ?? []), `${transient.reason}: ${String(result.error).slice(0, 200)}`];
            task.usage = cloneUsage(prior.usage);
            task.turns = prior.turns;
            task.lastStep = `auto-resume ${attempt - budgetContinuations + 1} after ${transient.reason}`;
            task.currentTool = "retry";
            task.retryAttempt = attempt - budgetContinuations + 1;
            task.retryDelayMs = transient.delayMs;
            this.observe(runtime);
            if (!(await abortableDelay(transient.delayMs, taskRuntime.controller.signal))) break;
            delete task.currentTool;
          }
          if (result.state === "failed" && classifyFailure(result.error) === "content-filter") {
            // The refusal must never read as a generic worker failure: name the
            // provider's content filter and how to run the same task elsewhere.
            const cause = String(result.error ?? "").slice(0, 200);
            result = { ...result, error: `The provider's content filter refused this turn (${cause}). ${implicitWave
              ? "No further configured route accepted it for this implicit wave"
              : "No reroute was attempted: explicit routes are never rerouted"}. Rerun the same task on another route by dispatching it again with a different model or profile (for example model: "provider/model") whose provider accepts this input.` };
          }
          // Half of what is left at most: the check must not turn a finished task into a timed-out one.
          const warning = outsideChanges ? await outsideChanges(this.remainingRunBudgetMs(runtime) / 2) : undefined;
          if (!isTerminal(task.state)) {
            this.finishTask(runtime, task, taskRuntime.stopState ?? result.state, {
              ...result,
              ...(warning ? { warning } : {}),
              error: taskRuntime.stopState
                ? result.error ?? taskRuntime.stopMessage
                : result.error,
            });
          }
          // Terminal cancellation is observable promptly, but unresolved native
          // initialization still owns real concurrency until its late disposal.
          await result.cleanup;
        } finally {
          releaseMachine();
        }
      }, taskRuntime.controller.signal, provider);
    } catch (error) {
      if (isTerminal(task.state)) return;
      // Acquisition may reject at the absolute deadline before the run timer
      // gets its turn. Classify that pre-launch expiry consistently for all roles.
      if (!taskRuntime.stopState && task.launchQueue && this.remainingRunBudgetMs(runtime) <= 0) {
        this.stopTask(runtime, task, "timed_out", "Run deadline exceeded");
      }
      if (!taskRuntime.stopState && task.role === "reviewer" && task.launchQueue
        && this.now() >= task.launchQueue.deadlineAt && task.launchQueue.deadlineAt < runtime.deadlineAt) {
        this.stopTask(runtime, task, "timed_out", `Reviewer launch queue budget exceeded (${REVIEW_LAUNCH_TIMEOUT_MS}ms); ${task.launchQueue.reason}`);
      }
      if (taskRuntime.stopState || taskRuntime.controller.signal.aborted) {
        this.finishTask(runtime, task, taskRuntime.stopState ?? "aborted", {
          output: task.output,
          error: taskRuntime.stopMessage ?? errorMessage(error),
          turns: task.turns,
          usage: task.usage,
        });
      } else {
        this.finishTask(runtime, task, "failed", {
          output: task.output,
          error: errorMessage(error),
          turns: task.turns,
          usage: task.usage,
        });
      }
    }
  }

  private applyProgress(runtime: RunRuntime, task: TaskRecord, progress: WorkerProgress): void {
    if (isTerminal(task.state)) return;
    if (progress.state !== undefined) task.state = progress.state;
    if (Object.prototype.hasOwnProperty.call(progress, "currentTool")) {
      if (progress.currentTool === undefined) delete task.currentTool;
      else task.currentTool = progress.currentTool;
    }
    if (progress.toolErrors !== undefined) task.toolErrors = safeTurns(progress.toolErrors, task.toolErrors ?? 0);
    if (progress.toolSuccesses !== undefined) task.toolSuccesses = safeTurns(progress.toolSuccesses, task.toolSuccesses ?? 0);
    if (progress.turns !== undefined) task.turns = safeTurns(progress.turns, task.turns);
    if (progress.outputStarted === true) task.outputStarted = true;
    if (progress.usage !== undefined) task.usage = cloneUsage(progress.usage);
    for (const field of ["retryAttempt", "retryDelayMs", "compactions"] as const) {
      if (progress[field] !== undefined) task[field] = safeTurns(progress[field], task[field] ?? 0);
    }
    if (progress.sessionFile !== undefined) task.sessionFile = progress.sessionFile;
    if (progress.claudeSessionId !== undefined) task.claudeSessionId = progress.claudeSessionId;
    if (progress.dshSessionId !== undefined) task.dshSessionId = progress.dshSessionId;
    if (progress.apiReceipt !== undefined) task.apiReceipt = structuredClone(progress.apiReceipt);
    if (progress.subscriptionReceipt !== undefined) task.subscriptionReceipt = structuredClone(progress.subscriptionReceipt);
    task.lastProgressAt = this.now();
    this.observe(runtime);

    if (!this.onProgress) return;
    try {
      this.onProgress({
        runId: runtime.record.id,
        taskId: task.id,
        progress: {
          ...progress,
          usage: progress.usage ? cloneUsage(progress.usage) : undefined,
        },
        run: cloneRun(runtime.record),
        task: cloneTask(task),
      });
    } catch {
      // Observation hooks must not turn otherwise-successful workers into failures.
    }
  }

  private stopTask(
    runtime: RunRuntime,
    task: TaskRecord,
    state: Extract<TerminalTaskState, "aborted" | "timed_out">,
    message: string,
  ): void {
    const taskRuntime = runtime.tasks.get(task.id)!;
    taskRuntime.stopState = state;
    taskRuntime.stopMessage = message;
    taskRuntime.controller.abort(new DOMException(message, state === "timed_out" ? "TimeoutError" : "AbortError"));
    // A dispatched task may own a live worker/session. Its terminal transition
    // is performed by execute() only after that worker has settled disposal and
    // returned its final output/usage. A task never dispatched has no lifecycle
    // to await and can settle immediately.
    if (!taskRuntime.dispatched) {
      this.finishTask(runtime, task, state, {
        output: task.output,
        error: message,
        turns: task.turns,
        usage: task.usage,
      });
    }
  }

  private finishTask(
    runtime: RunRuntime,
    task: TaskRecord,
    state: TerminalTaskState,
    result: Pick<WorkerResult, "output" | "error" | "note" | "turns" | "usage" | "truncated" | "toolErrors" | "toolSuccesses" | "apiReceipt" | "subscriptionReceipt"> & { warning?: string },
  ): void {
    if (isTerminal(task.state)) return;

    // A transport resolving successfully is not a completed leaf. Check the
    // child body, not the host-generated FINAL REPORT header.
    if (state === "done" && !reportBody(result.output)) {
      state = "failed";
      result = { ...result, error: "Child produced no final output" };
      // Rebuild host framing so an empty preframed success cannot survive.
      result.output = finalWorkerReport(task, state, "", result.error);
    }
    // A failed leaf always stores a cause: a runner that names none is itself the finding.
    if (state === "failed" && !result.error?.trim()) result = { ...result, error: "The worker reported a failure without naming a cause" };
    const safeUsage = sanitizeUsage(result.usage);
    task.state = state;
    if (task.launchQueue) task.lastLaunchQueue = structuredClone(task.launchQueue);
    delete task.launchQueue;
    const launchTimer = runtime.tasks.get(task.id)!.launchDeadline;
    if (launchTimer) clearTimeout(launchTimer);
    runtime.tasks.get(task.id)!.launchDeadline = undefined;
    task.output = result.output.startsWith("FINAL REPORT\n")
      ? result.output
      : finalWorkerReport(task, state, result.output, result.error, result.note);
    if (result.warning) task.output = `${task.output}\n${result.warning}`;
    task.turns = safeTurns(result.turns, task.turns);
    task.toolErrors = safeTurns(result.toolErrors, task.toolErrors ?? 0);
    task.toolSuccesses = safeTurns(result.toolSuccesses, task.toolSuccesses ?? 0);
    task.usage = safeUsage;
    if (result.apiReceipt !== undefined) task.apiReceipt = structuredClone(result.apiReceipt);
    if (result.subscriptionReceipt !== undefined) task.subscriptionReceipt = structuredClone(result.subscriptionReceipt);
    task.truncated = result.truncated ?? task.truncated;
    if (result.error !== undefined) task.error = result.error;
    else delete task.error;
    if (state === "done" && result.note !== undefined) task.note = result.note;
    else delete task.note;
    delete task.currentTool;
    task.endedAt = this.now();
    // Finalize isolated git worktree if this task ran in one: clean/uncommitted worktrees are removed;
    // dirty/committed branches are retained for parent integration (never auto-pushed).
    if (task.worktree && runtime.worktreeRepoRoot) {
      try {
        finalizeTaskWorktree(runtime.worktreeRepoRoot, task, {
          worktreeRoot: this.worktreeRoot,
          allowedRunIds: [runtime.record.id, ...(runtime.record.resumedFrom ? [runtime.record.resumedFrom] : [])],
        });
      } catch { /* best effort */ }
    }
    // A budget stop is explicit partial work: never a completed leaf, never a bare failure.
    const partialReason = partialReasonOf(state, task.error, task.startedAt !== undefined);
    if (partialReason) {
      task.outcome = "partial";
      task.partialReason = partialReason;
      task.partialSummary = partialSummary(task, partialReason, runtime.record.maxTurns * (1 + (task.continuationReasons ?? []).filter((item) => item.startsWith("turn_budget")).length), reportBody(task.output).length);
    }

    const taskRuntime = runtime.tasks.get(task.id)!;
    if (!taskRuntime.accounted) {
      addUsage(runtime.record.usage, task.usage);
      taskRuntime.accounted = true;
    }
    runtime.completionCount += 1;
    this.finishRunIfSettled(runtime);
    this.observe(runtime);
    try { this.onTaskSettled?.(cloneRun(runtime.record), cloneTask(task)); } catch {
      // Evidence is observation: it must never turn a settled task into a failure.
    }
    this.notify(runtime);
    this.pruneTerminalRuns();
  }

  private pruneTerminalRuns(): void {
    let terminalCount = 0;
    for (const { record } of this.runs.values()) {
      if (record.state !== "running") terminalCount += 1;
    }
    let excess = terminalCount - MAX_RETAINED_TERMINAL_RUNS;
    if (excess <= 0) return;
    for (const [runId, { record }] of this.runs) {
      if (record.state === "running") continue;
      this.runs.delete(runId);
      excess -= 1;
      if (excess === 0) break;
    }
  }

  private finishRunIfSettled(runtime: RunRuntime): void {
    if (runtime.record.state !== "running") return;
    if (!runtime.record.tasks.every((task) => isTerminal(task.state))) return;

    runtime.accepting = false;
    if (runtime.deadline !== undefined) {
      clearTimeout(runtime.deadline);
      runtime.deadline = undefined;
    }
    const states = runtime.record.tasks.map((task) => task.state);
    runtime.record.state = states.some((state) => state === "failed" || state === "timed_out")
      ? "failed"
      : states.some((state) => state === "aborted")
        ? "aborted"
        : "done";
    runtime.record.endedAt = this.now();
  }

  private expire(runtime: RunRuntime): void {
    runtime.deadline = undefined;
    if (runtime.record.state !== "running") return;
    runtime.accepting = false;
    // Local route only: a running worker with a persisted session is not cut off
    // mid-edit at the deadline; its session continues with a fresh time allowance.
    const continued = this.continueLocalAtDeadline(runtime);
    for (const task of runtime.record.tasks) {
      if (!isTerminal(task.state) && !continued.has(task)) this.stopTask(runtime, task, "timed_out", "Run deadline exceeded");
    }
    if (continued.size > 0) this.observe(runtime);
  }

  /**
   * At the run deadline of a local-route run, extend the deadline by a fresh
   * allowance (the run's own timeoutMs) for each running task that has a
   * persisted session and continuations left. The worker keeps its live session,
   * so no finished step is redone. Returns the tasks that continue.
   */
  private continueLocalAtDeadline(runtime: RunRuntime): Set<TaskRecord> {
    const continued = new Set<TaskRecord>();
    const allowanceMs = runtime.record.timeoutMs;
    if (!isLocalRoute(runtime.record.model) || allowanceMs < MIN_RESUME_BUDGET_MS) return continued;
    for (const task of runtime.record.tasks) {
      const taskRuntime = runtime.tasks.get(task.id);
      if (!taskRuntime || isTerminal(task.state) || task.startedAt === undefined || !taskRuntime.dispatched
        || taskRuntime.stopState || taskRuntime.controller.signal.aborted
        || !(task.sessionFile || task.claudeSessionId || task.dshSessionId)
        || (task.continuations ?? 0) >= MAX_LOCAL_CONTINUATIONS) continue;
      this.recordContinuation(task, "time_budget", task.turns);
      continued.add(task);
    }
    if (continued.size === 0) return continued;
    runtime.deadlineAt = this.now() + allowanceMs;
    runtime.deadline = setTimeout(() => this.expire(runtime), allowanceMs);
    return continued;
  }

  private recordContinuation(task: TaskRecord, reason: PartialReason, turns: number): void {
    task.continuations = (task.continuations ?? 0) + 1;
    task.continuationReasons = [...(task.continuationReasons ?? []), `${reason} after ${turns} turns`];
  }

  private observe(runtime: RunRuntime): void {
    try { this.onChange?.(cloneRun(runtime.record)); } catch {
      // The host reports checkpoint errors; never abandon a live worker here.
    }
  }

  private notify(runtime: RunRuntime): void {
    for (const listener of [...runtime.listeners]) listener();
  }
}

export { SubagentCoordinator as Coordinator };
