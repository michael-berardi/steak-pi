/**
 * Budgets for workers on the local route (provider `local`, e.g. a llama-server
 * with a few parallel slots on one GPU). Measured 2026-12-06 (USAP run
 * run-d464072e): at ~8-20 tok/s per slot a turn takes 10-60 s and one large
 * write tool call 2-7 min, so a 15-minute / 16-turn budget sized for hosted
 * routes stopped every worker mid-edit with no report. Local runs therefore get
 * budget floors at dispatch, and a worker stopped by its turn or time budget
 * continues its own persisted session (up to MAX_LOCAL_CONTINUATIONS times)
 * instead of ending half-done. Hosted routes are untouched.
 */
import { MAX_MAX_TURNS, MAX_TIMEOUT_MS, type BudgetFloor } from "./types.ts";

export const LOCAL_PROVIDER = "local";
/** Minimum per-worker turn budget on a local route. */
export const LOCAL_MIN_MAX_TURNS = 96;
/** Minimum run time budget on a local route: 60 minutes. */
export const LOCAL_MIN_TIMEOUT_MS = 60 * 60_000;
/** Same-session continuations after a turn- or time-budget stop on a local route. */
export const MAX_LOCAL_CONTINUATIONS = 2;

/** Provider prefix of a `provider/model` route; `default` when there is none. */
export function routeProvider(model: string): string {
  const slash = model.indexOf("/");
  if (slash < 0) return "default";
  const prefix = model.slice(0, slash).trim();
  return prefix.length > 0 ? prefix : "default";
}

export function isLocalRoute(model: string): boolean {
  return routeProvider(model) === LOCAL_PROVIDER;
}

/**
 * Raise a local run's budgets to the floors (never above the hard ceilings);
 * larger explicit values stay. Returns undefined when nothing was raised or the
 * route is not local.
 */
export function localBudgetFloor(model: string, maxTurns: number, timeoutMs: number): BudgetFloor | undefined {
  if (!isLocalRoute(model)) return undefined;
  const appliedTurns = Math.max(maxTurns, Math.min(LOCAL_MIN_MAX_TURNS, MAX_MAX_TURNS));
  const appliedTimeout = Math.max(timeoutMs, Math.min(LOCAL_MIN_TIMEOUT_MS, MAX_TIMEOUT_MS));
  if (appliedTurns === maxTurns && appliedTimeout === timeoutMs) return undefined;
  return {
    reason: `local route ${model.trim()}: slow per-slot inference needs at least ${LOCAL_MIN_MAX_TURNS} turns and ${LOCAL_MIN_TIMEOUT_MS / 60_000} min`,
    maxTurns: { asked: maxTurns, applied: appliedTurns },
    timeoutMs: { asked: timeoutMs, applied: appliedTimeout },
  };
}

/** One line for the dispatch result, or "" when no floor applied. */
export function budgetFloorNote(floor: BudgetFloor | undefined): string {
  if (!floor) return "";
  const parts = [
    ...(floor.maxTurns.applied > floor.maxTurns.asked ? [`maxTurns ${floor.maxTurns.asked} -> ${floor.maxTurns.applied}`] : []),
    ...(floor.timeoutMs.applied > floor.timeoutMs.asked
      ? [`timeoutMs ${floor.timeoutMs.asked} -> ${floor.timeoutMs.applied} (${Math.round(floor.timeoutMs.applied / 60_000)} min)`] : []),
  ];
  if (parts.length === 0) return "";
  return `Budget floor: ${parts.join(", ")} (${floor.reason}); a worker stopped by its turn or time budget continues its session up to ${MAX_LOCAL_CONTINUATIONS} times.\n`;
}

/**
 * A resume never raises the original budgets: clamp the run's turn and time budgets to the checkpoint's, and make the floor
 * record say what was really applied (a floor that no longer raises anything is dropped), so the note and the status never
 * name a budget the run does not have.
 */
export function clampResumeBudget(
  run: { maxTurns: number; timeoutMs: number; budgetFloor?: BudgetFloor },
  original: { maxTurns: number; timeoutMs: number },
): void {
  const floor = run.budgetFloor;
  if (!floor) return;
  run.maxTurns = Math.min(run.maxTurns, original.maxTurns);
  run.timeoutMs = Math.min(run.timeoutMs, original.timeoutMs);
  if (run.maxTurns <= floor.maxTurns.asked && run.timeoutMs <= floor.timeoutMs.asked) { delete run.budgetFloor; return; }
  run.budgetFloor = { ...floor, maxTurns: { ...floor.maxTurns, applied: run.maxTurns }, timeoutMs: { ...floor.timeoutMs, applied: run.timeoutMs } };
}
