import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { collectUsage } from "../../src/tui/render.ts";
import { isGoogleUltraRoute } from "../../src/subscription-first-routing.ts";

const DIRECT = "google-ai-ultra";
const API = "google-interactions";

/** Only official Pi owns this provider and its sign-in. Never register the draft port,
 * import a client, query a balance endpoint, or substitute the Antigravity adapter. */
export default function googleAiPlanExtension(pi: ExtensionAPI): void {
  pi.registerCommand("google-ai-ultra-status", {
    description: "Show direct Google AI Ultra models and local session tokens, not Antigravity usage",
    handler: async (_args, ctx) => {
      const models = ctx.modelRegistry.getAll().filter(isGoogleUltraRoute);
      if (!models.length) {
        ctx.ui.notify("Google AI Ultra is not available in this Pi host. Use official Pi with native Google AI Ultra support.", "warning");
        return;
      }
      if (!models.every((model) => ctx.modelRegistry.isUsingOAuth(model))) {
        ctx.ui.notify("Google AI Ultra: OAuth not confirmed. Check /login google-ai-ultra in official Pi.", "warning");
        return;
      }
      const ids = new Set(models.map((model) => model.id));
      const usage = collectUsage(ctx.sessionManager.getEntries(), {
        isPlanMessage: ({ provider, model, api }) => provider === DIRECT && api === API && ids.has(model),
      }).planByProvider?.[DIRECT];
      const lines = [...ids].sort().map((id) => {
        const row = usage?.byModel[id.toLowerCase()];
        return `${id}: ${row ? row.input + row.output + row.cacheRead + row.cacheWrite : 0}`;
      });
      ctx.ui.notify(["Google AI Ultra · recorded session tokens", ...lines,
        "Shared monthly allowance remaining: unknown. Session tokens are not a quota meter."].join("\n"), "info");
    },
  });
}
