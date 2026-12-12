import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { pinnedRouteChecks } from "../model-route-policy.ts";
import { routingConfig } from "../routing-config.ts";
import { matchesSubscriptionCheck } from "../subscription-first-routing.ts";
import { CLAUDE_CODE_FABLE_MODEL } from "./claude-code-models.ts";
import { isReadOnlyReviewWave } from "./reviewer-fallback.ts";
import type { DispatchInput } from "./types.ts";

type Model = NonNullable<ExtensionContext["model"]>;

/** Only permission-free image reviews may switch from the default CLI to native Pi.
 * Track explicit pins to the same reviewer for evidence without changing their provenance. */
export function imageReviewRoutes(parent: ExtensionContext["model"], input: DispatchInput): { configured?: string; automatic?: string } {
  if (input.requireImages !== true || input.claudeAccount !== undefined ||
      (input.harness !== undefined && input.harness !== "pi") ||
      !input.tasks.length || !input.tasks.every(task => task.role === "reviewer")) return {};
  const configured = routingConfig().implicitReview?.imageRoute;
  if (!configured || input.model !== undefined || input.profile !== undefined || !isReadOnlyReviewWave(input.tasks)) return { configured };
  if ((parent?.provider === "anthropic" || parent?.provider === "claude-code") &&
      (parent.id === CLAUDE_CODE_FABLE_MODEL || parent.id === `${CLAUDE_CODE_FABLE_MODEL}[1m]`)) {
    throw new Error("Visual self-review stays with the current author. Inspect the staged images directly.");
  }
  return { configured, automatic: configured };
}

/** Automatic image review is an exact OAuth selection, even when the caller has other paid routes. */
export function assertImageReviewRoute(model: Model, usingOAuth: boolean): void {
  const served = usingOAuth && model.input?.includes("image") && pinnedRouteChecks(model, true).some(check =>
    check.oauth && check.api === model.api && !check.excludeIdPattern?.test(model.id) &&
    matchesSubscriptionCheck({ ...check, exact: true }, model));
  if (!served) throw new Error("USAP implicitReview.imageRoute requires an image-capable model on its pinned OAuth endpoint. No fallback was selected.");
}
