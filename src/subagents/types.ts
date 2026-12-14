import type { ReviewRevision } from "./review-revision.ts";
import type { ClaudeAccountId } from "./claude-account.ts";
import type { ClaudeCodeEffortSource } from "./claude-code-models.ts";
import type { MachineCapacitySnapshot } from "./machine-slots.ts";

/** Reviewer launch waits are bounded independently of the execution budget. */
export const REVIEW_LAUNCH_TIMEOUT_MS = 60_000;

export interface LaunchQueue {
  tier: "session" | "machine";
  provider: string;
  reason: string;
  since: number;
  deadlineAt: number;
  capacity?: MachineCapacitySnapshot;
}

export const USAP_VERSION = "1.3" as const;
/** Execution harness that serves a run's leaves. `"pi"` is the native default;
 * `"claude-code"` is the official headless Claude CLI runner (read,
 * write and shell leaves; writes are scoped by CLI permission rules);
 * `"steak-dsh"` is the DSH headless CLI with the Steak DSH bundle on an exact
 * `steak-dsh/<provider>/<model-id>` registry route (writes scoped by CLI owned-path
 * rules; no relay steering; session continuity via `--session-id`);
 * `"agy"` runs an exact `agy/<model-id>` route over `agy acp --process-per-session`
 * through Pi's guarded tool sandbox (full `ownedPaths`, `readPaths`, relay steering,
 * checkpoints, and worktree isolation). The field is omitted on records that never left the Pi default. */
export const HARNESS_IDS = ["pi", "claude-code", "steak-dsh", "agy"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
/** Worktree isolation policy for a wave. `"auto"` isolates multi-writer git waves (`>=2` `mayEdit: true` tasks). */
export const WORKSPACE_MODES = ["auto", "worktree", "shared"] as const;
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number];
/** Warm Pi session fork source (same parent session only). */
export interface TaskForkSource {
  runId: string;
  taskId: string;
}
/** Receipt for a task-isolated git worktree (never auto-pushed). */
export interface TaskWorktreeReceipt {
  worktreePath: string;
  branch: string;
  baseCommit: string;
  dirty: boolean;
  committed?: boolean;
  diffStat?: string;
  cleaned?: boolean;
}
/** Never infer durability or capability from an absent field: absent means Pi. */
export function harnessOf(value: HarnessId | undefined): HarnessId {
  return value ?? "pi";
}
/** Safety bound on one dispatch, not a target: a wave is as wide as the work has independent leaves. */
export const MAX_TASKS = 64;
export const MAX_ACTIVE_RUNS = 16;
export const MAX_RETAINED_TERMINAL_RUNS = 50;
/** Fallback launch width when a dispatch supplies no usable task count. */
export const DEFAULT_CONCURRENCY = 4;
/** Hard ceiling on any launch width. The width that actually runs is decided by capacity (see capacity.ts). */
export const MAX_CONCURRENCY = 64;
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
export const MIN_TIMEOUT_MS = 1_000;
/** Eight hours: one dispatch may hold a long-horizon leaf instead of re-dispatching it. */
export const MAX_TIMEOUT_MS = 8 * 60 * 60_000;
/** Per-task worker turn budget when a dispatch supplies none. */
export const DEFAULT_MAX_TURNS = 64;
/** Hard ceiling for the per-task worker turn budget. */
export const MAX_MAX_TURNS = 2048;
/** Schema ceiling exposed to the extension's `maxTurns` dispatch field. */
export const MAX_WORKER_TURNS = MAX_MAX_TURNS;
export const OUTPUT_LIMIT = 20_000;
export const RELAY_BODY_LIMIT = 4_000;
export const RELAY_MAILBOX_LIMIT = 100;
export const RELAY_RUN_LIMIT = 500;

export type SubagentRole = "scout" | "worker" | "reviewer";
export type TaskState =
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "aborted"
  | "timed_out";
export type RunState = "running" | "done" | "failed" | "aborted";

/** A budget stop that leaves usable but unfinished work. The task keeps its
 * terminal state (`failed` for turns, `timed_out` for time); `outcome: "partial"`
 * is the explicit marker, so a partial can never be read as a completed leaf. */
export type TaskOutcome = "partial";
export type PartialReason = "turn_budget" | "time_budget";
/** Upper bound for the retained-work summary carried in receipts and telemetry. */
export const PARTIAL_SUMMARY_LIMIT = 400;

/** The one pattern for "this error is a turn-budget stop" (Pi and Claude workers). */
export const TURN_BUDGET_ERROR = /turn.limit|turn budget/i;

/** Classify a settled task. Only a task that actually started can retain work. */
export function partialReasonOf(state: TaskState, error: string | undefined, started: boolean): PartialReason | undefined {
  if (state === "timed_out") return started ? "time_budget" : undefined;
  if (state === "failed" && TURN_BUDGET_ERROR.test(error ?? "")) return "turn_budget";
  return undefined;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export interface SubagentTaskInput {
  label: string;
  task: string;
  role?: SubagentRole;
  mayEdit?: boolean;
  ownedPaths?: string[];
  /** Read-only artifact roots outside the run cwd for a read-only leaf (J-3760).
   * Validated at dispatch: private agent homes only, existing real directories,
   * never on a task that may edit. Granted read-only, never writable. */
  readPaths?: string[];
  allowBash?: boolean;
  /** Reviewer leaves only: the revision under review (`<rev>` or `<base>..<head>`). USAP resolves it in the
   * run cwd at dispatch and stages the changed-code diff itself (J-5461); the requesting worker never supplies it. */
  reviewRevision?: string;
  /** Operator-named task class (a lowercase slug). Steers an implicit text wave onto the chain the
   * operator configured for that class (`taskClasses` in routing.json); unknown classes are ignored. */
  taskClass?: string;
  /** Optional sibling labels or task IDs that must finish (`state === "done"`) before this task starts. */
  dependsOn?: string[];
  /** Optional prior Pi task in this same parent session whose persisted JSONL transcript is forked. */
  forkFrom?: TaskForkSource;
}

/** Sanitized proof that a leaf ran on the explicit Claude API route. Every field
 * is a bounded identifier or number: no key, helper output, header, path or
 * prompt text ever enters it. */
export interface ClaudeApiReceipt {
  kind: "claude-code-api";
  route: string;
  model: string;
  /** CLI-reported authentication, never wrapper-asserted. */
  auth: { method: "api_key_helper"; provider: "firstParty"; keySource: "apiKeyHelper" };
  /** Which independent CLI attestations were observed for this leaf. */
  attested: { preflight: boolean; init: boolean };
  servedModels: string[];
  cliVersion?: string;
  settingsDigest: string;
  /** Approval provenance: which operator record admitted this leaf, for what scope. */
  approval: { id: string; task: string; approvedBy: string; source: string; roles: string[]; expiresAt: string };
  budget: { leafCapUsd: number; runCapUsd: number; priorSpendUsd: number; spentUsd?: number };
  sessionId: string;
}

/** Sanitized official CLI auth-status evidence paired with the exact child namespace.
 * identityHash is a SHA-256 fingerprint, never an email or credential. */
export interface ClaudeSubscriptionReceipt {
  kind: "claude-subscription";
  account?: ClaudeAccountId;
  configMode: "default" | "explicit";
  configDir?: string;
  identityHash: string;
  subscriptionType: "pro" | "max" | "team" | "enterprise";
  attested: { preflight: true; init: boolean };
}

/** One route's standing in a classed decision: the estimates the ranking used and why it was or was not eligible. */
export interface TaskClassEstimate {
  /** The class chain entry (profile id or `provider/model`). */
  entry: string;
  /** The harness that would run this entry (`pi`, `steak-dsh`, ...), when the caller resolved one. */
  harness?: string;
  /** `ranked`: eligible. `demoted`: held out after repeated failures. `floor`: held out under the pass-rate floor.
   * `gated`: held out by the quality gate (credibly below the best candidate's pass rate).
   * `probe`: held out until a re-probe is due, or being re-probed now. `unavailable`: failed a launch check. */
  status: "ranked" | "demoted" | "floor" | "gated" | "probe" | "unavailable";
  cause?: string;
  /** Decided outcomes in the store (pass + fail) and the operator prior's `n`. */
  n: number;
  priorN: number;
  /** Posterior mean of p(pass); null with neither evidence nor prior. */
  passRate: number | null;
  /** The Thompson draw this decision used (ranked routes only). */
  sampledPassRate?: number;
  expectedCostUsd: number | null;
  expectedSeconds: number | null;
  /** (E[cost] + timeWeight x E[seconds]) / p(pass), at the posterior mean: lower is better. */
  score: number | null;
}

/** The evidence-driven decision behind a classed pick, kept whole so a surprising route can be debugged. */
export interface TaskClassDecision {
  /** `chain-order`: no priors or evidence, so the configured order. `exploit`: the best expected score won.
   * `thompson`: a posterior draw preferred another route. `explore`: the exploration share picked a weaker route.
   * `probe`: a demoted or quality-gated route was re-probed after its cooldown. */
  mode: "chain-order" | "exploit" | "thompson" | "explore" | "probe";
  winner: string;
  /** The harness of the winning entry, when the caller resolved one. */
  winnerHarness?: string;
  explored: boolean;
  /** Launchable, non-demoted routes in the order a failover follows (winner first). */
  order: Array<{ entry: string; route: string }>;
  estimates: TaskClassEstimate[];
  timeWeight: number;
  minPassRate: number;
  explore: number;
  /** Credible level of the quality gate (0: off). Absent on decisions recorded before the gate existed. */
  qualityGate?: number;
  /** Weight of a self-reported outcome (pass or fail) against a verified one. Absent on older decisions. */
  selfReportWeight?: number;
}

/** How a wave's declared task class steered (or did not steer) its route: the receipt for `taskClasses`. */
export interface TaskClassSelection {
  name: string;
  /** `served`: a step of the class chain launched the wave. `fallback`: the class is configured but no step could
   * launch, so the normal route ran. `ignored`: the class does not steer this wave (not configured, or an
   * explicit, reviewer or image wave). */
  outcome: "served" | "fallback" | "ignored";
  /** Bounded, named cause: the serving step, or why each step (or the whole class) was not used. */
  reason: string;
  /** The class chain entry that served the wave (`served` only). */
  step?: string;
  /** The class is routed on the evidence that a test gate checks its results. */
  requiresTestGate?: boolean;
  /** The operator's own note for the class. */
  note?: string;
  /** The ranking behind a served pick (present when the class was ranked). */
  decision?: TaskClassDecision;
}

export interface ModelSelection {
  provider: string;
  modelId: string;
  profile?: string;
  parentProfile?: string;
  /** `chain` marks a capability-aware automatic route; explicit selectors stay `override`.
   * `automatic-review` marks an implicit review wave on the configured CLI or native image route.
   * `automatic-review-fallback` marks an implicit review wave moved to its configured fallback because no Claude
   * account was eligible: never an operator-requested route, so it is not recorded as `override`. */
  source: "override" | "profile-default" | "legacy-default" | "chain" | "automatic-review" | "automatic-review-fallback";
  /** Ordered automatic chain routes (provider/model), for auditable provenance. */
  chainRoutes?: string[];
  automaticReview?: boolean;
  reviewRequiresImages?: boolean;
  /** The Claude account was picked automatically from the router's snapshot (never an operator choice), so the
   * automatic review fallback still applies to this run. */
  accountAutomatic?: boolean;
  /** `requires-opus` (historical receipt value): a Claude fallback-tier worker run (after the configured
   * worker chain ran out of quota), whose work needs an explicit expert verification. */
  independence?: "requires-opus";
  /** Why an implicit wave left its default route (bounded text, for the dispatch note and every
   * receipt): the router cause of each exhausted provider it skipped and, on the Claude tier, which
   * tier it chose and why. Present only on a quota-fallback run. */
  fallbackReason?: string;
  /** Present when a task of the wave declared a task class: how it did or did not steer the route. */
  taskClass?: TaskClassSelection;
  /** The caller's routeReason for an explicit route on worker or scout tasks, kept for audit. */
  routeReason?: string;
  /** Foreign runners keep their harness identity instead of a native route. */
  harness?: HarnessId;
  /** On Claude Code runs, where the recorded effort came from; absent on Pi/DSH runs. */
  effortSource?: ClaudeCodeEffortSource;
  images: boolean;
  tools: boolean;
}

export interface DispatchInput {
  goal: string;
  /** Run-level, mutually exclusive native route selectors. */
  model?: string;
  profile?: string;
  /** Explicit execution harness; omitted and "pi" are identical. */
  harness?: HarnessId;
  /** Task-scoped subscription account; never applies to Pi or API routes. */
  claudeAccount?: ClaudeAccountId;
  requireImages?: boolean;
  constraints?: string[];
  contract?: string;
  tasks: SubagentTaskInput[];
  concurrency?: number;
  timeoutMs?: number;
  /** Per-task worker turn budget; defaults to DEFAULT_MAX_TURNS, ceiling MAX_MAX_TURNS. */
  maxTurns?: number;
  background?: boolean;
  thinking?: "medium" | "high" | "xhigh";
  thinkingReason?: string;
  /** Why an explicit model/profile, not the configured worker chain, runs this wave's worker or scout tasks.
   * Required then (16 to 2000 characters); reviewer-only and implicit waves need none. */
  routeReason?: string;
  /** Workspace isolation mode. Default `"auto"` isolates `>=2` `mayEdit` tasks in git repos. */
  workspace?: WorkspaceMode;
}

export interface NormalizedTask {
  id: string;
  label: string;
  task: string;
  role: SubagentRole;
  mayEdit: boolean;
  ownedPaths: string[];
  /** Physical read-only artifact roots granted at dispatch. Absent on a checkpoint
   * written before this field existed; every reader treats absent as empty. */
  readPaths?: string[];
  allowBash: boolean;
  /** Pinned revision and the diff USAP produced for it at dispatch (reviewer leaves only). */
  reviewRevision?: ReviewRevision;
  /** The class the dispatch declared for this task (provenance only; the run's route is already frozen). */
  taskClass?: string;
  /** Normalized sibling task IDs that must finish (`state === "done"`) before this task starts. */
  dependsOn?: string[];
  /** Prior Pi task in this same parent session forked into this task's session file. */
  forkFrom?: TaskForkSource;
}

/** Sanitized receipt of a profile's `ensure` hook for one worker launch. It names the profile and the
 * outcome, never the command line, its environment or its full output. */
export interface ProfileEnsureReceipt {
  profile: string;
  /** `ensured`: the command succeeded and the worker ran. `refused`: it failed, so the worker never launched.
   * `released`: the release command ran after the worker ended. `release-failed`: it did not succeed. */
  state: "ensured" | "refused" | "released" | "release-failed";
  /** Bounded cause (stderr or timeout) for `refused` and `release-failed`. */
  cause?: string;
}

export interface RelayEnvelope {
  version: typeof USAP_VERSION;
  runId: string;
  id: string;
  seq: number;
  from: string;
  to: string;
  kind: "message" | "request" | "reply" | "status";
  body: string;
  replyTo?: string;
  createdAt: number;
}

export interface TaskRecord extends NormalizedTask {
  /** Active pre-worker launch wait; absent once inference may start. */
  launchQueue?: LaunchQueue;
  /** Last capacity wait retained as evidence after settlement, not an active queue. */
  lastLaunchQueue?: LaunchQueue;
  retryAttempt?: number;
  retryDelayMs?: number;
  compactions?: number;
  state: TaskState;
  startedAt?: number;
  endedAt?: number;
  output: string;
  error?: string;
  currentTool?: string;
  toolErrors?: number;
  toolSuccesses?: number;
  turns: number;
  /** Set once the worker received its first model output (text, a tool call or a billed message).
   * `turns` cannot say this: a Pi worker counts a turn when its request starts, so a first request
   * that fails (429, expired OAuth) still ends with `turns >= 1`. A task that fails without this
   * flag died at launch, which is what a dispatch holds `Started` for. */
  outputStarted?: true;
  usage: UsageTotals;
  relaySent: number;
  relayReceived: number;
  truncated: boolean;
  /**
   * Optional parent-supplied session file. When present the worker continues
   * that persisted history instead of starting from an empty in-memory session.
   */
  sessionFile?: string;
  /** Claude Code worker session id (`--session-id`), resumable with `--resume`. */
  claudeSessionId?: string;
  /** Steak DSH worker session id (captured from `{ type: "session" }`), resumable with `--session-id`. */
  dshSessionId?: string;
  /** Per-task effective working directory when isolated in a git worktree; absent means `run.cwd`. */
  cwd?: string;
  /** Original `run.cwd`-anchored ownedPaths before worktree remapping (preserved for bounded resume). */
  originalOwnedPaths?: string[];
  /** Git worktree isolation receipt, when this task ran in an isolated worktree. */
  worktree?: TaskWorktreeReceipt;
  subscriptionReceipt?: ClaudeSubscriptionReceipt;
  /** Explicit Claude API route only: sanitized auth/model/budget receipt. */
  apiReceipt?: ClaudeApiReceipt;
  /** Explicit Claude API route only: spend already booked by the predecessor of a bounded resume. */
  priorSpendUsd?: number;
  /** Explicit Claude API route only: the per-leaf ceiling fixed at the original dispatch. */
  apiLeafCapUsd?: number;
  /** Automatic resumes after transient failures, each `reason: error`. */
  autoResumes?: string[];
  /** Successful edit/write tool paths journaled for the final report. */
  changedPaths?: string[];
  /** Last observed worker step (tool name or compaction/retry phase). */
  lastStep?: string;
  /** The `ensure` hook of the worker's profile, when it has one (see `profile-ensure.ts`). */
  profileEnsure?: ProfileEnsureReceipt;
  /** Pre-output runtime chain hops, journaled as `from->to` route pairs so usage and
   * reports name the provider/model that actually served each request. */
  routeFallbacks?: string[];
  /** Why each route in `routeFallbacks` was left (bounded error text), with what it spent: the evidence for the route left. */
  routeHopDetails?: Array<{ from: string; to: string; cause: string; costUsd: number; seconds: number }>;
  /** An empty or output-exhausted reply was retried once on the same route with a higher output budget. */
  retriedOnSameRoute?: true;
  providerAccount?: { provider: "opencode-go"; id: "primary" | "b"; label: string; lease: string } |
    { provider: "codex"; id: "primary" | "fallback"; label: string; lease: string };
  /** The operator's implicit review route and its configured Pi fallback (`implicitReview`). */
  reviewFallback?: { from: string; to: string; reason: "no-eligible-claude" | "quota" | "auth" };
  /** Epoch ms of the last accepted progress update; drives staleness diagnosis. */
  lastProgressAt?: number;
  /** Set only for a turn- or time-budget stop; absent for every other settlement. */
  outcome?: TaskOutcome;
  partialReason?: PartialReason;
  /** Bounded, content-free description of the retained work (counts and last step). */
  partialSummary?: string;
  /** Predecessor task this attempt continues; set only by an explicit bounded resume. */
  resumedFrom?: string;
  /** Local route only: same-session continuations after a turn- or time-budget stop (see local-budget.ts). */
  continuations?: number;
  /** One entry per continuation: `turn_budget|time_budget after N turns`. */
  continuationReasons?: string[];
  /** Why a `done` task is worth a second look (for example a turn budget reached with a complete final report). */
  note?: string;
}

export interface RunRecord {
  version: typeof USAP_VERSION;
  id: string;
  /** Native parent identity, captured at dispatch (never inferred from a viewing pane). */
  ownerSessionId?: string;
  ownerSessionFile?: string;
  goal: string;
  constraints: string[];
  contract?: string;
  cwd: string;
  model: string;
  /** Set only for non-Pi harnesses; absence is the Pi default. */
  harness?: HarnessId;
  selection?: ModelSelection;
  claudeAccount?: ClaudeAccountId;
  thinkingLevel: string;
  concurrency: number;
  timeoutMs: number;
  /** Per-task worker turn budget applied to every task in this run. */
  maxTurns: number;
  background: boolean;
  state: RunState;
  createdAt: number;
  endedAt?: number;
  tasks: TaskRecord[];
  usage: UsageTotals;
  /** Predecessor run this run continues; set only by an explicit bounded resume. */
  resumedFrom?: string;
  /** Workspace isolation mode requested at dispatch (omitted when defaulted to `"auto"`). */
  workspace?: WorkspaceMode;
  /** Set when dispatch raised the asked budgets to a route's floor (local routes). */
  budgetFloor?: BudgetFloor;
}

export interface BudgetFloor {
  reason: string;
  maxTurns: { asked: number; applied: number };
  timeoutMs: { asked: number; applied: number };
}

export interface WorkerProgress {
  retryAttempt?: number;
  retryDelayMs?: number;
  compactions?: number;
  state?: Extract<TaskState, "starting" | "running" | "waiting">;
  /**
   * Current step name. Compaction and retry phases reuse this existing field
   * ("compaction" / "retry") so progress reporting needs no protocol change.
   */
  currentTool?: string;
  toolErrors?: number;
  toolSuccesses?: number;
  turns?: number;
  /** The worker received its first model output; see {@link TaskRecord.outputStarted}. */
  outputStarted?: true;
  usage?: UsageTotals;
  /** Checkpoint path when the worker session is persisted to disk. */
  sessionFile?: string;
  /** Claude Code session id once the CLI has been launched with it. */
  claudeSessionId?: string;
  /** Steak DSH session id once the CLI emits its `{ type: "session" }` event. */
  dshSessionId?: string;
  subscriptionReceipt?: ClaudeSubscriptionReceipt;
  /** Explicit Claude API route: receipt recorded as soon as the CLI attests API auth. */
  apiReceipt?: ClaudeApiReceipt;
}

export interface WorkerResult {
  /** Trusted official CLI pre-output failure classification; not transcript text. */
  reviewFallbackReason?: "quota" | "auth";
  /** Cancelled initialization may settle later; retain the launch lease until disposed. */
  cleanup?: Promise<void>;
  subscriptionReceipt?: ClaudeSubscriptionReceipt;
  /** Explicit Claude API route: final sanitized receipt, also on failure after attestation. */
  apiReceipt?: ClaudeApiReceipt;
  state: Extract<TaskState, "done" | "failed" | "aborted" | "timed_out">;
  output: string;
  error?: string;
  /** Set on a `done` result that reached its turn budget but ended with a complete final report. */
  note?: string;
  toolErrors?: number;
  toolSuccesses?: number;
  turns: number;
  usage: UsageTotals;
  truncated?: boolean;
}

export interface WorkerRunContext {
  run: RunRecord;
  task: TaskRecord;
  signal: AbortSignal;
  onProgress: (progress: WorkerProgress) => void;
  /** Optional parent-supplied session directory used when creating a persisted session. */
  sessionDir?: string;
  /** Set by the coordinator when it re-runs an empty or output-exhausted reply. `boost`: raise the output budget
   * (to `maxTokens`, or the runner's own higher default). `alternate`: run on that index of the frozen ranked alternates. */
  reply?: { boost?: true; maxTokens?: number; alternate?: number };
}

export type WorkerRunner = (context: WorkerRunContext) => Promise<WorkerResult>;

export function emptyUsage(): UsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function nonnegativeFinite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Normalize untrusted provider/runner accounting before it reaches run totals. */
export function sanitizeUsage(value: unknown): UsageTotals {
  const source = value && typeof value === "object" ? value as Partial<UsageTotals> : {};
  const costSource = source.cost && typeof source.cost === "object"
    ? source.cost as Partial<UsageTotals["cost"]>
    : {};
  const input = nonnegativeFinite(source.input);
  const output = nonnegativeFinite(source.output);
  const cacheRead = nonnegativeFinite(source.cacheRead);
  const cacheWrite = nonnegativeFinite(source.cacheWrite);
  const componentTokens = input + output + cacheRead + cacheWrite;
  const totalTokens = Math.max(nonnegativeFinite(source.totalTokens), componentTokens);
  const cost = {
    input: nonnegativeFinite(costSource.input),
    output: nonnegativeFinite(costSource.output),
    cacheRead: nonnegativeFinite(costSource.cacheRead),
    cacheWrite: nonnegativeFinite(costSource.cacheWrite),
    total: nonnegativeFinite(costSource.total),
  };
  const componentCost = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
  const roundingTolerance = Number.EPSILON * Math.max(1, componentCost) * 8;
  if (componentCost - cost.total > roundingTolerance) cost.total = componentCost;
  return { input, output, cacheRead, cacheWrite, totalTokens, cost };
}

export function addUsage(target: UsageTotals, value: UsageTotals): UsageTotals {
  const safe = sanitizeUsage(value);
  target.input += safe.input;
  target.output += safe.output;
  target.cacheRead += safe.cacheRead;
  target.cacheWrite += safe.cacheWrite;
  target.totalTokens += safe.totalTokens;
  target.cost.input += safe.cost.input;
  target.cost.output += safe.cost.output;
  target.cost.cacheRead += safe.cost.cacheRead;
  target.cost.cacheWrite += safe.cost.cacheWrite;
  target.cost.total += safe.cost.total;
  return target;
}
