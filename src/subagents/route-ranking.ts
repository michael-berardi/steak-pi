/**
 * Evidence-driven ranking inside one task class's chain.
 *
 * A candidate is a chain entry: a model route, a profile, or a harness-qualified route, so the harness is part of the
 * ranked key and is chosen per job exactly like the model. Every step that already passed the launch checks
 * (authentication, paid-route approval, quota veto, `onlyWhen`, project policy, harness capability) is first held to a
 * quality gate: a candidate whose pass-rate upper bound falls under the best candidate's lower bound, at the class's
 * credible level, is out whatever it costs. The rest are ranked by expected cost per correct result,
 * `(E[cost] + timeWeight x E[seconds]) / p(pass)`, where p(pass) is a Beta posterior over the store's outcomes seeded
 * by the operator's priors. An outcome that only the worker's own final state reports (pass or fail) counts
 * `selfReportWeight` of a verified one, so the estimate stays unbiased and only its interval widens. The winner is a Thompson
 * draw, with a small `explore` share that deliberately picks a weaker route so its estimate keeps getting evidence.
 * A route that keeps failing is demoted with a named cause, held out for a cooldown, re-probed once, and promoted
 * again by a pass. With neither priors nor evidence the configured chain order stands.
 *
 * Free routes come first. A candidate is free when the caller's route metadata says so (the operator's free-route
 * listing, a temporary free route) or when a prior asserts a zero expected cost; the ranker never reads that from a
 * model or provider name. Every healthy free route ranks ahead of every paid one, and the pick (re-probe, exploit, Thompson draw or
 * exploration) comes from the paid tier only when no free route can be picked: all of them held out, cooling,
 * unhealthy or refused. Evidence still orders routes inside a tier, and the quality gate only compares peers of the
 * same tier, so a paid route's prior can never hold out a free route that has no evidence yet.
 *
 * This file names no route, model or class: it only reads what the operator configured and what the store holds.
 * The random source and the clock are injected, so every decision is reproducible.
 */
import type { TaskClassConfig } from "../routing-config.ts";
import { isRetiredRoute } from "../retired-model-selection.ts";
import type { EvidenceView, FailureKind, TaskEvidence } from "./route-evidence.ts";
import type { TaskClassDecision, TaskClassEstimate } from "./types.ts";

export interface RoutePrior { pass: number; n: number; costUsd?: number; seconds?: number }
export interface RankSettings {
  /** Dollars one second of waiting is worth. 0 ranks on cost alone. */
  timeWeight: number;
  /** A route whose rolling pass rate falls under this is held out. 0 disables the floor. */
  minPassRate: number;
  /** Share of dispatches that pick a weaker route on purpose. */
  explore: number;
  /** Consecutive failures that demote a route. */
  demoteAfter: number;
  /** Decided outcomes the rolling pass rate looks at. */
  window: number;
  /** How long a demoted or gated route stays out before one re-probe. */
  cooldownMs: number;
  /** Credible level of the quality gate; 0 (the default) turns it off. */
  qualityGate: number;
  /** Weight of a self-reported outcome (pass or fail) against a verified one; 1 (the default) weighs them alike. */
  selfReportWeight: number;
  priors: Readonly<Record<string, RoutePrior>>;
}
export const RANK_DEFAULTS = { timeWeight: 0, minPassRate: 0, explore: 0.1, demoteAfter: 3, window: 10, cooldownMinutes: 30, qualityGate: 0, selfReportWeight: 1 } as const;
/** A gated route's re-probe cooldown doubles after each failed re-probe, up to this many doublings. */
export const GATED_BACKOFF_MAX_DOUBLINGS = 6;
/** The floor judges a rolling window only once it holds this many decided outcomes (or the whole window, if smaller). */
export const FLOOR_MIN_SAMPLES = 5;
/** A Thompson draw is never allowed to make a route look free. */
const MIN_P = 0.01;

/** A zero expected cost is free only when an operator prior asserts it: a recorded zero proves nothing (an uncosted
 * attempt, or a failure before output, records cost 0). */
function freeByPrior(stats: RouteStats, prior: RoutePrior | undefined): boolean {
  return stats.costUsd === 0 && (prior?.n ?? 0) > 0 && prior?.costUsd === 0;
}

export function settingsOf(config: Pick<TaskClassConfig, "timeWeight" | "minPassRate" | "explore" | "demoteAfter" | "window" | "cooldownMinutes" | "qualityGate" | "selfReportWeight" | "priors">): RankSettings {
  return {
    timeWeight: config.timeWeight ?? RANK_DEFAULTS.timeWeight,
    minPassRate: config.minPassRate ?? RANK_DEFAULTS.minPassRate,
    explore: config.explore ?? RANK_DEFAULTS.explore,
    demoteAfter: config.demoteAfter ?? RANK_DEFAULTS.demoteAfter,
    window: config.window ?? RANK_DEFAULTS.window,
    cooldownMs: (config.cooldownMinutes ?? RANK_DEFAULTS.cooldownMinutes) * 60_000,
    qualityGate: config.qualityGate ?? RANK_DEFAULTS.qualityGate,
    selfReportWeight: config.selfReportWeight ?? RANK_DEFAULTS.selfReportWeight,
    priors: config.priors ?? {},
  };
}

/** A uniform [0, 1) source. Tests inject a seeded one; production uses Math.random. */
export type Rng = () => number;

function normal(rng: Rng): number {
  const u1 = Math.max(rng(), Number.MIN_VALUE);
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * rng());
}
/** Marsaglia-Tsang. The iteration cap only matters for a degenerate injected source. */
function gamma(shape: number, rng: Rng): number {
  if (shape < 1) return gamma(shape + 1, rng) * Math.pow(Math.max(rng(), Number.MIN_VALUE), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let i = 0; i < 200; i += 1) {
    const x = normal(rng);
    let v = 1 + c * x;
    if (v <= 0) continue;
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(Math.max(u, Number.MIN_VALUE)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return d;
}
export function sampleBeta(alpha: number, beta: number, rng: Rng): number {
  const a = gamma(alpha, rng);
  const b = gamma(beta, rng);
  return a + b > 0 ? a / (a + b) : alpha / (alpha + beta);
}

/** Inverse standard normal CDF (Acklam's rational approximation; relative error under 1.2e-9). */
export function probit(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (p < low) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - low) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5; const r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** One-sided credible bounds of a Beta(alpha, beta) pass rate at `level` (normal approximation, clipped to [0, 1]). */
export function credibleBounds(alpha: number, beta: number, level: number): { lower: number; upper: number } {
  const n = alpha + beta;
  const mean = alpha / n;
  const spread = probit(level) * Math.sqrt((alpha * beta) / (n * n * (n + 1)));
  return { lower: Math.max(0, mean - spread), upper: Math.min(1, mean + spread) };
}

export interface RouteStats {
  pass: number;
  fail: number;
  unknown: number;
  /** Decided outcomes whose source is a verdict, a test gate or the operator, not only the worker's own state. */
  verified: number;
  priorN: number;
  alpha: number;
  beta: number;
  /** Posterior mean of p(pass); null with neither a prior nor any evidence. */
  passRate: number | null;
  costUsd: number | null;
  seconds: number | null;
  tokens: number | null;
  failureKinds: Partial<Record<FailureKind, number>>;
}

/** What the store and the prior say about one route of one class. An outcome only the worker's own state reports, pass
 * or fail, adds `selfReportWeight` to the posterior instead of 1. Weighing both sides alike keeps the posterior mean an
 * unbiased estimate of the pass rate; down-weighting only passes would drag it to w·p / (w·p + 1 − p). */
export function routeStats(tasks: readonly TaskEvidence[], prior: RoutePrior | undefined, selfReportWeight = 1): RouteStats {
  let pass = 0; let fail = 0; let unknown = 0; let verified = 0; let weightedPass = 0; let weightedFail = 0;
  const failureKinds: RouteStats["failureKinds"] = {};
  let costSum = 0; let secondsSum = 0; let tokensSum = 0; let observed = 0;
  for (const task of tasks) {
    const weight = task.source === "worker-state" ? selfReportWeight : 1;
    if (task.outcome === "pass") { pass += 1; weightedPass += weight; } else if (task.outcome === "fail") { fail += 1; weightedFail += weight; } else unknown += 1;
    if (task.outcome !== "unknown" && task.source !== "worker-state") verified += 1;
    if (task.outcome === "fail" && task.failureKind) failureKinds[task.failureKind] = (failureKinds[task.failureKind] ?? 0) + 1;
    // A hop away from a route records that it failed, not what a whole attempt costs.
    if (!task.hop) { costSum += task.costUsd; secondsSum += task.wallSeconds; tokensSum += task.tokens; observed += 1; }
  }
  const priorN = prior?.n ?? 0;
  const priorPass = prior ? Math.min(prior.pass, prior.n) : 0;
  const alpha = 1 + priorPass + weightedPass;
  const beta = 1 + (priorN - priorPass) + weightedFail;
  const hasData = priorN > 0 || tasks.length > 0;
  const mix = (observedSum: number, priorMean: number | undefined): number | null => {
    const weight = (priorMean !== undefined ? priorN : 0) + observed;
    return weight > 0 ? ((priorMean !== undefined ? priorMean * priorN : 0) + observedSum) / weight : null;
  };
  return {
    pass, fail, unknown, verified, priorN, alpha, beta,
    passRate: hasData ? alpha / (alpha + beta) : null,
    costUsd: mix(costSum, prior?.costUsd),
    seconds: mix(secondsSum, prior?.seconds),
    tokens: observed > 0 ? tokensSum / observed : null,
    failureKinds,
  };
}

export interface RouteHealth {
  state: "healthy" | "demoted" | "probe-due";
  /** `failures`: consecutive failures. `floor`: the rolling pass rate. `quota`: spent credits. */
  reason?: "failures" | "floor" | "quota";
  cause?: string;
  /** When the route was last held out (the failure, or the last re-probe marker). */
  since?: number;
  consecutiveFailures: number;
  windowN: number;
  windowPassRate: number | null;
}

/**
 * Replay a route's decided outcomes in order. K consecutive failures, a rolling pass rate under the floor, or one
 * spent-credit failure demotes it; any later pass promotes it and restarts the rolling window. A demoted route is
 * `demoted` until its cooldown (counted from the last failure or the last re-probe marker) ends, then `probe-due`.
 */
export function routeHealth(tasks: readonly TaskEvidence[], probeTimes: readonly number[], settings: RankSettings, now: number): RouteHealth {
  // Exclude unknown outcomes and input content-filter refusals from both consecutive-failure demotion and the
  // rolling pass-rate floor window. Provider-config and stalled-stream failures stay classified distinctly for
  // reporting while still demoting persistently broken or hanging routes.
  const decided = tasks.filter((task) => task.outcome !== "unknown" && !(task.outcome === "fail" && task.failureKind === "content-filter"));
  let consecutive = 0; let windowStart = 0;
  let demoted: { reason: NonNullable<RouteHealth["reason"]>; cause: string; since: number } | undefined;
  const need = Math.min(settings.window, FLOOR_MIN_SAMPLES);
  decided.forEach((task, index) => {
    if (task.outcome === "pass") {
      consecutive = 0;
      if (demoted) { demoted = undefined; windowStart = index; }
      return;
    }
    consecutive += 1;
    if (demoted) { demoted = { ...demoted, since: task.at }; return; }
    const window = decided.slice(Math.max(windowStart, index + 1 - settings.window), index + 1);
    const passes = window.filter((item) => item.outcome === "pass").length;
    if (task.failureKind === "quota") demoted = { reason: "quota", cause: "route refused on spent credits or a usage limit (quota)", since: task.at };
    else if (task.failureKind === "rate-limit") demoted = { reason: "quota", cause: "route is rate-limited (429)", since: task.at };
    else if (consecutive >= settings.demoteAfter) {
      const kinds = [...new Set(decided.slice(index + 1 - consecutive, index + 1).map((item) => item.failureKind ?? "other"))].join(", ");
      demoted = { reason: "failures", cause: `${consecutive} consecutive failures (${kinds})`, since: task.at };
    } else if (settings.minPassRate > 0 && window.length >= need && passes / window.length < settings.minPassRate) {
      demoted = { reason: "floor", cause: `rolling pass rate ${Math.round(100 * passes / window.length)}% over the last ${window.length} is under the ${Math.round(100 * settings.minPassRate)}% floor`, since: task.at };
    }
  });
  const window = decided.slice(Math.max(windowStart, decided.length - settings.window));
  const base = { consecutiveFailures: consecutive, windowN: window.length, windowPassRate: window.length > 0 ? window.filter((item) => item.outcome === "pass").length / window.length : null };
  if (!demoted) return { state: "healthy", ...base };
  const lastProbe = Math.max(0, ...probeTimes.filter((at) => at > demoted!.since));
  const heldSince = Math.max(demoted.since, lastProbe);
  const due = now - heldSince >= settings.cooldownMs;
  return { state: due ? "probe-due" : "demoted", reason: demoted.reason, cause: demoted.cause, since: heldSince, ...base };
}

/** One (harness, model route) candidate: `harness` is whatever runner the caller resolved for the entry, and `free`
 * is the caller's route-metadata verdict (zero price), never a model-name guess. */
export interface RankCandidate { entry: string; route: string; harness?: string; free?: boolean }
export interface RankResult {
  /** Launchable, non-demoted entries in failover order; empty when every route is held out. */
  order: string[];
  decision: TaskClassDecision;
  /** Entries held out, each with its named cause. */
  excluded: Array<{ entry: string; cause: string }>;
}

const round = (value: number | null, digits: number): number | null => value === null ? null : Number(value.toFixed(digits));

/**
 * The quality gate over the healthy candidates: entry -> named cause for each one whose pass-rate upper bound is under
 * the best candidate's lower bound at the class's credible level. The best (highest posterior mean) is never gated, and
 * a candidate with neither prior nor evidence cannot be judged, so it is never gated either.
 */
export function qualityGateOf(rows: ReadonlyArray<{ entry: string; stats: RouteStats }>, settings: Pick<RankSettings, "qualityGate">): Map<string, string> {
  const gated = new Map<string, string>();
  if (!(settings.qualityGate > 0)) return gated;
  const rated = rows.filter((row) => row.stats.passRate !== null);
  if (rated.length < 2) return gated;
  const best = rated.reduce((top, row) => row.stats.passRate! > top.stats.passRate! ? row : top);
  const bestBounds = credibleBounds(best.stats.alpha, best.stats.beta, settings.qualityGate);
  const level = Math.round(settings.qualityGate * 100);
  for (const row of rated) {
    if (row === best) continue;
    const bounds = credibleBounds(row.stats.alpha, row.stats.beta, settings.qualityGate);
    if (bounds.upper < bestBounds.lower) {
      gated.set(row.entry, `quality gate: pass rate ${row.stats.passRate!.toFixed(2)} (upper ${bounds.upper.toFixed(2)}) is credibly below the best, ${best.entry} at ${best.stats.passRate!.toFixed(2)} (lower ${bestBounds.lower.toFixed(2)}), at the ${level}% level`);
    }
  }
  return gated;
}

/**
 * Choose among the candidates (already launchable, in chain order). Pure given the evidence view, the settings,
 * the random source and the clock.
 */
export function rankClassRoutes(taskClass: string, candidates: readonly RankCandidate[], settings: RankSettings, view: EvidenceView, rng: Rng, now: number): RankResult {
  const classTasks = view.tasks.filter((task) => task.taskClass === taskClass);
  // A gated route's cooldown runs from its own last outcome or re-probe. One that has neither (a prior alone gated it)
  // is held since the class's first outcome, and while the class has none it stays out: a prior is not a probe.
  const classSince = classTasks.length > 0 ? Math.min(...classTasks.map((task) => task.at)) : now;
  const rows = candidates.map((candidate) => {
    const tasks = classTasks.filter((task) => task.route === candidate.entry);
    const probes = view.probes.filter((probe) => probe.taskClass === taskClass && probe.route === candidate.entry).map((probe) => probe.at);
    const stats = routeStats(tasks, settings.priors[candidate.entry], settings.selfReportWeight);
    const own = Math.max(0, ...tasks.map((task) => task.at), ...probes);
    const lastSeen = own > 0 ? own : classSince;
    // Each re-probe since the route's last pass is one that did not bring it back: the gated cooldown doubles per probe.
    const lastPass = Math.max(0, ...tasks.filter((task) => task.outcome === "pass").map((task) => task.at));
    const failedProbes = Math.min(GATED_BACKOFF_MAX_DOUBLINGS, probes.filter((at) => at > lastPass).length);
    const gatedCooldownMs = settings.cooldownMs * 2 ** failedProbes;
    return { ...candidate, stats, lastSeen, failedProbes, gatedCooldownMs, health: routeHealth(tasks, probes, settings, now) };
  });
  const known = (pick: (row: (typeof rows)[number]) => number | null): number[] => rows.flatMap((row) => { const value = pick(row); return value === null ? [] : [value]; });
  const mean = (values: number[], fallback: number): number => values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : fallback;
  // A route with no cost or time yet is judged at the class's average, so only p(pass) separates it.
  const poolCost = mean(known((row) => row.stats.costUsd), 1);
  const poolSeconds = mean(known((row) => row.stats.seconds), 0);
  const costOf = (row: (typeof rows)[number]) => row.stats.costUsd ?? poolCost;
  const secondsOf = (row: (typeof rows)[number]) => row.stats.seconds ?? poolSeconds;
  const scoreAt = (row: (typeof rows)[number], p: number) => (costOf(row) + settings.timeWeight * secondsOf(row)) / Math.max(p, MIN_P);
  const meanScore = (row: (typeof rows)[number]) => scoreAt(row, row.stats.passRate ?? 0.5);
  // A route is free when the caller's route metadata says so; without that metadata, only a prior that asserts a
  // zero cost makes it free (a recorded zero is not proof: an uncosted attempt, or a failure before output, records
  // cost 0). Never from a model or provider name.
  const isFree = (row: (typeof rows)[number]) => row.free ?? freeByPrior(row.stats, settings.priors[row.entry]);
  // A zero cost would make every route score 0 at timeWeight 0, so pass rate could never order them and a Thompson
  // draw would always tie. Free rows are ordered at a nominal cost (their premise is that money does not separate
  // them), which keeps 1/p and time decisive; the reported estimates keep the real zero.
  const NOMINAL_ZERO_COST = 1e-6;
  const orderCost = (row: (typeof rows)[number]) => { const cost = isFree(row) ? 0 : costOf(row); return cost === 0 ? NOMINAL_ZERO_COST : cost; };
  const orderScoreAt = (row: (typeof rows)[number], p: number) => (orderCost(row) + settings.timeWeight * secondsOf(row)) / Math.max(p, MIN_P);
  const orderScore = (row: (typeof rows)[number]) => orderScoreAt(row, row.stats.passRate ?? 0.5);
  const healthy = rows.filter((row) => row.health.state === "healthy");
  // Peers only: the quality gate judges free routes against free routes and paid against paid, so a paid route's
  // prior can never hold out a free route that has no evidence yet.
  const gate = new Map<string, string>();
  for (const tier of [healthy.filter(isFree), healthy.filter((row) => !isFree(row))]) for (const [entry, cause] of qualityGateOf(tier, settings)) gate.set(entry, cause);
  const estimate = (row: (typeof rows)[number], extra: Partial<TaskClassEstimate> = {}): TaskClassEstimate => {
    const gated = gate.get(row.entry) === undefined ? undefined
      : `${gate.get(row.entry)}${row.failedProbes > 0 ? `; re-probe cooldown ${Math.round(row.gatedCooldownMs / 60_000)} min after ${row.failedProbes} failed re-probe(s)` : ""}`;
    const status: TaskClassEstimate["status"] = gated ? (now - row.lastSeen >= row.gatedCooldownMs ? "probe" : "gated")
      : row.health.state === "healthy" ? "ranked" : row.health.state === "probe-due" ? "probe" : row.health.reason === "floor" ? "floor" : "demoted";
    const cause = gated ?? row.health.cause;
    return {
    entry: row.entry,
    ...(row.harness !== undefined ? { harness: row.harness } : {}),
    status,
    ...(cause ? { cause } : {}),
    n: row.stats.pass + row.stats.fail, priorN: row.stats.priorN,
    passRate: round(row.stats.passRate, 4),
    expectedCostUsd: round(row.stats.costUsd, 6), expectedSeconds: round(row.stats.seconds, 2),
    score: row.stats.passRate === null && row.stats.costUsd === null ? null : round(meanScore(row), 6),
    ...extra,
    };
  };
  const header = { timeWeight: settings.timeWeight, minPassRate: settings.minPassRate, explore: settings.explore, qualityGate: settings.qualityGate, selfReportWeight: settings.selfReportWeight };
  const harnessOf = (entry: string | undefined) => {
    const harness = candidates.find((candidate) => candidate.entry === entry)?.harness;
    return harness !== undefined ? { winnerHarness: harness } : {};
  };
  const asOrder = (entries: readonly string[]) => entries.map((entry) => ({ entry, route: candidates.find((candidate) => candidate.entry === entry)!.route }));

  // Nothing known about any route: the operator's order is the only evidence there is, but a free route still leads
  // a paid one (its metadata says so even when no cost is known yet).
  if (rows.every((row) => row.stats.passRate === null)) {
    const freeFirst = [...candidates.filter((candidate) => candidate.free === true), ...candidates.filter((candidate) => candidate.free !== true)];
    const chain = freeFirst.map((candidate) => candidate.entry);
    return {
      order: chain, excluded: [],
      decision: { mode: "chain-order", winner: chain[0] ?? "", ...harnessOf(chain[0]), explored: false, order: asOrder(chain), estimates: rows.map((row) => estimate(row)), ...header },
    };
  }

  // A gated candidate is never the pick (exploit, Thompson or exploration). It stays at the tail of the failover order
  // only, behind every ungated route, so a wave whose better routes all fail at runtime (spent credits, a 5xx) still
  // has the class's own routes to go to; it was gated against a best that has just failed. Once its cooldown has
  // passed since its last outcome or re-probe it gets one re-probe, like a demoted route, so a harness or route that
  // improved can earn its way back. Each re-probe that does not bring it back doubles that cooldown, so a route that
  // stays worse does not lead a real job every cooldown.
  const gatedRows = healthy.filter((row) => gate.has(row.entry));
  const gatedDue = gatedRows.filter((row) => now - row.lastSeen >= row.gatedCooldownMs);
  const ranked = healthy.filter((row) => !gate.has(row.entry));
  const due = [...rows.filter((row) => row.health.state === "probe-due"), ...gatedDue];
  const causeOf = (row: (typeof rows)[number]) => gate.get(row.entry) ?? row.health.cause;
  const excluded = rows.filter((row) => row.health.state === "demoted").map((row) => ({ entry: row.entry, cause: `${row.health.cause}; held out until its cooldown ends` }));
  const chainIndex = (row: (typeof rows)[number]) => candidates.findIndex((candidate) => candidate.entry === row.entry);
  const byMean = [...ranked].sort((a, b) => orderScore(a) - orderScore(b) || chainIndex(a) - chainIndex(b));
  // Free routes lead the failover order whatever their evidence: a paid route is only reached when no free route
  // can be picked. Within a tier the mean score still orders the routes.
  const tierOrder = [...byMean.filter(isFree), ...byMean.filter((row) => !isFree(row))];
  // The pool a pick (re-probe, exploit, Thompson or exploration) may come from: the free tier when it has a route
  // to pick, the paid tier only when every free route is held out, cooling, unhealthy or refused.
  const freeRanked = tierOrder.filter(isFree);
  const pool = freeRanked.length > 0 ? freeRanked : tierOrder;
  // The exploration roll comes first so the share does not depend on how many draws the posteriors consume.
  const roll = rng();
  const draws = new Map(ranked.map((row) => [row.entry, sampleBeta(row.stats.alpha, row.stats.beta, rng)] as const));
  const best = pool[0];
  let winner = best;
  let mode: TaskClassDecision["mode"] = "exploit";
  if (pool.length >= 2) {
    const sampled = [...pool].sort((a, b) => orderScoreAt(a, draws.get(a.entry)!) - orderScoreAt(b, draws.get(b.entry)!) || chainIndex(a) - chainIndex(b));
    if (roll < settings.explore) {
      const others = pool.slice(1);
      winner = others[Math.min(others.length - 1, Math.floor(rng() * others.length))];
      mode = "explore";
    } else if (sampled[0].entry !== best.entry) {
      winner = sampled[0];
      mode = "thompson";
    }
  }
  const tail = gatedRows.filter((row) => !gatedDue.includes(row)).sort((a, b) => orderScore(a) - orderScore(b)).map((row) => row.entry);
  const failover = [...tierOrder.filter((row) => row.entry !== winner?.entry).map((row) => row.entry), ...tail];
  // A route due for its one re-probe goes first; the healthy ones behind it take over if it fails before output.
  // A paid re-probe never preempts a free route that can be picked.
  const dueFree = due.filter(isFree);
  const probe = dueFree[0] ?? (freeRanked.length === 0 ? due.find((row) => !isFree(row)) : undefined);
  const unpickedDue = [...new Set(due.filter((row) => row !== probe))];
  // An unpicked due route keeps its place at the end of the failover order (without a probe marker): a free route that
  // fails before output still has it to go to.
  const base = [...(probe ? [probe.entry] : []), ...(winner ? [winner.entry] : []), ...failover];
  const order = [...base, ...unpickedDue.map((row) => row.entry).filter((entry, index, all) => !base.includes(entry) && all.indexOf(entry) === index)];
  const leader = probe ?? winner;
  const estimates = rows.map((row) => estimate(row, draws.has(row.entry) ? { sampledPassRate: round(draws.get(row.entry)!, 4)! } : {}));
  return {
    order,
    excluded,
    decision: {
      mode: probe ? "probe" : leader ? mode : "exploit", winner: leader?.entry ?? "", ...harnessOf(leader?.entry),
      explored: probe !== undefined || (leader !== undefined && best !== undefined && leader.entry !== best.entry),
      order: asOrder(order), estimates, ...header,
    },
  };
}

/** The decision in the words of a dispatch note: winner, per-route estimates, evidence counts, demotions. */
export function describeDecision(decision: TaskClassDecision): string {
  const money = (value: number | null) => value === null ? "?" : `$${value < 0.01 ? value.toPrecision(2) : value.toFixed(3)}`;
  const parts = decision.estimates.map((item) => {
    const p = item.passRate === null ? "?" : item.passRate.toFixed(2);
    const state = item.status === "ranked" ? "" : ` [${item.status}: ${item.cause ?? "held out"}]`;
    return `${item.entry} p(pass) ${p}, E[cost] ${money(item.expectedCostUsd)}, E[s] ${item.expectedSeconds ?? "?"}, n=${item.n}${item.priorN > 0 ? `+${item.priorN} prior` : ""}${state}${item.harness !== undefined ? ` on ${item.harness}` : ""}`;
  });
  const gate = decision.qualityGate === undefined ? "" : `, quality gate ${decision.qualityGate > 0 ? `${Math.round(decision.qualityGate * 100)}%` : "off"}, self-report weight ${decision.selfReportWeight}`;
  return `winner ${decision.winner || "none"}${decision.winnerHarness !== undefined ? ` on harness ${decision.winnerHarness}` : ""} (${decision.mode}; explored ${decision.explored ? "yes" : "no"}; timeWeight ${decision.timeWeight}, floor ${decision.minPassRate}, explore ${decision.explore}${gate}); ${parts.join(" | ")}`;
}

export interface RouteReportRow {
  entry: string;
  /** Harnesses the recorded outcomes name for this entry, most recent last. */
  harnesses: string[];
  pass: number; fail: number; unknown: number; verified: number;
  priorN: number;
  passRate: number | null;
  expectedCostUsd: number | null;
  expectedSeconds: number | null;
  /** Expected cost per correct result at the posterior mean. */
  score: number | null;
  health: RouteHealth["state"] | "gated";
  cause?: string;
  failureKinds: RouteStats["failureKinds"];
}
export interface ClassReport { taskClass: string; settings: Omit<RankSettings, "priors">; routes: RouteReportRow[] }

/** The read-only per-class estimate table the hub prints: no draws, no exploration, just the store. `freeOf` is the
 * caller's route metadata for the free tier (undefined when it cannot tell); without it a zero cost with an operator
 * prior that asserts it counts as free, exactly as the ranker judges it. */
export function classReport(taskClass: string, entries: readonly string[], settings: RankSettings, view: EvidenceView, now: number, freeOf?: (entry: string) => boolean | undefined): ClassReport {
  const classTasks = view.tasks.filter((task) => task.taskClass === taskClass);
  const configuredSet = new Set(entries);
  const known = [...new Set([
    ...entries,
    ...classTasks.map((task) => task.route).filter((route) => configuredSet.has(route) || !isRetiredRoute(route)),
  ])];
  const rows = known.map((entry) => {
    const tasks = classTasks.filter((task) => task.route === entry);
    const probes = view.probes.filter((probe) => probe.taskClass === taskClass && probe.route === entry).map((probe) => probe.at);
    const harnesses = [...new Set(tasks.flatMap((task) => task.harness === undefined ? [] : [task.harness]).reverse())].reverse();
    return { entry, harnesses, stats: routeStats(tasks, settings.priors[entry], settings.selfReportWeight), health: routeHealth(tasks, probes, settings, now) };
  });
  const isFreeRow = (row: (typeof rows)[number]) => freeOf?.(row.entry) ?? freeByPrior(row.stats, settings.priors[row.entry]);
  const gate = new Map<string, string>();
  const healthyRows = rows.filter((row) => row.health.state === "healthy");
  for (const tier of [healthyRows.filter(isFreeRow), healthyRows.filter((row) => !isFreeRow(row))]) for (const [entry, cause] of qualityGateOf(tier, settings)) gate.set(entry, cause);
  const costs = rows.flatMap((row) => row.stats.costUsd === null ? [] : [row.stats.costUsd]);
  const seconds = rows.flatMap((row) => row.stats.seconds === null ? [] : [row.stats.seconds]);
  const poolCost = costs.length > 0 ? costs.reduce((a, b) => a + b, 0) / costs.length : 1;
  const poolSeconds = seconds.length > 0 ? seconds.reduce((a, b) => a + b, 0) / seconds.length : 0;
  const { priors: _priors, ...rest } = settings;
  return {
    taskClass, settings: rest,
    routes: rows.map(({ entry, harnesses, stats, health }) => ({
      entry, harnesses, pass: stats.pass, fail: stats.fail, unknown: stats.unknown, verified: stats.verified, priorN: stats.priorN,
      passRate: round(stats.passRate, 4), expectedCostUsd: round(stats.costUsd, 6), expectedSeconds: round(stats.seconds, 2),
      score: stats.passRate === null ? null : round(((stats.costUsd ?? poolCost) + settings.timeWeight * (stats.seconds ?? poolSeconds)) / Math.max(stats.passRate, MIN_P), 6),
      health: gate.has(entry) ? "gated" as const : health.state, ...(gate.get(entry) ?? health.cause ? { cause: gate.get(entry) ?? health.cause } : {}), failureKinds: stats.failureKinds,
    })),
  };
}

export function formatClassReport(report: ClassReport): string {
  const money = (value: number | null) => value === null ? "?" : `$${value < 0.01 ? value.toPrecision(2) : value.toFixed(3)}`;
  const lines = [`class ${report.taskClass} · timeWeight ${report.settings.timeWeight} · floor ${report.settings.minPassRate} · explore ${report.settings.explore} · quality gate ${report.settings.qualityGate > 0 ? `${Math.round(report.settings.qualityGate * 100)}%` : "off"} · self-report weight ${report.settings.selfReportWeight} · demote after ${report.settings.demoteAfter} failures / window ${report.settings.window} / cooldown ${Math.round(report.settings.cooldownMs / 60_000)} min`];
  for (const row of report.routes) {
    const kinds = Object.entries(row.failureKinds).map(([kind, count]) => `${kind}×${count}`).join(", ");
    lines.push(`  ${row.entry}${row.harnesses.length > 0 ? ` [${row.harnesses.join(", ")}]` : ""}: ${row.health}${row.cause ? ` (${row.cause})` : ""} · p(pass) ${row.passRate === null ? "?" : row.passRate.toFixed(2)} · pass ${row.pass} fail ${row.fail} unknown ${row.unknown} (verified ${row.verified}${row.priorN > 0 ? `, prior n ${row.priorN}` : ""}) · E[cost] ${money(row.expectedCostUsd)} · E[s] ${row.expectedSeconds ?? "?"} · cost per correct ${money(row.score)}${kinds ? ` · failures ${kinds}` : ""}`);
  }
  return lines.join("\n");
}
