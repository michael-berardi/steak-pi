/**
 * Advance notice before a child exhausts its turn budget. A child that is told
 * early writes its findings and a precise remaining-work list as its final
 * answer, so a budget stop retains useful partial work instead of a cut-off.
 */

/** Requests left when the notice is injected. */
export const TURN_BUDGET_NOTICE_REMAINING = 2;

/** Turn count at whose end the notice is injected (any budget). */
export function turnBudgetNoticeAt(maxTurns: number): number {
  const budget = Number.isFinite(maxTurns) ? Math.max(1, Math.floor(maxTurns)) : 1;
  return Math.max(1, budget - TURN_BUDGET_NOTICE_REMAINING);
}

/** Short steering text for a live session. */
export function turnBudgetNotice(remaining: number): string {
  const left = Number.isFinite(remaining) ? Math.max(1, Math.floor(remaining)) : 1;
  return `Turn budget notice: only ${left} assistant request${left === 1 ? " remains" : "s remain"}. Stop gathering evidence and make no new plans. Your final answer must state (1) your findings so far and (2) a precise remaining-work list: what is not yet done or verified, with exact paths or commands. An unfinished leaf with that list is still useful; a cut-off without it is not.`;
}

/** How a child that was never interrupted says that its budget, not its task, ended the run. */
export const TURN_BUDGET_UNFINISHED = "TURN-BUDGET: unfinished";

/** Up-front equivalent for harnesses whose stdin closes after the prompt. */
export function turnBudgetPromptLine(maxTurns: number): string {
  const budget = Number.isFinite(maxTurns) ? Math.max(1, Math.floor(maxTurns)) : 1;
  const noun = `assistant request${budget === 1 ? "" : "s"}`;
  const marker = ` If any of the task is still undone or unverified when you answer, the first line of that answer must be exactly \`${TURN_BUDGET_UNFINISHED}\`.`;
  if (budget <= TURN_BUDGET_NOTICE_REMAINING) {
    return `You have at most ${budget} ${noun} (the run is stopped at request ${budget}; there is no grace). Use ${budget === 1 ? "this request" : "these requests"} directly to write your findings so far plus a precise remaining-work list (what is not yet done or verified, with exact paths or commands) as your final answer. This harness cannot interrupt you mid-run.${marker}`;
  }
  return `You have at most ${budget} ${noun} (the run is stopped at request ${budget}; there is no grace). Keep count: when about ${TURN_BUDGET_NOTICE_REMAINING} remain, stop gathering evidence and write your findings so far plus a precise remaining-work list (what is not yet done or verified, with exact paths or commands) as your final answer. This harness cannot interrupt you mid-run.${marker}`;
}
