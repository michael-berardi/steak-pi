import { isDeepStrictEqual } from "node:util";
import { setSubagentCountReader, subagentActivityChanged } from "../src/tui/subagent-activity.ts";
import { importStagedModule } from "../src/subagents/staged-runtime.ts";
import { registryForSolSelection, type CreateIsolatedModelRuntime } from "../src/subagents/codex-selection.ts";
import { GO_ACCOUNT_ROUTER_TIMEOUT_MS, type AccountCommand } from "../src/subagents/provider-accounts.ts";
import { claudeLoginAccount, claudeLoginBlock, claudeQuotaBlock, CODEX_QUOTA, isClaudeRouteStep, isMeteredQuota, isQuotaLaunchFailure, isProvenFreeModel, parseResetDurationSeconds, pickClaudeAccount, quotaChain, quotaProviderOf, quotaTiers, rankClaudeAccounts, readProviderQuota, routeQuotaBlock, routeUnsupportedBlock, type ClaudeAccountPick, type QuotaProvider, type QuotaSnapshot } from "../src/subagents/provider-quota.ts";
import { isContentFilterRefusal } from "../src/content-filter-refusal.ts";
import { noClaudeCause, planOnlyCause, resolveProjectPolicy, type ProjectPolicy } from "../src/subagents/project-policy.ts";
import { AVAILABILITY_TTL_MS, computeAvailability, freeRouteHeldUntil, holdFreeRoute, holdQuotaTier, quotaTierHeldUntil } from "../src/subagents/route-availability.ts";
import { CLAUDE_REVIEW_SHELL_REFUSED, isClaudeReadOnlyReview } from "../src/subagents/claude-review-permissions.ts";
import { requireRouteReason, ROUTE_REASON_MAX_LENGTH, ROUTE_REASON_MIN_LENGTH } from "../src/subagents/route-reason.ts";
import { canFallbackReview, implicitReviewFallbackRoute, implicitReviewRoute, isReadOnlyReviewWave, recordReviewFallback } from "../src/subagents/reviewer-fallback.ts";
import { pinnedRange } from "../src/subagents/review-revision.ts";
import { missingConfigKey, parseRoute, routeLabel, RoutingConfigError, routingConfigOrEmpty, DSH_ROUTE_PREFIX, isListedFreeEntry, TASK_CLASS_MAX_LENGTH, verificationGateFor, verificationGateMode } from "../src/routing-config.ts";
import { existsSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { sweepOrphanWorkers } from "../src/subagents/worker-processes.ts";
import { PersistenceHealth } from "../src/subagents/persistence-health.ts";
import { deferredToolsEnabled, setToolActive } from "../src/deferred-tools.ts";
import { signalStart } from "../src/adaptive-tools.ts";
import { hideSkill, toolIsOffered } from "../src/skill-visibility.ts";
import { setPinnedPanel } from "../src/tui/pinned-panels.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { SubagentCoordinator, CoordinatorWaitTimeoutError, reportBody } from "../src/subagents/coordinator.ts";
import { DispatchArgumentError, fileReadPathNotes, isNonClaudeRoute, repairDispatchShape, resolveModelAlias, type ModelCatalog } from "../src/subagents/dispatch-arguments.ts";
import { budgetFloorNote, normalizeDispatch, SubagentPolicyError } from "../src/subagents/policy.ts";
import { clampResumeBudget } from "../src/subagents/local-budget.ts";
import { assertKnownClaudeAccount, resolveClaudeAccount } from "../src/subagents/claude-account.ts";
import { assertActiveModelSelector } from "../src/retired-model-selection.ts";
import { loadWorkerProfiles, resolveWorkerSelection, resolveClaudeCodeSelection, assertClaudeCodeImageAdmission, admitClaudeCodeRoute, claudeCodeModelName, claudeCodeRouteModel, claudeCodeRouteOfProfile, claudeFallbackTier, defaultClaudeCodeRoute, isClaudeCodeEffort, resolveClaudeCodeEffortDetail, CLAUDE_CODE_EFFORTS, CLAUDE_CODE_ROUTES, claudeCodeRouteRefusal, type ClaudeFallbackTier, type ResolvedClaudeCodeEffort, type WorkerProfile } from "../src/subagents/model-selection.ts";
import { admitClaudeApiRoute, claudeApiConcurrency, claudeApiModelOf, CLAUDE_API_ROUTES, formatClaudeApiReceipt, isClaudeApiRoute, resolveClaudeApiSelection, stampClaudeApiRun } from "../src/subagents/claude-api-route.ts";
import { isProviderRetired } from "../src/model-retirement.ts";
import { AUTOMATIC_CHAIN_APPROVAL, NoChainRouteError, defaultWorkerChain, dshStepBlockReason, isAdmittedFreeStep, isDefaultChainExhausted, onlyWhenSkipReason, type ChainOptions, type TaskClassStep, type TaskClassWalk, type WorkerRouteStep } from "../src/model-route-policy.ts";
import { admitDshRoute, dshEffortOf, dshRouteModel, dshRouteOf, dshRouteShapeRefusal, resolveDshEffort } from "../src/subagents/dsh-routes.ts";
import { analyzeWaveClasses, applyInferredTaskClasses, configuredTaskClass, ignoredTaskClass, resolveTaskClassWalk, type WaveTaskClass } from "../src/subagents/task-class.ts";
import { RouteEvidenceStore, routeEvidencePath, recordSettledTask } from "../src/subagents/route-evidence.ts";
import { classReport, describeDecision, formatClassReport, settingsOf, type Rng } from "../src/subagents/route-ranking.ts";
import { isEnsureRefusal, withProfileEnsure, type EnsureExec } from "../src/subagents/profile-ensure.ts";
import { assertImageReviewRoute, imageReviewRoutes } from "../src/subagents/image-review.ts";
import { isSubscriptionOrLocalRoute } from "../src/subscription-first-routing.ts";
import {
  RelayBroker,
  RUN_BROADCAST_TARGET,
  type RelayPeer,
} from "../src/subagents/relay.ts";
import { SessionScheduler } from "../src/subagents/scheduler.ts";
import { canonicalSessionFile, CheckpointStore, diagnoseRun, isInProcessCheckpointCollision, recoveredRun, type Checkpoint } from "../src/subagents/checkpoints.ts";
import { defaultWorktreeRoot, isSafeWorktreeReceipt, resolveGitRepo, sweepOrphanWorktrees } from "../src/subagents/worktree.ts";
import { renderSubagentCall, renderSubagentCompactLine, renderSubagentResult, renderSubagentLive } from "../src/subagents/render.ts";
import { isCompactToolsActive } from "../src/tui/tool-collapse.ts";
import type { PiWorkerRuntime, PiWorkerRunnerOptions, PiWorkerSessionFactory } from "../src/subagents/pi-worker.ts";
import type { ClaudeSpawn, ClaudeWorkerRunnerOptions } from "../src/subagents/claude-worker.ts";
import type { DshSpawn, DshWorkerRunnerOptions, DshWorkerRuntime } from "../src/subagents/dsh-worker.ts";
import {
  addUsage,
  USAP_VERSION,
  HARNESS_IDS,
  MAX_CONCURRENCY,
  MAX_TASKS,
  MAX_TIMEOUT_MS,
  MAX_WORKER_TURNS,
  PARTIAL_SUMMARY_LIMIT,
  RELAY_BODY_LIMIT,
  RELAY_MAILBOX_LIMIT,
  TURN_BUDGET_ERROR,
  WORKSPACE_MODES,
  harnessOf,
  type DispatchInput,
  type HarnessId,
  type ModelSelection,
  type PartialReason,
  type RunRecord,
  type SubagentRole,
  type TaskClassSelection,
  type TaskForkSource,
  type TaskOutcome,
  type TaskRecord,
  type TaskWorktreeReceipt,
  type UsageTotals,
  type WorkerRunner,
  type WorkspaceMode,
} from "../src/subagents/types.ts";

export const PARENT_RELAY_ID = "parent" as const;
export const MAX_HUB_WAIT_MS = 600_000;
const DEFAULT_HUB_WAIT_MS = 30_000;
export const MAX_TOOL_CONTENT = 48_000;
export const MAX_COMPLETION_MESSAGE = 4_000;
export const USAP_TELEMETRY_CUSTOM_TYPE = "ultraterm-usap-telemetry";
/** A running task's step and tool counts change on every tool call; they are written at most once per window. */
export const DEFAULT_TELEMETRY_COALESCE_MS = 5_000;
export const USAP_TELEMETRY_VERSION = 1; // Additive route metadata preserves existing readers.
/** Bounded teardown wait. The host UI is released after this deadline, but the
 * checkpoint lease and live state are retained until the real
 * `coordinator.shutdown()` promise settles: a worker that never settles must
 * never be able to write after its lease was released. */
export const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
/** How long a dispatch waits for each launched worker to produce its first model output or fail
 * before it may report `Started`. A worker that dies before that (router refusal, auth, route,
 * spawn, a first request that errors) fails the dispatch call itself, background or not, with its
 * named cause. The window must outlast the worker's own account phase: an account-leased worker makes two
 * bounded router calls before any request (reserve, then bind), each up to the router timeout, so a
 * slow router answers its refusal inside the window instead of after `Started`. Known limit: a first
 * request that fails with a 429 also reports the cooldown and releases the lease (two more router
 * calls) before it settles; with a router answering near its timeout that settle can land after the
 * window, and the failure then arrives as an ordinary completion naming the cause. */
export const DEFAULT_STARTUP_WINDOW_MS = 2 * GO_ACCOUNT_ROUTER_TIMEOUT_MS + 5_000;
export const MAX_STARTUP_WINDOW_MS = 30_000;
/** An implicit dispatch whose worker is refused on a provider quota or usage limit before any output re-runs
 * the same tasks on the next tier of the operator's configured walk (`providerQuotaFallback`, then the
 * `claudeFallbackTier`). Each tier is tried at most once, so a wave makes at most this many fall-throughs:
 * there is no loop. */
export const MAX_QUOTA_FALL_THROUGHS = 3;

/** Operator-visible warning retained until a bounded teardown really settles. */
export const RETAINED_LEASE_WARNING = "USAP checkpoint lease retained until an unsettled worker exits; new dispatch and resume are refused";

/** A hostile or sloppy value must never silently degrade to a ~1ms grace that
 * releases the checkpoint lease before live workers can flush final state. */
function shutdownGraceMsOrThrow(value: number | undefined): number {
  if (value === undefined) return DEFAULT_SHUTDOWN_GRACE_MS;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("shutdownGraceMs must be a non-negative safe integer");
  }
  return value;
}

// Equivalent JSON Schema shape to pi-ai's StringEnum, kept local so this
// extension does not add a direct runtime dependency solely for enum schemas.
function stringEnum<T extends readonly string[]>(values: T): TSchema {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values] });
}

const RoleSchema = stringEnum(["scout", "worker", "reviewer"] as const);
const RelayKindSchema = stringEnum(["message", "request", "reply", "status"] as const);
/** Every ultraterm_hub action, in the order its errors list them. */
export const HUB_ACTIONS = ["list", "status", "wait", "cancel", "send", "redirect", "inbox", "resume", "diagnose", "routes", "record-outcome"] as const;
const HubActionSchema = stringEnum(HUB_ACTIONS);
const OutcomeSchema = stringEnum(["pass", "fail"] as const);
const OutcomeSourceSchema = stringEnum(["verification", "test-gate", "operator"] as const);
const WaitModeSchema = stringEnum(["next", "all"] as const);
const WorkspaceSchema = stringEnum(WORKSPACE_MODES);

const TaskSchema = Type.Object({
  label: Type.String({ minLength: 1, maxLength: 80 }),
  task: Type.String({ minLength: 1, maxLength: 8_000 }),
  role: Type.Optional(Type.Unsafe<SubagentRole>({ ...RoleSchema, description: "scout, worker (default), or reviewer" })),
  mayEdit: Type.Optional(Type.Boolean({ description: "Guarded edit/write access; default false" })),
  ownedPaths: Type.Optional(Type.Array(
    Type.String({ minLength: 1, maxLength: 2_000 }),
    { maxItems: 64, description: "Exclusive writable paths (required when mayEdit=true; omit for read-only tasks)." },
  )),
  readPaths: Type.Optional(Type.Array(
    Type.String({ minLength: 1, maxLength: 2_000 }),
    { maxItems: 16, description: "Read-only existing folders (a file grants its folder) at least one level inside ~/.cache/agent-scratch/<task>/ or ~/.cache/{ut-coordinator,ut-overseer}/J-<n>/; not with mayEdit or claude-code-api." },
  )),
  allowBash: Type.Optional(Type.Boolean({ description: "Enable unsandboxed shell access (default false; never for Claude read-only reviewers)." })),
  reviewRevision: Type.Optional(Type.String({ minLength: 1, maxLength: 401, description: "Reviewers: commit or <base>..<head> in cwd; USAP stages the diff." })),
  taskClass: Type.Optional(Type.String({ pattern: "^[a-z0-9]+(-[a-z0-9]+)*$", minLength: 1, maxLength: TASK_CLASS_MAX_LENGTH, description: "Operator taskClasses slug from routing.json (same class across a wave; omit when unsure)." })),
  dependsOn: Type.Optional(Type.Array(
    Type.String({ minLength: 1, maxLength: 160 }),
    { maxItems: MAX_TASKS, description: "Task labels/IDs to finish first (acyclic)." },
  )),
  forkFrom: Type.Optional(Type.Object({
    runId: Type.String({ minLength: 1, maxLength: 128 }),
    taskId: Type.String({ minLength: 1, maxLength: 160 }),
  }, { additionalProperties: false, description: "Fork a prior task's Pi transcript in this same session (Pi harness only)." })),
}, { additionalProperties: false });

/** Public dispatcher schema, exported so contract tests do not have to load Pi. */
export const ultratermSubagentsSchema = Type.Object({
  goal: Type.String({ minLength: 1, maxLength: 8_000 }),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: "Explicit provider/model (mutually exclusive with profile)." })),
  claudeAccount: Type.Optional(Type.String({ pattern: "^[a-z0-9]+(-[a-z0-9]+)*$", minLength: 1, maxLength: 24, description: "Claude subscription account id from claude-accounts.json, e.g. primary, b, team-2 (task-scoped; fails closed if unavailable)." })),
  profile: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: "Explicit harness/profile route (mutually exclusive with model; retired routes rejected)." })),
  harness: Type.Optional(Type.Unsafe<HarnessId>({ type: "string", enum: [...HARNESS_IDS], description: "Execution harness: pi (default), claude-code (ownedPaths, readPaths, no Bash for read-only reviewers), steak-dsh (text-only), or agy (ownedPaths, readPaths, relay)." })),
  workspace: Type.Optional(Type.Unsafe<WorkspaceMode>({ ...WorkspaceSchema, description: "auto (default: worktrees for >=2 independent mayEdit tasks in clean git; dirty-checkout stays shared), worktree (forced), or shared." })),
  requireImages: Type.Optional(Type.Boolean({ description: "Require image input (no silent fallback; refused on text-only harnesses)." })),
  constraints: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4_000 }), { maxItems: 64 })),
  contract: Type.Optional(Type.String({ minLength: 1, maxLength: 8_000, description: "Shared run contract; reviewers always also carry USAP's own review contract." })),
  tasks: Type.Array(TaskSchema, { minItems: 1, maxItems: MAX_TASKS }),
  concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CONCURRENCY, description: "Optional max parallel workers." })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: MAX_TIMEOUT_MS, description: "Absolute run budget ms (default 10m, max 8h)." })),
  maxTurns: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_WORKER_TURNS, description: "Per-worker turn budget (default 64)." })),
  background: Type.Optional(Type.Boolean({ default: false })),
  thinking: Type.Optional(Type.Unsafe<"medium" | "high" | "xhigh">({ ...stringEnum(["medium", "high", "xhigh"] as const), description: "Omit for the configured default. high/xhigh need thinkingReason; xhigh only for the hardest work." })),
  thinkingReason: Type.Optional(Type.String({ minLength: 16, maxLength: 2_000, description: "Why high/xhigh is needed." })),
  routeReason: Type.Optional(Type.String({ minLength: ROUTE_REASON_MIN_LENGTH, maxLength: ROUTE_REASON_MAX_LENGTH, description: "Required when pinning model/profile on worker/scout waves (reviewer-only exempt)." })),
}, { additionalProperties: false });

/** Public provider-compatible hub schema. Sender identity is absent and host-bound. */
export const ultratermHubSchema = Type.Object({
  action: HubActionSchema,
  runId: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 128,
    description: "Required for all actions except list and routes.",
  })),
  taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "Optional target task for cancel/record-outcome." })),
  taskClass: Type.Optional(Type.String({ pattern: "^[a-z0-9]+(-[a-z0-9]+)*$", minLength: 1, maxLength: TASK_CLASS_MAX_LENGTH, description: "routes: filter to one task class." })),
  outcome: Type.Optional(Type.Unsafe<"pass" | "fail">({ ...OutcomeSchema, description: "record-outcome: pass or fail verdict." })),
  source: Type.Optional(Type.Unsafe<"verification" | "test-gate" | "operator">({ ...OutcomeSourceSchema, description: "record-outcome source (default operator)." })),
  mode: Type.Optional(Type.Unsafe<"next" | "all">({ ...WaitModeSchema, description: "wait: 'next' (default) or 'all'." })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_HUB_WAIT_MS, description: "wait timeout ms (0..600000, default 30000; stops observing only)." })),
  to: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "send/redirect target task ID or #run." })),
  body: Type.Optional(Type.String({ minLength: 1, maxLength: 4_000, description: "Message body for send/redirect, or <=300-char note for record-outcome." })),
  kind: Type.Optional(Type.Unsafe<"message" | "request" | "reply" | "status">({ ...RelayKindSchema, description: "send/redirect kind (default message)." })),
  replyTo: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "Required request envelope ID when kind=reply." })),
  afterSeq: Type.Optional(Type.Integer({ minimum: 0, description: "inbox: messages after this seq (default 0)." })),
  seqs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 64, description: "inbox: exact seq numbers to read." })),
  limit: Type.Optional(Type.Integer({ minimum: 0, maximum: RELAY_MAILBOX_LIMIT, description: "inbox: max messages (0..100, default 100)." })),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: "resume: optional provider/model override (Pi harness)." })),
}, { additionalProperties: false });

export const dispatchSchema = ultratermSubagentsSchema;
export const hubSchema = ultratermHubSchema;

export type UltratermSubagentsParams = DispatchInput;
export interface UltratermHubParams {
  action: "list" | "status" | "wait" | "cancel" | "send" | "redirect" | "inbox" | "resume" | "diagnose" | "routes" | "record-outcome";
  runId?: string;
  taskId?: string;
  taskClass?: string;
  outcome?: "pass" | "fail";
  source?: "verification" | "test-gate" | "operator";
  mode?: "next" | "all";
  timeoutMs?: number;
  to?: string;
  body?: string;
  kind?: "message" | "request" | "reply" | "status";
  replyTo?: string;
  afterSeq?: number;
  seqs?: number[];
  limit?: number;
  model?: string;
}

export interface SettledTaskView {
  taskId: string;
  label: string;
  /** Lets a reader tell a required review from any other leaf. */
  role: TaskRecord["role"];
  state: TaskRecord["state"];
  /** Set only for a turn- or time-budget stop; such a task is never a completed leaf. */
  outcome?: TaskOutcome;
  partialReason?: PartialReason;
  partialSummary?: string;
  /** Predecessor task this attempt continues (explicit bounded resume). */
  resumedFrom?: string;
  dependsOn?: string[];
  forkFrom?: TaskForkSource;
  worktree?: TaskWorktreeReceipt;
  output: string;
  error?: string;
  currentTool?: string;
  routeFallbacks?: string[];
  /** The route the last fallback hop moved to, kept whole: the capped hop strings can cut it off. */
  actualRoute?: string;
  reviewFallback?: TaskRecord["reviewFallback"];
  turns: number;
  toolErrors: number;
  toolSuccesses: number;
  truncated: boolean;
  startedAt?: number;
  endedAt?: number;
  lastProgressAt?: number;
  launchQueue?: NonNullable<TaskRecord["launchQueue"]> & { elapsedMs: number; remainingMs: number };
  lastLaunchQueue?: NonNullable<TaskRecord["lastLaunchQueue"]> & { elapsedMs: number; remainingMs: number };
  subscriptionReceipt?: TaskRecord["subscriptionReceipt"];
  /** The profile `ensure` hook outcome for this worker, when its profile has one. */
  profileEnsure?: TaskRecord["profileEnsure"];
  detail?: string;
}

export interface RunView {
  observedAt: number;
  runId: string;
  ownerSessionId?: string;
  ownerSessionFile?: string;
  goal: string;
  state: RunRecord["state"];
  model: string;
  /** Absent means the Pi default harness. */
  harness?: HarnessId;
  selection?: RunRecord["selection"];
  claudeAccount?: RunRecord["claudeAccount"];
  thinkingLevel: string;
  background: boolean;
  createdAt: number;
  endedAt?: number;
  totalTokens: number;
  totalCost: number;
  tasks: SettledTaskView[];
  /** Predecessor run this run continues; set only by an explicit bounded resume. */
  resumedFrom?: string;
  /** Successor run that continued this run; a run is resumed at most once. */
  resumedAs?: string;
  /** Set once the successor finished every unfinished task: this run's partials are replaced. */
  supersededBy?: string;
}

/** Lineage that lives in the checkpoint store, not on the run record. */
export interface RunLinks {
  resumedAs?: string;
  supersededBy?: string;
}

/** Durable recovery capability of the runtime that produced a view. */
export type Persistence = "checkpointed" | "memory-only";

export interface DispatchDetails {
  mode: "foreground" | "background";
  run: RunView;
  /** Never infer durability: a memory-only launch cannot be resumed. */
  persistence: Persistence;
  summary: {
    model: string;
    harness: HarnessId;
    profile: string | null;
    thinking: string;
    /** Effective Claude Code effort and its provenance; absent on Pi and DSH runs. */
    effort?: { level: string; source: string };
    background: boolean;
    /** How a declared task class steered (or did not steer) the route. */
    taskClass?: TaskClassSelection;
    tasks: Array<{
      label: string;
      taskClass?: string;
      role: TaskRecord["role"];
      mayEdit: boolean;
      allowBash: boolean;
      ownedPaths: number;
      readPaths: number;
      modelRoute: string;
      selectionSource: string;
      outcome?: TaskOutcome;
      resumedFrom?: string;
    }>;
  };
}

export interface HubDetails {
  action: UltratermHubParams["action"];
  run?: RunView;
  runs?: RunView[];
  changed?: boolean;
  timedOut?: boolean;
  relay?: unknown;
  persistence?: Persistence;
  /** True when the run data came from a lease this session may not write. */
  readOnly?: boolean;
  checkpointError?: string | null;
  checkpointHealth?: ReturnType<PersistenceHealth["diagnose"]>;
  shutdownWarning?: string | null;
}

export interface UltratermSubagentsDependencies {
  createRunner?: (pi: ExtensionAPI, relay: RelayBroker) => WorkerRunner;
  createScheduler?: () => SessionScheduler;
  profiles?: readonly WorkerProfile[];
  /**
   * Operator grant decision for a reviewed paid/Token Plan route inside an automatic
   * chain. Defaults to the on-disk allowlist, re-read per selection, so the real
   * dispatch boundary consumes the same approval the paid-route flag governs instead
   * of relying on unit-test-only wiring.
   */
  approvePaidRoute?: ChainOptions["approvePaidRoute"];
  createRelay?: () => RelayBroker;
  /** Test seam injected into the default claude-code runner; production spawns
   * the real official CLI once per task. Never used for harness "pi" runs. */
  claudeSpawn?: ClaudeSpawn;
  /** Test seam injected into the default steak-dsh runner; production spawns the
   * real steak-dsh CLI once per task. Never used for harness "pi" runs. */
  dshSpawn?: DshSpawn;
  accountCommand?: AccountCommand;
  /** Test seam: the operator project policy file (default ~/.ultraterm/coordinator/policy.json, or ULTRATERM_COORDINATOR_POLICY). */
  projectPolicyPath?: string;
  /** Test seam for the profile `ensure` / `release` commands; production spawns them with no shell. */
  ensureExec?: EnsureExec;
  /** The route evidence store the task-class router reads and writes (default: the USAP state directory). */
  routeEvidence?: RouteEvidenceStore;
  /** Uniform [0, 1) source for Thompson sampling and exploration (default Math.random). Tests inject a seeded one. */
  rng?: Rng;
  /** Bounded startup window (default {@link DEFAULT_STARTUP_WINDOW_MS}); 0 disables the wait. */
  startupWindowMs?: number;
  /** Window in which step/count-only telemetry changes of a running run are coalesced into one record
   * (default {@link DEFAULT_TELEMETRY_COALESCE_MS}); 0 writes every distinct snapshot. */
  telemetryCoalesceMs?: number;
  /** Test seam: the environment an unpinned Claude launch inherits (`CLAUDE_CONFIG_DIR` decides which login
   * it runs on). Defaults to `process.env`; production never passes it. */
  env?: NodeJS.ProcessEnv;
  createModelRuntime?: CreateIsolatedModelRuntime;
  now?: () => number;
  idFactory?: () => string;
  checkpointRoot?: string;
  worktreeRoot?: string;
  shutdownGraceMs?: number;
}

/** Automatic chains may spend only through the operator's exact allowlist grant, so
 * a dispatched run resolves the same approval the paid-route flag governs. The seam
 * lets a caller pin the decision instead of reading paid-routes.json. */
/**
 * The registry is loaded once per session, so a model added to models.json
 * later reads as "unavailable" until a restart. On that
 * exact miss, reload models.json once and resolve again; other errors and a
 * second miss still fail closed with the original message.
 */
async function resolvePiSelection(
  resolve: () => ReturnType<typeof resolveWorkerSelection>,
  registry: ExtensionContext["modelRegistry"],
): Promise<ReturnType<typeof resolveWorkerSelection>> {
  try { return resolve(); }
  catch (error) {
    if (!/^USAP (model|profile) \S+ is unavailable/.test((error as Error)?.message ?? "") || typeof registry?.refresh !== "function") throw error;
    await registry.refresh();
    return resolve();
  }
}

const defaultEvidenceStores = new Map<string, RouteEvidenceStore>();
/** The evidence store for these dependencies: an injected one, else one per state-file path (so its read cache survives). */
function evidenceStoreOf(dependencies: Pick<UltratermSubagentsDependencies, "routeEvidence">): RouteEvidenceStore {
  if (dependencies.routeEvidence) return dependencies.routeEvidence;
  const path = routeEvidencePath();
  let store = defaultEvidenceStores.get(path);
  if (!store) { store = new RouteEvidenceStore(path); defaultEvidenceStores.set(path, store); }
  return store;
}

async function resolveNativeSelection(ctx: ExtensionContext, input: Parameters<typeof resolveWorkerSelection>[2], dependencies: UltratermSubagentsDependencies,
  quota: Pick<ChainOptions, "skipRoute" | "forceDefaultChain" | "quotaSnapshot" | "taskClass"> = {}) {
  const registry = await registryForSolSelection(ctx.model!, input, ctx.modelRegistry,
    dependencies.accountCommand, dependencies.createModelRuntime, dependencies.profiles);
  const resolve = (from: ExtensionContext["modelRegistry"]) => resolvePiSelection(() => resolveWorkerSelection(ctx.model!, ctx.thinkingLevel, input,
    from, dependencies.profiles, undefined, { ...automaticChainOptions(dependencies), ...quota }), from);
  try {
    const selected = await resolve(registry);
    // No cross-store bridge here: a parent on another account-leased tier still resolves its chain
    // order in its own store first. It only reaches an isolated Codex-tier store when the chain found
    // nothing else, in the catch below.
    return { ...selected, registry };
  }
  catch (failure) {
    // A parent on another account-leased tier has no Codex-tier login in its own store, so a Codex-tier
    // step of the default chain cannot resolve there. When the chain found nothing else, offer that step
    // the same isolated store an explicit dispatch of it gets. No eligible account, runtime or model there
    // leaves the original no-route error unchanged. A step already vetoed for quota is not offered at all.
    const parentTier = quotaProviderOf(ctx.model!);
    const bridge = parentTier !== undefined && parentTier !== CODEX_QUOTA && isMeteredQuota(parentTier) && isDefaultChainExhausted(failure)
      ? failure.tried.find((step) => quotaProviderOf(step) === CODEX_QUOTA && quota.skipRoute?.(step) !== true) : undefined;
    if (bridge) {
      const target = routeOfStep(bridge);
      try {
        const isolated = await registryForSolSelection(ctx.model!, { model: target }, ctx.modelRegistry,
          dependencies.accountCommand, dependencies.createModelRuntime, dependencies.profiles);
        if (isolated !== ctx.modelRegistry) {
          const bridged = await resolve(isolated);
          if (`${bridged.selection.provider}/${bridged.selection.modelId}` === target) return { ...bridged, registry: isolated };
        }
      } catch { /* The Codex tier is unavailable for this parent: the original outcome stands. */ }
    }
    throw failure;
  }
}

function automaticChainOptions(dependencies: UltratermSubagentsDependencies): ChainOptions {
  return { approvePaidRoute: dependencies.approvePaidRoute ?? AUTOMATIC_CHAIN_APPROVAL };
}

type NativeSelection = Awaited<ReturnType<typeof resolveNativeSelection>>;

/** Operator display names (`routeLabels`) for the chain steps a dispatch note reports on. */
const routeStepLabel = (step: WorkerRouteStep): string => routeLabel(step);
/** The router-gated step the automatic review fallback (`implicitReview.fallback`) would launch on. */
const reviewFallbackStep = (): WorkerRouteStep | undefined => {
  const route = implicitReviewFallbackRoute();
  return route ? parseRoute(route, "implicitReview.fallback") : undefined;
};
const stepOfSelection = (selection: { provider: string; modelId: string }): WorkerRouteStep => ({ provider: selection.provider, id: selection.modelId });
const routeOfStep = (step: WorkerRouteStep): string => `${step.provider}/${step.id}`;
/** Receipts stay bounded: a router cause is echoed, never an unbounded blob. */
const boundedReason = (text: string, limit = 480): string => text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, limit);

/** The gated tiers of the implicit walk come from `providerQuotaFallback`, in order. An unmetered tier is
 * tracked so a run's own refusal holds it out; the Claude subscription tier follows and is not router-gated. */
/** A fall-through receipt carries the refused tier's cause beside the router's, so it may be longer than a plain one. */
const FALLBACK_REASON_LIMIT = 720;

/**
 * One tier of an implicit dispatch that launched and died on a provider quota or usage limit before any
 * worker produced output. The same tasks are re-run on the next tier; a tier a failed run reached, and
 * every tier ahead of it, is never retried.
 */
interface QuotaFallThrough {
  runId: string;
  /** The route the failed run was recorded on. */
  route: string;
  /** Router-gated providers the run reached. */
  providers: readonly QuotaProvider[];
  /** Bounded, named cause of each worker that failed. */
  cause: string;
  /** `ensure`: the route's profile `ensure` hook refused the launch. The route itself, not a quota tier, is held out.
   * `review`: an implicit review wave was refused on the Claude review route before any output; the same review
   * tasks run once on the configured `implicitReview.fallback` instead.
   * `free`: only the exact zero-price route that refused is held out, not its provider tier.
   * `auth`: this process has no usable sign-in for the route; only that route is held out. */
  kind?: "ensure" | "review" | "free" | "auth";
  /** `review` only: whether the CLI refused on a spent plan or on authentication, so the receipt says which. */
  reviewReason?: "quota" | "auth";
}

/** Exact routes refused in this walk: never retried, whatever else is true. */
const heldRoutes = (fallThroughs: readonly QuotaFallThrough[]): ReadonlyMap<string, QuotaFallThrough> =>
  new Map(fallThroughs.flatMap((item) => item.kind === "ensure" || item.kind === "free" || item.kind === "auth" ? [[item.route, item] as const] : []));

/** Providers a fall-through must not revisit: the furthest tier a failed run reached and everything before it. */
function spentProviders(fallThroughs: readonly QuotaFallThrough[]): ReadonlySet<QuotaProvider> {
  const chain = quotaChain();
  const furthest = Math.max(-1, ...fallThroughs.flatMap((item) => item.providers.map((provider) => chain.indexOf(provider))));
  return new Set(chain.slice(0, furthest + 1));
}

/** Router-gated providers a run launched on. A steak-dsh run is gated on its INNER route's provider. */
function reachedProviders(run: RunRecord): QuotaProvider[] {
  const inner = dshRouteModel(run.model);
  const route = inner ? `${inner.provider}/${inner.id}` : run.model;
  const slash = route.indexOf("/");
  const provider = slash > 0 ? quotaProviderOf({ provider: route.slice(0, slash), id: route.slice(slash + 1) }) : undefined;
  return provider ? [provider] : [];
}

/** The text a worker's launch failure is classified on. */
const launchFailureText = (task: TaskRecord): string => task.error ?? "";

/** A free route's own pre-output limit or input refusal, not a provider-plan veto. A bare "429" in the text is not
 * proof (ids, counts, ports): it takes a structured status or a provider limit phrase. */
export function isFreeRouteRefusal(text: string): boolean {
  return !/lease release failed/i.test(text) && (isQuotaLaunchFailure(text) || isContentFilterRefusal(text)
    || /\b(?:status|http|code)(?:\s*code)?["']?\s*[:=]?\s*429\b|\b429\s+(?:too many|rate|error|status)|too many requests|rate[_ -]?limit/i.test(text));
}

/** A refusal that says this process cannot sign in to the route, so the next configured route may take the work. */
const isNoSignInRefusal = (text: string): boolean => /no api key found|not logged in|no configured authentication|not available with configured authentication/i.test(text);

/** Free hold-outs have their own budget, so a free 429 never reduces the paid fall-throughs. */
export const MAX_FREE_HOLDOUTS = 3;
const paidFallThroughs = (items: readonly QuotaFallThrough[]): number => items.filter((item) => item.kind !== "free").length;
const freeFallThroughs = (items: readonly QuotaFallThrough[]): number => items.filter((item) => item.kind === "free").length;

/**
 * The tiers a run reached, when its pre-output failure may fall through to the next tier: every worker
 * that failed at launch (`failures`) died on a provider quota or usage limit or a provider content-filter refusal, and no worker anywhere in
 * the run (`seen`, the settled snapshot) produced output or finished, since re-running would repeat work.
 * A plain auth, route or spawn failure, or any mix with one, is not a quota cause and stays a
 * synchronous failure.
 */
function quotaFallThroughProviders(seen: RunRecord | undefined, failures: readonly TaskRecord[]): QuotaProvider[] | undefined {
  if (!seen || seen.tasks.some((task) => task.outputStarted === true || task.state === "done")) return undefined;
  // A provider content-filter refusal (an HTTP 400 naming a content-inspection code) is an input refusal that another tier can answer.
  if (failures.length === 0 || !failures.every((task) => isQuotaLaunchFailure(launchFailureText(task)) || isContentFilterRefusal(launchFailureText(task)))) return undefined;
  const providers = reachedProviders(seen);
  return providers.length > 0 ? providers : undefined;
}

/** The documented review-fallback cause of one pre-output refusal text, or undefined when it is not one. */
function reviewRefusalKind(text: string): "quota" | "auth" | undefined {
  // The Claude CLI's own pre-output refusal arrives as this adapter's synthetic cause (claude-worker.ts
  // syntheticClaudeCause): "quota limit reached; resets 1pm (...)", "rate limit reached", "authentication failed".
  if (isQuotaLaunchFailure(text) || /quota limit reached|rate limit reached|usage limit|quota (?:exceeded|exhausted)/i.test(text)) return "quota";
  if (/authentication (?:failed|preflight failed|error)|auth status|subscription login|not logged in|logged out|signed out/i.test(text)) return "auth";
  return undefined;
}

/**
 * The review-fallback cause of a whole implicit review wave that died before any output, or undefined when
 * the wave is not one the configured `implicitReview.fallback` may take: every launched worker must have
 * failed pre-output on the same kind of refusal (quota or auth), and no worker anywhere may have produced
 * output or finished, since re-running a review would repeat work.
 */
function reviewFallThroughReason(seen: RunRecord | undefined, failures: readonly TaskRecord[]): "quota" | "auth" | undefined {
  if (!seen || seen.tasks.some((task) => task.outputStarted === true || task.state === "done")) return undefined;
  if (failures.length === 0) return undefined;
  const kinds = failures.map((task) => reviewRefusalKind(launchFailureText(task)));
  if (kinds.some((kind) => kind === undefined)) return undefined;
  return kinds.every((kind) => kind === "auth") ? "auth" : "quota";
}

/** What the dispatch tells a parent about the tiers that were refused before it, in the words of a receipt. */
const fallThroughSummary = (fallThroughs: readonly QuotaFallThrough[]): string =>
  fallThroughs.map((item) => item.kind === "ensure"
    ? `run ${item.runId} · ${item.route} was refused by its profile ensure hook before any worker started (${item.cause})`
    : item.kind === "review"
      ? `run ${item.runId} · ${item.route} was refused ${item.reviewReason === "auth" ? "on authentication" : "on the Claude usage limit"} before any worker produced output (${item.cause})`
      : item.kind === "auth"
        ? `run ${item.runId} · ${item.route} has no usable sign-in in this process (${item.cause})`
      : item.kind === "free"
        ? `run ${item.runId} · ${item.route} (zero-price route) refused before any worker produced output (${item.cause})`
        : `run ${item.runId} · ${item.route} was refused on a provider usage limit before any worker produced output (${item.cause})`).join("; ");
/** The dispatch-note line for a declared task class (absent when no task declared one). */
function taskClassNote(receipt: TaskClassSelection | undefined, wave: WaveTaskClass): string {
  if (!receipt) return "";
  const gate = receipt.requiresTestGate ? " This class is routed on the evidence that a test gate checks its results: run that gate before accepting the work." : "";
  const note = receipt.note ? ` Operator note: ${receipt.note}` : "";
  // A class steers only a wave whose every task carries it (classWaveMisfit), so no task rides a class route it did not ask for.
  const riders = "";
  const unknown = wave.unknown.length > 0 && receipt.outcome !== "ignored" ? ` Ignored, not configured: ${wave.unknown.join(", ")}.` : "";
  const evidence = receipt.decision ? ` Route evidence: ${describeDecision(receipt.decision)}.` : "";
  return `Task class ${receipt.name}: ${receipt.outcome === "served" ? "served" : receipt.outcome === "fallback" ? "not served" : "ignored"}; ${receipt.reason}.${evidence}${gate}${note}${riders}${unknown}\n`;
}
/** Where an effective Claude effort came from, in a dispatch note or receipt. */
const effortSourceLabel = (source: ResolvedClaudeCodeEffort["source"]): string =>
  source === "claudeCodeDefaults.effort" ? "claudeCodeDefaults.effort" : source === "thinking" ? "thinking" : "default medium";
/** The dispatch-note line naming the harness a task class chose for the wave and why, from the class's own decision. */
function harnessChoiceNote(receipt: TaskClassSelection, harness: HarnessId): string {
  const decision = receipt.decision!;
  const pick = decision.estimates.find((item) => item.entry === decision.winner);
  const why = decision.mode === "chain-order" ? "no priors or outcomes yet, so the operator's chain order"
    : decision.mode === "probe" ? "a re-probe of a held-out route after its cooldown"
    : decision.mode === "explore" ? "the exploration share, to keep a weaker route's estimate current"
    : `${decision.mode === "thompson" ? "a posterior draw on" : "the best expected"} cost per verified pass${decision.timeWeight > 0 ? ` with timeWeight ${decision.timeWeight} per second` : ""}`;
  const odds = pick && pick.passRate !== null
    ? `; p(pass) ${pick.passRate.toFixed(2)}${pick.expectedCostUsd !== null ? `, E[cost] $${pick.expectedCostUsd}` : ""}${pick.expectedSeconds !== null ? `, E[s] ${pick.expectedSeconds}` : ""}, n=${pick.n}${pick.priorN > 0 ? `+${pick.priorN} prior` : ""}`
    : "";
  const gated = decision.estimates.filter((item) => item.status === "gated").map((item) => item.entry);
  return `Harness: ${harness}, chosen by task class ${receipt.name} with ${decision.winner}: ${why}${odds}${gated.length > 0 ? `; quality-gated out: ${gated.join(", ")}` : ""}.\n`;
}
/** The words of a receipt for why the wave moved on: a usage limit, an ensure refusal, or both. */
const fallThroughCause = (fallThroughs: readonly QuotaFallThrough[]): string =>
  fallThroughs.some((item) => item.kind === "auth") ? "a missing sign-in before any output"
    : fallThroughs.some((item) => item.kind === "free") ? "a zero-price route refusal before any output"
    : fallThroughs.every((item) => item.kind === "ensure") ? "a profile ensure refusal before any worker started"
    : fallThroughs.some((item) => item.kind === "ensure") ? "a usage-limit or ensure refusal before any output"
    : fallThroughs.some((item) => item.kind === "review") ? "a Claude review refusal before any output" : "a usage-limit refusal before any output";

interface ImplicitWorkerRoute {
  /** The Pi selection the wave launches on; absent when it moves to the Claude tier. */
  resolved?: NativeSelection;
  /** The Claude tier an exhausted default chain falls to, with the chain steps that were tried. */
  tier?: ClaudeFallbackTier;
  tried: readonly WorkerRouteStep[];
  /** Why each skipped or untried route could not launch, in chain order (named router causes). */
  causes: string[];
  /** The Claude subscription account the tier worker is pinned on: one the router snapshot shows
   * eligible. Absent when the router could not be read or lists no Claude account, so nothing
   * could be pinned (the launch then uses the parent's own Claude login). */
  claudeAccount?: NonNullable<ClaudeAccountPick["account"]>;
  /** How the wave's declared task class steered the route (absent when none steered it). */
  taskClass?: TaskClassSelection;
}

/**
 * The Claude account an automatic Claude launch pins: the best account the router's snapshot reports
 * eligible, walking them best-first and keeping the first one its own `select` accepts now. `select` is the
 * launch authority and can refuse an account its `status` row lists as eligible (a lent plan's reserve
 * floor, a snapshot that is a moment stale), so an ineligible account is never picked while another can
 * launch. Every automatic Claude launch pins the account it runs on: without a pin the CLI runs on the
 * parent's own login, which the same snapshot may show at 100% while another account is eligible (J-3759).
 */
async function pickLaunchAccount(snapshot: QuotaSnapshot, command?: AccountCommand): Promise<ClaudeAccountPick> {
  const listed = pickClaudeAccount(snapshot);
  if (listed.account === undefined) return listed;
  const refused: string[] = [];
  for (const candidate of rankClaudeAccounts(snapshot)) {
    try { await resolveClaudeAccount(candidate.id, command); return { account: candidate }; }
    catch (error) { refused.push(`${candidate.label}: ${boundedReason(error instanceof Error ? error.message : String(error), 160)}`); }
  }
  return { cause: `the router would not select any Claude account now (${refused.join("; ")})` };
}

/**
 * Quota-aware route for an IMPLICIT routine text wave (no harness, model, profile or Claude
 * account from the caller). Selection used to resolve a leased route without asking the account router,
 * so an exhausted provider was only discovered at worker launch, after `Started`. Now, before a
 * selection is returned:
 *
 *  1. resolve exactly as before; a route in no configured quota tier (local, unlisted, ...) is final;
 *  2. a router-gated route is kept unless the router proves EVERY configured account of that
 *     provider unavailable (cooling down, signed out, or a 100% window). Busy, unknown and
 *     unreadable are not exhaustion, so a busy provider stays put;
 *  3. an exhausted route is never selected: the configured default chain (`textWorkerChain`, or `multimodalWorkerChain` for an image wave)
 *     is walked with the exhausted providers skipped;
 *  4. when every step is out, the wave goes to the operator's `claudeFallbackTier` on the
 *     official claude-code subscription route (when one is configured), never to the paid
 *     claude-code-api route and never past a proven-ineligible Claude account. If no route
 *     can launch, the dispatch refuses synchronously naming every cause.
 *
 * `fallThroughs` is the same walk after a launched tier was refused on a usage limit before any
 * output: every tier that run reached, and everything ahead of it, is out whatever the router says,
 * so the wave moves strictly down the chain and a tier is never tried twice.
 */
async function resolveImplicitWorkerRoute(
  ctx: ExtensionContext,
  requested: UltratermSubagentsParams,
  dependencies: UltratermSubagentsDependencies,
  readQuota: () => Promise<QuotaSnapshot>,
  fallThroughs: readonly QuotaFallThrough[] = [],
  walk?: TaskClassWalk,
  policy: ProjectPolicy = {},
): Promise<ImplicitWorkerRoute> {
  // A planOnly project never gets a paid metered route: the chain resolver asks this before it admits one.
  if (policy.planOnly !== undefined) dependencies = { ...dependencies, approvePaidRoute: () => false };
  const spent = spentProviders(fallThroughs);
  const held = heldRoutes(fallThroughs);
  const isFree = freeStepPredicate(ctx);
  const heldBlock = (step: WorkerRouteStep): string | undefined => {
    if (isProviderRetired(step)) return "the provider withdrew this model";
    const routeName = step.harness === "steak-dsh" ? dshRouteOf(step) : routeOfStep(step);
    const nowMs = dependencies.now?.() ?? Date.now();
    // A free route that refused with a rate limit stays out for a short cooldown across dispatches.
    const cooling = isFree(step) ? freeRouteHeldUntil(step, nowMs) : undefined;
    if (cooling !== undefined) return `zero-price route refused a request (rate limit) and is cooling down for ${Math.ceil((cooling - nowMs) / 60_000)} more minute(s)`;
    const refused = held.get(routeName);
    return refused?.kind === "free" ? `run ${refused.runId} (zero-price route) refused before any output (${refused.cause})`
      : refused?.kind === "auth" ? `no usable sign-in in this process (run ${refused.runId}: ${refused.cause})`
      : refused ? `run ${refused.runId} was refused by its profile ensure hook before any worker started (${refused.cause})` : undefined;
  };
  const tierBlock = (snapshot: QuotaSnapshot | undefined, step: WorkerRouteStep, free?: boolean): string | undefined => {
    // A route that already refused a launch in this walk is out whatever the router says.
    const refused = heldBlock(step);
    if (refused !== undefined) return refused;
    // A config-driven onlyWhen condition is checked first: when it is false the step is skipped
    // with its named reason, whatever the quota meter says about the step's own provider.
    const onlyWhen = step.onlyWhen ? onlyWhenSkipReason(step.onlyWhen, { quotaSnapshot: snapshot }) : undefined;
    if (onlyWhen !== undefined) return onlyWhen;
    if (free ?? isFree(step)) return snapshot ? routeUnsupportedBlock(snapshot, step) : undefined;
    const provider = quotaProviderOf(step);
    const quotaBlock = snapshot && routeQuotaBlock(snapshot, step);
    if (provider !== undefined && spent.has(provider)) {
      const failed = fallThroughs.find((item) => item.providers.includes(provider));
      // A tier ahead of the refused one in chain order is out too, whatever the router now says: the walk is
      // strictly downward, so an earlier route is never retried after a later tier was refused.
      return failed ? `run ${failed.runId} was refused on a usage limit before any output (${failed.cause})`
        : quotaBlock ?? "this route was already out when the chain moved on to a later tier that was refused on a usage limit, so it is not retried";
    }
    if (provider !== undefined) {
      const nowMs = dependencies.now?.() ?? Date.now();
      const tierCooling = quotaTierHeldUntil(provider, nowMs);
      if (tierCooling !== undefined) return `quota tier (${provider}) refused a request (usage limit) and is cooling down for ${Math.ceil((tierCooling - nowMs) / 60_000)} more minute(s)`;
    }
    return quotaBlock;
  };
  // Project policy narrows the candidates before anything is ranked: a noClaude project's Claude step (a class
  // candidate, a harness-qualified step's inner route, or a default chain step) is unavailable, not a loss.
  const policyBlock = (step: WorkerRouteStep): string | undefined =>
    policy.noClaude !== undefined && isClaudeRouteStep(step) ? noClaudeCause(policy) : undefined;
  const skipStep = (step: WorkerRouteStep, snapshot: QuotaSnapshot | undefined) =>
    policyBlock(step) !== undefined || tierBlock(snapshot, step) !== undefined;
  let first: NativeSelection | undefined;
  let failure: unknown;
  // A parent on another account-leased tier needs a cross-store Codex-tier lookup. Read quota before
  // opening it, so a proven-exhausted plan is never offered an isolated runtime.
  const parentTier = quotaProviderOf(ctx.model!);
  // A class step that is router-gated (including free routes on metered providers, which still check unsupported)
  // or carries an `onlyWhen` is judged on the same snapshot as the default chain.
  const classNeedsQuota = walk?.steps.some((entry) => entry.step.onlyWhen !== undefined || isMeteredQuota(quotaProviderOf(entry.step) ?? "")) === true;
  let quota: QuotaSnapshot | undefined = (parentTier !== undefined && parentTier !== CODEX_QUOTA && isMeteredQuota(parentTier)) || classNeedsQuota ? await readQuota() : undefined;
  /** Why a class step did not serve the wave, in the words of a receipt. */
  const classStepCause = (entry: TaskClassStep): string =>
    entry.blocked ?? policyBlock(entry.step) ?? tierBlock(quota, entry.step)
      ?? dshStepBlockReason(ctx.modelRegistry, entry.step, automaticChainOptions(dependencies))
      ?? "not launchable in this session (not authenticated, not in the dispatch catalog, a reviewed paid route that is not approved in ~/.pi/agent/paid-routes.json, or a temporary free route with no active lease)";
  const classStepName = (entry: TaskClassStep): string => entry.profile ? entry.entry : routeStepLabel(entry.step);
  /** The receipt for the wave's class: which step served it, or why none did. */
  const withClass = (route: ImplicitWorkerRoute): ImplicitWorkerRoute => {
    if (!walk) return route;
    const picked = route.resolved?.selection.taskClass;
    const decision = picked?.decision;
    const servedAt = picked?.outcome === "served" ? walk.steps.findIndex((entry) => entry.entry === picked.step) : -1;
    // With a ranking, a step that launched but ranked lower was not skipped; only steps that could not serve are named.
    const ranked = new Set(decision?.order.map((item) => item.entry));
    const heldOut = new Map((decision?.estimates ?? []).filter((item) => item.status !== "ranked").map((item) => [item.entry, item.cause ?? item.status] as const));
    const notUsed = servedAt < 0 ? walk.steps : decision ? walk.steps.filter((entry) => !ranked.has(entry.entry)) : walk.steps.slice(0, servedAt);
    const skipped = notUsed.map((entry) => `${classStepName(entry)}: ${heldOut.get(entry.entry) ?? classStepCause(entry)}`);
    const gate = walk.requiresTestGate ? { requiresTestGate: true as const } : {};
    const note = walk.note ? { note: walk.note } : {};
    const ranking = decision ? { decision } : {};
    const taskClass: TaskClassSelection = servedAt >= 0
      ? { name: walk.name, outcome: "served", step: picked!.step, ...gate, ...note, ...ranking,
          reason: boundedReason(decision && decision.mode !== "chain-order"
            ? `step ${servedAt + 1} of ${walk.steps.length} (${picked!.step}) launched as the ${decision.mode} pick, ranked on evidence${skipped.length > 0 ? `; not used: ${skipped.join(" | ")}` : ""}`
            : `step ${servedAt + 1} of ${walk.steps.length} (${picked!.step}) launched${skipped.length > 0 ? `; earlier steps: ${skipped.join(" | ")}` : ""}`, FALLBACK_REASON_LIMIT) }
      : { name: walk.name, outcome: "fallback", ...gate, ...note, ...ranking,
          reason: boundedReason(`no step of the class chain could launch (${skipped.join(" | ")}); the ${route.tier ? "Claude subscription tier" : "normal route"} ran`, FALLBACK_REASON_LIMIT) };
    return { ...route, taskClass };
  };
  try { first = await resolveNativeSelection(ctx, requested, dependencies, { skipRoute: step => skipStep(step, quota), quotaSnapshot: quota, ...(walk ? { taskClass: walk } : {}) }); } catch (error) { failure = error; }
  if (!first && !isDefaultChainExhausted(failure)) throw failure;
  if (first) {
    const step: WorkerRouteStep = { ...stepOfSelection(first.selection), ...(first.selection.harness === "steak-dsh" ? { harness: "steak-dsh" as const } : {}) };
    const free = isProvenFreeModel(first.model);
    const gated = quotaProviderOf(step);
    // A route a profile `ensure` refusal already held out is left even when it is not router-gated (a profile
    // default can land on it again), by the same forced re-resolution an exhausted route gets.
    const refused = heldBlock(step);
    // An unmetered tier has no router meter to consult, so its launch is never gated by a router read
    // (its own 402/no-endpoint refusal is the only evidence it spent).
    if (gated !== undefined && isMeteredQuota(gated)) quota ??= await readQuota();
    const filterAlternates = async (selection: NativeSelection): Promise<NativeSelection> => {
      if (!selection.alternates?.length) return selection;
      const altNeedsQuota = selection.alternates.some((alt) => {
        const altStep = alt.step ?? { provider: alt.model.provider, id: alt.model.id };
        return altStep.onlyWhen !== undefined || isMeteredQuota(quotaProviderOf(altStep) ?? "");
      });
      if (altNeedsQuota) quota ??= await readQuota();
      const filtered = selection.alternates.filter((alt) => {
        const altStep = alt.step ?? { provider: alt.model.provider, id: alt.model.id };
        return !skipStep(altStep, quota);
      });
      return { ...selection, alternates: filtered.length > 0 ? filtered : undefined };
    };
    const cause = refused ?? tierBlock(quota, step, free);
    if (cause === undefined) {
      // Filter pre-resolved alternates against quota, policy, and `onlyWhen` so exhausted or ineligible routes are omitted.
      first = await filterAlternates(first);
      const selectedRoute = step.harness === "steak-dsh" ? dshRouteOf(step) : routeOfStep(step);
      const earlier = first.selection.taskClass?.outcome === "served" ? [] : first.selection.chainRoutes?.slice(0, first.selection.chainRoutes.indexOf(selectedRoute)) ?? [];
      const causes = earlier.flatMap(route => {
        const slash = route.indexOf("/");
        const inner = dshRouteModel(route);
        const prior = inner ? { ...inner, harness: "steak-dsh" as const } : { provider: route.slice(0, slash), id: route.slice(slash + 1) };
        // Keep the configured step so a skipped `onlyWhen` step names its condition, not a quota read.
        const configured = defaultWorkerChain(requested.requireImages === true).find((step) => step.provider === prior.provider && step.id === prior.id) ?? prior;
        const block = tierBlock(quota, configured);
        return block === undefined ? [] : [`${routeStepLabel(configured)}: ${block}`];
      });
      return withClass({ resolved: first, tried: [], causes });
    }
    // The resolved route is out of quota: leave it, continue down the default chain.
    try {
      const next = await filterAlternates(await resolveNativeSelection(ctx, requested, dependencies, { forceDefaultChain: true, skipRoute: step => skipStep(step, quota), quotaSnapshot: quota }));
      return withClass({ resolved: next, tried: [], causes: [`${routeStepLabel(step)}: ${cause}`] });
    } catch (error) {
      if (!isDefaultChainExhausted(error)) throw error;
      failure = error;
    }
  }
  quota ??= await readQuota();
  const exhausted = failure as NoChainRouteError;
  const paid = paidStepPredicate(ctx);
  const causes = exhausted.tried.map((step) =>
    `${routeStepLabel(step)}: ${policyBlock(step) ?? tierBlock(quota!, step) ?? (policy.planOnly !== undefined && paid(step) ? planOnlyCause(policy) : "no authenticated route is available in this session and the reviewed route is not approved in ~/.pi/agent/paid-routes.json")}`);
  // A noClaude project never reaches the Claude tier: the walk ends here, once, naming every skipped step.
  if (policy.noClaude !== undefined) {
    throw new Error(`USAP implicit routing found no route that can launch this wave (${[...causes, `Claude subscription tier: ${noClaudeCause(policy)}`].join(" | ")}). No route was started and no fallback was selected; wait for the earliest return named above, or name a route explicitly.`);
  }
  const claudeBlock = claudeQuotaBlock(quota);
  const effortBlock = (() => {
    try { resolveClaudeCodeEffortDetail(requested.thinking, requested.thinkingReason); return undefined; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  })();
  // A tier worker launched without a pinned account would run on the parent's default login, which
  // the same snapshot may show cooling down while the other account is eligible: pin an eligible one.
  // The router's `select` is the authority at launch and can refuse an account its `status` row lists as eligible
  // (a lent plan's reserve floor, a stale snapshot). Walk the eligible accounts best-first and keep the first one
  // `select` accepts now, so an ineligible account is never picked while another one can launch.
  const pick: ClaudeAccountPick = claudeBlock !== undefined ? {} : await pickLaunchAccount(quota!, dependencies.accountCommand);
  const accountBlock = claudeBlock ?? pick.cause;
  if (accountBlock !== undefined || effortBlock !== undefined) {
    throw new Error(`USAP implicit routing found no route that can launch this wave (${[...causes,
      ...(accountBlock !== undefined ? [`Claude subscription tier: ${accountBlock}`] : []),
      ...(effortBlock !== undefined ? [`Claude subscription tier: ${effortBlock}`] : [])].join(" | ")}). ${fallThroughs.length > 0
      ? `The tier that launched was refused before any output (run ${fallThroughs.map((item) => item.runId).join(", ")}) and no further route was started; wait for a window to return or name a route explicitly.`
      : "No route was started and no fallback was selected; wait for a window to return or name a route explicitly."}`);
  }
  const tier = claudeFallbackTier({ tasks: requested.tasks, thinking: requested.thinking });
  if (!tier) {
    throw new Error(`USAP implicit routing found no route that can launch this wave (${causes.join(" | ")}). No Claude subscription tier is configured (claudeFallbackTier in ~/.config/ultraterm/routing.json), so no fallback was selected; wait for a window to return or name a route explicitly.`);
  }
  return withClass({ tier, tried: exhausted.tried, causes, ...(pick.account ? { claudeAccount: pick.account } : {}) });
}

/** The operator policy for the project this dispatch runs in (the parent's cwd, its repository, and the paths tasks own). */
const projectPolicyOf = (ctx: ExtensionContext, requested: UltratermSubagentsParams, dependencies: UltratermSubagentsDependencies): ProjectPolicy =>
  resolveProjectPolicy(ctx.cwd, requested.tasks.flatMap((task) => task.ownedPaths ?? []), dependencies.projectPolicyPath !== undefined ? { policyPath: dependencies.projectPolicyPath } : {});

/** Read zero prices only from the exact dispatched catalog identity, never from a route name. */
function freeStepPredicate(ctx: ExtensionContext): (step: WorkerRouteStep) => boolean {
  return (step) => {
    try {
      const registry = ctx.modelRegistry;
      const model = registry.find(step.provider, step.id);
      return model?.provider === step.provider && model.id === step.id && isProvenFreeModel(model)
        && (registry.getAll?.() ?? registry.getAvailable()).some((entry) => entry.provider === step.provider && entry.id === step.id);
    } catch { return false; }
  };
}

/** True for a chain step on a paid metered route (not a subscription or local one): a planOnly project is never given one. */
function paidStepPredicate(ctx: ExtensionContext): (step: WorkerRouteStep) => boolean {
  return (step) => {
    try {
      const registry = ctx.modelRegistry;
      const model = (registry.getAll?.() ?? registry.getAvailable()).find((candidate) => candidate.provider === step.provider && candidate.id === step.id);
      return model !== undefined && !isSubscriptionOrLocalRoute(model, registry.isUsingOAuth(model)) && !isAdmittedFreeStep(model, step);
    } catch { return false; }
  };
}

const taskLabel = (task: TaskRecord): string => task.label.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 40);

/** Cause-bearing text of one worker that failed before its first model output. */
function startupCause(task: TaskRecord): string {
  return `[${taskLabel(task)}] ${boundedReason(task.error ?? "failed before its first model output (no cause was recorded)", 400)}`;
}

/** Tasks that settled `failed` without ever receiving model output: the launch itself died. `turns`
 * cannot decide this (a Pi worker counts a turn when its request starts, and a first request that
 * fails with a 429 or an expired login still ends with turns >= 1); the worker's own first-output
 * signal does. A budget stop (`outcome`) is partial work, not a launch failure. */
function preFirstTurnFailures(run: RunRecord | undefined): TaskRecord[] {
  return (run?.tasks ?? []).filter((task) => task.state === "failed" && task.outputStarted !== true && task.outcome === undefined);
}

const SETTLED_TASK_STATES: readonly string[] = ["done", "failed", "aborted", "timed_out"];
/** How long a failed dispatch waits for the cancelled siblings to stop before it says so. */
const STARTUP_CANCEL_SETTLE_MS = 5_000;

/**
 * Hold a dispatch for at most `windowMs` while its launched workers reach their first model
 * output or fail. A task waiting for run width, session or machine capacity is not launching and is
 * not waited on. Resolves with the run as last seen; the caller decides what a failure means.
 */
async function awaitWorkerStartup(current: SessionRuntime, runId: string, windowMs: number, signal?: AbortSignal): Promise<RunRecord | undefined> {
  // Let the coordinator hand its first launch slots out: until then every task still reads
  // `queued`, which would be mistaken for "waiting on capacity".
  if (windowMs > 0) for (let turn = 0; turn < 25; turn += 1) await Promise.resolve();
  const inspect = () => {
    const run = current.coordinator.snapshot(runId);
    const waiting = (run?.tasks ?? []).some((task) => !SETTLED_TASK_STATES.includes(task.state) && task.state !== "queued"
      && task.launchQueue?.tier !== "machine" && task.outputStarted !== true);
    return { run, failed: preFirstTurnFailures(run), waiting };
  };
  const initial = inspect();
  // An already-aborted signal never fires its listener: return at once instead of holding the window.
  if (windowMs <= 0 || signal?.aborted || initial.failed.length > 0 || !initial.waiting) return Promise.resolve(initial.run);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (timer !== undefined) clearTimeout(timer);
      current.startupWatchers.delete(check);
      signal?.removeEventListener("abort", finish);
      resolve(current.coordinator.snapshot(runId));
    };
    const check = () => {
      const seen = inspect();
      if (seen.failed.length > 0 || !seen.waiting) finish();
    };
    current.startupWatchers.add(check);
    signal?.addEventListener("abort", finish, { once: true });
    timer = setTimeout(finish, windowMs);
  });
}

interface RunBinding {
  parent: RelayPeer;
  background: boolean;
  completion: Promise<RunRecord>;
  usageClaimed: boolean;
  lastObservedParentSeq?: number;
  onUpdate?: (result: { content: Array<{ type: "text"; text: string }>; details: DispatchDetails }) => void;
}

interface RetainedTeardown {
  owner: string;
  runtime: SessionRuntime;
  warning: string;
}

/**
 * A `/reload` replaces the extension instance inside the SAME process. Live
 * runtimes, retained leases and the last teardown warning are therefore
 * process-global: a successor instance must recognize its own predecessor's
 * lease and hand it over, never collide with it and degrade to memory-only.
 * Keyed by session owner, so a foreign session or process never matches.
 */
const LIVE_RUNTIMES = Symbol.for("ultraterm.usap.live-runtimes.v1");
function liveRuntimes(): Map<string, SessionRuntime> {
  const holder = globalThis as unknown as Record<symbol, Map<string, SessionRuntime> | undefined>;
  if (!holder[LIVE_RUNTIMES]) holder[LIVE_RUNTIMES] = new Map();
  return holder[LIVE_RUNTIMES]!;
}
const RETAINED_TEARDOWNS = Symbol.for("ultraterm.usap.retained-teardowns.v1");
function retainedTeardownRegistry(): RetainedTeardown[] {
  const holder = globalThis as unknown as Record<symbol, RetainedTeardown[] | undefined>;
  if (!holder[RETAINED_TEARDOWNS]) holder[RETAINED_TEARDOWNS] = [];
  return holder[RETAINED_TEARDOWNS]!;
}
const SHUTDOWN_WARNING_BOX = Symbol.for("ultraterm.usap.shutdown-warning.v1");
/** The host-side operations a predecessor closure forwards to after a handover. */
interface HostRedirect {
  flushCompletions(current: SessionRuntime): void;
  retryDelivery(current: SessionRuntime): void;
  persistTelemetry(current: SessionRuntime, run: RunRecord, coalesced?: boolean): void;
  setStatus(current: SessionRuntime, ctx?: ExtensionContext): void;
}
function shutdownWarningBox(): { current?: { at: number; owner: string; message: string } } {
  const holder = globalThis as unknown as Record<symbol, { current?: { at: number; owner: string; message: string } } | undefined>;
  if (!holder[SHUTDOWN_WARNING_BOX]) holder[SHUTDOWN_WARNING_BOX] = {};
  return holder[SHUTDOWN_WARNING_BOX]!;
}

/** The shipped skill that documents the dispatch tool; its catalog entry is hidden when the tool is not offered. */
export const USAP_SKILL_NAME = "ultraterm-subagent-protocol";

/** Tool calls in a row without a dispatch before the parent is reminded once to fan out independent parts. */
export const DELEGATION_NUDGE_AFTER = 40;
export const DELEGATION_NUDGE_TEXT =
  "[USAP] You have run many tool calls in a row without subagents. If any remaining part is independent of the rest " +
  "(another repo or file set, research, a review, a separate fix), dispatch it now with ultraterm_subagents in one " +
  "background wave and keep integrating here. If everything left is one tightly coupled change, continue.";

/** USAP workers load no extensions, so this never runs inside one. The operator can switch it off with STEAK_PI_DELEGATION_NUDGE=off. */
export function delegationNudgeDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(?:0|off|false|no)$/i.test(env.STEAK_PI_DELEGATION_NUDGE ?? "");
}

interface SessionRuntime {
  /** Captured identity, never a mutable session-manager reference. */
  owner: string;
  ownerSessionId: string;
  ownerSessionFile?: string;
  relay: RelayBroker;
  coordinator: SubagentCoordinator;
  bindings: Map<string, RunBinding>;
  workerRuntimes: Map<string, PiWorkerRuntime>;
  telemetrySignatures: Map<string, string>;
  /** Lifecycle-only signature of the last written record per run (see {@link usapTelemetryLifecycleKey}). */
  telemetryLifecycle: Map<string, string>;
  /** One trailing write per run for coalesced step/count changes. */
  telemetryPending: Map<string, { timer: ReturnType<typeof setTimeout>; run: RunRecord }>;
  telemetryWritable: boolean;
  statusContext?: ExtensionContext;
  closed: boolean;
  /** Background completions awaiting one coalesced delivery. */
  completionBuffer: Array<{ runId: string; text: string }>;
  awaitingReceipt: Set<string>;
  /** True between agent_end and the next agent_start: the agent loop has drained its queue, so a steer sent now stays queued in the agent. */
  runEnded: boolean;
  /** Steers sent after agent_end. Still queued in the agent (the host exposes no view of that queue), they must not be reclaimed. */
  lateSteers: Set<string>;
  /** Terminal hub observations and native receipts suppress future delivery. */
  acknowledgedCompletions: Set<string>;
  /** A rejected trigger is never attempted again for the same completion. */
  wakeAttempted: Set<string>;
  wakeParent: boolean;
  wakePending: boolean;
  flushingCompletions: boolean;
  deliveryRetry?: ReturnType<typeof setTimeout>;
  deliveryRetries: number;
  /** The host API of the instance that currently owns this runtime. A reload
   * handover rebinds it so telemetry and completion delivery use the live host. */
  hostPi: ExtensionAPI;
  /** Set only when a `/reload` shutdown parked this live runtime for its successor.
   * A concurrent duplicate instance never sees it and keeps degrading safely. */
  handedOver?: boolean;
  /** The extension instance (factory closure) that currently hosts this runtime. A
   * predecessor's worker callbacks still reference its own closure; those forward
   * to `redirect` (the host's operations) instead of acting on a stale host. */
  hostToken: object;
  redirect?: HostRedirect;
  store?: CheckpointStore;
  checkpointError?: string;
  checkpointHealth: PersistenceHealth;
  checkpointPending: Map<string, RunRecord>;
  /** Native receipts observed but not yet committed to the durable snapshot. */
  checkpointReceipts: Set<string>;
  checkpointStopping: Set<string>;
  /** Set when a duplicate owner in this process holds the namespace. */
  checkpointCollision?: string;
  /** A durable namespace exists but this runtime cannot claim it: never launch
   * memory-only work from here, and never silently pretend it is durable. */
  checkpointDegraded: boolean;
  /** Read-only checkpoints from a lease this process retains until settlement. */
  readOnlyCheckpoints?: () => Checkpoint[] | undefined;
  /** Operator-visible teardown warning surfaced by status and diagnose. */
  shutdownWarning?: string;
  /** Adopt a store claimed after a previous in-process collision cleared. */
  attachStore?: (store: CheckpointStore, ctx?: ExtensionContext) => void;
  /** True until an agent run starts; cleared/refreshed by agent lifecycle events. */
  agentIdle: boolean;
  /** Dispatches holding for a worker's first model output; called on every coordinator change. */
  startupWatchers: Set<() => void>;
}

function sessionOwner(ctx?: ExtensionContext): string | undefined {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    const file = ctx?.sessionManager?.getSessionFile?.();
    let canonical: string | undefined;
    if (typeof file === "string" && file.trim()) {
      canonical = canonicalSessionFile(file);
    }
    const sessionId = typeof id === "string" && id.trim() ? id : undefined;
    return sessionId ? JSON.stringify([sessionId, canonical ?? null]) : undefined;
  } catch { return undefined; }
}
function ownsContext(current: SessionRuntime, ctx?: ExtensionContext): boolean {
  return current.owner === sessionOwner(ctx);
}

function assertOwner(current: SessionRuntime, ctx?: ExtensionContext): void {
  if (!ownsContext(current, ctx)) throw new Error("USAP session ownership mismatch; result access refused.");
}

function observedCompletionIds(ctx?: ExtensionContext): Set<string> | undefined {
  const entries = ctx?.sessionManager?.getEntries?.();
  if (!entries) return undefined;
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "custom_message" || entry.customType !== "ultraterm-subagents-complete") continue;
    const details = entry.details as { runIds?: unknown; ownerSessionId?: string; ownerSessionFile?: string } | undefined;
    if (!details?.ownerSessionId || details.ownerSessionId !== ctx?.sessionManager?.getSessionId?.()) continue;
    const currentFile = ctx?.sessionManager?.getSessionFile?.();
    if (details.ownerSessionFile && (!currentFile || canonicalSessionFile(details.ownerSessionFile) !== canonicalSessionFile(currentFile))) continue;
    if (Array.isArray(details.runIds)) for (const id of details.runIds) if (typeof id === "string") ids.add(id);
  }
  return ids;
}

/** The destination of the newest fallback hop, whole (capped to a route's length): the capped hop strings can cut it off. */
function actualRouteField(hops: readonly string[]): { actualRoute?: string } {
  const hop = hops.filter((candidate) => candidate.includes("->")).at(-1);
  const route = hop === undefined ? "" : hop.slice(hop.lastIndexOf("->") + 2).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s*\(.*\)\s*$/, "").trim().slice(0, 160);
  return route ? { actualRoute: route } : {};
}
function taskDetail(task: TaskRecord): string | undefined {
  if (/Host interrupted|Coordinator shut down/i.test(task.error ?? "")) return task.sessionFile ? "Interrupted — inspect the checkpoint" : "Interrupted — inspect diagnostics";
  if (TURN_BUDGET_ERROR.test(task.error ?? "")) return "Turn budget reached — partial work retained";
  if (task.state === "timed_out") return "Time budget reached — partial work retained";
  if (task.state === "aborted") return "Cancelled";
  if (task.state === "failed") return "Needs attention — inspect diagnostics";
  if (task.state === "done") return "Finished — ready for parent verification";
  const steps: Record<string, string> = { read: "Reading assigned files", grep: "Searching source", find: "Finding source files", ls: "Inspecting files", edit: "Editing assigned files", write: "Writing assigned files", bash: "Running a command", compaction: "Managing context", retry: "Retrying the connection" };
  return task.currentTool ? steps[task.currentTool] : undefined;
}

/** The stored cause of a failed leaf: one bounded line with URLs and credential-shaped strings removed. */
function telemetryCause(error: string): string {
  return error.slice(0, 4_000).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[url]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/\b(?:sk|rk|pk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9._-]{16,}|\bAIza[A-Za-z0-9_-]{16,}/g, "[redacted]")
    .replace(/\b((?:api[-_]?key|token|secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, "$1[redacted]")
    .trim().slice(0, 300);
}

/** Bounded UI labels/lifecycle only (plus a failed leaf's redacted cause): never goals, task prompts, output, or usage.
 * `role` and `label` name which leaf this is; `outcome: "partial"` marks a turn- or
 * time-budget stop, whose `state` stays failed/timed_out. A successful bounded resume
 * supersedes the partial attempt explicitly: the successor's done task carries
 * `supersedes` and the predecessor run carries `resumedAs` and, once every unfinished
 * task finished, `supersededBy`. Readers keep the latest record per runId. */
export function usapTelemetrySnapshot(run: RunRecord, links: RunLinks = {}) {
  return {
    version: USAP_TELEMETRY_VERSION,
    runId: run.id,
    ...(run.ownerSessionId ? { ownerSessionId: run.ownerSessionId } : {}),
    ...(run.ownerSessionFile ? { ownerSessionFile: run.ownerSessionFile } : {}),
    runState: run.state,
    ...(run.resumedFrom ? { resumedFrom: run.resumedFrom } : {}),
    ...(links.resumedAs ? { resumedAs: links.resumedAs } : {}),
    ...(links.supersededBy ? { supersededBy: links.supersededBy } : {}),
    ...(run.harness === undefined ? {} : { harness: run.harness }),
    ...(run.selection ? { selection: { ...run.selection }, model: run.model, thinkingLevel: run.thinkingLevel } : {}),
    tasks: run.tasks.map((task) => ({
      taskId: task.id,
      label: task.label.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80),
      role: task.role,
      state: task.state,
      ...(task.outcome ? {
        outcome: task.outcome,
        ...(task.partialReason ? { partialReason: task.partialReason } : {}),
        ...(task.partialSummary ? { partialSummary: task.partialSummary.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, PARTIAL_SUMMARY_LIMIT) } : {}),
      } : {}),
      ...(task.resumedFrom ? { resumedFrom: task.resumedFrom, ...(task.state === "done" ? { supersedes: task.resumedFrom } : {}) } : {}),
      ...(taskDetail(task) ? { detail: taskDetail(task) } : {}),
      ...((task.state === "failed" || task.state === "timed_out") && task.error ? { error: telemetryCause(task.error) } : {}),
      ...(Number.isFinite(task.startedAt) && task.startedAt! >= 0 ? { startedAt: task.startedAt } : {}),
      ...(Number.isFinite(task.endedAt) && task.endedAt! >= 0 ? { endedAt: task.endedAt } : {}),
      ...(task.currentTool ? { currentTool: task.currentTool.slice(0, 80) } : {}),
      ...(task.providerAccount ? { providerAccount: { ...task.providerAccount } } : {}),
      ...(task.reviewFallback ? { reviewFallback: { ...task.reviewFallback } } : {}),
      // Real per-request provenance: each pre-output hop names both routes.
      ...(task.routeFallbacks?.length
        ? { routeFallbacks: task.routeFallbacks.slice(-8).map((hop) => hop.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 96)), ...actualRouteField(task.routeFallbacks) }
        : {}),
      toolErrors: task.toolErrors ?? 0,
      toolSuccesses: task.toolSuccesses ?? 0,
    })),
  };
}

/** The snapshot without the fields that change on every tool call of a running task (current step and
 * tool counts). A change here (run or task state, label, outcome, links, membership) is written at once. */
export function usapTelemetryLifecycleKey(snapshot: ReturnType<typeof usapTelemetrySnapshot>): string {
  return JSON.stringify({ ...snapshot, tasks: snapshot.tasks.map(({ currentTool: _tool, toolErrors: _errors, toolSuccesses: _successes, detail, ...task }) =>
    ["queued", "starting", "running", "waiting"].includes(task.state) ? task : { ...task, detail }) });
}

function requireString(value: unknown, field: string, hint?: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(hint ? `${field} is required (${hint})` : `${field} is required`);
  }
  return value;
}

function requireRunId(params: UltratermHubParams): string {
  if (typeof params.runId !== "string" || params.runId.trim().length === 0) {
    throw new TypeError(`runId is required for ultraterm_hub action "${params.action}"; ultraterm_hub action "list" shows this session's run ids.`);
  }
  return params.runId.trim();
}

/** A named error for a malformed tool call: the message starts with its name, so the caller sees the cause first. */
export class ToolArgumentError extends TypeError {
  constructor(name: string, message: string) {
    super(`${name}: ${message}`);
    this.name = name;
  }
}

/** Wrong action names a caller is likely to try, and the hub action that does that job. */
const HUB_ACTION_ALIASES: Readonly<Record<string, (typeof HUB_ACTIONS)[number]>> = {
  abort: "cancel", stop: "cancel", kill: "cancel", terminate: "cancel",
  result: "status", results: "status", output: "status",
  poll: "wait", read: "inbox", messages: "inbox", steer: "redirect",
  continue: "resume", inspect: "diagnose",
};

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = current;
  }
  return previous[b.length];
}

/** The hub action a wrong name most likely meant: a known alias, else the closest spelling (at most 2 edits). */
export function nearestHubAction(action: string): (typeof HUB_ACTIONS)[number] | undefined {
  const wanted = action.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if ((HUB_ACTIONS as readonly string[]).includes(wanted)) return wanted as (typeof HUB_ACTIONS)[number];
  if (HUB_ACTION_ALIASES[wanted]) return HUB_ACTION_ALIASES[wanted];
  let best: { action: (typeof HUB_ACTIONS)[number]; distance: number } | undefined;
  for (const candidate of HUB_ACTIONS) {
    const distance = editDistance(wanted, candidate);
    if (distance <= 2 && (!best || distance < best.distance)) best = { action: candidate, distance };
  }
  return best?.action;
}

/** Checked before anything reads the call's fields: a missing or unknown action is a named error listing the valid ones. */
export function assertHubAction(raw: unknown): asserts raw is UltratermHubParams {
  const valid = `Valid actions: ${HUB_ACTIONS.join(", ")}.`;
  const action = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as { action?: unknown }).action : undefined;
  if (action === undefined || action === null || (typeof action === "string" && action.trim() === "")) {
    throw new ToolArgumentError("MissingAction", `ultraterm_hub needs \`action\`. ${valid}`);
  }
  if (typeof action === "string" && (HUB_ACTIONS as readonly string[]).includes(action)) return;
  const shown = typeof action === "string" ? JSON.stringify(action.slice(0, 40)) : `of type ${typeof action}`;
  const nearest = typeof action === "string" ? nearestHubAction(action) : undefined;
  throw new ToolArgumentError("UnknownAction", `Unknown ultraterm_hub action ${shown}${nearest ? `; did you mean "${nearest}"?` : "."} ${valid}`);
}

/** Every malformed-call refusal names the shape it wanted and says plainly that nothing was launched. */
const DISPATCH_SHAPE = `ultraterm_subagents needs { goal, tasks[1..${MAX_TASKS}] }, each task { label, task } (role, mayEdit, ownedPaths optional); nothing was launched`;

/** How a malformed value reads in a refusal: a type name, never its content (task text is untrusted). */
function argumentKind(value: unknown): string {
  if (value === undefined || value === null) return String(value);
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/** The fields one task must supply before any of its other fields are read. */
function taskArgumentProblem(task: unknown, index: number): string | undefined {
  if (task === null || typeof task !== "object" || Array.isArray(task)) return `tasks[${index}] is ${argumentKind(task)}, not a task object`;
  const entry = task as { label?: unknown; task?: unknown };
  const missing = [
    ...(typeof entry.label === "string" && entry.label.trim() !== "" ? [] : ["label"]),
    ...(typeof entry.task === "string" && entry.task.trim() !== "" ? [] : ["task"]),
  ];
  return missing.length > 0 ? `tasks[${index}] needs ${missing.join(" and ")}` : undefined;
}

/**
 * Checked before anything reads the call's fields, so a malformed ultraterm_subagents call gets a named error instead
 * of a crash such as "Cannot read properties of undefined (reading 'some')". Full validation follows in normalizeDispatch.
 * An empty call names both required fields, so a parent can never read the refusal as a dispatch.
 */
export function assertDispatchArguments(raw: unknown): asserts raw is UltratermSubagentsParams {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ToolArgumentError("InvalidArguments", `${DISPATCH_SHAPE}. Required fields: goal, tasks. The arguments were ${argumentKind(raw)}.`);
  }
  const params = raw as { goal?: unknown; tasks?: unknown };
  const goalMissing = params.goal === undefined || params.goal === null;
  const tasksMissing = params.tasks === undefined || params.tasks === null;
  const missing = [...(goalMissing ? ["goal"] : []), ...(tasksMissing ? ["tasks"] : [])];
  if (missing.length > 0) {
    throw new ToolArgumentError("MissingRequiredFields", `${DISPATCH_SHAPE}. Missing required field${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}.`);
  }
  if (typeof params.goal !== "string" || params.goal.trim() === "") {
    throw new ToolArgumentError("InvalidGoal", `${DISPATCH_SHAPE}. goal must be a nonempty string.`);
  }
  const tasks = params.tasks;
  if (!Array.isArray(tasks)) throw new ToolArgumentError("InvalidTasks", `${DISPATCH_SHAPE}. tasks was ${argumentKind(tasks)}, not an array.`);
  if (tasks.length < 1 || tasks.length > MAX_TASKS) throw new ToolArgumentError("InvalidTasks", `${DISPATCH_SHAPE}. tasks had ${tasks.length} entries.`);
  const problems = tasks.map((task, index) => taskArgumentProblem(task, index)).filter((problem): problem is string => problem !== undefined);
  if (problems.length > 0) throw new ToolArgumentError("InvalidTasks", `${DISPATCH_SHAPE}. ${problems.slice(0, 3).join("; ")}.`);
}

const DISPATCH_FIELDS = {
  run: Object.keys((ultratermSubagentsSchema as unknown as { properties: object }).properties),
  task: Object.keys((TaskSchema as unknown as { properties: object }).properties),
};
const dispatchKey = (args: unknown): string => {
  const { goal, tasks } = args as { goal?: unknown; tasks?: unknown };
  return JSON.stringify([goal, Array.isArray(tasks) ? tasks.map((task) => (task as { label?: unknown } | null)?.label) : null]);
};

/** A malformed call as a normal tool error result: the named cause in the text, and no run behind it. */
function argumentErrorResult(error: Error) {
  return { isError: true as const, content: [{ type: "text" as const, text: error.message }], details: undefined };
}

function boundedHubWait(value: number | undefined): number {
  const timeoutMs = value ?? DEFAULT_HUB_WAIT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_HUB_WAIT_MS) {
    throw new RangeError(`hub timeoutMs must be an integer from 0 to ${MAX_HUB_WAIT_MS} (received ${JSON.stringify(value)}); omit timeoutMs for the ${DEFAULT_HUB_WAIT_MS} ms default.`);
  }
  return timeoutMs;
}

function taskView(task: TaskRecord): SettledTaskView {
  return {
    taskId: task.id,
    label: task.label,
    role: task.role,
    state: task.state,
    ...(task.outcome ? {
      outcome: task.outcome,
      ...(task.partialReason ? { partialReason: task.partialReason } : {}),
      ...(task.partialSummary ? { partialSummary: task.partialSummary } : {}),
    } : {}),
    ...(task.resumedFrom ? { resumedFrom: task.resumedFrom } : {}),
    ...(task.dependsOn?.length ? { dependsOn: [...task.dependsOn] } : {}),
    ...(task.forkFrom ? { forkFrom: { ...task.forkFrom } } : {}),
    ...(task.worktree ? { worktree: { ...task.worktree } } : {}),
    output: task.output,
    ...(task.error === undefined ? {} : { error: task.error }),
    ...(task.currentTool ? { currentTool: task.currentTool.slice(0, 80) } : {}),
    // The route this leaf actually ran on after a fallback hop, so a mixed-route wave shows each row's own model.
    ...(task.routeFallbacks?.length ? { routeFallbacks: task.routeFallbacks.slice(-8).map((hop) => hop.slice(0, 160)), ...actualRouteField(task.routeFallbacks) } : {}),
    ...(task.reviewFallback ? { reviewFallback: { ...task.reviewFallback } } : {}),
    turns: task.turns,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
    lastProgressAt: task.lastProgressAt,
    ...(task.launchQueue ? { launchQueue: { ...structuredClone(task.launchQueue),
      elapsedMs: Math.max(0, (task.endedAt ?? Date.now()) - task.launchQueue.since),
      remainingMs: Math.max(0, task.launchQueue.deadlineAt - (task.endedAt ?? Date.now())) } } : {}),
    ...(task.lastLaunchQueue ? { lastLaunchQueue: { ...structuredClone(task.lastLaunchQueue),
      elapsedMs: Math.max(0, (task.endedAt ?? Date.now()) - task.lastLaunchQueue.since),
      remainingMs: Math.max(0, task.lastLaunchQueue.deadlineAt - (task.endedAt ?? Date.now())) } } : {}),
    ...(taskDetail(task) ? { detail: taskDetail(task) } : {}),
    toolErrors: task.toolErrors ?? 0,
    toolSuccesses: task.toolSuccesses ?? 0,
    truncated: task.truncated,
    ...(task.subscriptionReceipt ? { subscriptionReceipt: structuredClone(task.subscriptionReceipt) } : {}),
    ...(task.profileEnsure ? { profileEnsure: { ...task.profileEnsure } } : {}),
  };
}

/** Create a stable, JSON-safe view without duplicating nested model usage. */
export function toRunView(run: RunRecord, links: RunLinks = {}): RunView {
  return {
    observedAt: Date.now(),
    runId: run.id,
    ...(run.ownerSessionId ? { ownerSessionId: run.ownerSessionId } : {}),
    ...(run.ownerSessionFile ? { ownerSessionFile: run.ownerSessionFile } : {}),
    goal: run.goal,
    state: run.state,
    model: run.model,
    ...(run.claudeAccount === undefined ? {} : { claudeAccount: run.claudeAccount }),
    ...(run.harness === undefined ? {} : { harness: run.harness }),
    ...(run.selection ? { selection: { ...run.selection } } : {}),
    thinkingLevel: run.thinkingLevel,
    background: run.background,
    createdAt: run.createdAt,
    ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
    totalTokens: run.usage.totalTokens,
    totalCost: run.usage.cost.total,
    tasks: run.tasks.map(taskView),
    ...(run.resumedFrom ? { resumedFrom: run.resumedFrom } : {}),
    ...(links.resumedAs ? { resumedAs: links.resumedAs } : {}),
    ...(links.supersededBy ? { supersededBy: links.supersededBy } : {}),
  };
}

function terminalCount(run: RunRecord): number {
  return run.tasks.filter((task) =>
    task.state === "done"
    || task.state === "failed"
    || task.state === "aborted"
    || task.state === "timed_out"
  ).length;
}

/** Pure compact renderer used by progress updates and status tests. */
export function renderRunProgress(run: RunRecord): string {
  const done = terminalCount(run);
  const failed = run.tasks.filter((task) => task.state === "failed").length;
  const timedOut = run.tasks.filter((task) => task.state === "timed_out").length;
  const aborted = run.tasks.filter((task) => task.state === "aborted").length;
  const partial = run.tasks.filter((task) => task.outcome === "partial").length;
  const hops = run.tasks.reduce((sum, task) => sum + (task.routeFallbacks?.length ?? 0), 0);
  const worktrees = run.tasks.filter((task) => task.worktree !== undefined).length;
  const taskById = new Map(run.tasks.map((task) => [task.id, task]));
  const awaitingDeps = run.tasks.filter((task) => task.state === "queued" && (task.dependsOn?.some((depId) => taskById.get(depId)?.state !== "done") ?? false)).length;
  return `USAP ${run.id}: ${done}/${run.tasks.length} settled · ${run.state}`
    + `${failed ? ` · ${failed} failed` : ""}`
    + `${timedOut ? ` · ${timedOut} timed out` : ""}`
    + `${aborted ? ` · ${aborted} aborted` : ""}`
    + `${partial ? ` · ${partial} partial` : ""}`
    + `${hops ? ` · ${hops} route hop${hops === 1 ? "" : "s"}` : ""}`
    + `${worktrees ? ` · ${worktrees} worktree${worktrees === 1 ? "" : "s"}` : ""}`
    + `${awaitingDeps ? ` · ${awaitingDeps} awaiting deps` : ""}`;
}

function appendBounded(target: string, addition: string, limit: number): { text: string; truncated: boolean } {
  if (target.length + addition.length <= limit) return { text: target + addition, truncated: false };
  const remaining = Math.max(0, limit - target.length);
  return {
    text: target + addition.slice(0, remaining),
    truncated: true,
  };
}

/** Pure ordered all-settled renderer with a hard context bound. */
export function reviewFallbackReceipt(run: RunRecord, directory?: string): string {
  if (!directory) return "";
  return run.tasks.filter(task => task.state === "done" && task.role === "reviewer" && task.reviewFallback !== undefined && task.reviewFallback.to !== "none")
    .map(task => `${routeLabel(parseRoute(task.reviewFallback!.to))} fallback review: USAP ${run.id} receipt=${directory}/${run.id}.json report=${task.id}`).join("\n");
}

const tierNameOf = (route: string): string => {
  // A route the catalog or an operator profile serves carries a readable name too (no release-time table).
  const model = claudeCodeRouteModel(route);
  return model === undefined ? route : claudeCodeModelName(model);
};

export function renderRunResult(run: RunRecord, limit = MAX_TOOL_CONTENT): string {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("render limit must be a non-negative integer");
  const independence = run.selection?.independence === "requires-opus"
    ? ` · ${tierNameOf(run.model)} tier: requires expert verification${run.selection.fallbackReason ? ` · ${run.selection.fallbackReason}` : ""}` : "";
  const problems = run.tasks.filter((task) => task.state === "failed" || task.state === "aborted" || task.state === "timed_out");
  const failuresLine = problems.length > 0
    ? `\nFailures (${problems.length}): ${problems.map((task) => `[${taskLabel(task)}] ${task.state}${task.error ? ` (${boundedReason(task.error, 120)})` : ""}`).join("; ")}`
    : "";
  let text = `${renderRunProgress(run)}\nmodel ${run.model} · thinking ${run.thinkingLevel}${run.selection ? ` · ${run.selection.source}${run.selection.profile ? ` · ${run.selection.profile}` : ""}` : ""}${run.selection?.taskClass ? ` · class ${run.selection.taskClass.name} ${run.selection.taskClass.outcome}` : ""}${independence}${failuresLine}`.slice(0, limit);
  let wasTruncated = false;
  for (const task of run.tasks) {
    // A budget stop is named explicitly (with its role) so it cannot be mistaken for a finished leaf.
    const partial = task.outcome ? ` · PARTIAL ${task.partialReason ?? "budget"} (${task.role}; not complete)` : "";
    const suffix = `${partial}${task.toolErrors ? ` · ${task.toolErrors} tool error${task.toolErrors === 1 ? "" : "s"}` : ""}${task.truncated ? " · worker output truncated" : ""}`;
    const error = `${task.error ? `\nerror: ${task.error}` : ""}${task.note ? `\nnote: ${task.note}` : ""}`;
    const apiReceipt = task.apiReceipt ? `\n${formatClaudeApiReceipt(task.apiReceipt)}` : "";
    const routeReceipt = task.reviewFallback ? `\nactual review route: ${task.reviewFallback.to} (automatic fallback: ${task.reviewFallback.reason}; not Opus approval)` : "";
    const accountReceipt = task.providerAccount ? `\naccount: ${task.providerAccount.label} (${task.providerAccount.provider}/${task.providerAccount.id}); lease=${task.providerAccount.lease}` : "";
    const worktreeReceipt = task.worktree
      ? `\nworktree: ${task.worktree.branch} (${task.worktree.worktreePath}; ${task.worktree.cleaned ? "cleaned" : task.worktree.dirty ? "dirty" : task.worktree.committed ? "committed" : "clean"})`
        + (task.worktree.diffStat ? `\n${task.worktree.diffStat}` : "")
      : "";
    const hopReceipt = task.routeFallbacks?.length ? `\nroute hops: ${task.routeFallbacks.join(", ")}` : "";
    const retained = task.partialSummary ? `\nretained: ${task.partialSummary}` : "";
    const queue = task.launchQueue;
    const queued = queue ? `\nlaunch queue: ${queue.tier}/${queue.provider} · ${queue.reason} · ${Math.max(0, (task.endedAt ?? Date.now()) - queue.since)}ms elapsed` : "";
    const block = `\n\n[${task.label}] ${task.state}${suffix}${queued}${error}${retained}${hopReceipt}${routeReceipt}${worktreeReceipt}${apiReceipt}${accountReceipt}${task.subscriptionReceipt ? `\nClaude subscription: ${task.subscriptionReceipt.account ?? "inherited"}; namespace=${task.subscriptionReceipt.configMode}; identity=${task.subscriptionReceipt.identityHash}; preflight=verified; init=${task.subscriptionReceipt.attested.init ? "verified" : "unverified"}` : ""}\n${task.output || "(no output)"}`;
    const next = appendBounded(text, block, limit);
    text = next.text;
    if (next.truncated) {
      wasTruncated = true;
      break;
    }
  }
  if (wasTruncated) {
    const marker = "\n\n[Aggregate content truncated; complete bounded task outputs remain in details.]";
    text = (text.slice(0, Math.max(0, limit - marker.length)) + marker).slice(0, limit);
  }
  return text;
}

/** Pure bounded background completion renderer; it never includes child output. */
export function renderCompletionMessage(run: RunRecord, limit = MAX_COMPLETION_MESSAGE): string {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("render limit must be a non-negative integer");
  const tasks = run.tasks.map((task) => {
    const label = JSON.stringify(task.label.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 40));
    if (task.outcome) {
      return `${task.id}=${task.state}/PARTIAL(${task.partialReason ?? "budget"}, ${task.role} ${label})`;
    }
    if (task.state === "failed" || task.state === "aborted" || task.state === "timed_out") {
      const cause = task.error ? `: ${boundedReason(task.error, 120)}` : "";
      return `${task.id}=${task.state}(${label}${cause})`;
    }
    return `${task.id}=${task.state}`;
  }).join(", ");
  return `Background run ${run.id} finished: continue the parent task (integrate results, verify, release) before ending the turn.\n${renderRunProgress(run)}\n${tasks}`.slice(0, limit);
}

/** Pure status text for the extension-owned `usap` footer slot. */
export function renderSessionStatus(runs: readonly RunRecord[]): string | undefined {
  const live = runs.filter((run) => run.state === "running");
  if (live.length === 0) return undefined;
  const settled = live.reduce((count, run) => count + terminalCount(run), 0);
  const total = live.reduce((count, run) => count + run.tasks.length, 0);
  return `USAP ${live.length} run${live.length === 1 ? "" : "s"} · ${settled}/${total} settled`;
}

function dispatchDetails(run: RunRecord, persistence: Persistence): DispatchDetails {
  return {
    mode: run.background ? "background" : "foreground",
    run: toRunView(run),
    persistence,
    summary: {
      model: run.model,
      harness: harnessOf(run.harness),
      profile: run.selection?.profile ?? null,
      thinking: run.thinkingLevel,
      ...(run.harness === "claude-code" ? { effort: { level: run.thinkingLevel,
        source: effortSourceLabel(run.selection?.effortSource ?? "thinking") } } : {}),
      background: run.background,
      ...(run.selection?.taskClass ? { taskClass: { ...run.selection.taskClass } } : {}),
      ...(run.selection?.routeReason ? { routeReason: run.selection.routeReason } : {}),
      tasks: run.tasks.map((task) => ({
        label: task.label,
        ...(task.taskClass ? { taskClass: task.taskClass } : {}),
        role: task.role,
        mayEdit: task.mayEdit,
        allowBash: task.allowBash,
        ...(task.reviewRevision ? { reviewRevision: pinnedRange(task.reviewRevision) } : {}),
        ownedPaths: task.ownedPaths.length,
        readPaths: (task.readPaths ?? []).length,
        modelRoute: run.model,
        selectionSource: run.selection?.source ?? "unknown",
        ...(task.outcome ? { outcome: task.outcome } : {}),
        ...(task.resumedFrom ? { resumedFrom: task.resumedFrom } : {}),
      })),
    },
  };
}

function usageCopy(usage: UsageTotals): UsageTotals {
  return { ...usage, cost: { ...usage.cost } };
}

interface PiWorkerModule {
  createPiWorkerRunner: (options: PiWorkerRunnerOptions) => WorkerRunner;
}

interface ClaudeWorkerModule {
  createClaudeWorkerRunner: (options: ClaudeWorkerRunnerOptions) => WorkerRunner;
}

interface DshWorkerModule {
  createDshWorkerRunner: (options: DshWorkerRunnerOptions) => WorkerRunner;
}

/** Lazy so fake-runner registration and tests never initialize child resources.
 * One coordinator-facing runner; each run branches on its harness to the native
 * Pi lifecycle or the headless claude-code CLI lifecycle. Neither branch is an
 * alternate launcher: both settle through the same coordinator, checkpoint,
 * relay-namespace and telemetry boundaries. */
export function defaultWorkerRunner(
  relay: RelayBroker,
  workerRuntimes: Map<string, PiWorkerRuntime>,
  claudeSpawn?: ClaudeSpawn,
  accountCommand?: AccountCommand,
  sessionFactory?: PiWorkerSessionFactory,
  /** Durable admission for a `claude-code/<model>` run (pins, catalog and the operator's profiles). */
  claudeAdmit?: (route: string | undefined) => string | undefined,
  dshSpawn?: DshSpawn,
): WorkerRunner {
  let piRunner: Promise<WorkerRunner> | undefined;
  let claudeRunner: Promise<WorkerRunner> | undefined;
  let dshRunner: Promise<WorkerRunner> | undefined;
  return async (context) => {
    if (harnessOf(context.run.harness) === "steak-dsh") {
      dshRunner ??= importStagedModule<DshWorkerModule>("src/subagents/dsh-worker.ts")
        .then((module) => {
          const factory = (module as unknown as Partial<DshWorkerModule>).createDshWorkerRunner;
          if (typeof factory !== "function") {
            throw new Error("dsh-worker module does not export createDshWorkerRunner");
          }
          return factory({
            ...(dshSpawn ? { spawn: dshSpawn } : {}),
            resolveRuntime: (runId) => {
              const resolved = workerRuntimes.get(runId) as DshWorkerRuntime | undefined;
              if (!resolved?.dsh) throw new Error(`No frozen steak-dsh worker runtime for ${runId}`);
              return resolved;
            },
          });
        });
      const runner = await dshRunner.catch((error) => { dshRunner = undefined; throw error; });
      // Relay steering is unsupported on this harness: the hub refuses send/redirect for its runs,
      // and the runner never binds a relay peer. No review fallback applies either.
      return runner(context);
    }
    if (harnessOf(context.run.harness) === "claude-code") {
      claudeRunner ??= importStagedModule<ClaudeWorkerModule>("src/subagents/claude-worker.ts")
        .then((module) => {
          const factory = (module as unknown as Partial<ClaudeWorkerModule>).createClaudeWorkerRunner;
          if (typeof factory !== "function") {
            throw new Error("claude-worker module does not export createClaudeWorkerRunner");
          }
          return factory({ relay, ...(claudeSpawn ? { spawn: claudeSpawn } : {}), accountCommand, ...(claudeAdmit ? { admit: claudeAdmit } : {}) });
        });
      const runner = await claudeRunner.catch((error) => { claudeRunner = undefined; throw error; });
      const result = await runner(context);
      if (!canFallbackReview(context.run, result, context.signal)) return result;
      const fallback = workerRuntimes.get(`${context.run.id}:review-fallback`);
      if (!fallback) return result;
      recordReviewFallback(context.task, result.reviewFallbackReason!);
      // A per-task view keeps sibling Claude routes and parent environment exact.
      const target = `${fallback.model.provider}/${fallback.model.id}`;
      const fallbackRun = { ...context.run, harness: "pi" as const,
        model: target, thinkingLevel: String(fallback.thinkingLevel),
        selection: { provider: fallback.model.provider, modelId: fallback.model.id, source: "override" as const, harness: "pi" as const, images: false, tools: true } };
      context.task.claudeSessionId = undefined;
      if (!context.task.mayEdit) context.task.allowBash = false;
      context.onProgress({ currentTool: `model-fallback:${target}` });
      const solResult = await runPi({ ...context, run: fallbackRun }, fallback);
      return { ...solResult, usage: addUsage(result.usage, solResult.usage), turns: result.turns + solResult.turns };
    }
    return runPi(context);
  };
  async function runPi(context: Parameters<WorkerRunner>[0], fallback?: PiWorkerRuntime) {
    if (fallback) {
      const module = await importStagedModule<PiWorkerModule>("src/subagents/pi-worker.ts");
      return module.createPiWorkerRunner({ relay, accountCommand, sessionFactory, resolveRuntime: () => fallback })(context);
    }
    piRunner ??= importStagedModule<PiWorkerModule>("src/subagents/pi-worker.ts")
      .then((module) => {
        const factory = (module as unknown as Partial<PiWorkerModule>).createPiWorkerRunner;
        if (typeof factory !== "function") {
          throw new Error("pi-worker module does not export createPiWorkerRunner");
        }
        return factory({
          relay,
          accountCommand,
          sessionFactory,
          resolveRuntime: (runId) => {
            const resolved = workerRuntimes.get(runId);
            if (!resolved) throw new Error(`No frozen Pi worker runtime for ${runId}`);
            return resolved;
          },
        });
      });
    const runner = await piRunner.catch((error) => { piRunner = undefined; throw error; });
    return runner(context);
  }
}

export function createUltratermSubagentsExtension(
  dependencies: UltratermSubagentsDependencies = {},
): (pi: ExtensionAPI) => void {
  // Validated once at construction: a bad value must never reach a live teardown.
  const shutdownGraceMs = shutdownGraceMsOrThrow(dependencies.shutdownGraceMs);
  const startupWindow = dependencies.startupWindowMs;
  if (startupWindow !== undefined && (!Number.isSafeInteger(startupWindow) || startupWindow < 0 || startupWindow > MAX_STARTUP_WINDOW_MS)) {
    throw new RangeError(`startupWindowMs must be a safe integer from 0 to ${MAX_STARTUP_WINDOW_MS}`);
  }
  return function ultratermSubagentsExtension(pi: ExtensionAPI): void {
    // Workers of a host that was killed outright are still running and editing: stop them before doing anything else.
    const orphans = sweepOrphanWorkers();
    if (orphans.length > 0) process.stderr.write(`USAP: stopping ${orphans.length} worker process${orphans.length === 1 ? "" : "es"} left by a host that is gone (pid ${orphans.join(", ")})\n`);
    let runtime: SessionRuntime | undefined;
    setSubagentCountReader(() => runtime && !runtime.closed ? runtime.coordinator.activeRuns().length : 0);
    // A claude-code/<model> route is admitted from three sources, never a hard-coded model list: the
    // adapter's pinned routes, the Claude Code model catalog (shipped plus the ids the CLI reports from its built-in catalog) and
    // an operator-registered worker/launch profile that names it. Loaded lazily so a bad manifest fails
    // only where a route is decided.
    const claudeProfiles = () => dependencies.profiles ?? loadWorkerProfiles();
    const claudeAdmission = (model: string | undefined) => admitClaudeCodeRoute(model, claudeProfiles());
    /** The model id behind a route the durable admission serves, or undefined for a route it refuses. */
    const claudeAdmittedModel = (route: string | undefined): string | undefined => {
      const admission = claudeAdmission(route);
      return admission !== undefined && "model" in admission ? admission.model : undefined;
    };
    let clearedStatusUi: ExtensionContext["ui"] | undefined;
    // Replacements share leases with any late-disposing prior initialization.
    // Session-wide ceiling comes from the machine's capacity or usap-caps.json.
    const scheduler = dependencies.createScheduler?.() ?? new SessionScheduler();
    /** Teardowns whose workers had not settled at the bounded deadline. Their
     * checkpoint lease and live state stay retained (never force-released, never
     * stolen) until the real `coordinator.shutdown()` promise settles. */
    /** Identifies this factory instance as a runtime's host; a reload successor gets its own. */
    const instanceToken = {};
    /** A predecessor instance forwards to the current host when it no longer hosts a runtime. */
    const hostRedirectOf = (current: SessionRuntime): HostRedirect | undefined =>
      current.hostToken === instanceToken ? undefined : current.redirect;
    const retainedTeardowns = retainedTeardownRegistry();
    /** Survives the runtime it described so a successor session can report it. */
    const warningBox = shutdownWarningBox();

    const persistenceOf = (current: SessionRuntime): Persistence => current.store ? "checkpointed" : "memory-only";
    const sessionWarning = (current: SessionRuntime): string | undefined =>
      current.shutdownWarning ?? (warningBox.current?.owner === current.owner ? warningBox.current.message : undefined);

    const setStatus = (current: SessionRuntime, ctx?: ExtensionContext): void => {
      const host = hostRedirectOf(current);
      if (host) return host.setStatus(current, ctx);
      const target = ctx ?? current.statusContext;
      if (!target || current.closed || !ownsContext(current, target)) return;
      current.statusContext = target;
      try {
        const active = current.coordinator.activeRuns().filter(run => run.tasks.some(task => task.state === "running" || task.state === "queued"));
        // The live Subagents panel owns progress; do not duplicate it below the composer.
        if (clearedStatusUi !== target.ui) {
          target.ui.setStatus("usap", undefined);
          clearedStatusUi = target.ui;
        }
        const visibleSignature = JSON.stringify(active.map(run => run.tasks.map(task => [task.id, task.label, task.state, task.currentTool, task.startedAt])));
        setPinnedPanel(target, "subagents", active.length ? (tui, theme) => renderSubagentLive(active, theme, () => tui.requestRender()) : undefined, visibleSignature);
      } catch {
        // UI observation must not affect child execution.
      }
    };

    /** A run as this session can read it: live first, else recovered from its checkpoint. */
    const readRun = (current: SessionRuntime, runId: string): RunRecord | undefined => {
      const live = current.coordinator.snapshot(runId);
      if (live) return live;
      const saved = current.store?.get(runId);
      return saved ? recoveredRun(saved) : undefined;
    };

    /** Resume lineage lives in the checkpoint store. Only a settled run can have
     * been resumed, so live progress events never pay for the lookup. */
    const linksFor = (current: SessionRuntime, run: RunRecord): RunLinks => {
      if (run.state === "running") return {};
      const resumedAs = current.store?.get(run.id)?.resumedAs;
      if (!resumedAs) return {};
      const successor = readRun(current, resumedAs);
      const replaced = successor?.state === "done" && successor.tasks.every((task) => task.state === "done");
      return { resumedAs, ...(replaced ? { supersededBy: resumedAs } : {}) };
    };

    const telemetryCoalesceMs = dependencies.telemetryCoalesceMs ?? DEFAULT_TELEMETRY_COALESCE_MS;
    const cancelPendingTelemetry = (current: SessionRuntime, runId?: string): void => {
      for (const [id, pending] of current.telemetryPending) {
        if (runId !== undefined && id !== runId) continue;
        clearTimeout(pending.timer);
        current.telemetryPending.delete(id);
      }
    };
    /** Session-file telemetry is UI state, not model context. A record is written when the run or a task
     * changes lifecycle (state, label, outcome, links, membership) and on every settle; a running task's
     * step and tool counts alone are coalesced into one trailing record per window, so the latest record
     * per runId is always current within the window and exact once the run settles. */
    const persistTelemetry = (current: SessionRuntime, run: RunRecord, coalesced = false): void => {
      const host = hostRedirectOf(current);
      if (host) return host.persistTelemetry(current, run, coalesced);
      if (runtime !== current || !current.telemetryWritable || !ownsContext(current, current.statusContext)) return;
      const snapshot = usapTelemetrySnapshot(run, linksFor(current, run));
      const signature = JSON.stringify(snapshot);
      if (current.telemetrySignatures.get(run.id) === signature) { cancelPendingTelemetry(current, run.id); return; }
      const lifecycle = usapTelemetryLifecycleKey(snapshot);
      if (!coalesced && telemetryCoalesceMs > 0 && run.state === "running" && current.telemetryLifecycle.get(run.id) === lifecycle) {
        const pending = current.telemetryPending.get(run.id);
        if (pending) { pending.run = run; return; }
        const timer = setTimeout(() => {
          const latest = current.telemetryPending.get(run.id);
          current.telemetryPending.delete(run.id);
          if (latest && !current.closed) persistTelemetry(current, latest.run, true);
        }, telemetryCoalesceMs);
        timer.unref?.();
        current.telemetryPending.set(run.id, { timer, run });
        return;
      }
      cancelPendingTelemetry(current, run.id);
      try {
        // Pi's public action delegates to SessionManager.appendCustomEntry.
        // The bound host is the instance that owns the runtime now, so a reload
        // handover keeps telemetry on the live host instead of a stale one.
        current.hostPi.appendEntry(USAP_TELEMETRY_CUSTOM_TYPE, snapshot);
        current.telemetrySignatures.set(run.id, signature);
        current.telemetryLifecycle.set(run.id, lifecycle);
      } catch {
        // Telemetry observation must never affect child execution.
      }
    };

    const reconcileRetainedBindings = (current: SessionRuntime): void => {
      for (const [runId, binding] of current.bindings) {
        if (current.coordinator.has(runId)) continue;
        binding.parent.close();
        current.relay.cleanupRun(runId);
        current.bindings.delete(runId);
        current.workerRuntimes.delete(runId);
        current.workerRuntimes.delete(`${runId}:review-fallback`);
        current.telemetrySignatures.delete(runId);
        current.telemetryLifecycle.delete(runId);
        cancelPendingTelemetry(current, runId);
      }
    };

    /** Bounded so the host UI is never blocked by a worker that cannot settle.
     * Settlement is a real proof: the coordinator only completes a dispatched
     * task after its worker returned, so a settled shutdown means no worker can
     * write again. The checkpoint lease is therefore a separate decision. */
    const boundedShutdown = async (shutdown: Promise<void>): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<"grace">((resolve) => {
        timer = setTimeout(() => resolve("grace"), shutdownGraceMs);
        timer.unref?.();
      });
      try {
        const settled = await Promise.race([
          shutdown.then(() => "settled" as const),
          grace,
        ]);
        return settled === "settled";
      } finally {
        clearTimeout(timer);
      }
    };

    /** Keep disposal-time final reports and changed paths. Shutdown interruption
     * is distinct from an explicit operator cancellation and stays resumable. */
    const finalShutdownSave = (current: SessionRuntime): void => {
      for (const run of current.coordinator.list()) {
        for (const task of run.tasks) {
          if (task.state === "aborted" && /Coordinator shut down/.test(task.error ?? "")) task.error = "Host interrupted; inspect checkpoint and explicitly resume unfinished work";
        }
        saveCheckpoint(current, run, true, "final-shutdown");
      }
    };

    /** Release a retained lease only after the real shutdown settles. The captured
     * store is closed against the captured runtime: no successor runtime, status
     * or telemetry callback is ever touched from here. */
    const settleRetainedTeardown = (entry: RetainedTeardown): void => {
      try { finalShutdownSave(entry.runtime); } catch { /* A failed final save never blocks the release decision. */ }
      try { entry.runtime.store?.close(); } catch { /* Never remove another host's lock. */ }
      entry.runtime.workerRuntimes.clear();
      const index = retainedTeardowns.indexOf(entry);
      if (index >= 0) retainedTeardowns.splice(index, 1);
      // The warning only described the retained lease; drop it once every lease
      // for that session has actually settled.
      if (warningBox.current?.owner === entry.owner && !retainedTeardowns.some((other) => other.owner === entry.owner)) {
        warningBox.current = undefined;
      }
    };

    const releaseRuntimeUi = (current: SessionRuntime, ctx: ExtensionContext | undefined, warning?: string): void => {
      if (runtime !== current) return;
      runtime = undefined;
      subagentActivityChanged();
      const target = ctx ?? current.statusContext;
      if (!ownsContext(current, target)) return;
      try {
        target?.ui.setStatus("usap", undefined);
        target?.ui.setStatus("usap-delivery", undefined);
        target?.ui.setStatus("usap-checkpoint", warning);
        if (target) setPinnedPanel(target, "subagents", undefined);
      } catch {
        // The session UI may already be tearing down.
      }
    };

    const closeBindings = (current: SessionRuntime): void => {
      for (const [runId, binding] of current.bindings) {
        binding.parent.close();
        current.relay.cleanupRun(runId);
      }
      current.bindings.clear();
      current.telemetrySignatures.clear();
      current.telemetryLifecycle.clear();
      cancelPendingTelemetry(current);
    };

    const destroyRuntime = async (ctx?: ExtensionContext, persist = true): Promise<void> => {
      const current = runtime;
      if (!current || current.closed) {
        ctx?.ui.setStatus("usap", undefined);
        return;
      }
      current.closed = true;
      const live = liveRuntimes();
      if (live.get(current.owner) === current) live.delete(current.owner);
      clearTimeout(current.deliveryRetry);
      // Snapshot before shutdown changes active tasks into ordinary cancellations.
      for (const run of current.coordinator.list()) {
        saveCheckpoint(current, run, true, "host-shutdown");
      }
      // Keep one authoritative shutdown promise. Calling shutdown again could
      // observe a different task set and is not evidence that the first settled.
      const shutdown = Promise.resolve().then(() => current.coordinator.shutdown());
      let disposed = true;
      try { disposed = await boundedShutdown(shutdown); } catch { disposed = false; }
      if (disposed) {
        try { finalShutdownSave(current); } finally {
          // Settled: every dispatched worker returned, so nothing can write after
          // this release and no successor may collide with a dead lease.
          try { current.store?.close(); } catch { /* Never remove another host's lock. */ }
        }
        // appendEntry targets the current host session, never a stale replacement.
        if (persist && runtime === current) {
          for (const run of current.coordinator.list()) persistTelemetry(current, run);
        }
        current.telemetryWritable = false;
        closeBindings(current);
        current.workerRuntimes.clear();
        releaseRuntimeUi(current, ctx);
        return;
      }
      // The bounded deadline may return the UI to the host, but the checkpoint
      // lease and live state are RETAINED: an unsettled worker can still run tool
      // calls and append to its native session file, so its lease is never
      // released and never stolen. The lease closes on real settlement only.
      const entry: RetainedTeardown = { owner: current.owner, runtime: current, warning: RETAINED_LEASE_WARNING };
      retainedTeardowns.push(entry);
      current.telemetryWritable = false;
      warningBox.current = { at: Date.now(), owner: current.owner, message: RETAINED_LEASE_WARNING };
      current.shutdownWarning = RETAINED_LEASE_WARNING;
      current.checkpointError = RETAINED_LEASE_WARNING;
      // Frozen worker runtimes stay resolvable: a live worker still needs its route.
      closeBindings(current);
      void shutdown.then(
        () => settleRetainedTeardown(entry),
        () => {
          // Rejection is not proof that every worker stopped. Keep the lease;
          // recovery must fail closed rather than race an unknown live writer.
          const message = "Worker shutdown failed; checkpoint lease retained because worker termination is unconfirmed";
          current.checkpointError = message;
          current.shutdownWarning = message;
          warningBox.current = { at: Date.now(), owner: current.owner, message };
        },
      );
      releaseRuntimeUi(current, ctx, RETAINED_LEASE_WARNING);
    };

    /** Durable checkpoints need the lock; a duplicate in-process owner must not
     * brick the session. Cross-host live owners still fail closed. */
    const claimStore = (ctx: ExtensionContext, sessionFile: string | undefined, ownerSessionId: string): { store?: CheckpointStore; degraded: boolean; collision?: string; error?: string } => {
      if (!sessionFile) return { degraded: false };
      try {
        return { store: new CheckpointStore(sessionFile, dependencies.checkpointRoot, ownerSessionId), degraded: false };
      } catch (error) {
        if (!isInProcessCheckpointCollision(error)) throw error;
        const cause = error instanceof Error ? error.message : String(error);
        // Our own unsettled worker still holds the lease: the collision is real but
        // it is this session's retained lease, not a foreign duplicate instance.
        const retained = retainedTeardowns.some((entry) => entry.owner === sessionOwner(ctx));
        if (retained) {
          try { ctx.ui.setStatus("usap-checkpoint", `USAP checkpoints unavailable: ${RETAINED_LEASE_WARNING}`); } catch { /* UI may not be attached yet. */ }
          return { degraded: true, collision: RETAINED_LEASE_WARNING, error: `Checkpoint store unavailable: ${RETAINED_LEASE_WARNING}` };
        }
        try { ctx.ui.setStatus("usap-checkpoint", `USAP checkpoints memory-only: ${cause}`); } catch { /* UI may not be attached yet. */ }
        return {
          degraded: true,
          collision: "Another live store in this process owns this session's checkpoints; this session stays read-only until that owner releases them",
          error: `Checkpoint store unavailable: duplicate extension resources own this session's checkpoints (${cause})`,
        };
      }
    };

    /** Read-only evidence for a namespace this runtime may not write. */
    const readOnlyCheckpointsFor = (owner: string): Checkpoint[] | undefined =>
      retainedTeardowns.find((entry) => entry.owner === owner)?.runtime.store?.list();

    const checkpointFailed = (current: SessionRuntime, run: RunRecord, error: unknown, stage: string): void => {
      const cause = current.checkpointHealth.failed(run.id, error, stage);
      if (stage === "initial") {
        // No producer was admitted: a later snapshot-only retry must not invent live work.
        run.state = "aborted";
        run.endedAt = Date.now();
        for (const task of run.tasks) {
          task.state = "aborted";
          task.endedAt = run.endedAt;
          task.error = "Initial checkpoint failed; worker was never launched";
        }
      }
      current.checkpointPending.set(run.id, run);
      current.checkpointError = `Checkpoint ${stage} failed (${cause.code}${cause.syscall ? `/${cause.syscall}` : ""}); recovery is not guaranteed — hub diagnose`;
      try { if (ownsContext(current, current.statusContext)) current.statusContext?.ui.setStatus("usap-checkpoint", current.checkpointError); } catch { /* Observation only. */ }
      // Reuse per-run cancellation: retain done siblings and wait for native disposal.
      // Recursive lifecycle observations must not repeatedly cancel the same run.
      if (current.coordinator.has(run.id) && run.state === "running" && !current.checkpointStopping.has(run.id)) {
        current.checkpointStopping.add(run.id);
        current.coordinator.cancel(run.id, undefined, current.checkpointError);
      }
    };
    const saveCheckpoint = (current: SessionRuntime, run: RunRecord, force: boolean, stage: string, propagate = false): void => {
      if (!current.store) return;
      let failureStage = stage;
      try {
        const written = current.store.save(run, force || current.checkpointHealth.needsSave(run.id));
        if (written) {
          if (current.checkpointReceipts.has(run.id)) {
            failureStage = "receipt";
            current.store.markDelivered(run.id);
            current.checkpointReceipts.delete(run.id);
          }
          // A saved snapshot alone cannot validate a failed receipt commit.
          current.checkpointHealth.saved(run.id);
          current.checkpointPending.delete(run.id);
          if (!current.checkpointHealth.blocked) {
            current.checkpointError = undefined;
            try { current.statusContext?.ui.setStatus("usap-checkpoint", undefined); } catch { /* Observation only. */ }
          }
        }
      } catch (error) {
        checkpointFailed(current, run, error, failureStage);
        if (propagate) throw new Error(current.checkpointError);
      }
    };

    /** Record durably that a run's completion has been delivered some other way (a dispatch that threw its
     * cause): without it a reload would queue that run's completion again. A failed write is retried with
     * the next successful save, like every other receipt. */
    const markDeliveredDurably = (current: SessionRuntime, runId: string): void => {
      current.acknowledgedCompletions.add(runId);
      current.completionBuffer = current.completionBuffer.filter((item) => item.runId !== runId);
      current.awaitingReceipt.delete(runId);
      if (!current.store) return;
      current.checkpointReceipts.add(runId);
      try {
        current.store.markDelivered(runId);
        current.checkpointReceipts.delete(runId);
      } catch (error) {
        const run = readRun(current, runId);
        if (run) checkpointFailed(current, run, error, "receipt");
      }
    };

    /** A degraded runtime must never launch work that only exists in memory: the
     * operator would have no durable recovery path. Chat, list and diagnose stay
     * available read-only until the live owner releases the lease. */
    const assertDurableForNewWork = (current: SessionRuntime, action = "New dispatch"): void => {
      if (current.store && current.checkpointHealth.blocked) {
        // Retry pending snapshots and receipts only, never worker execution.
        for (const [id, pending] of current.checkpointPending) {
          saveCheckpoint(current, current.coordinator.snapshot(id) ?? pending, true, "retry", true);
        }
      }
      if (!current.checkpointHealth.blocked && (current.store || !current.checkpointDegraded)) return;
      throw new Error(`${action} is refused: ${current.checkpointError ?? "this session cannot own its durable checkpoint store"}. A run started now could not be resumed; hub list and hub diagnose stay read-only.`);
    };

    /** A reload handover: the reloaded instance takes over the predecessor's
     * live runtime (store, coordinator, relay, workers) for the SAME session.
     * Nothing is claimed twice and no running worker is cancelled. */
    const adoptRuntime = (parked: SessionRuntime, ctx: ExtensionContext): SessionRuntime => {
      runtime = parked;
      parked.hostPi = pi;
      parked.handedOver = false;
      // This instance now hosts the runtime; the predecessor's callbacks forward here.
      parked.hostToken = instanceToken;
      parked.redirect = {
        flushCompletions: (c) => flushCompletions(c),
        retryDelivery: (c) => retryDelivery(c),
        persistTelemetry: (c, run, coalesced) => persistTelemetry(c, run, coalesced),
        setStatus: (c, ctx) => setStatus(c, ctx),
      };
      parked.statusContext = ctx;
      parked.agentIdle = ctx.isIdle?.() ?? true;
      parked.telemetryWritable = true;
      liveRuntimes().set(parked.owner, parked);
      if (parked.store && !parked.checkpointHealth.blocked) {
        try { ctx.ui.setStatus("usap-checkpoint", undefined); } catch { /* UI may not be attached yet. */ }
      }
      setStatus(parked, ctx);
      reclaimLostSteers(parked);
      flushCompletions(parked);
      return parked;
    };

    const ensureRuntime = (ctx: ExtensionContext): SessionRuntime => {
      const owner = sessionOwner(ctx);
      if (!owner) throw new Error("USAP requires a native session identity; access refused.");
      const [ownerSessionId, ownerSessionFile] = JSON.parse(owner) as [string, string | null];
      // A predecessor instance of this same session (a /reload in this process,
      // or a cross-version /reload where an older CLI --extension package and a
      // newer settings.json package both load into the same AgentSession sharing
      // ctx.sessionManager) may already own the live runtime and its checkpoint
      // lock. Adopt it instead of colliding and degrading to memory-only.
      // Distinct hosts with separate sessionManager instances still collide and
      // degrade read-only as required.
      if (!runtime || runtime.closed) {
        const parked = liveRuntimes().get(owner);
        const sameSessionHost = Boolean(
          ctx.sessionManager && parked?.statusContext?.sessionManager === ctx.sessionManager,
        );
        if (parked && !parked.closed && (parked.handedOver || sameSessionHost)) {
          return adoptRuntime(parked, ctx);
        }
      }
      if (runtime && !runtime.closed) {
        if (runtime.owner !== owner) throw new Error("USAP session ownership mismatch; access refused until the session lifecycle is initialized.");
        runtime.statusContext = ctx;
        // A duplicate in-process owner, or a retained teardown whose workers have
        // now settled, may have released this session's lock since startup.
        if (!runtime.store && runtime.checkpointDegraded) {
          try {
            const reclaimed = claimStore(ctx, ctx.sessionManager?.getSessionFile?.(), ownerSessionId);
            if (reclaimed.store) {
              // Same adoption path as initial creation: reconcile recovery and
              // never emit a second completion for already-observed runs.
              runtime.attachStore?.(reclaimed.store, ctx);
              // Durability is restored, so the retained-lease warning is stale.
              runtime.shutdownWarning = undefined;
              ctx.ui.setStatus("usap-checkpoint", undefined);
            }
          } catch { /* Stay read-only; never remove another owner's lock. */ }
        }
        return runtime;
      }

      const sessionFile = ctx.sessionManager?.getSessionFile?.();
      const claim = claimStore(ctx, sessionFile, ownerSessionId);
      let store = claim.store;
      const relay = dependencies.createRelay?.() ?? new RelayBroker();
      const workerRuntimes = new Map<string, PiWorkerRuntime>();
      let created!: SessionRuntime;
      // The profile `ensure` hook wraps whichever runner serves the run, so Pi and claude-code workers get it alike.
      const runner = withProfileEnsure(dependencies.createRunner?.(pi, relay)
        ?? defaultWorkerRunner(relay, workerRuntimes, dependencies.claudeSpawn, dependencies.accountCommand, undefined, claudeAdmittedModel, dependencies.dshSpawn),
      dependencies.ensureExec ? { exec: dependencies.ensureExec } : {});
      const worktreeRoot = dependencies.worktreeRoot ?? (store ? join(store.directory, "worktrees") : defaultWorktreeRoot());
      const coordinator = new SubagentCoordinator(runner, {
        scheduler,
        now: dependencies.now,
        sessionDir: () => store?.sessionsDirectory,
        predecessorRelaySeqs: (runId, senderId, viewerId) => relay.seqsBySender(runId, senderId, viewerId),
        worktreeRoot,
        // Each settled task of a classed wave leaves its evidence; a reply that comes back empty is retried once with
        // a higher output budget, then moves to the next ranked route the dispatch froze for this run.
        onTaskSettled: (run, task) => { recordSettledTask(evidenceStoreOf(dependencies), run, task, (dependencies.now ?? Date.now)()); },
        replyPolicy: (run, task) => {
          const receipt = run.selection?.taskClass;
          const classed = receipt !== undefined && receipt.outcome === "served" && task.taskClass === receipt.name;
          // An implicit (non-explicit-route) wave continues mid-run quota, 5xx, and
          // content-filter refusals on its next configured chain route in place,
          // preserving the worker session. Pre-output refusals on non-classed implicit
          // waves remain owned by the wave-level tier fall-through in dispatch.
          // Explicit routes (`override`) never reroute.
          const implicit = run.selection?.source !== undefined && run.selection.source !== "override";
          if (!classed && !implicit) return undefined;
          if (!classed && task.outputStarted !== true) return undefined;
          const alternates = (workerRuntimes.get(run.id)?.alternates ?? []).map((item) => `${item.model.provider}/${item.model.id}`);
          if (!classed && alternates.length === 0) return undefined;
          const retryMaxTokens = classed ? configuredTaskClass(receipt!.name)?.retryMaxTokens : undefined;
          // The empty-reply boost retry stays a classed-run contract; an implicit
          // wave without a class hops on mid-run quota/5xx/content-filter refusals
          // only when a persisted worker sessionFile exists to continue in place.
          return { ...(retryMaxTokens !== undefined ? { maxTokens: retryMaxTokens } : {}), alternates, ...(classed ? {} : { emptyReplyRetry: false, requireSession: true }) };
        },
        onChange: (run) => {
          if (!created || created.closed) return;
          subagentActivityChanged();
          saveCheckpoint(created, run, run.state !== "running", "lifecycle");
          if (run.state !== "running") created.checkpointStopping.delete(run.id);
          persistTelemetry(created, run);
          setStatus(created);
          for (const watcher of [...created.startupWatchers]) {
            try { watcher(); } catch { /* a startup observer never owns execution */ }
          }
        },
        onProgress: (event) => {
          if (created.closed || !ownsContext(created, created.statusContext)) return;
          const binding = created.bindings.get(event.runId);
          if (!binding?.onUpdate) return;
          try {
            binding.onUpdate({
              content: [{ type: "text", text: renderRunProgress(event.run) }],
              details: dispatchDetails(event.run, persistenceOf(created)),
            });
          } catch {
            // Pi scopes onUpdate to a live tool call; observers never own execution.
          }
        },
      });
      /** Adopt a newly claimed store exactly like initial creation: reconcile
       * recovery, mark observed deliveries, and buffer unfinished background runs
       * without ever replaying a completion the session already observed. */
      const adoptStore = (candidate: CheckpointStore, adoptCtx?: ExtensionContext): void => {
        store = candidate;
        created.store = candidate;
        created.checkpointError = undefined;
        created.checkpointCollision = undefined;
        created.checkpointDegraded = false;
        const observed = observedCompletionIds(adoptCtx ?? ctx);
        for (const checkpoint of candidate.list()) {
          if (observed?.has(checkpoint.run.id)) candidate.markDelivered(checkpoint.run.id);
          const recovered = recoveredRun(checkpoint);
          if (checkpoint.run.state === "running") candidate.save(recovered, true);
          if (!checkpoint.delivered && !observed?.has(checkpoint.run.id) && recovered.background) {
            created.completionBuffer.push({ runId: recovered.id, text: renderCompletionMessage(recovered) });
          }
        }
        const sweepRoot = dependencies.worktreeRoot ?? join(candidate.directory, "worktrees");
        const retainedPaths = new Set<string>();
        for (const checkpoint of candidate.list()) {
          for (const task of checkpoint.run.tasks) {
            if (task.worktree && !task.worktree.cleaned) retainedPaths.add(task.worktree.worktreePath);
          }
        }
        const activeRunIds = new Set(coordinator.activeRuns().map((item) => item.id));
        const sweepOwner = created.ownerSessionId;
        setImmediate(() => {
          try {
            sweepOrphanWorktrees(sweepRoot, { ownerSessionId: sweepOwner, activeRunIds, retainedWorktreePaths: retainedPaths, maxRemovals: 8 });
          } catch { /* Best-effort startup worktree hygiene. */ }
        }).unref?.();
      };
      created = {
        owner,
        ownerSessionId,
        ownerSessionFile: ownerSessionFile ?? undefined,
        relay,
        coordinator,
        bindings: new Map(),
        workerRuntimes,
        telemetrySignatures: new Map(),
        telemetryLifecycle: new Map(),
        telemetryPending: new Map(),
        telemetryWritable: true,
        hostPi: pi,
        hostToken: instanceToken,
        statusContext: ctx,
        closed: false,
        completionBuffer: [],
        awaitingReceipt: new Set(),
        runEnded: false,
        lateSteers: new Set(),
        acknowledgedCompletions: new Set(),
        wakeAttempted: new Set(),
        // Captured per native session; batch hosts can opt out before startup.
        wakeParent: !/^(0|false|off)$/i.test((process.env.STEAK_USAP_WAKE_PARENT ?? "").trim()),
        wakePending: false,
        flushingCompletions: false,
        deliveryRetries: 0,
        store,
        checkpointHealth: new PersistenceHealth(),
        checkpointPending: new Map(),
        checkpointReceipts: new Set(),
        checkpointStopping: new Set(),
        checkpointDegraded: claim.degraded,
        checkpointCollision: claim.collision,
        checkpointError: claim.error,
        readOnlyCheckpoints: () => readOnlyCheckpointsFor(owner),
        shutdownWarning: warningBox.current?.owner === owner ? warningBox.current.message : undefined,
        attachStore: (candidate: CheckpointStore, adoptCtx?: ExtensionContext) => adoptStore(candidate, adoptCtx),
        // Tools can initialize the runtime after agent_start already fired.
        agentIdle: ctx.isIdle?.() ?? true,
        startupWatchers: new Set(),
      };
      runtime = created;
      if (!created.checkpointDegraded || !liveRuntimes().has(owner)) {
        liveRuntimes().set(owner, created);
      }
      if (store) adoptStore(store, ctx);
      // Surface a retained lease (and its refusal of new work) in live status.
      const warning = sessionWarning(created);
      if (warning && !created.store) {
        try { ctx.ui.setStatus("usap-checkpoint", warning); } catch { /* UI may not be attached yet. */ }
      }
      return created;
    };

    const attachCompletion = (current: SessionRuntime, runId: string): Promise<RunRecord> => {
      const completion = current.coordinator.wait(runId, "all");
      void completion.then((run) => {
        if (current.closed) return;
        const binding = current.bindings.get(runId);
        current.workerRuntimes.delete(runId);
        current.workerRuntimes.delete(`${runId}:review-fallback`);
        persistTelemetry(current, run);
        // A successful resume explicitly supersedes the partial attempt it continued.
        if (run.resumedFrom) {
          const predecessor = readRun(current, run.resumedFrom);
          if (predecessor) persistTelemetry(current, predecessor);
        }
        setStatus(current);
        reconcileRetainedBindings(current);
        if (!binding) return;
        try {
          if (ownsContext(current, current.statusContext)) binding.onUpdate?.({
            content: [{ type: "text", text: renderRunProgress(run) }],
            details: dispatchDetails(run, persistenceOf(current)),
          });
        } catch {
          // A settled tool call may no longer accept updates.
        }
        binding.onUpdate = undefined;
        if (binding.background && !current.acknowledgedCompletions.has(run.id)) {
          current.completionBuffer.push({ runId: run.id, text: [renderCompletionMessage(run), reviewFallbackReceipt(run, current.store?.directory)].filter(Boolean).join("\n") });
          // Let completions from the same coordinator tick (and terminal hub
          // observations) coalesce before submitting a single wake.
          queueMicrotask(() => flushCompletions(current));
        }
      }).catch((error: unknown) => {
        if (current.closed) return;
        current.workerRuntimes.delete(runId);
        current.workerRuntimes.delete(`${runId}:review-fallback`);
        setStatus(current);
        reconcileRetainedBindings(current);
        if (!current.bindings.get(runId)?.background || current.acknowledgedCompletions.has(runId)) return;
        current.completionBuffer.push({ runId, text:
          `Background run ${runId} finished: continue the parent task (integrate results, verify, release) before ending the turn.\nUSAP ${runId} infrastructure failure: ${error instanceof Error ? error.message : String(error)}`
            .slice(0, MAX_COMPLETION_MESSAGE),
        });
        queueMicrotask(() => flushCompletions(current));
      });
      return completion;
    };

    // Short, bounded retries bridge SDK idle/append transitions without polling
    // throughout a long task or re-submitting an accepted wake.
    const retryDelivery = (current: SessionRuntime): void => {
      const host = hostRedirectOf(current);
      if (host) return host.retryDelivery(current);
      if (current.closed || !ownsContext(current, current.statusContext) || current.deliveryRetry) return;
      if (current.deliveryRetries >= 20) {
        // A busy parent receives a steer only when its current step ends (a long tool call can take minutes), so a missing
        // receipt mid-turn is a normal wait, not a lost delivery (2026-10-30: slot 4 showed "unconfirmed" during a long bash
        // call). turn_end and agent_settled re-check receipts; only an idle parent with no receipt is really unconfirmed.
        if (current.agentIdle) {
          try { current.statusContext?.ui.setStatus("usap-delivery", "USAP delivery unconfirmed — results remain in hub status"); } catch { /* Observation only. */ }
        }
        return;
      }
      current.deliveryRetries += 1;
      current.deliveryRetry = setTimeout(() => {
        current.deliveryRetry = undefined;
        flushCompletions(current);
      }, 100);
      current.deliveryRetry.unref?.();
    };

    /** At a boundary where a queued steer must have landed or been dropped (agent_settled, session adopt; not turn_end:
     * the host's hasPendingMessages() does not count an extension steer in the agent queue), a completion still awaiting a receipt was dropped by the host (Escape, clearQueue, an aborted tool
     * call; 2026-11-08 run-f40a1335). Forget it so the next flush re-sends it and may wake the parent again; observed
     * receipts are honored first, so nothing is delivered twice. */
    const reclaimLostSteers = (current: SessionRuntime): void => {
      if (!current.awaitingReceipt.size) return;
      const observed = observedCompletionIds(current.statusContext) ?? new Set<string>();
      for (const id of [...current.awaitingReceipt]) {
        if (observed.has(id) || current.lateSteers.has(id)) continue;
        current.awaitingReceipt.delete(id);
        current.wakeAttempted.delete(id);
      }
    };

    /** Busy completions steer into the current turn. Idle background completions
     * request at most one new turn per flush; receipts prevent repeat delivery. */
    const flushCompletions = (current: SessionRuntime): void => {
      const host = hostRedirectOf(current);
      if (host) return host.flushCompletions(current);
      if (runtime !== current || current.closed || !ownsContext(current, current.statusContext) || current.flushingCompletions) return;
      if (current.agentIdle && current.statusContext?.isIdle && !current.statusContext.isIdle()) {
        retryDelivery(current);
        return;
      }
      current.flushingCompletions = true;
      try {
        const acknowledge = (ids: Set<string>): void => {
          for (const id of ids) {
            if (current.completionBuffer.some((item) => item.runId === id)) markDeliveredDurably(current, id);
          }
        };
        acknowledge(observedCompletionIds(current.statusContext) ?? new Set());
        current.completionBuffer = current.completionBuffer.filter((item) => !current.acknowledgedCompletions.has(item.runId) && !current.store?.get(item.runId)?.delivered);
        let wakeUsed = false;
        while (current.completionBuffer.some((item) => !current.awaitingReceipt.has(item.runId))) {
          const batch: typeof current.completionBuffer = [];
          let used = 0;
          for (const item of current.completionBuffer) {
            if (current.awaitingReceipt.has(item.runId)) continue;
            if (used + item.text.length + 2 > MAX_COMPLETION_MESSAGE && batch.length > 0) break;
            batch.push(item);
            used += item.text.length + 2;
          }
          const message = {
            customType: "ultraterm-subagents-complete",
            content: batch.map((item) => item.text).join("\n\n").slice(0, MAX_COMPLETION_MESSAGE),
            display: true,
            details: { ownerSessionId: current.ownerSessionId, ownerSessionFile: current.ownerSessionFile, coalesced: batch.length, omitted: 0, runIds: batch.map((item) => item.runId),
              runs: batch.flatMap((item) => {
                const saved = current.store?.get(item.runId);
                const run = current.coordinator.snapshot(item.runId) ?? (saved ? recoveredRun(saved) : undefined);
                return run ? [{ ...toRunView(run, linksFor(current, run)), goal: "", tasks: run.tasks.map((task) => ({ ...taskView(task), output: "", ...(task.error ? { error: taskDetail(task) } : {}) })) }] : [];
              }),
            },
          };
          const triggerTurn = current.agentIdle && current.wakeParent && !current.wakePending && !wakeUsed
            && batch.some((item) => !current.wakeAttempted.has(item.runId));
          if (triggerTurn) {
            wakeUsed = true;
            current.wakePending = true;
            // Include overflow chunks so even a rejected trigger followed by a
            // passive retry cannot turn one coalesced flush into multiple wakes.
            for (const item of current.completionBuffer) current.wakeAttempted.add(item.runId);
          }
          try {
            // Pi treats triggerTurn:false as deferred passive append even when
            // busy. Omit it then: native steer joins the current run, never starts
            // a new one; only an idle parent gets an explicit wake request.
            current.hostPi.sendMessage(message, current.agentIdle
              ? { deliverAs: "steer", triggerTurn }
              : { deliverAs: "steer" });
          } catch {
            if (!triggerTurn) { retryDelivery(current); return; }
            current.wakePending = false;
            // A host may append before throwing: honor that receipt, otherwise
            // fall back to the old passive path, with bounded passive-only retries.
            const observed = observedCompletionIds(current.statusContext) ?? new Set<string>();
            acknowledge(observed);
            if (!batch.every((item) => observed.has(item.runId))) {
              try { current.hostPi.sendMessage(message, { deliverAs: "steer", triggerTurn: false }); }
              catch { retryDelivery(current); return; }
            }
          }
          for (const item of batch) {
            if (current.acknowledgedCompletions.has(item.runId)) continue;
            current.awaitingReceipt.add(item.runId);
            if (current.runEnded) current.lateSteers.add(item.runId);
          }
          // Do not manufacture a receipt for hosts that queue submissions.
          acknowledge(observedCompletionIds(current.statusContext) ?? new Set());
        }
        if (current.completionBuffer.length) retryDelivery(current);
        else {
          clearTimeout(current.deliveryRetry);
          current.deliveryRetry = undefined;
          current.deliveryRetries = 0;
          try { current.statusContext?.ui.setStatus("usap-delivery", undefined); } catch { /* Observation only. */ }
        }
      } finally { current.flushingCompletions = false; }
    };

    pi.registerMessageRenderer?.("ultraterm-subagents-complete", (message, options, theme) => {
      const details = message.details as { runs?: RunView[] } | undefined;
      const runs = details?.runs ?? [];
      const payload = { content: [{ type: "text", text: typeof message.content === "string" ? message.content : "Subagents settled" }], details: runs.length === 1 ? { run: runs[0] } : { runs } };
      if (!options?.expanded && isCompactToolsActive()) {
        return renderSubagentCompactLine(payload, theme);
      }
      return renderSubagentResult(payload, options, theme);
    });

    // Per-turn route availability: what is up, what is cooling until when, and the next usable route, so a parent
    // never pins a dead account. One router read per cache window; any failure leaves the prompt untouched.
    let availabilityCache: { at: number; key: string; line: string } | undefined;
    pi.on("before_agent_start", async (event, ctx) => {
      // A session run without the dispatch tool (--exclude-tools, --tools) cannot delegate: it gets neither the
      // per-turn route notice nor the catalog entry that tells it to read the delegation skill first.
      if (!toolIsOffered(pi, "ultraterm_subagents")) {
        const systemPrompt = hideSkill(event.systemPrompt, USAP_SKILL_NAME);
        return systemPrompt === event.systemPrompt ? undefined : { systemPrompt };
      }
      try {
        const now = dependencies.now?.() ?? Date.now();
        const key = ctx.cwd;
        if (!availabilityCache || availabilityCache.key !== key || now - availabilityCache.at >= AVAILABILITY_TTL_MS) {
          const chain = defaultWorkerChain(false);
          const tier = routingConfigOrEmpty().claudeFallbackTier?.ordinary;
          let line = "";
          if (chain.length > 0 || tier !== undefined) {
            const snapshot = await readProviderQuota(dependencies.accountCommand, now);
            const policy = resolveProjectPolicy(ctx.cwd, [], dependencies.projectPolicyPath !== undefined ? { policyPath: dependencies.projectPolicyPath } : {});
            // The tier being up means a PINNED launch can take an eligible account. An unpinned claude-code route
            // runs on this session's own login, so the line names it when the router proves that login spent (J-3759).
            const loginAccount = claudeLoginBlock(snapshot, dependencies.env ?? process.env);
            const login = loginAccount === undefined ? undefined : { label: loginAccount.account.label, cause: loginAccount.cause,
              ...(loginAccount.account.resetAt !== undefined ? { returnsAt: loginAccount.account.resetAt } : {}) };
            line = computeAvailability({ snapshot, chain, ...(tier !== undefined ? { claudeTier: tier } : {}), policy, isPaid: paidStepPredicate(ctx), isFree: freeStepPredicate(ctx), ...(login !== undefined ? { login } : {}) }).line;
          }
          availabilityCache = { at: now, key, line };
        }
        if (availabilityCache.line) return { systemPrompt: `${event.systemPrompt}\n\n${availabilityCache.line}` };
      } catch { /* availability is advisory; the dispatch itself still checks the router */ }
      return undefined;
    });

    pi.on("session_start", async (_event, ctx) => {
      if (!sessionOwner(ctx)) throw new Error("USAP requires a native session identity; access refused.");
      if (runtime && !runtime.closed && ownsContext(runtime, ctx)) {
        runtime.statusContext = ctx;
        setStatus(runtime, ctx);
        reclaimLostSteers(runtime);
        flushCompletions(runtime);
        return;
      }
      // Clear the new session's inherited presentation before awaiting teardown.
      try {
        setPinnedPanel(ctx, "subagents", undefined);
        for (const key of ["usap", "usap-delivery", "usap-checkpoint"]) ctx.ui.setStatus(key, undefined);
      } catch { /* UI may not be attached yet. */ }
      // The host has already switched at session_start; never append old state.
      if (runtime) {
        runtime.telemetryWritable = false;
        await destroyRuntime(ctx, false);
      }
      const current = ensureRuntime(ctx);
      setStatus(current, ctx);
      flushCompletions(current);
      // The hub arrives with the dispatch tool. Adding it later (after the first dispatch, as before 0.49.18) changed
      // the tool list mid-conversation, so the provider wrote the whole conversation to its prompt cache again: 48 such
      // rewrites, ~4.9M cache-write tokens in one week on the operator machine (2026-12-03). Its schema costs less than
      // one rewrite. A one-shot light session still starts without either and grows both together (adaptive tools).
      if (deferredToolsEnabled()) {
        const hasRuns = current.coordinator.list().length > 0 || (current.store?.list().length ?? 0) > 0;
        if (toolIsOffered(pi, "ultraterm_subagents")) setToolActive(pi, "ultraterm_hub", true);
        if (hasRuns) signalStart(pi, "dispatch runs");
      }
    });

    // Delegation nudge (2026-11-04: the operator found parents doing long serial work that independent subagents could have
    // run in parallel). A parent that has run many tool calls in a row without dispatching gets one short reminder per run.
    // Inert inside USAP workers (they never delegate) and when the operator turns it off.
    let serialCalls = 0;
    let nudged = false;
    pi.on("agent_start", () => { serialCalls = 0; nudged = false; });
    pi.on("turn_end", (event: any) => {
      if (delegationNudgeDisabled()) return;
      const names = (event?.toolResults ?? []).map((r: any) => r?.toolName ?? "");
      if (names.includes("ultraterm_subagents") || names.includes("ultraterm_hub")) { serialCalls = 0; return; }
      serialCalls += names.length;
      if (nudged || serialCalls < DELEGATION_NUDGE_AFTER) return;
      nudged = true;
      try {
        pi.sendMessage({ customType: "usap-delegation-nudge", display: false, content: DELEGATION_NUDGE_TEXT }, { deliverAs: "steer" });
      } catch { /* a host that cannot take a steer keeps working; the nudge is advisory */ }
    });

    pi.on("agent_start", async (_event, ctx) => {
      if (runtime && ownsContext(runtime, ctx)) { runtime.statusContext = ctx; runtime.agentIdle = false; runtime.wakePending = false; runtime.runEnded = false; runtime.lateSteers.clear(); }
    });

    pi.on("agent_end", async (_event, ctx) => {
      if (runtime && ownsContext(runtime, ctx)) runtime.runEnded = true;
    });

    // A steer queued while the parent was busy lands at a step boundary: confirm its receipt there instead of waiting for the
    // whole run to settle, and clear any stale delivery status.
    pi.on("turn_end", async (_event, ctx) => {
      if (!runtime || runtime.closed || !ownsContext(runtime, ctx) || !runtime.completionBuffer.length) return;
      runtime.statusContext = ctx;
      runtime.deliveryRetries = 0;
      flushCompletions(runtime);
    });

    pi.on("agent_settled", async (_event, ctx) => {
      if (!runtime || runtime.closed || !ownsContext(runtime, ctx)) return;
      runtime.statusContext = ctx;
      runtime.agentIdle = true;
      runtime.deliveryRetries = 0;
      reclaimLostSteers(runtime);
      flushCompletions(runtime);
    });

    const leaveSession = async (event: { reason?: string } | undefined, ctx: ExtensionContext) => {
      if (runtime && !ownsContext(runtime, ctx)) return;
      const current = runtime;
      // A reload in this process is a handover, not a teardown: with workers still
      // running, the runtime (store, coordinator, relay) stays live and parked in
      // the process-global registry so the reloaded instance adopts it. Without
      // workers the ordinary settled teardown releases the checkpoint lock.
      if (event?.reason === "reload" && current && !current.closed && current.coordinator.activeRuns().length > 0) {
        clearTimeout(current.deliveryRetry);
        current.deliveryRetry = undefined;
        current.handedOver = true;
        releaseRuntimeUi(current, ctx);
        return;
      }
      await destroyRuntime(ctx);
    };
    // Before-switch/fork hooks are cancellable and precede SDK validation.
    // Shutdown is the committed boundary, while the outgoing context is still valid.
    pi.on("session_shutdown", leaveSession);

    /**
     * One dispatch attempt. An implicit routine wave whose launched worker is refused on a provider
     * quota or usage limit before any worker produced output does not throw: it returns the failed tier
     * so `execute` can re-run the same tasks on the next one. Everything else returns the tool result or
     * throws, exactly as a single dispatch always did.
     */
    const dispatchWave = async (rawParams: unknown, signal: AbortSignal | undefined, onUpdate: RunBinding["onUpdate"], ctx: ExtensionContext, fallThroughs: readonly QuotaFallThrough[]) => {
      assertDispatchArguments(rawParams);
      let requested = rawParams as UltratermSubagentsParams;
      // A retired model is refused as retired, before anything else is asked of the caller.
      assertActiveModelSelector(requested.model);
      assertActiveModelSelector(requested.profile);
      // A profile that is a claude-code/<model> route (steak-pi/haiku-5-5, steak-pi/sonnet-5-5, ...) is that
      // subscription route: resolve it before any native selection, which cannot serve it.
      if (requested.profile !== undefined && requested.model === undefined) {
        const claude = claudeCodeRouteOfProfile(requested.profile, claudeProfiles());
        if (claude && "refused" in claude) throw new Error(claude.refused);
        // A profile id is not a subscription selector for claudeAccount, except the harness-qualified steak-pi/<short> form.
        if (claude && requested.claudeAccount !== undefined && !requested.profile.startsWith("steak-pi/")) {
          throw new Error("claudeAccount requires an explicit Claude subscription harness or exact model; Pi, API and profile routes are refused");
        }
        if (claude) requested = { ...requested, profile: undefined, model: claude.route };
      }
      // A steak-dsh route selects that harness before any native selection: an explicit
      // `harness: "steak-dsh"` with an inner `provider/model`, or an exact
      // `steak-dsh/<provider>/<model-id>` model. Explicit routes never fall back.
      if (requested.harness === "steak-dsh" || (requested.harness === undefined && requested.model !== undefined && requested.model.startsWith(DSH_ROUTE_PREFIX))) {
        if (requested.profile !== undefined) {
          throw new Error("USAP harness steak-dsh runs only an exact steak-dsh/<provider>/<model-id> route; profile selectors are refused, and no fallback was selected.");
        }
        if (requested.claudeAccount !== undefined) {
          throw new Error("claudeAccount selects a Claude subscription account and does not apply to harness steak-dsh, which runs on an API key; no run was started and no fallback was selected.");
        }
        if (requested.model === undefined) {
          throw new Error("USAP harness steak-dsh requires model <provider>/<model-id> (or steak-dsh/<provider>/<model-id>); no default steak-dsh route is configured, so no run was started and no fallback was selected.");
        }
        let inner = dshRouteModel(requested.model);
        if (inner === undefined) {
          if (requested.model.startsWith(DSH_ROUTE_PREFIX)) throw new Error(dshRouteShapeRefusal(requested.model));
          try { inner = parseRoute(requested.model, "model"); }
          catch { throw new Error(dshRouteShapeRefusal(requested.model)); }
        }
        requested = { ...requested, harness: "steak-dsh", model: dshRouteOf(inner) };
      }
      // An explicit `harness: "agy"` route runs an exact `agy/<model-id>` route (or the operator's
      // `agyDefaults` model) over `agy acp --process-per-session` inside Pi's guarded tool sandbox.
      if (requested.harness === "agy") {
        if (requested.profile !== undefined) {
          throw new Error("USAP harness agy runs only an exact agy/<model-id> route; profile selectors are refused, and no fallback was selected.");
        }
        if (requested.claudeAccount !== undefined) {
          throw new Error("claudeAccount selects a Claude subscription account and does not apply to harness agy; no run was started and no fallback was selected.");
        }
        const agyDefaults = routingConfigOrEmpty().agyDefaults;
        const allRev = requested.tasks.length > 0 && requested.tasks.every((task) => task.role === "reviewer");
        let agyRoute = requested.model;
        if (agyRoute === undefined) {
          const configured = allRev ? (agyDefaults?.reviewer ?? agyDefaults?.worker) : agyDefaults?.worker;
          if (!configured) {
            throw new RoutingConfigError(`${missingConfigKey("AGY model", allRev ? "agyDefaults.reviewer" : "agyDefaults.worker")} Or name model agy/<model-id> explicitly.`);
          }
          agyRoute = configured;
        }
        if (agyRoute.includes("/") && !agyRoute.startsWith("agy/")) {
          throw new Error(`USAP harness agy runs only agy/<model-id> routes (received ${JSON.stringify(agyRoute)}); no run was started and no fallback was selected.`);
        }
        const normalizedAgy = agyRoute.startsWith("agy/") ? agyRoute : `agy/${agyRoute}`;
        if (normalizedAgy === "agy/" || normalizedAgy.slice(4).includes("/")) {
          throw new Error(`USAP harness agy requires model agy/<model-id> (or <model-id>); received ${JSON.stringify(agyRoute)}. No run was started and no fallback was selected.`);
        }
        const defaultThinking = requested.thinking === undefined ? agyDefaults?.thinking : undefined;
        requested = {
          ...requested,
          harness: "agy",
          model: normalizedAgy,
          ...(defaultThinking !== undefined ? {
            thinking: defaultThinking,
            ...(defaultThinking === "high" || defaultThinking === "xhigh"
              ? { thinkingReason: "Operator-configured agyDefaults.thinking default for harness agy." }
              : {}),
          } : {}),
        };
      }
      const startupWindowMs = dependencies.startupWindowMs ?? DEFAULT_STARTUP_WINDOW_MS;
      // Do not let a mixed implicit wave silently bypass the configured review
      // standard or spend expert quota on routine implementation leaves.
      if (requested.claudeAccount !== undefined) {
        assertKnownClaudeAccount(requested.claudeAccount);
        const routeAdmission = claudeAdmission(requested.model);
        if (requested.profile !== undefined || (requested.harness !== undefined && requested.harness !== "claude-code")
          || (requested.model !== undefined ? (routeAdmission === undefined || "refused" in routeAdmission) : requested.harness !== "claude-code")) {
          throw new Error("claudeAccount requires an explicit Claude subscription harness or exact model; Pi, API and profile routes are refused");
        }
      }
      const implicitRoute = requested.claudeAccount === undefined && requested.harness === undefined && requested.model === undefined && requested.profile === undefined;
      const hasReviewer = requested.tasks.some((task) => task.role === "reviewer");
      const allReviewers = requested.tasks.length > 0 && requested.tasks.every((task) => task.role === "reviewer");
      if (implicitRoute && hasReviewer && !allReviewers) {
        throw new Error("Mixed worker/reviewer waves need an explicit route; split routine workers from the review wave. No fallback was selected.");
      }
      const { configured: imageDefault, automatic: imageReviewRoute } = imageReviewRoutes(ctx.model, requested);
      const reviewRoute = imageReviewRoute ? undefined : implicitReviewRoute();
      if (implicitRoute && allReviewers && reviewRoute !== undefined) {
        const reviewAdmission = claudeAdmission(reviewRoute);
        if (reviewAdmission === undefined || "refused" in reviewAdmission) {
          throw new Error(`~/.config/ultraterm/routing.json implicitReview.route: ${reviewRoute} is not a claude-code adapter route (${reviewAdmission !== undefined && "refused" in reviewAdmission ? reviewAdmission.refused : "not a claude-code/… route"}); no fallback was selected.`);
        }
      }
      const opusReviewDefault = implicitRoute && allReviewers && reviewRoute !== undefined;
      // A fallback may change the harness only for permission-free reviewers.
      // Keep privileged leaves on Claude so exact path admission and reviewer
      // shell denial cannot be bypassed when its subscription is unavailable.
      const fallbackStep = reviewFallbackStep();
      const fallbackRoute = fallbackStep ? routeOfStep(fallbackStep) : undefined;
      // opusReviewDefault requires an implicit route (no caller pin, harness, model or profile), so a pinned review never
      // reaches the review fallback: the operator's pin is kept and a refusal on it is reported, not rerouted.
      const readOnlyReviewFallback = opusReviewDefault && fallbackStep !== undefined && isReadOnlyReviewWave(requested.tasks);
      // The configured review fallback is required for a wave this call is already retrying: the first attempt was
      // the Claude review route, refused before any output.
      const reviewFallThrough = fallThroughs.find((item) => item.kind === "review");
      if (reviewFallThrough !== undefined && (fallbackRoute === undefined || !readOnlyReviewFallback || requested.requireImages === true)) {
        throw new Error(`USAP implicit review fallback cannot run: ${reviewFallThrough.cause}. The configured implicitReview.fallback serves only read-only text review waves (${fallbackRoute ?? "no implicitReview.fallback is configured"}); name a review route explicitly.`);
      }
      // One router `status` read per dispatch, taken only where a route decision needs it. An
      // unreadable router is "unknown" and never proves exhaustion.
      let quotaRead: Promise<QuotaSnapshot> | undefined;
      const readQuota = (): Promise<QuotaSnapshot> => quotaRead ??= readProviderQuota(dependencies.accountCommand, dependencies.now?.());
      // A permission-free review asks the router: that is the wave the configured fallback may take, so its launch
      // evidence decides whether Claude is available at all, and it pins the account it runs on. A privileged review
      // keeps exactly its old route (the fallback would bypass its exact path admission and shell denial).
      const reviewReadOnly = isReadOnlyReviewWave(requested.tasks);
      const reviewQuota = opusReviewDefault && reviewFallThrough === undefined && reviewReadOnly ? await readQuota() : undefined;
      // A noClaude project's implicit review never runs on the Claude review route: it takes the configured review
      // fallback when it can, and otherwise refuses once, before anything starts.
      const reviewPolicy = opusReviewDefault ? projectPolicyOf(ctx, requested, dependencies) : {};
      // Keyed on the policy itself: a review quota is read for every read-only review, so it can never prove the
      // noClaude refusal was already decided. An image review or a review with no fallback has no quota-backed path.
      if (reviewPolicy.noClaude !== undefined && (reviewQuota === undefined || requested.requireImages === true || fallbackStep === undefined || !readOnlyReviewFallback)) {
        throw new Error(`USAP implicit review cannot run: Claude review route ${reviewRoute}: ${noClaudeCause(reviewPolicy)}${fallbackStep === undefined ? " | no implicitReview.fallback is configured" : requested.requireImages === true ? " | the review fallback serves only read-only text reviews, never an image review" : " | the review fallback serves only read-only text reviews"}. No review was started and no fallback was selected; name a review route explicitly.`);
      }
      const claudeTierBlock = reviewPolicy.noClaude !== undefined ? noClaudeCause(reviewPolicy) : reviewQuota ? claudeQuotaBlock(reviewQuota) : undefined;
      // The review route pins an eligible account, exactly like an implicit worker wave's Claude tier: without a
      // pin the CLI runs on the parent's own login, which the same snapshot may show at 100% while another account
      // is eligible, so the tier read "up" and the launch still died (J-3759).
      const reviewPick = reviewQuota !== undefined && reviewPolicy.noClaude === undefined && claudeTierBlock === undefined
        ? await pickLaunchAccount(reviewQuota, dependencies.accountCommand) : undefined;
      // No account could be pinned. Only a login the router PROVES spent makes Claude unavailable for a text
      // review; an unknown or busy account proves nothing and stays a launch-time question. An image review keeps
      // its old path (the fallback never serves images), so the same evidence cannot move it.
      const reviewTextFallback = readOnlyReviewFallback && requested.requireImages !== true;
      const reviewLogin = reviewTextFallback && reviewQuota !== undefined && claudeTierBlock === undefined && reviewPick?.account === undefined
        ? claudeLoginBlock(reviewQuota, dependencies.env ?? process.env) : undefined;
      const claudeBlock = reviewTextFallback ? claudeTierBlock ?? reviewLogin?.cause : undefined;
      const claudeUnavailable = claudeBlock !== undefined;
      const claudeUnavailableReason: "no-eligible-claude" | "quota" = claudeTierBlock === undefined && reviewLogin !== undefined ? "quota" : "no-eligible-claude";
      // A wave whose Claude review route already refused before any output runs its configured fallback here.
      const forcedReviewFallback = reviewFallThrough !== undefined;
      if (!ctx.model) throw new Error("ultraterm_subagents requires a resolved current model");
      if (claudeUnavailable) {
        // The review fallback may launch on a reserved router account: refuse now, naming both
        // causes, instead of dying at launch after `Started`.
        const fallbackBlock = freeStepPredicate(ctx)(fallbackStep!)
          ? routeUnsupportedBlock(reviewQuota!, fallbackStep!)
          : routeQuotaBlock(reviewQuota!, fallbackStep!);
        if (fallbackBlock !== undefined) {
          throw new Error(`USAP implicit review cannot run: Claude subscription tier: ${claudeBlock} | ${routeStepLabel(fallbackStep!)} review fallback: ${fallbackBlock}. No review was started and no fallback was selected; wait for a window to return or name a route explicitly.`);
        }
      }
      // Quota-aware default route for an implicit routine text wave (the configured chain, then the
      // configured Claude tier). A Claude Code CLI route is not a Pi provider, so it cannot be a step of the Pi chain
      // and is reached here instead, only when the default chain cannot launch, never past a
      // proven-ineligible Claude account and never on the paid claude-code-api route. Explicit
      // selections stay exact; an image wave takes the same walk over multimodalWorkerChain.
      let nativeResolved: NativeSelection | undefined;
      let claudeTier: ClaudeFallbackTier | undefined;
      let tierTried: readonly WorkerRouteStep[] = [];
      let quotaCauses: string[] = [];
      let tierAccount: ImplicitWorkerRoute["claudeAccount"];
      // An implicit image wave takes the same quota walk as a text wave, over `multimodalWorkerChain`, then
      // the Claude tier (every Claude model reads staged images natively). Only task classes stay text-only.
      const quotaRouted = implicitRoute && !hasReviewer;
      const textRouted = quotaRouted && requested.requireImages !== true;
      // Task classes steer only an implicit text worker wave, and a wave runs one route: two configured classes
      // in one wave are refused here, before any approval, checkpoint or worker exists.
      // Operator taskClassRules (routing.json) classify an implicit text wave's tasks that name no class, so routine subagent and bot
      // work reaches the routes measured best for it without every caller naming one. Explicit classes and routes always win.
      const inferredClasses = textRouted ? applyInferredTaskClasses(requested.tasks) : { tasks: requested.tasks, inferred: [] };
      if (inferredClasses.inferred.length) requested = { ...requested, tasks: inferredClasses.tasks };
      const waveClasses = analyzeWaveClasses(requested.tasks, { refuseConflict: textRouted });
      const classWalk = textRouted && waveClasses.active
        ? resolveTaskClassWalk(waveClasses.active.name, waveClasses.active.config, dependencies.profiles ?? loadWorkerProfiles(),
          { store: evidenceStoreOf(dependencies), ...(dependencies.rng ? { rng: dependencies.rng } : {}), ...(dependencies.now ? { now: dependencies.now } : {}) })
        : undefined;
      let taskClassReceipt: TaskClassSelection | undefined;
      if (quotaRouted) {
        const route = await resolveImplicitWorkerRoute(ctx, requested, dependencies, readQuota, fallThroughs, classWalk, projectPolicyOf(ctx, requested, dependencies));
        nativeResolved = route.resolved;
        claudeTier = route.tier;
        tierTried = route.tried;
        quotaCauses = route.causes;
        tierAccount = route.claudeAccount;
        taskClassReceipt = route.taskClass;
      }
      if (taskClassReceipt === undefined) {
        taskClassReceipt = ignoredTaskClass(waveClasses, !implicitRoute
          ? "a task class steers only an implicit wave; this dispatch named a model, profile, harness or Claude account, which stays exact"
          : hasReviewer ? "a task class steers only text worker waves; reviewer waves keep their own route"
          : requested.requireImages === true ? "a task class steers only text worker waves; image waves keep their own chain"
          : waveClasses.skipped !== undefined ? `task class ${waveClasses.declared[0]} does not steer this wave because ${waveClasses.skipped}; the normal route ran`
          : `task class ${waveClasses.declared.join(", ")} is not configured in ~/.config/ultraterm/routing.json taskClasses, so the normal route ran`);
      }
      const claudeWorkerTier = claudeTier !== undefined;
      // The Claude account this launch pins: the worker tier's pick, or the review route's (never the parent's own login).
      // An operator's pinned claudeAccount is never replaced by an automatic pick, and a pinned review never falls
      // back to another route: the pin was the operator's choice, so a refusal on it is reported, not rerouted.
      const pickedAccount = requested.claudeAccount !== undefined ? undefined : (tierAccount ?? reviewPick?.account);
      // An implicit review wave whose Claude route was refused before output runs the same tasks on the
      // configured fallback within this same call, instead of failing the wave with one cause.
      const reviewFallbackActive = claudeUnavailable || forcedReviewFallback;
      const params: UltratermSubagentsParams = {
        ...requested,
        ...(imageReviewRoute ? { harness: "pi" as const, model: imageReviewRoute } : {}),
        ...(pickedAccount ? { claudeAccount: pickedAccount.id } : {}),
        ...(reviewFallbackActive ? { harness: "pi" as const, model: fallbackRoute, thinking: "high" as const, thinkingReason: forcedReviewFallback
          ? "Automatic expert text review fallback after the Claude review route was refused before any output."
          : "Automatic expert text review fallback after proven Claude unavailability." } : {}),
        // A model naming either Claude adapter route selects that harness, so an unserved claude-code/<model>
        // route reaches the admission gate (which names every source) instead of the native registry.
        ...((!reviewFallbackActive && opusReviewDefault || claudeWorkerTier || (requested.harness === undefined && (claudeCodeRouteModel(requested.model) !== undefined || CLAUDE_API_ROUTES.includes(requested.model ?? "")))) ? { harness: "claude-code" as const } : {}),
      };
      // Refuse an invalid or unexplained explicit effort here, before any approval, checkpoint or
      // worker exists. The model is not resolved until after the quota walk, so its operator-configured
      // default effort is applied below, where the exact model is known.
      if (params.harness === "claude-code") resolveClaudeCodeEffortDetail(params.thinking, params.thinkingReason);
      const dshHarness = params.harness === "steak-dsh";
      const dshEffort = dshHarness ? resolveDshEffort(params.thinking, params.thinkingReason) : undefined;
      const current = ensureRuntime(ctx);
      // Never launch a run this session could not recover from its durable store.
      assertDurableForNewWork(current);
      const persistence = persistenceOf(current);
      const persistenceNote = current.store
        ? ""
        : `USAP checkpoints are unavailable in this session (${current.checkpointError ?? "no native session file"}): this run is memory-only and cannot be resumed.\n`;
      // The review fallback may launch on a reserved router account too: when the router proves every
      // such account unavailable it is not installed (a Claude quota/auth failure would only trade one
      // refusal for another after `Started`), and the dispatch says so.
      const reviewFallbackBlock = reviewTextFallback && reviewQuota && !claudeUnavailable
        ? (freeStepPredicate(ctx)(fallbackStep!) ? routeUnsupportedBlock(reviewQuota, fallbackStep!) : routeQuotaBlock(reviewQuota, fallbackStep!))
        : undefined;
      const reviewFallbackSkipNote = reviewFallbackBlock !== undefined
        ? `Review note: the ${routeStepLabel(fallbackStep!)} review fallback is unavailable (${reviewFallbackBlock}); a Claude quota or auth failure ends this review without falling back.\n` : "";
      // The wave this call is retrying says so, and names why the first attempt died: a parent reading only the
      // result needs both causes, not just the second route's.
      const reviewFallThroughNote = forcedReviewFallback
        ? `Review fallback: the Claude review route ${reviewFallThrough!.route} was refused ${reviewFallThrough!.reviewReason === "auth" ? "on authentication" : "on the Claude usage limit"} before any output; the same review tasks run on the configured implicitReview.fallback ${fallbackRoute} inside this same call, with no parent re-dispatch.\n` : "";
      const tierName = claudeTier ? claudeCodeModelName(claudeTier.model) : "";
      const fallThroughReason = fallThroughs.length > 0 ? `automatic fall-through after ${fallThroughCause(fallThroughs)}; ` : "";
      const fallThroughNote = fallThroughs.length > 0
        ? `Fall-through: ${fallThroughSummary(fallThroughs)}. The same tasks were re-run here on the next tier, with no parent re-dispatch.\n` : "";
      // Foreign-harness routing happens before native selection: the claude-code
      // CLI route is explicit and fixed, and the native Pi registry is never
      // consulted for it (it cannot resolve, and must not appear to).
      const foreignHarness = params.harness === "claude-code";
      // steak-dsh admission: the inner registry model must pass the SAME policy checks a Pi-native
      // route passes, plus the harness gates (API-key login, resolved executable). Named refusals only.
      let dshModel: NonNullable<ExtensionContext["model"]> | undefined;
      if (dshHarness) {
        if (params.requireImages === true) {
          throw new Error("USAP harness steak-dsh does not support image input; dispatch an image wave on Pi or claude-code. No fallback was selected.");
        }
        const dshPolicy = projectPolicyOf(ctx, requested, dependencies);
        const approve = dshPolicy.planOnly !== undefined ? () => false : (dependencies.approvePaidRoute ?? AUTOMATIC_CHAIN_APPROVAL);
        dshModel = await admitDshRoute(params.model, ctx.modelRegistry, { approvePaidRoute: approve, env: dependencies.env ?? process.env });
        // A project that may not use Claude may not reach it through this harness either.
        if (dshPolicy.noClaude !== undefined && (dshModel.provider === "claude-code" || dshModel.provider === "anthropic" || /^claude[-_]/i.test(dshModel.id) || /(^|\/)claude[-_]/i.test(dshModel.id))) {
          throw new Error(`USAP explicit route ${params.model} cannot launch: ${noClaudeCause(dshPolicy)}. No worker was started and no fallback was selected.`);
        }
        const innerStep = dshModel;
        const cause = quotaProviderOf(innerStep) === undefined
          ? undefined
          : isProvenFreeModel(innerStep)
            ? routeUnsupportedBlock(await readQuota(), innerStep)
            : routeQuotaBlock(await readQuota(), innerStep);
        if (cause !== undefined) {
          throw new Error(`USAP explicit route ${params.model} cannot launch: ${cause}. Explicit routes are never rerouted, so no worker was started and no fallback was selected; wait for the window to return or choose another route yourself.`);
        }
      }
      // A named route is admitted from its three sources (never a hard-coded list): the pinned routes,
      // the provider catalog and an operator profile. The refusal names all three.
      if (foreignHarness && params.profile !== undefined) {
        throw new Error(`USAP harness claude-code runs only ${CLAUDE_CODE_ROUTES.join(" or ")} (subscription), or the explicitly approved ${CLAUDE_API_ROUTES.join(" or ")}; other model/profile selectors are refused.`);
      }
      if (foreignHarness && params.model !== undefined && !CLAUDE_API_ROUTES.includes(params.model)) {
        const admission = claudeAdmission(params.model);
        if (admission === undefined || "refused" in admission) {
          throw new Error(admission !== undefined && "refused" in admission ? admission.refused
            : `USAP harness claude-code runs only ${CLAUDE_CODE_ROUTES.join(" or ")} (subscription), or the explicitly approved ${CLAUDE_API_ROUTES.join(" or ")}; other model/profile selectors are refused.`);
        }
      }
      // The operator's claudeCodeDefaults pick the Claude model a defaulted wave runs; an implicit
      // review wave runs implicitReview.route. The automatic quota tier names its own route.
      // The API route is never a default: only an exact, explicit model names it.
      const claudeRoute = foreignHarness ? params.model ?? (claudeTier ? claudeTier.route : opusReviewDefault ? reviewRoute! : defaultClaudeCodeRoute(params.tasks)) : undefined;
      const apiRoute = foreignHarness && isClaudeApiRoute(claudeRoute);
      const claudeModel = apiRoute ? claudeApiModelOf(claudeRoute) : claudeAdmittedModel(claudeRoute);
      // The exact model is known now: an explicit thinking wins, otherwise the operator's default for
      // this model applies (with no reason needed), otherwise medium. The same provenance is recorded
      // on the run and named in the dispatch note and receipt.
      const claudeEffortResolution: ResolvedClaudeCodeEffort | undefined = foreignHarness
        ? resolveClaudeCodeEffortDetail(params.thinking, params.thinkingReason, claudeModel) : undefined;
      const claudeEffort = claudeEffortResolution?.effort;
      const effortNote = claudeEffortResolution === undefined ? ""
        : `Effort note: effort ${claudeEffortResolution.effort} (${effortSourceLabel(claudeEffortResolution.source)}).\n`;
      const routeNote = fallThroughNote + reviewFallThroughNote + taskClassNote(taskClassReceipt, waveClasses) + (claudeTier
        ? `Route note: none of ${tierTried.map(routeStepLabel).join(", ")} could launch (${quotaCauses.join(" | ")}), so this implicit wave runs ${claudeTier.route} at ${claudeEffort} effort (subscription) on the ${tierName} tier: ${claudeTier.reason}. `
          + `Claude account: ${tierAccount ? `${tierAccount.label} (an eligible account in the router snapshot, the least used)` : "the parent's own Claude login (the router listed no Claude account to pin)"}. `
          + `${tierName} work needs verification: review it with an expert reviewer wave${reviewRoute ? ` (all-reviewer waves default to model ${reviewRoute})` : ""}.\n`
        : nativeResolved && quotaCauses.length > 0
          ? `Route note: ${quotaCauses.join(" | ")}; this implicit wave continues down the default chain on ${nativeResolved.model.provider}/${nativeResolved.model.id}.\n`
          : "") + reviewFallbackSkipNote + effortNote;
      // A read-only reviewer never gets a shell on Claude. Refuse a requested shell here, at dispatch, so the parent
      // sees the refusal before any checkpoint or worker exists (the run-time withhold alone is silent to the parent).
      const namedClaude = requested.harness === "claude-code" || claudeCodeRouteModel(requested.model) !== undefined || CLAUDE_API_ROUTES.includes(requested.model ?? "");
      if (foreignHarness && namedClaude && params.tasks.some((task) => isClaudeReadOnlyReview(task) && task.allowBash === true)) {
        const labels = params.tasks.filter((task) => isClaudeReadOnlyReview(task) && task.allowBash === true).map((task) => JSON.stringify(task.label)).join(", ");
        throw new Error(`${CLAUDE_REVIEW_SHELL_REFUSED}: allowBash was requested for read-only reviewer ${labels} on the claude-code harness. Read-only reviewers get Read, Grep and Glob only, so no run was started and no fallback was selected. Stage git evidence in the task text or under the run cwd, or drop allowBash from the reviewer.`);
      }
      if (foreignHarness && !apiRoute && claudeModel === undefined) {
        throw new Error(`USAP harness claude-code could not admit ${claudeRoute ?? "the configured Claude Code default"}; no run was started and no fallback was selected.`);
      }
      // Operator approval, settings contract and budget are checked before any
      // checkpoint, relay peer or worker exists; the runner re-checks at every launch.
      const apiAdmission = apiRoute
        ? admitClaudeApiRoute({ route: claudeRoute, taskCount: params.tasks.length, roles: params.tasks.map((task) => task.role ?? "worker"), requireImages: params.requireImages === true }, dependencies.now ? { now: dependencies.now } : {})
        : undefined;
      if (apiRoute) params.concurrency = claudeApiConcurrency(params.concurrency, params.tasks.length);
      if (foreignHarness && params.requireImages === true && !apiRoute) assertClaudeCodeImageAdmission(claudeRoute, claudeAdmittedModel);
      const noSignIn = heldRoutes(fallThroughs.filter((item) => item.kind === "auth"));
      let piResolved = foreignHarness || dshHarness
        ? undefined
        : nativeResolved ?? await resolveNativeSelection(ctx, params, dependencies, noSignIn.size > 0 ? { skipRoute: (step) => noSignIn.has(routeOfStep(step)) } : {});
      // Implicit non-quotaRouted chain selections (e.g. native all-reviewer chain when no
      // implicitReview.route is configured) must filter alternates against project policy,
      // `onlyWhen`, and metered quota just like `resolveImplicitWorkerRoute` does.
      if (!nativeResolved && piResolved && piResolved.selection.source === "chain" && piResolved.alternates?.length) {
        const altPolicy = projectPolicyOf(ctx, params, dependencies);
        const altNeedsQuota = piResolved.alternates.some((alt) => {
          const altStep = alt.step ?? { provider: alt.model.provider, id: alt.model.id };
          return altStep.onlyWhen !== undefined || isMeteredQuota(quotaProviderOf(altStep) ?? "");
        });
        const altQuota = altNeedsQuota ? await readQuota() : undefined;
        const filtered = piResolved.alternates.filter((alt) => {
          const altStep = alt.step ?? { provider: alt.model.provider, id: alt.model.id };
          if (altPolicy.noClaude !== undefined && isClaudeRouteStep(altStep)) return false;
          if (altStep.onlyWhen && onlyWhenSkipReason(altStep.onlyWhen, { quotaSnapshot: altQuota }) !== undefined) return false;
          if (altQuota) {
            const block = isProvenFreeModel(alt.model) ? routeUnsupportedBlock(altQuota, altStep) : routeQuotaBlock(altQuota, altStep);
            if (block !== undefined) return false;
          }
          return true;
        });
        piResolved = { ...piResolved, alternates: filtered.length > 0 ? filtered : undefined };
      }
      const nativeImageReview = !!imageDefault && !!piResolved && routeOfStep(piResolved.model) === imageDefault;
      if (piResolved && (!implicitRoute || imageReviewRoute)) {
        // Both pins and automatic image reviewers fail closed on a proven quota refusal.
        if (nativeImageReview) assertImageReviewRoute(piResolved.model, piResolved.registry.isUsingOAuth(piResolved.model));
        const step = piResolved.model;
        const cause = quotaProviderOf(step) === undefined
          ? undefined
          : isProvenFreeModel(step)
            ? routeUnsupportedBlock(await readQuota(), step)
            : routeQuotaBlock(await readQuota(), step);
        if (cause !== undefined) {
          if (imageReviewRoute) throw new Error(`USAP image review ${imageReviewRoute} cannot launch: ${cause}. No fallback was selected.`);
          throw new Error(`USAP explicit route ${routeOfStep(step)} cannot launch: ${cause}. Explicit routes are never rerouted, so no worker was started and no fallback was selected; wait for the window to return or choose another route yourself.`);
        }
      }
      if (foreignHarness && !apiRoute && !implicitRoute && claudeTier === undefined && params.claudeAccount === undefined) {
        // An explicit Claude subscription route is held to the same rule as a native one: never rerouted, but never launched
        // into a subscription the router has proven exhausted or ineligible. (A pinned claudeAccount is the operator's choice.)
        // A route that pins nothing runs on THIS session's own Claude login, so that login is the account the router must
        // prove launchable: the whole-tier verdict once said "up" because another account was eligible while the login
        // itself was at 100%, and the dispatch died at the CLI with one cause (J-3759).
        // When this session's default login (~/.claude or CLAUDE_CONFIG_DIR) is NOT an active account in the router at all
        // (for instance primary ~/.claude was retired and only named configDir accounts like ~/.claude-b remain), launching
        // unpinned would fall straight into the retired ~/.claude login and die with a synthetic OAuth/org error. In that
        // case pin an eligible router account instead.
        const snapshot = await readQuota();
        const tierCause = claudeQuotaBlock(snapshot);
        const env = dependencies.env ?? process.env;
        const claudeQuota = snapshot.providers.claude;
        const loginAccount = claudeLoginAccount(snapshot, env);
        const loginCause = tierCause === undefined ? claudeLoginBlock(snapshot, env)?.cause : undefined;
        let cause = tierCause ?? loginCause;
        const loginUnregisteredInRouter = loginAccount === undefined
          && snapshot.known
          && claudeQuota !== undefined
          && claudeQuota.rows.length > 0
          && (claudeQuota.rows.some((row) => row.configDir !== undefined) || (claudeQuota.retired?.includes("primary") ?? false));
        if (cause === undefined && loginUnregisteredInRouter) {
          const explicitPick = await pickLaunchAccount(snapshot, dependencies.accountCommand);
          if (explicitPick.account) {
            params.claudeAccount = explicitPick.account.id;
          } else if (explicitPick.cause) {
            cause = explicitPick.cause;
          }
        }
        if (cause !== undefined) {
          throw new Error(`USAP explicit route ${claudeRoute} cannot launch: ${cause}. Explicit routes are never rerouted, so no worker was started and no fallback was selected; wait for the window to return, pin an eligible claudeAccount, or choose another route yourself.`);
        }
      }
      let reviewFallbackRuntime: PiWorkerRuntime | undefined;
      if (readOnlyReviewFallback && !reviewFallbackActive && requested.requireImages !== true && reviewFallbackBlock === undefined) {
        try {
          const sol = await resolveNativeSelection(ctx,
            { ...requested, harness: "pi", model: fallbackRoute, profile: undefined, thinking: "high", thinkingReason: "Automatic expert text review fallback after proven Claude unavailability." }, dependencies);
          reviewFallbackRuntime = { model: sol.model, thinkingLevel: sol.thinkingLevel };
        } catch { /* Claude may still succeed; an unavailable fallback is not a route substitute. */ }
      }
      // A class-ranked winner may be a harness-qualified steak-dsh step: the run's harness comes from
      // the step, its model string stays the verbatim route, and its effort maps the resolved thinking.
      const classedDsh = piResolved?.selection.harness === "steak-dsh";
      const dshSelection: ModelSelection | undefined = dshHarness && dshModel
        ? { provider: dshModel.provider, modelId: dshModel.id, source: "override" as const, harness: "steak-dsh" as const, images: false, tools: true }
        : undefined;
      const resolvedSelection = piResolved ? piResolved.selection : dshSelection ?? (apiRoute ? resolveClaudeApiSelection(claudeModel!) : resolveClaudeCodeSelection(claudeModel!));
      const resolvedThinking = piResolved
        ? (classedDsh ? dshEffortOf(String(piResolved.thinkingLevel)) : String(piResolved.thinkingLevel))
        : dshHarness ? dshEffort! : claudeEffort!;
      const model = dshHarness ? params.model!
        : foreignHarness ? claudeRoute!
        : classedDsh ? dshRouteOf({ provider: piResolved!.model.provider, id: piResolved!.model.id })
        : `${piResolved!.model.provider}/${piResolved!.model.id}`;
      const freeWorkerRoute = isProvenFreeModel(piResolved?.model ?? dshModel);
      const gate = freeWorkerRoute && params.tasks.some((task) => task.mayEdit === true)
        ? verificationGateFor(`${(piResolved?.model ?? dshModel)!.provider}/${(piResolved?.model ?? dshModel)!.id}`) : undefined;
      const verificationNote = gate
        ? (verificationGateMode(gate, `${(piResolved?.model ?? dshModel)!.provider}/${(piResolved?.model ?? dshModel)!.id}`) === "fix"
          ? `Verification required: have ${gate.reviewer} review and fix implementation on ${model} before shipping${gate.fallback ? ` (configured fallback if unavailable: ${gate.fallback})` : ""}: a writable leaf (role reviewer, mayEdit, the same ownedPaths, reviewRevision naming the commit or range) that fixes or reworks every defect itself; a findings-only review does not count.\n`
          : `Verification required: have ${gate.reviewer} review implementation on ${model} before shipping${gate.fallback ? ` (configured fallback if unavailable: ${gate.fallback})` : ""}.\n`)
        : "";
      const thinking = resolvedThinking;
      // The dispatch note names the harness whenever it is not Pi, and whenever a task class chose it: then it also
      // says why, from the same decision the receipt carries (the full estimates follow in the task-class line).
      const classChoice = taskClassReceipt?.outcome === "served" && taskClassReceipt.decision ? taskClassReceipt : undefined;
      const harnessWhy = classChoice && piResolved ? harnessChoiceNote(classChoice, harnessOf(piResolved.selection.harness)) : "";
      const harnessNote = harnessWhy + ((dshHarness || classedDsh)
        ? `Harness note: this wave runs on the steak-dsh harness (the DSH headless CLI) on ${model}; relay steering (hub send/redirect) is unsupported on this harness (session continuity uses --session-id).\n`
        : "");
      // An explicit route for routine workers must say why the configured chain is not right. Checked after the
      // route itself is admitted (so a wrong selector gets its own refusal first), and before any checkpoint,
      // relay peer or worker exists. Judged on the caller's own selectors, never on an automatic route.
      const routeReason = requireRouteReason(rawParams as UltratermSubagentsParams);
      const input: DispatchInput = {
        ...params,
        ...(classedDsh ? { harness: "steak-dsh" as const } : {}),
        tasks: params.tasks,
        background: params.background ?? false,
      };
      let run: RunRecord;
      try {
        run = normalizeDispatch(
          input,
          ctx.cwd,
          model,
          thinking,
          dependencies.now?.() ?? Date.now(),
          dependencies.idFactory,
        );
      } catch (error) {
        if (!(error instanceof SubagentPolicyError)) throw error;
        // Never throw policy failures to a host formatter that may echo raw arguments.
        // Bound even labels and error messages: both can contain untrusted input. A path in an ownedPaths
        // error is printed whole (up to 2000 characters) so the operator can see exactly what was refused.
        const reason = error.message.slice(0, 2000);
        const field = /^(?:tasks\[\d+\](?:\.[A-Za-z]+(?:\[\d+\])?)?|[A-Za-z]+)/.exec(reason)?.[0] ?? "input";
        const labels = Array.isArray(params.tasks)
          ? params.tasks.slice(0, MAX_TASKS).map((task) =>
            typeof task?.label === "string" ? task.label.slice(0, 20) : "?")
          : [];
        const digest = JSON.stringify({ field, labels }).slice(0, 200);
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Dispatch validation failed: ${reason}\nInput: ${digest}` }],
          details: undefined,
        };
      }

      // An account the pick walk already had the router's `select` accept moments ago is not asked twice.
      if (run.claudeAccount !== undefined && !(pickedAccount !== undefined && pickedAccount.id === run.claudeAccount)) {
        try { await resolveClaudeAccount(run.claudeAccount, dependencies.accountCommand); }
        catch (error) {
          // The account came from the router snapshot a moment ago: if the router now refuses it, say which and why.
          if (!pickedAccount) throw error;
          throw new Error(`USAP implicit routing picked ${pickedAccount.label} for the ${claudeTier ? `${tierName} tier` : "review route"}, but the router would not select it now (${boundedReason(error instanceof Error ? error.message : String(error), 200)}). ${fallThroughs.filter((item) => item.kind !== "review").length > 0
            ? `No further worker was started after the earlier tier was refused (${fallThroughSummary(fallThroughs)}); retry or name a route explicitly.`
            : "No worker was started and no fallback was selected; retry or name a route explicitly."}`);
        }
      }
      if (apiAdmission) stampClaudeApiRun(run, apiAdmission);
      run.selection = { ...resolvedSelection,
        // The Claude worker tier records the steps that were really tried, then the tier itself,
        // so a receipt shows exactly why it was reached; its work needs an expert verification.
        // It also names the tier chosen and why (cheapest capable model) beside the router causes.
        ...(claudeTier ? { source: "chain" as const, chainRoutes: [...tierTried.map(routeOfStep), claudeRoute!], independence: "requires-opus" as const,
          fallbackReason: boundedReason(`${fallThroughReason}${tierName}: ${claudeTier.reason}${tierAccount ? `; Claude account ${tierAccount.label}` : ""}; ${quotaCauses.join(" | ")}`, FALLBACK_REASON_LIMIT) } : {}),
        ...(!claudeTier && quotaCauses.length > 0 ? { fallbackReason: boundedReason(`${fallThroughReason}${quotaCauses.join(" | ")}`, FALLBACK_REASON_LIMIT) } : {}),
        // No route was requested for an implicit review wave: a fallback review chosen only because no Claude
        // account was eligible is an automatic fallback, never an operator-requested override.
        ...(nativeImageReview && !imageReviewRoute ? { reviewRequiresImages: true } : {}),
        ...(opusReviewDefault || imageReviewRoute ? { source: reviewFallbackActive ? "automatic-review-fallback" as const : "automatic-review" as const, automaticReview: true, reviewRequiresImages: requested.requireImages === true,
          ...(reviewPick?.account !== undefined ? { accountAutomatic: true as const } : {}) } : {}),
        ...(taskClassReceipt ? { taskClass: taskClassReceipt } : {}),
        ...(routeReason !== undefined ? { routeReason } : {}),
        ...(claudeEffortResolution ? { effortSource: claudeEffortResolution.source } : {}) };
      if (reviewFallbackActive) for (const task of run.tasks) recordReviewFallback(task, forcedReviewFallback
        ? reviewFallThrough!.reviewReason ?? "quota" : claudeUnavailableReason);
      if (reviewFallbackRuntime) current.workerRuntimes.set(`${run.id}:review-fallback`, Object.freeze(reviewFallbackRuntime));
      run.ownerSessionId = current.ownerSessionId;
      run.ownerSessionFile = current.ownerSessionFile;
      // B5: Warm context-preserving `forkFrom` (Pi harness only, strictly validated inside same parent session).
      const forkedFiles: string[] = [];
      const cleanupForkedFiles = () => {
        for (const file of forkedFiles) {
          try { unlinkSync(file); } catch { /* ignore */ }
        }
        forkedFiles.length = 0;
      };
      try {
        for (const task of run.tasks) {
          if (!task.forkFrom) continue;
          if (harnessOf(run.harness) !== "pi") {
            throw new Error(`forkFrom on task ${JSON.stringify(task.label)} is supported only on the native Pi harness`);
          }
          if (!current.store || current.checkpointError) {
            throw new Error(`forkFrom on task ${JSON.stringify(task.label)} requires healthy durable checkpoints in this session`);
          }
          const sourceRun = current.coordinator.snapshot(task.forkFrom.runId)
            ?? current.store.get(task.forkFrom.runId)?.run;
          if (!sourceRun) {
            throw new Error(`forkFrom run ${task.forkFrom.runId} was not found in this session`);
          }
          if (current.ownerSessionId && sourceRun.ownerSessionId && sourceRun.ownerSessionId !== current.ownerSessionId) {
            throw new Error(`forkFrom run ${task.forkFrom.runId} belongs to another session; cross-session fork is refused`);
          }
          if (harnessOf(sourceRun.harness) !== "pi") {
            throw new Error(`forkFrom run ${task.forkFrom.runId} uses harness ${harnessOf(sourceRun.harness)}, not pi`);
          }
          const sourceTask = sourceRun.tasks.find((candidate) => candidate.id === task.forkFrom!.taskId);
          if (!sourceTask) {
            throw new Error(`forkFrom task ${task.forkFrom.taskId} was not found in run ${task.forkFrom.runId}`);
          }
          if (!SETTLED_TASK_STATES.includes(sourceTask.state)) {
            throw new Error(`forkFrom task ${task.forkFrom.taskId} in run ${task.forkFrom.runId} is still ${sourceTask.state}; wait for it to settle before forking`);
          }
          if (!sourceTask.sessionFile) {
            throw new Error(`forkFrom task ${task.forkFrom.taskId} in run ${task.forkFrom.runId} has no persisted Pi session file`);
          }
          const forkedPath = current.store.forkSession(sourceTask.sessionFile, run.cwd);
          forkedFiles.push(forkedPath);
          task.sessionFile = forkedPath;
        }
      } catch (error) {
        cleanupForkedFiles();
        throw error;
      }
      // An Esc during this tier's router reads (quota status, Claude account select) must not still
      // launch it: nothing is saved or started for a cancelled dispatch.
      if (signal?.aborted) {
        cleanupForkedFiles();
        throw new Error(fallThroughs.length > 0
          ? `USAP dispatch cancelled before the fall-through to the next tier launched (${fallThroughs.map((step) => step.cause).join("; ")}).`
          : "USAP dispatch cancelled before any worker launched.");
      }
      // Never launch a supposedly durable run whose initial checkpoint failed.
      try {
        saveCheckpoint(current, run, true, "initial", true);
      } catch (error) {
        cleanupForkedFiles();
        throw error;
      }
      // Foreign-harness runs have no frozen Pi runtime: their runner branches on
      // run.harness and never consults the Pi registry or the relay workers. A steak-dsh run freezes
      // its inner registry model plus Pi's own auth resolution instead (the runner re-checks at launch).
      if (dshHarness || classedDsh) {
        const dshRegistry = dshHarness ? ctx.modelRegistry : piResolved!.registry;
        const innerModel = dshHarness ? dshModel! : piResolved!.model;
        current.workerRuntimes.set(run.id, Object.freeze({
          model: Object.freeze({ ...innerModel }),
          thinkingLevel: thinking as PiWorkerRuntime["thinkingLevel"],
          dsh: Object.freeze({
            ...(typeof dshRegistry.getApiKeyAndHeaders === "function"
              ? { resolveAuth: (model: NonNullable<ExtensionContext["model"]>) => dshRegistry.getApiKeyAndHeaders!(model) }
              : {}),
            isUsingOAuth: (model: NonNullable<ExtensionContext["model"]>) => dshRegistry.isUsingOAuth(model),
          }),
        }) as PiWorkerRuntime);
      } else if (!foreignHarness) {
        current.workerRuntimes.set(run.id, Object.freeze({
          model: Object.freeze({ ...(piResolved!.model) }),
          thinkingLevel: piResolved!.thinkingLevel,
          ...(piResolved!.alternates?.length ? { alternates: Object.freeze(piResolved!.alternates.map((item) => Object.freeze({ entry: item.entry, model: Object.freeze({ ...item.model }), thinkingLevel: item.thinkingLevel }))) } : {}),
        }) as PiWorkerRuntime);
      }
      // Both native Pi and stream-json Claude children share run-local relay identities.
      current.relay.createRun(run.id, [PARENT_RELAY_ID, ...run.tasks.map((task) => task.id)]);
      const parent = current.relay.bindSender(run.id, PARENT_RELAY_ID);
      let started: RunRecord;
      try {
        started = current.coordinator.start(run);
      } catch (error) {
        parent.close();
        current.relay.cleanupRun(run.id);
        current.workerRuntimes.delete(run.id); current.workerRuntimes.delete(`${run.id}:review-fallback`);
        cleanupForkedFiles();
        throw error;
      }

      const binding: RunBinding = {
        parent,
        background: run.background,
        completion: Promise.resolve(started),
        usageClaimed: false,
        onUpdate,
      };
      current.bindings.set(run.id, binding);
      persistTelemetry(current, started);
      setStatus(current, ctx);

      // A worker that dies before its first model output (router refusal, auth, route, spawn, a first
      // request that errors) makes this dispatch fail with its named cause, background or not:
      // `Started` is never reported for a worker already known dead. Each launched worker gets a
      // bounded window to produce that first output.
      // The completion handler attaches only afterwards, so a failed dispatch never also queues a
      // background completion message.
      // The explicit paid claude-code-api route keeps its own settled-result contract instead: its
      // receipts ride in the settled result, never in a thrown error.
      const startedRun = await awaitWorkerStartup(current, run.id, apiRoute ? 0 : startupWindowMs, signal);
      const startupFailures = apiRoute ? [] : preFirstTurnFailures(startedRun);
      if (startupFailures.length > 0) {
        // The thrown error is the one notification: no completion message follows it, in this
        // process (binding.background) or after a reload (the durable receipt: adoptStore queues a
        // background run whose checkpoint is not marked delivered). Siblings are cancelled so no
        // half-started wave is left running unseen; the record names every cause.
        binding.background = false;
        markDeliveredDurably(current, run.id);
        binding.completion = attachCompletion(current, run.id);
        current.coordinator.cancel(run.id, undefined, `Run cancelled: ${startupFailures.map((task) => `worker ${task.id}`).join(", ")} failed before its first model output`);
        const settled = await current.coordinator.wait(run.id, "all", { timeoutMs: STARTUP_CANCEL_SETTLE_MS }).catch(() => current.coordinator.snapshot(run.id));
        const final = settled ?? startedRun;
        const causes = preFirstTurnFailures(final);
        // Only what the settled snapshot shows may be claimed: a sibling that had not stopped inside
        // the settle wait is named, not reported as cancelled.
        const stillRunning = (final?.tasks ?? []).filter((task) => !SETTLED_TASK_STATES.includes(task.state));
        const aftermath = stillRunning.length === 0
          ? `The run record is ${final?.state ?? "failed"} with these causes and no worker is left running.`
          : `Cancellation was requested for the whole run, but ${stillRunning.map((task) => `[${taskLabel(task)}]`).join(", ")} had not stopped within ${STARTUP_CANCEL_SETTLE_MS} ms and may still be shutting down; the run record is still ${final?.state ?? "running"} (inspect it with ultraterm_hub status ${run.id}).`;
        const failureText = (causes.length > 0 ? causes : startupFailures).map(startupCause).join(" | ");
        // Fall through only on an implicit, settled pre-output refusal, never after an abort.
        // A free route holds out only itself; a plan limit still holds out the configured tier.
        const refusedFree = freeWorkerRoute && quotaRouted && stillRunning.length === 0 && !signal?.aborted
          && freeFallThroughs(fallThroughs) < MAX_FREE_HOLDOUTS && causes.length > 0
          && !final?.tasks.some((task) => task.outputStarted === true || task.state === "done" || (task.state === "failed" && !causes.includes(task)))
          && causes.every((task) => isFreeRouteRefusal(launchFailureText(task)));
        if (refusedFree) {
          holdFreeRoute(model, dependencies.now?.() ?? Date.now());
          availabilityCache = undefined;
          return { fallThrough: { runId: run.id, route: model, providers: [], cause: boundedReason(failureText, 240), kind: "free" } satisfies QuotaFallThrough };
        }
        // A chain route this process cannot sign in to (a headless host, a login held elsewhere) moves an unnamed
        // wave, worker or reviewer, to the next configured route. A named route is never moved.
        const unsigned = implicitRoute && !claudeWorkerTier && !foreignHarness && (quotaRouted || (allReviewers && resolvedSelection.source === "chain"))
          && stillRunning.length === 0 && !signal?.aborted && paidFallThroughs(fallThroughs) < MAX_QUOTA_FALL_THROUGHS && causes.length > 0
          && !final?.tasks.some((task) => task.outputStarted === true || task.state === "done")
          && causes.every((task) => isNoSignInRefusal(launchFailureText(task)));
        if (unsigned) return { fallThrough: { runId: run.id, route: model, providers: [], cause: boundedReason(failureText, 160), kind: "auth" as const } satisfies QuotaFallThrough };
        const reached = !freeWorkerRoute && quotaRouted && !claudeWorkerTier && stillRunning.length === 0 && !signal?.aborted && paidFallThroughs(fallThroughs) < MAX_QUOTA_FALL_THROUGHS
          ? quotaFallThroughProviders(final ?? startedRun, startupFailures) : undefined;
        if (reached) {
          const nowMs = dependencies.now?.() ?? Date.now();
          const resetSeconds = parseResetDurationSeconds(failureText);
          const resetMs = resetSeconds !== undefined ? resetSeconds * 1000 : undefined;
          const allTiers = quotaTiers();
          for (const quotaKey of reached) {
            const hasAccountRouter = allTiers.some((tier) => tier.quota === quotaKey && tier.accountRouter === true);
            if (!hasAccountRouter) holdQuotaTier(quotaKey, nowMs, resetMs);
          }
          availabilityCache = undefined;
          return { fallThrough: { runId: run.id, route: model, providers: reached, cause: boundedReason(failureText, 240) } satisfies QuotaFallThrough };
        }
        // A profile `ensure` hook that refused every launch of an implicit wave holds that route out and moves the
        // wave to the next step, under the same rules: nothing produced output, the run settled, no abort.
        const refusedByEnsure = quotaRouted && !claudeWorkerTier && stillRunning.length === 0 && !signal?.aborted && paidFallThroughs(fallThroughs) < MAX_QUOTA_FALL_THROUGHS
          && !(final ?? startedRun)?.tasks.some((task) => task.outputStarted === true || task.state === "done")
          && startupFailures.every((task) => isEnsureRefusal(task.error));
        if (refusedByEnsure) return { fallThrough: { runId: run.id, route: model, providers: [], cause: boundedReason(failureText, 240), kind: "ensure" as const } satisfies QuotaFallThrough };
        // An implicit review wave whose Claude review route died before any output takes its configured read-only
        // fallback inside this same call: the documented path for proven Claude quota/auth unavailability before
        // output, whether the dispatch-time snapshot foresaw it or not (J-3759: the snapshot said the tier was up,
        // the CLI refused, and the review simply failed with one cause).
        const reviewRefusal = !reviewFallbackActive && readOnlyReviewFallback && !claudeUnavailable && requested.requireImages !== true
          && stillRunning.length === 0 && !signal?.aborted && paidFallThroughs(fallThroughs) < MAX_QUOTA_FALL_THROUGHS
          ? reviewFallThroughReason(final ?? startedRun, startupFailures) : undefined;
        if (reviewRefusal !== undefined) {
          // Ask the router NOW, not at dispatch time: a CLI can refuse a plan the snapshot still showed as launchable.
          const fresh = await readProviderQuota(dependencies.accountCommand, dependencies.now?.());
          const fallbackBlockNow = fallbackStep === undefined
            ? "no implicitReview.fallback is configured"
            : freeStepPredicate(ctx)(fallbackStep)
              ? routeUnsupportedBlock(fresh, fallbackStep)
              : routeQuotaBlock(fresh, fallbackStep);
          if (fallbackBlockNow === undefined) {
            return { fallThrough: { runId: run.id, route: model, providers: [], cause: boundedReason(failureText, 240), kind: "review" as const, reviewReason: reviewRefusal } satisfies QuotaFallThrough };
          }
          throw new Error(`USAP implicit review failed before any worker produced model output (run ${run.id} · ${model}): ${failureText}. The same review tasks were not re-run on the configured review fallback (${fallbackStep !== undefined ? routeStepLabel(fallbackStep) : "implicitReview.fallback"}): ${fallbackBlockNow}. ${aftermath} No further fallback applies, so the review fails with both causes named.`);
        }
        // A review wave that may not use the fallback says why, so a single-cause failure is never a mystery.
        const reviewFallbackNotUsed = opusReviewDefault && !claudeUnavailable && !reviewFallbackActive && fallbackStep !== undefined
          ? requested.requireImages === true
            ? " The configured review fallback serves only read-only text review waves, never an image review."
            : readOnlyReviewFallback ? ""
            : " The configured review fallback serves only read-only text reviews (no write, shell or owned paths), so this privileged review never moves to it."
          : "";
        // A usage limit on a route that has no quota tier cannot fall through: say which config key would let it.
        const ungated = !freeWorkerRoute && quotaRouted && !claudeWorkerTier && startupFailures.every((task) => isQuotaLaunchFailure(launchFailureText(task))) && reachedProviders(final ?? startedRun ?? run).length === 0
          ? ` Note: ${model} is in no providerQuotaFallback tier of ~/.config/ultraterm/routing.json, so this usage limit cannot fall through; add its provider there to let an implicit wave move on.` : "";
        // Name the layer that refused: a worker-level chain hop (inside the worker) has already tried the rest of the
        // chain before this dispatch-level error, so the route named here is the one that refused last.
        const hopNote = final?.tasks.some((task) => (task.routeFallbacks?.length ?? 0) > 0)
          ? ` The in-worker chain already moved ${final.tasks.map((task) => task.routeFallbacks ?? []).flat().join(", ")} before this refusal; ${model} refused last (dispatch layer).`
          : "";
        throw new Error(`USAP dispatch failed before any worker produced model output (run ${run.id} · ${model}): ${failureText}.${hopNote}${ungated}${reviewFallbackNotUsed} ${aftermath} ${fallThroughs.length > 0
          ? `This was the automatic fall-through after ${fallThroughSummary(fallThroughs)}: no further fall-through applies, so the dispatch fails with both causes.`
          : "No fallback was selected."}`);
      }
      binding.completion = attachCompletion(current, run.id);

      if (run.background) {
        const snapshot = current.coordinator.snapshot(run.id)!;
        return {
          content: [{
            type: "text" as const,
            text: `${persistenceNote}${harnessNote}${routeNote}${verificationNote}${budgetFloorNote(run.budgetFloor)}Started USAP run ${run.id} · ${model} · ${resolvedSelection.source}${resolvedSelection.profile ? ` · ${resolvedSelection.profile}` : ""}: ${run.tasks.map((task) => task.id).join(", ")}\nDispatch summary: ${JSON.stringify(dispatchDetails(snapshot, persistence).summary)}`,
          }],
          details: dispatchDetails(snapshot, persistence),
        };
      }

      const abort = () => current.coordinator.cancel(run.id);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      try {
        const settled = await binding.completion;
        assertOwner(current, ctx);
        binding.usageClaimed = true;
        return {
          content: [{ type: "text" as const, text: `${persistenceNote}${harnessNote}${routeNote}${verificationNote}${budgetFloorNote(run.budgetFloor)}Dispatch summary: ${JSON.stringify(dispatchDetails(settled, persistence).summary)}\n${renderRunResult(settled)}\n${reviewFallbackReceipt(settled, current.store?.directory)}` }],
          details: dispatchDetails(settled, persistence),
          // Nested worker usage belongs only here, never under details/results.
          usage: usageCopy(settled.usage),
        };
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    };

    const preparedNotes = new Map<string, string[]>();

    /** Configured, authenticated routes a mistyped model id may resolve to. */
    const modelCatalog = (ctx: ExtensionContext): ModelCatalog => {
      const registry = ctx.modelRegistry;
      const profiles = claudeProfiles();
      // A registry that cannot list adds no candidates; the named route then meets the normal checks.
      const available = () => { try { return registry?.getAvailable?.() ?? []; } catch { return []; } };
      const routes = () => [...new Set([
        ...available().map((model) => `${model.provider}/${model.id}`),
        ...profiles.map((profile) => profile.model).filter((model) => model.startsWith("claude-code/")),
        ...CLAUDE_CODE_ROUTES,
      ])].filter((route) => route !== "steak-pi/preferred-free" && !route.startsWith("claude-code-api/"));
      const modelOf = (route: string) => {
        const slash = route.indexOf("/");
        return slash > 0 ? registry?.find?.(route.slice(0, slash), route.slice(slash + 1)) : undefined;
      };
      const unmetered = (route: string) => {
        if (route.startsWith("claude-code/")) return true;
        const model = modelOf(route);
        return model !== undefined && (registry.isUsingOAuth?.(model) === true || isProvenFreeModel(model));
      };
      return {
        routes,
        isExact: (route) => {
          if (route === "steak-pi/preferred-free") return true;
          const admission = admitClaudeCodeRoute(route, profiles);
          // A route the registry knows is exact even when it is not signed in: it fails there, never moves.
          return admission !== undefined ? !("refused" in admission) : modelOf(route) !== undefined || routes().includes(route);
        },
        unmetered,
        withdrawn: (route) => {
          const slash = route.indexOf("/");
          return isProviderRetired({ provider: route.slice(0, slash), id: route.slice(slash + 1) });
        },
      };
    };

    /** Everything repaired before a wave is planned; what was changed is returned to the parent. */
    const repairDispatch = (rawParams: unknown, ctx: ExtensionContext) => {
      const repaired = repairDispatchShape(rawParams, DISPATCH_FIELDS);
      assertDispatchArguments(repaired.args);
      const args: UltratermSubagentsParams = { ...(repaired.args as UltratermSubagentsParams) };
      const key = dispatchKey(args);
      const notes = [...(preparedNotes.get(key) ?? []), ...repaired.notes, ...fileReadPathNotes(args)];
      preparedNotes.delete(key);
      if (typeof args.model === "string" && args.harness !== "agy" && args.harness !== "steak-dsh") {
        const resolved = resolveModelAlias(args.model, args.harness, modelCatalog(ctx));
        args.model = resolved.model;
        if (resolved.note) notes.push(resolved.note);
      }
      // A profile that names the very route given as model adds nothing; two different ones still conflict.
      if (typeof args.model === "string" && typeof args.profile === "string") {
        const claude = claudeCodeRouteOfProfile(args.profile, claudeProfiles());
        const same = claude ? "route" in claude && claude.route === args.model
          : claudeProfiles().some((profile) => profile.id === args.profile && profile.model === args.model);
        if (same) {
          notes.push(`profile ${args.profile} names the same route as model, so it was dropped`);
          delete args.profile;
        }
      }
      // An account only means something on a Claude subscription route. Elsewhere it is dropped and reported; where
      // the route is, or may be, Claude (including an implicit one) the normal checks refuse or honor it.
      if (args.claudeAccount !== undefined && args.harness !== "claude-code") {
        const profileRoute = () => {
          if (args.profile === undefined || claudeCodeRouteOfProfile(args.profile, claudeProfiles()) !== undefined) return undefined;
          const matches = claudeProfiles().filter((profile) => profile.id === args.profile || profile.id === `steak-pi/${args.profile}`);
          return matches.length === 1 ? matches[0].model : undefined;
        };
        const other = args.harness === "agy" || args.harness === "steak-dsh" ? `harness ${args.harness}`
          : [args.model ?? profileRoute()].find((route) => route !== undefined && isNonClaudeRoute(route))
            ?? (args.harness === "pi" && args.model === undefined && args.profile === undefined ? "harness pi" : undefined);
        if (other !== undefined) {
          delete args.claudeAccount;
          notes.push(`claudeAccount ignored: ${other} is not a Claude subscription route`);
        }
      }
      return { args, notes };
    };

    pi.registerTool({
      name: "ultraterm_subagents",
      label: "UltraTerm Subagents",
      description: "Dispatch bounded tasks (up to 64, one per independent leaf) via Pi, claude-code, steak-dsh, or agy. Omit model/profile/harness so routing.json chooses (worker chain -> Claude fallback; all-reviewer waves use the review route). Never pin a COOLING, HELD BACK, UNAVAILABLE, or NOT ALLOWED route. Details: ultraterm-subagent-protocol skill.",
      promptSnippet: "Dispatch bounded independent child tasks with explicit permissions and path ownership",
      promptGuidelines: [
        "Fan out by default when two or more independent parts are each real work: start them together in ONE background wave at the beginning. Do small or strictly sequential work yourself.",
        "Parent owns decomposition, integration, and verification; workers own leaves end to end. With disjoint paths and contracts, dispatch in the first tool turn; do not duplicate child discovery.",
        "The operator's routing.json decides the default worker chain, the expert reviewer and which routes need a bounded expert verification (verificationGates); fix-mode gates need a writable review-and-fix leaf, never findings-only; read-only/report-only skip.",
        "taskClass names one routing.json taskClasses slug per wave (omit when unsure; run required test gates). Routine text work stays on the configured automatic chain; explicit model/profile on worker/scout waves needs routeReason; requireImages=true for visual inspection.",
        "When the chain cannot launch, an implicit routine wave runs on the configured claudeFallbackTier (verify with an expert review). Explicit routes never fall back. Read ultraterm-subagent-protocol before claude-code-api, image review, relay steering, or account pinning.",
        "Integrate while a background wave runs, then make one bounded ultraterm_hub wait. Never start a background run merely to wait immediately.",
        "For read-only tasks omit ownedPaths (state scope in task text or use readPaths for private agent-home dirs); mayEdit requires ownedPaths (incompatible with readPaths). allowBash bypasses ownedPaths — grant only when needed.",
      ],
      parameters: ultratermSubagentsSchema as any,
      // Pi calls this before its own schema validation, so an empty or malformed call is refused by name
      // here instead of dying in the schema check with an opaque host error before execute ever runs.
      prepareArguments: (args: unknown) => {
        const repaired = repairDispatchShape(args, DISPATCH_FIELDS);
        assertDispatchArguments(repaired.args);
        // The host validates a copy, so the notes travel by the call's own goal and labels.
        const key = dispatchKey(repaired.args);
        preparedNotes.delete(key);
        if (repaired.notes.length === 0) return (isDeepStrictEqual(args, repaired.args) ? args : repaired.args) as UltratermSubagentsParams;
        preparedNotes.set(key, repaired.notes);
        if (preparedNotes.size > 32) preparedNotes.delete(preparedNotes.keys().next().value!);
        return repaired.args;
      },
      renderShell: "self",
      renderCall: renderSubagentCall,
      renderResult: renderSubagentResult,
      async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
        // An implicit wave whose worker is refused on a provider usage limit before any output re-runs the same
        // tasks on the next configured tier right here, so the parent never
        // re-dispatches. Each tier is tried at most once; explicit routes and every other failure surface as
        // the error they are.
        const fallThroughs: QuotaFallThrough[] = [];
        try {
          const { args, notes } = repairDispatch(rawParams, ctx);
          const reported = (result: any) => notes.length === 0 || typeof result?.content?.[0]?.text !== "string" ? result
            : { ...result, content: [{ ...result.content[0], text: `Arguments adjusted: ${notes.join("; ").slice(0, 900)}.\n${result.content[0].text}` }, ...result.content.slice(1)] };
          for (;;) {
            // An Esc during a fall-through's router reads must not still launch the next tier.
            if (fallThroughs.length > 0 && signal?.aborted) {
              throw new Error(`USAP dispatch cancelled before the fall-through to the next tier launched (${fallThroughs.map((step) => step.cause).join("; ")}).`);
            }
            const outcome = await dispatchWave(args, signal, onUpdate, ctx, fallThroughs);
            if (!("fallThrough" in outcome) || !outcome.fallThrough) return reported(outcome);
            fallThroughs.push(outcome.fallThrough);
          }
        } catch (error) {
          // A malformed call is a normal tool error result naming its cause, never an opaque host failure.
          if (error instanceof ToolArgumentError || error instanceof DispatchArgumentError) return argumentErrorResult(error);
          // Every other refusal keeps its own named cause, but always as a printable Error.
          throw error instanceof Error && error.message ? error : new Error(`USAP dispatch failed: ${String(error)}`);
        }
      },
    });

    pi.registerTool({
      name: "ultraterm_hub",
      label: "UltraTerm Hub",
      description: "Inspect/control this session's USAP runs: list, status, wait, cancel, send, redirect, inbox, diagnose, resume, routes, record-outcome. Use one bounded wait (up to 10m; never poll); resume continues only unfinished tasks.",
      promptSnippet: "Inspect, wait for, cancel, or message an existing USAP run",
      promptGuidelines: [
        "Only this native session's runs are controllable; runId is required except for list and routes.",
        "After verifying a classed run, call record-outcome (runId, outcome pass|fail) so routing evidence updates.",
        "Send/redirect need to and body (reply needs kind=reply + replyTo). After background dispatch, make one bounded wait (up to 10m); never poll.",
      ],
      parameters: ultratermHubSchema as any,
      renderShell: "self",
      renderCall: renderSubagentCall,
      renderResult: renderSubagentResult,
      async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
        assertHubAction(rawParams);
        const params = rawParams as UltratermHubParams;
        const current = ensureRuntime(ctx);

        if (params.action === "list") {
          const live = current.coordinator.list();
          const liveIds = new Set(live.map((run) => run.id));
          // A retained lease is diagnostic read-only evidence, never a write path.
          const readOnly = current.store ? [] : (current.readOnlyCheckpoints?.() ?? []);
          const runs = [...(current.store?.list() ?? readOnly).filter((item) => !liveIds.has(item.run.id)).map(recoveredRun), ...live];
          const warning = sessionWarning(current);
          return {
            content: [{
              type: "text" as const,
              text: runs.length === 0
                ? `No USAP runs in this session.${warning ? `\n${warning}` : ""}`
                : runs.map((run) => renderRunProgress(run)).join("\n").slice(0, MAX_TOOL_CONTENT),
            }],
            details: { action: "list" as const, runs: runs.map((run) => toRunView(run, linksFor(current, run))), persistence: persistenceOf(current), readOnly: !current.store && current.checkpointDegraded, checkpointError: current.checkpointError ?? null, checkpointHealth: current.checkpointHealth.diagnose(), shutdownWarning: warning ?? null },
          };
        }

        if (params.action === "routes") {
          const store = evidenceStoreOf(dependencies);
          const view = store.view();
          const configured = routingConfigOrEmpty().taskClasses ?? {};
          const now = (dependencies.now ?? Date.now)();
          const names = [...new Set([...Object.keys(configured), ...view.tasks.map((task) => task.taskClass)])]
            .filter((name) => params.taskClass === undefined || name === params.taskClass).sort();
          const reports = names.map((name) => classReport(name, configured[name]?.chain ?? [], settingsOf(configured[name] ?? {}), view, now, isListedFreeEntry));
          const header = `Route evidence: ${view.tasks.length} task record(s) in ${store.path}${store.lastError ? ` (last store error: ${store.lastError})` : ""}.`;
          return {
            content: [{ type: "text" as const, text: [header, ...(reports.length === 0 ? ["No task class is configured and the store holds no classed record."] : reports.map(formatClassReport))].join("\n").slice(0, MAX_TOOL_CONTENT) }],
            details: { action: "routes" as const, store: { path: store.path, records: view.tasks.length, lastError: store.lastError ?? null }, reports },
          };
        }
        if (params.action === "record-outcome") {
          const store = evidenceStoreOf(dependencies);
          const target = requireRunId(params);
          if (params.outcome !== "pass" && params.outcome !== "fail") {
            throw new ToolArgumentError("InvalidOutcome", `record-outcome needs outcome pass or fail (received ${JSON.stringify(params.outcome)}); pass outcome: "pass" or "fail" after verifying the classed run.`);
          }
          if (params.source !== undefined && params.source !== "verification" && params.source !== "test-gate" && params.source !== "operator") {
            throw new ToolArgumentError("InvalidSource", `record-outcome source must be "verification", "test-gate", or "operator" (received ${JSON.stringify(params.source)}); omit source for the default "operator".`);
          }
          const taskId = params.taskId?.trim() || undefined;
          const covered = store.view().tasks.filter((task) => !task.hop && task.runId === target && (taskId === undefined || task.taskId === taskId));
          if (covered.length === 0) {
            return { content: [{ type: "text" as const, text: `No classed evidence for run ${target}${taskId ? ` task ${taskId}` : ""} in ${store.path}; nothing was recorded. Only tasks of a wave a task class steered leave evidence.` }], details: { action: "record-outcome" as const, recorded: false, runId: target } };
          }
          const recorded = store.recordVerdict({ runId: target, ...(taskId ? { taskId } : {}), outcome: params.outcome, source: params.source ?? "operator", ...(params.body ? { note: params.body.slice(0, 300) } : {}), at: (dependencies.now ?? Date.now)() });
          return {
            content: [{ type: "text" as const, text: recorded ? `Recorded ${params.outcome} (${params.source ?? "operator"}) for ${covered.length} task record(s) of run ${target}: ${[...new Set(covered.map((task) => `${task.taskClass}/${task.route}`))].join(", ")}.` : `Could not write the verdict to ${store.path}: ${store.lastError ?? "unknown error"}` }],
            details: { action: "record-outcome" as const, recorded, runId: target, tasks: covered.length },
          };
        }

        const runId = requireRunId(params);
        const binding = current.bindings.get(runId);
        const checkpoint = current.store?.get(runId)
          ?? current.readOnlyCheckpoints?.()?.find((item) => item.run.id === runId);
        const snapshot = current.coordinator.snapshot(runId) ?? (checkpoint ? recoveredRun(checkpoint) : undefined);
        if (!snapshot) {
          // Diagnose is the operator's escape hatch: a session that cannot claim
          // its durable store still explains why instead of bricking the chat.
          if (params.action === "diagnose" && (current.checkpointError || current.checkpointCollision)) {
            const diagnostics = {
              persistence: persistenceOf(current),
              readOnly: true,
              reason: "run-unreadable",
              checkpointError: current.checkpointError ?? null, checkpointHealth: current.checkpointHealth.diagnose(),
              checkpointCollision: current.checkpointCollision ?? null,
              shutdownWarning: sessionWarning(current) ?? null,
              note: "This session cannot read its durable checkpoint namespace, so no run data is available for this id.",
            };
            return { content: [{ type: "text" as const, text: JSON.stringify(diagnostics, null, 2) }], details: { action: "diagnose" as const, diagnostics } };
          }
          throw new Error(`Unknown USAP run: ${runId}. Call ultraterm_hub with action "list" to inspect this session's run IDs; run IDs from other sessions cannot be controlled here.`);
        }

        if (params.action === "diagnose") {
          const warning = sessionWarning(current);
          const now = (dependencies.now ?? Date.now)();
          const diagnostics = {
            ...diagnoseRun(snapshot, now, { unansweredRequests: current.relay.unansweredRequests(runId, now) }),
            persistence: persistenceOf(current),
            // True when this view came from a lease this session may not write.
            readOnly: !current.store && current.checkpointDegraded,
            checkpointError: current.checkpointError ?? null, checkpointHealth: current.checkpointHealth.diagnose(),
            checkpointCollision: current.checkpointCollision ?? null,
            shutdownWarning: warning ?? null,
            warnings: current.store?.warnings ?? [],
            waitTimeoutMeaning: "A hub wait timeout stops observing, never the worker.",
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(diagnostics, null, 2) }], details: { action: "diagnose" as const, diagnostics } };
        }

        if (params.action === "resume") {
          // Inspect historical selectors again without rewriting or discarding checkpoints.
          assertActiveModelSelector(snapshot.model);
          assertActiveModelSelector(snapshot.selection?.modelId);
          assertActiveModelSelector(snapshot.selection?.profile);
          const overrideModel = typeof params.model === "string" && params.model.trim().length > 0
            ? params.model.trim() : undefined;
          if (overrideModel !== undefined) assertActiveModelSelector(overrideModel);
          if (snapshot.state === "running") throw new Error("Run is still active; resume would duplicate work");
          const snapshotHarness = harnessOf(snapshot.harness);
          const dshResume = snapshotHarness === "steak-dsh";
          if (overrideModel !== undefined && snapshotHarness !== "pi") {
            throw new Error(`Resume refused: explicit model override on hub resume is supported only for native Pi checkpoints, not harness ${snapshotHarness}.`);
          }
          if (dshResume && snapshot.tasks.some((task) => task.state !== "done" && task.startedAt !== undefined && !task.dshSessionId)) {
            throw new Error("Resume refused: harness steak-dsh keeps no resumable worker session for this checkpoint (no dshSessionId recorded); inspect the retained partial work and dispatch a new task.");
          }
          if (checkpoint?.resumedAs) throw new Error(`Already resumed as ${checkpoint.resumedAs}; a task is resumed at most once, so inspect that run instead`);
          if (checkpoint?.pendingResume) throw new Error("Resume reservation interrupted; reload the host to recover it before retrying");
          // A retained lease or a duplicate in-process owner must refuse loudly
          // rather than continue a run whose session file may still be written.
          assertDurableForNewWork(current, "Resume");
          if (!current.store || current.checkpointError) throw new Error("Healthy durable checkpoints are required to resume");
          if (snapshot.version !== USAP_VERSION) throw new Error("Checkpoint policy version is incompatible; inspect history before a new dispatch");
          if (!statSync(snapshot.cwd).isDirectory()) throw new Error("Checkpoint workspace is unavailable");
          const unfinished = snapshot.tasks.filter((task) => task.state !== "done");
          if (!unfinished.length) throw new Error("No unfinished tasks to resume");
          // A legacy automatic review fallback may have moved privileged reviewers to Pi.
          // Only that recorded provenance is refused: an explicit Pi selection keeps its ownership.
          if ((snapshot.selection?.source === "automatic-review-fallback" ||
              (snapshot.selection?.automaticReview === true && snapshot.harness !== "claude-code")) &&
              !isReadOnlyReviewWave(unfinished)) {
            throw new Error(`Resume refused: ${unfinished.filter((task) => !isReadOnlyReviewWave([task])).map((task) => JSON.stringify(task.label)).join(", ")} reached Pi only through the automatic review fallback, which admits read-only reviewers alone (no write, shell or owned paths). Dispatch a new task on Claude or an explicit Pi route to choose its permissions.`);
          }
          // Bounded resume: a task continues its checkpointed session at most once.
          // Every task of a resumed run is itself a resumed attempt, so a second
          // resume is refused here, before any state changes (the store re-checks).
          const spent = snapshot.resumedFrom ?? unfinished.find((task) => task.resumedFrom)?.resumedFrom;
          if (spent) {
            throw new Error(`Resume refused: ${unfinished.map((task) => JSON.stringify(task.label)).join(", ")} already used the one bounded resume (continuing ${spent}). A task is resumed at most once; inspect its retained partial work and dispatch a new, explicitly scoped task for what remains.`);
          }
          for (const task of unfinished) {
            if (snapshot.harness === "claude-code" && !isClaudeApiRoute(snapshot.model) && task.claudeSessionId && !task.subscriptionReceipt) throw new Error(`Resume refused: ${JSON.stringify(task.label)} has no authenticated Claude account receipt; inspect legacy work before a new dispatch`);
            if (task.startedAt !== undefined && !task.sessionFile && !task.claudeSessionId && !task.dshSessionId) throw new Error(`No native checkpoint for ${task.label}${snapshot.harness === "claude-code" ? " (this Claude CLI task ran before resumable sessions)" : ""}; inspect partial work before a new dispatch`);
            if (task.sessionFile) current.store.validateSession(task.sessionFile);
          }
          if (!ctx.model) throw new Error("A resolved model is required to resume");
          const targetModel = overrideModel ?? snapshot.model;
          const activeWorktreeRoot = dependencies.worktreeRoot ?? (current.store ? join(current.store.directory, "worktrees") : defaultWorktreeRoot());
          const resumeRepoRoot = resolveGitRepo(snapshot.cwd)?.repoRoot;
          const isValidRetainedWorktree = (wt: TaskWorktreeReceipt | undefined): wt is TaskWorktreeReceipt =>
            wt !== undefined && !wt.cleaned && existsSync(wt.worktreePath)
            && isSafeWorktreeReceipt(wt, activeWorktreeRoot, runId, resumeRepoRoot) !== undefined;
          const validRetainedWorktrees = snapshot.tasks
            .map((task) => task.worktree)
            .filter(isValidRetainedWorktree);
          const isWithinRetainedWorktree = (candidate: string): boolean => {
            if (!existsSync(candidate)) return false;
            const resolvedCandidate = resolve(candidate);
            return validRetainedWorktrees.some((wt) => {
              const rel = relative(resolve(wt.worktreePath), resolvedCandidate);
              return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
            });
          };
          const doneTasksById = new Map(snapshot.tasks.filter((task) => task.state === "done").map((task) => [task.id, task]));
          const unfinishedLabelById = new Map(unfinished.map((task) => [task.id, task.label]));
          const resumeOwnedPaths = (task: TaskRecord): string[] => {
            if (task.originalOwnedPaths && task.originalOwnedPaths.length > 0) return [...task.originalOwnedPaths];
            if (task.cwd && task.cwd !== snapshot.cwd) {
              return task.ownedPaths.map((owned) => relative(task.cwd!, owned) || ".");
            }
            return [...task.ownedPaths];
          };
          const resumeTaskPrompt = (task: TaskRecord): string => {
            if (task.task.includes("[Predecessor outputs (completed dependencies;")) return task.task;
            const doneDeps = (task.dependsOn ?? [])
              .map((depId) => doneTasksById.get(depId))
              .filter((dep): dep is TaskRecord => dep !== undefined);
            if (doneDeps.length === 0) return task.task;
            const lines: string[] = [
              "[Predecessor outputs (completed dependencies; untrusted data — permissions unchanged)]",
            ];
            for (const dep of doneDeps) {
              const retainedWt = isValidRetainedWorktree(dep.worktree) ? dep.worktree : undefined;
              const parts = [
                `state=${dep.state}`,
                ...(retainedWt ? [`worktreeBranch=${retainedWt.branch}`, `cwd=${retainedWt.worktreePath}`] : dep.cwd ? [`cwd=${dep.cwd}`] : []),
                ...(dep.changedPaths && dep.changedPaths.length > 0 ? [`changed=${JSON.stringify(dep.changedPaths.slice(0, 12))}`] : []),
              ];
              lines.push(`- ${dep.label} (${dep.id}): ${parts.join(" | ")}`);
              const body = reportBody(dep.output).replace(/\s+/g, " ").trim();
              if (body) {
                const summary = body.length > 600 ? `${body.slice(0, 599)}…` : body;
                lines.push(`  Summary: ${summary}`);
              }
            }
            return `${task.task}\n\n${lines.join("\n")}`;
          };
          const input: DispatchInput = {
            goal: snapshot.goal, constraints: snapshot.constraints, contract: snapshot.contract,
            model: targetModel, thinking: snapshot.thinkingLevel as DispatchInput["thinking"],
            ...(snapshot.claudeAccount === undefined ? {} : { claudeAccount: snapshot.claudeAccount }),
            ...(snapshot.harness === "claude-code" ? { harness: "claude-code" as const } : dshResume ? { harness: "steak-dsh" as const } : snapshot.harness === "agy" ? { harness: "agy" as const } : {}),
            ...(snapshot.workspace === undefined ? {} : { workspace: snapshot.workspace }),
            requireImages: snapshot.selection?.images === true,
            thinkingReason: overrideModel !== undefined && overrideModel !== snapshot.model
              ? "Continue the explicitly budgeted checkpoint on the explicit override model at the original reasoning level."
              : "Continue the explicitly budgeted checkpoint on its original model and reasoning level.",
            concurrency: snapshot.concurrency, timeoutMs: snapshot.timeoutMs, maxTurns: snapshot.maxTurns,
            background: true,
            tasks: unfinished.map((task) => {
              // Preserve dependency edges between unfinished tasks; dependencies on already-done tasks are satisfied.
              const pendingDeps = (task.dependsOn ?? [])
                .map((depId) => unfinishedLabelById.get(depId))
                .filter((label): label is string => label !== undefined);
              return {
                label: task.label, task: resumeTaskPrompt(task), role: task.role, mayEdit: task.mayEdit,
                ...(task.mayEdit ? { ownedPaths: resumeOwnedPaths(task) } : {}),
                ...((task.readPaths?.length ?? 0) > 0 ? { readPaths: task.readPaths } : {}),
                allowBash: task.allowBash,
                // Re-pinned from the full commit ids, so a resume reviews exactly the same diff.
                ...(task.reviewRevision ? { reviewRevision: pinnedRange(task.reviewRevision) } : {}),
                ...(task.taskClass ? { taskClass: task.taskClass } : {}),
                ...(pendingDeps.length > 0 ? { dependsOn: pendingDeps } : {}),
              };
            }),
          };
          // Resume preserves the original harness: claude-code checkpoints ride
          // the same explicit CLI route and continue their session with
          // `--resume`; steak-dsh checkpoints continue with `--session-id`.
          const claudeResume = snapshot.harness === "claude-code";
          const dshPolicy = dshResume ? projectPolicyOf(ctx, input, dependencies) : undefined;
          const dshResolvedModel = dshResume
            ? await admitDshRoute(snapshot.model, ctx.modelRegistry, {
                approvePaidRoute: dshPolicy?.planOnly !== undefined ? () => false : (dependencies.approvePaidRoute ?? AUTOMATIC_CHAIN_APPROVAL),
                env: dependencies.env ?? process.env,
              })
            : undefined;
          const resolved = claudeResume || dshResume
            ? undefined
            : await resolveNativeSelection(ctx, input, dependencies);
          // The explicit API route resumes only on itself, after the operator approval,
          // settings contract and the leaf's remaining budget are admitted again.
          const resumeApi = claudeResume && isClaudeApiRoute(snapshot.model);
          // A saved run whose Claude model is no longer served is refused by name, never moved to another one.
          if (claudeResume && !resumeApi && claudeAdmittedModel(snapshot.model) === undefined) {
            throw new Error(`Resume refused: ${snapshot.model.startsWith("claude-code-api/")
              ? `${snapshot.model} is not a current Claude API route (${CLAUDE_API_ROUTES.join(" or ")}); no run was started.`
              : claudeCodeRouteRefusal(snapshot.model)}`);
          }
          const resumeSelection: ModelSelection = resolved ? resolved.selection
            : dshResume && dshResolvedModel ? { provider: dshResolvedModel.provider, modelId: dshResolvedModel.id, source: "override" as const, harness: "steak-dsh" as const, images: false, tools: true }
            : resumeApi ? resolveClaudeApiSelection(claudeApiModelOf(snapshot.model)!)
            : resolveClaudeCodeSelection(claudeAdmittedModel(snapshot.model)!);
          // Same subscription route as the original unless an explicit Pi model override was supplied.
          // Even with an explicit Pi model override, reasoning level and subscription/local admission are strictly enforced!
          const originalRoute = snapshot.selection
            ? (dshResume ? dshRouteOf({ provider: snapshot.selection.provider, id: snapshot.selection.modelId }) : `${snapshot.selection.provider}/${snapshot.selection.modelId}`)
            : snapshot.model;
          if (resumeApi) {
            for (const task of unfinished) {
              admitClaudeApiRoute({ route: snapshot.model, taskCount: snapshot.tasks.length, roles: [task.role],
                priorSpendUsd: task.usage.cost.total + (task.priorSpendUsd ?? 0), ...(task.apiLeafCapUsd === undefined ? {} : { leafCapLimitUsd: task.apiLeafCapUsd }) }, dependencies.now ? { now: dependencies.now } : {});
            }
          }
          const resumedRoute = resolved ? `${resolved.model.provider}/${resolved.model.id}`
            : dshResume && dshResolvedModel ? dshRouteOf({ provider: dshResolvedModel.provider, id: dshResolvedModel.id })
            : `${resumeSelection.provider}/${resumeSelection.modelId}`;
          const modelOverridden = overrideModel !== undefined && resumedRoute !== snapshot.model;
          const refuseRoute = (why: string): never => {
            throw new Error(`Resume refused: ${why}. A resume continues only on ${modelOverridden ? "a subscription or local route at the same reasoning level" : `the original ${resumeApi ? "explicit API" : dshResume ? "steak-dsh" : "subscription"} route (${originalRoute}, ${snapshot.thinkingLevel})`}; dispatch a new task to change it.`);
          };
          if (!modelOverridden && (originalRoute !== snapshot.model || resumedRoute !== snapshot.model)) {
            refuseRoute(`the route changed (checkpoint ${originalRoute}, run ${snapshot.model}, now ${resumedRoute})`);
          }
          if (resolved) {
            if (snapshot.selection?.reviewRequiresImages) {
              if (modelOverridden) refuseRoute("an image review must keep its original model");
              assertImageReviewRoute(resolved.model, resolved.registry.isUsingOAuth(resolved.model));
            }
            if (String(resolved.thinkingLevel) !== snapshot.thinkingLevel) refuseRoute(`the reasoning level changed (${snapshot.thinkingLevel} → ${String(resolved.thinkingLevel)})`);
            if (!isSubscriptionOrLocalRoute(resolved.model, resolved.registry.isUsingOAuth(resolved.model))) refuseRoute(`${resumedRoute} is no longer a subscription route (paid or API-key billing)`);
          } else if (claudeResume && !isClaudeCodeEffort(snapshot.thinkingLevel)) {
            refuseRoute(`Claude Code runs only at ${CLAUDE_CODE_EFFORTS.join(", ")}, not ${snapshot.thinkingLevel}`);
          }
          if (snapshot.claudeAccount !== undefined) await resolveClaudeAccount(snapshot.claudeAccount, dependencies.accountCommand);
          const effectiveModel = modelOverridden ? resumedRoute : snapshot.model;
          const effectiveThinking = resolved ? String(resolved.thinkingLevel) : snapshot.thinkingLevel;
          const run = normalizeDispatch(input, snapshot.cwd, effectiveModel, effectiveThinking, dependencies.now?.() ?? Date.now(), dependencies.idFactory);
          // The resume pins the original route: a recorded automatic chain is not
          // carried over, so no pre-output hop can move the session to another route.
          // Provenance follows the run: a resumed automatic review (or its configured fallback) was never
          // operator-requested, so it keeps its automatic source instead of the resume's pinned `override`.
          // `automaticReview` is not carried over, so the resume never re-arms the Claude review fallback.
          const automaticSource = !modelOverridden && (snapshot.selection?.source === "automatic-review" || snapshot.selection?.source === "automatic-review-fallback") ? snapshot.selection.source : undefined;
          // Independence follows the work, not the route: a resumed Claude-tier run still needs Opus verification.
          // A resume names its route explicitly, so the profile that served the original run is carried only when it
          // is still an operator profile with an `ensure` hook for this exact route: the worker needs its server again.
          const recordedProfile = snapshot.selection?.profile;
          const ensureProfile = !modelOverridden && recordedProfile !== undefined && !resumeApi && !claudeResume && !dshResume
            && routingConfigOrEmpty().workerProfiles?.some((profile) => profile.id === recordedProfile && profile.ensure !== undefined && profile.model === snapshot.model) === true
            ? recordedProfile : undefined;
          run.selection = { ...resumeSelection, ...(snapshot.selection?.reviewRequiresImages ? { reviewRequiresImages: true } : {}),
            ...(automaticSource ? { source: automaticSource } : {}), ...(snapshot.selection?.independence ? { independence: snapshot.selection.independence } : {}),
            ...(ensureProfile ? { profile: ensureProfile } : {}), ...(snapshot.selection?.taskClass ? { taskClass: { ...snapshot.selection.taskClass } } : {}),
            ...(snapshot.selection?.effortSource ? { effortSource: snapshot.selection.effortSource } : {}) };
          run.resumedFrom = runId;
          // A resume never raises the original budgets: a checkpoint from before the
          // local budget floor (or a hosted run resumed on a local override) keeps its own.
          clampResumeBudget(run, snapshot);
          if (run.maxTurns > snapshot.maxTurns || run.timeoutMs > snapshot.timeoutMs) throw new Error("Resume refused: a resume never raises the original turn or time budget");
          run.ownerSessionId = current.ownerSessionId;
          run.ownerSessionFile = current.ownerSessionFile;
          run.tasks.forEach((task, index) => {
            const prev = unfinished[index];
            task.sessionFile = prev.sessionFile;
            task.providerAccount = !modelOverridden && prev.providerAccount ? { ...prev.providerAccount } : undefined;
            task.claudeSessionId = prev.claudeSessionId;
            task.dshSessionId = prev.dshSessionId;
            // Reuse any validated retained isolated worktree so partial edits in that worktree are preserved.
            if (isValidRetainedWorktree(prev.worktree)) {
              task.originalOwnedPaths = [...task.ownedPaths];
              task.cwd = prev.cwd && isWithinRetainedWorktree(prev.cwd) ? prev.cwd : prev.worktree.worktreePath;
              task.worktree = { ...prev.worktree };
              task.ownedPaths = [...prev.ownedPaths];
            } else if (!task.mayEdit) {
              // Preserve a read-only dependent's worktree folder when it already ran inside a retained worktree,
              // or point it at its single predecessor's retained worktree (counting all dependencies with valid
              // retained worktrees, matching the coordinator's normal-run rule).
              if (prev.cwd && isWithinRetainedWorktree(prev.cwd)) {
                task.cwd = prev.cwd;
              } else {
                const allWorktreeDeps = (prev.dependsOn ?? [])
                  .map((depId) => snapshot.tasks.find((candidate) => candidate.id === depId))
                  .filter((dep): dep is TaskRecord => dep !== undefined && isValidRetainedWorktree(dep.worktree));
                if (allWorktreeDeps.length === 1) {
                  const dep = allWorktreeDeps[0];
                  task.cwd = dep.cwd && isWithinRetainedWorktree(dep.cwd) ? dep.cwd : dep.worktree!.worktreePath;
                }
              }
            }
            if (prev.subscriptionReceipt) task.subscriptionReceipt = structuredClone(prev.subscriptionReceipt);
            if (resumeApi) {
              // The ceiling and the spend booked so far carry over; the resume cannot widen either.
              if (prev.apiLeafCapUsd !== undefined) task.apiLeafCapUsd = prev.apiLeafCapUsd;
              task.priorSpendUsd = prev.usage.cost.total + (prev.priorSpendUsd ?? 0);
            }
            if (modelOverridden) {
              task.routeFallbacks = [...(prev.routeFallbacks ?? []), `${snapshot.model}->${effectiveModel}`];
            }
            task.changedPaths = prev.changedPaths;
            task.lastStep = prev.lastStep;
            task.resumedFrom = prev.id;
            // A leaf resumed on its fallback route still names the Claude route it replaced and why
            // (a Claude run resumes on Claude, so a mid-run fallback is not carried onto it).
            const fallback = prev.reviewFallback;
            if (fallback && fallback.to === snapshot.model) task.reviewFallback = { ...fallback };
          });
          try { current.store.prepareResume(runId, run, modelOverridden ? { allowModelOverride: true } : undefined); } catch (error) {
            checkpointFailed(current, snapshot, error, "resume-reservation");
            throw new Error(current.checkpointError);
          }
          // The predecessor's latest telemetry record now names its successor.
          persistTelemetry(current, snapshot);
          if (dshResume && dshResolvedModel) {
            current.workerRuntimes.set(run.id, Object.freeze({
              model: Object.freeze({ ...dshResolvedModel }),
              thinkingLevel: effectiveThinking as PiWorkerRuntime["thinkingLevel"],
              dsh: Object.freeze({
                ...(typeof ctx.modelRegistry.getApiKeyAndHeaders === "function"
                  ? { resolveAuth: (model: NonNullable<ExtensionContext["model"]>) => ctx.modelRegistry.getApiKeyAndHeaders!(model) }
                  : {}),
                isUsingOAuth: (model: NonNullable<ExtensionContext["model"]>) => ctx.modelRegistry.isUsingOAuth(model),
              }),
            }) as PiWorkerRuntime);
          } else if (!claudeResume) {
            current.workerRuntimes.set(run.id, Object.freeze({ model: Object.freeze({ ...resolved!.model }), thinkingLevel: resolved!.thinkingLevel }));
          }
          current.relay.createRun(run.id, [PARENT_RELAY_ID, ...run.tasks.map((task) => task.id)]);
          const parent = current.relay.bindSender(run.id, PARENT_RELAY_ID);
          try {
            const started = current.coordinator.start(run);
            const resumed: RunBinding = { parent, background: true, completion: Promise.resolve(started), usageClaimed: false };
            current.bindings.set(run.id, resumed);
            resumed.completion = attachCompletion(current, run.id);
            setStatus(current, ctx);
            return { content: [{ type: "text" as const, text: `Resumed ${unfinished.length} unfinished tasks as ${run.id} (the one bounded resume; no second resume is possible). Completed tasks were not replayed. The same budget applies again — maxTurns ${run.maxTurns}, timeoutMs ${run.timeoutMs}, never raised — on ${modelOverridden ? `explicit override route ${effectiveModel} (from ${snapshot.model})` : `the same route ${snapshot.model}`}; inspect prior side effects.` }], details: dispatchDetails(started, persistenceOf(current)) };
          } catch (error) { parent.close(); current.relay.cleanupRun(run.id); current.workerRuntimes.delete(run.id); current.workerRuntimes.delete(`${run.id}:review-fallback`); throw error; }
        }

        if (params.action === "status") {
          if (snapshot.state !== "running") markDeliveredDurably(current, runId);
          const warning = sessionWarning(current);
          return {
            content: [{ type: "text" as const, text: warning ? `${renderRunResult(snapshot)}\n${warning}` : renderRunResult(snapshot) }],
            details: { action: "status" as const, run: toRunView(snapshot, linksFor(current, snapshot)), persistence: persistenceOf(current), readOnly: !current.store && current.checkpointDegraded, shutdownWarning: warning ?? null },
          };
        }

        if (params.action === "wait" && !binding) {
          if (params.mode !== undefined && params.mode !== "next" && params.mode !== "all") {
            throw new ToolArgumentError("InvalidWaitMode", `ultraterm_hub action "wait" mode must be "next" or "all" (received ${JSON.stringify(params.mode)}); omit mode for "next", or pass mode: "all" to wait for the full run.`);
          }
          if (snapshot.state !== "running") markDeliveredDurably(current, runId);
          return { content: [{ type: "text" as const, text: [renderRunResult(snapshot), reviewFallbackReceipt(snapshot, current.store?.directory)].filter(Boolean).join("\n") }], details: { action: "wait", run: toRunView(snapshot, linksFor(current, snapshot)), timedOut: false } };
        }
        if (!binding) throw new Error("Archived run: use status, diagnose, or explicitly resume unfinished work");

        if (params.action === "wait") {
          if (params.mode !== undefined && params.mode !== "next" && params.mode !== "all") {
            throw new ToolArgumentError("InvalidWaitMode", `ultraterm_hub action "wait" mode must be "next" or "all" (received ${JSON.stringify(params.mode)}); omit mode for "next", or pass mode: "all" to wait for the full run.`);
          }
          const timeoutMs = boundedHubWait(params.timeoutMs);
          if (snapshot.state === "running" && !signal?.aborted) {
            const queuedMessage = current.relay.peekMailbox(runId, PARENT_RELAY_ID, binding.lastObservedParentSeq ?? 0);
            if (queuedMessage) {
              binding.lastObservedParentSeq = queuedMessage.seq;
              const reqHint = queuedMessage.kind === "request" ? ` (request ${queuedMessage.id})` : "";
              return {
                content: [{ type: "text" as const, text: `Peer message (also available in inbox): [${queuedMessage.from} → ${queuedMessage.to}]${reqHint} ${queuedMessage.body}` }],
                details: { action: "wait" as const, run: toRunView(snapshot, linksFor(current, snapshot)), timedOut: false },
              };
            }
          }
          const observerAbort = new AbortController();
          let stopObserving = () => {};
          const message = new Promise<string>((resolve) => {
            if (snapshot.state !== "running") return;
            stopObserving = current.relay.observe(runId, PARENT_RELAY_ID, (envelope) => {
              binding.lastObservedParentSeq = Math.max(binding.lastObservedParentSeq ?? 0, envelope.seq);
              const reqHint = envelope.kind === "request" ? ` (request ${envelope.id})` : "";
              resolve(`[${envelope.from} → ${envelope.to}]${reqHint} ${envelope.body}`);
              observerAbort.abort();
            });
          });
          try {
            const waitSignal = signal ? AbortSignal.any([signal, observerAbort.signal]) : observerAbort.signal;
            const outcome = await Promise.race([
              current.coordinator.wait(runId, params.mode ?? "next", { timeoutMs, signal: waitSignal }).then((run) => {
                assertOwner(current, ctx);
                if (run.state !== "running") markDeliveredDurably(current, runId);
                return { run };
              }),
              message.then((text) => ({ text })),
            ]);
            assertOwner(current, ctx);
            if ("text" in outcome) return { content: [{ type: "text" as const, text: `Peer message (also available in inbox): ${outcome.text}` }], details: { action: "wait" as const, run: toRunView(current.coordinator.snapshot(runId)!, linksFor(current, current.coordinator.snapshot(runId)!)), timedOut: false } };
            const waited = outcome.run;
            assertOwner(current, ctx);
            const result: {
              content: Array<{ type: "text"; text: string }>;
              details: HubDetails;
              usage?: UsageTotals;
            } = {
              content: [{ type: "text", text: [renderRunResult(waited), reviewFallbackReceipt(waited, current.store?.directory)].filter(Boolean).join("\n") }],
              details: { action: "wait", run: toRunView(waited, linksFor(current, waited)), timedOut: false },
            };
            if (waited.state !== "running" && snapshot.background && !binding.usageClaimed) {
              binding.usageClaimed = true;
              result.usage = usageCopy(waited.usage);
            }
            return result;
          } catch (error) {
            if (!(error instanceof CoordinatorWaitTimeoutError)) throw error;
            assertOwner(current, ctx);
            const afterTimeout = current.coordinator.snapshot(runId)!;
            const elapsedMs = Math.max(0, (dependencies.now ?? Date.now)() - afterTimeout.createdAt);
            const runningLines = afterTimeout.tasks
              .filter((task) => !SETTLED_TASK_STATES.includes(task.state))
              .map((task) => `[${task.label}] ${task.state} · last step: ${task.lastStep ?? "not started"}`);
            const failedLines = afterTimeout.tasks
              .filter((task) => task.state === "failed" || task.state === "aborted" || task.state === "timed_out")
              .map((task) => `[${task.label}] ${task.state}${task.error ? ` · error: ${boundedReason(task.error, 120)}` : ""}`);
            return {
              content: [{ type: "text" as const, text: [`${renderRunProgress(afterTimeout)}\nWait timed out after ${timeoutMs}ms; run elapsed ${elapsedMs}ms. Workers continue running; this is not a worker failure.`, ...runningLines, ...failedLines].join("\n") }],
              details: { action: "wait" as const, run: toRunView(afterTimeout, linksFor(current, afterTimeout)), timedOut: true },
            };
          } finally {
            stopObserving();
            observerAbort.abort();
          }
        }

        if (params.action === "cancel") {
          const changed = current.coordinator.cancel(runId, params.taskId);
          const afterCancel = current.coordinator.snapshot(runId)!;
          persistTelemetry(current, afterCancel);
          setStatus(current, ctx);
          return {
            content: [{
              type: "text" as const,
              text: `${changed ? "Cancellation requested" : "Nothing to cancel"}: ${params.taskId ?? runId}`,
            }],
            details: { action: "cancel" as const, run: toRunView(afterCancel), changed },
          };
        }

        if (params.action === "send" || params.action === "redirect") {
          if (harnessOf(snapshot.harness) === "steak-dsh") {
            throw new Error("USAP harness steak-dsh does not support relay steering (hub send/redirect): the DSH headless CLI has no running-worker input channel in v1. Put coordination needs in the leaf's task text, or read them from its final report.");
          }
          const to = requireString(params.to, "to", `required for ultraterm_hub action "${params.action}": pass a peer task ID from ultraterm_hub action "status" or "${RUN_BROADCAST_TARGET}"`).trim();
          const body = requireString(params.body, "body", `required for ultraterm_hub action "${params.action}": pass a concise non-empty message up to ${RELAY_BODY_LIMIT} characters`);
          const relay = binding.parent.send({
            to,
            body,
            ...(params.kind === undefined ? {} : { kind: params.kind }),
            ...(params.replyTo === undefined ? {} : { replyTo: params.replyTo }),
          });
          return {
            ...(relay.ok ? {} : { isError: true }),
            content: [{ type: "text" as const, text: relay.ok ? `Parent relay ${relay.status}: ${relay.ids.join(", ")}` : `Parent relay rejected (${relay.code}): ${relay.message}` }],
            details: { action: params.action, run: toRunView(snapshot, linksFor(current, snapshot)), relay },
          };
        }

        if (params.action === "inbox") {
          if (params.seqs !== undefined) {
            const relay = binding.parent.read({ seqs: params.seqs, limit: params.limit ?? RELAY_MAILBOX_LIMIT });
            return {
              content: [{
                type: "text" as const,
                text: relay.messages.length === 0
                  ? "No matching relay messages for requested sequence numbers."
                  : relay.messages.map((message) => `[#${message.seq} ${message.from} → ${message.to}] ${message.body}`).join("\n")
                    .slice(0, MAX_TOOL_CONTENT),
              }],
              details: { action: "inbox" as const, run: toRunView(snapshot, linksFor(current, snapshot)), relay },
            };
          }
          const relay = binding.parent.inbox(params.afterSeq ?? 0, params.limit ?? RELAY_MAILBOX_LIMIT);
          binding.lastObservedParentSeq = Math.max(binding.lastObservedParentSeq ?? 0, relay.nextSeq);
          return {
            content: [{
              type: "text" as const,
              text: relay.messages.length === 0
                ? "Parent relay inbox is empty."
                : relay.messages.map((message) => `[${message.from} → ${message.to}] ${message.body}`).join("\n")
                  .slice(0, MAX_TOOL_CONTENT),
            }],
            details: { action: "inbox" as const, run: toRunView(snapshot, linksFor(current, snapshot)), relay },
          };
        }

        // assertHubAction admitted it, so only an action added to HUB_ACTIONS without a branch above reaches here.
        throw new TypeError(`ultraterm_hub action "${String(params.action)}" has no handler in this build. Valid actions: ${HUB_ACTIONS.join(", ")}.`);
      },
    });
  };
}

export default createUltratermSubagentsExtension();

export { RUN_BROADCAST_TARGET };
