// Google Antigravity CLI (agy) route. Steak Pi never talks to Google's service itself: it runs the official `agy` binary.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { INSTALL_COMMAND } from "./errors.ts";
import { LEGACY_NOTICE, legacyEnabledConfig } from "./legacy.ts";
import { agyStatus, createAgyProvider } from "./provider.ts";
import { acpPlanToTodoState, resetAcpSessions, setAcpPermissionHandler, setAcpPlanHandler } from "./acp/session.ts";
import { setAcpLog } from "./acp/transport.ts";
import { createTodoPanel, hasTodoPlan } from "../../src/todo-render.ts";
import { getPinnedPanelSource, setPinnedPanel } from "../../src/tui/pinned-panels.ts";

const AGY_PLAN_SOURCE = "agy-plan";

function clearAgyPlanPanel(ctx: ExtensionContext | undefined): void {
  if (!ctx?.ui) return;
  try {
    if (getPinnedPanelSource(ctx, "todo") === AGY_PLAN_SOURCE) {
      setPinnedPanel(ctx, "todo", undefined);
    }
  } catch { /* panel teardown never fails */ }
}

/** Event-handler contexts only carry approvals/logging; tool declarations and execution belong to the provider step. */
function attachContext(ctx: ExtensionContext): void {
  setAcpPermissionHandler(async (request) => {
    const allowed = request.options.find((option) => String(option.kind ?? "").startsWith("allow"));
    if (!ctx.hasUI) return undefined; // no dialog: never auto-approve an agy tool
    try {
      const approved = await ctx.ui.confirm(`Allow agy to ${request.title}?`, `The Antigravity CLI asked for permission. Steak Pi sends this to your normal approval path; agy's own permissions are not bypassed.`);
      return approved ? allowed?.optionId : undefined;
    } catch { return undefined; }
  });
  setAcpPlanHandler((entries) => {
    try {
      // Never clobber a persisted pi_todo plan; mirror ACP plan updates only when pi_todo does not own the panel.
      if (getPinnedPanelSource(ctx, "todo") === "todo-tool") return;
      const state = acpPlanToTodoState(entries);
      setPinnedPanel(
        ctx,
        "todo",
        hasTodoPlan(state) ? (_tui, theme) => createTodoPanel(state, theme) : undefined,
        JSON.stringify(state),
        AGY_PLAN_SOURCE,
      );
    } catch { /* plan rendering never breaks the turn */ }
  });
  setAcpLog((message) => { try { ctx.ui.notify(message, "warning"); } catch { /* logging never breaks the turn */ } });
}

export default function agyExtension(pi: ExtensionAPI): void {
  pi.registerProvider(createAgyProvider());
  // Approval/logging contexts are event-scoped; the tool loop reads Pi's normalized transcript on each provider step.
  for (const event of ["session_start", "agent_start", "before_provider_request", "context"] as const) {
    pi.on(event as never, ((_event: unknown, ctx: ExtensionContext) => {
      attachContext(ctx);
      if (event === "session_start") {
        clearAgyPlanPanel(ctx);
        if (legacyEnabledConfig()) ctx.ui.notify(LEGACY_NOTICE, "warning");
        return void resetAcpSessions({ keepIsolated: true });
      }
    }) as never);
  }
  pi.on("session_tree", (_event, ctx) => { clearAgyPlanPanel(ctx); return resetAcpSessions({ keepIsolated: true }); });
  pi.on("session_compact", (_event, ctx) => { clearAgyPlanPanel(ctx); return resetAcpSessions({ keepIsolated: true }); });
  pi.events?.on?.("ultracompress:auto_compact", () => { void resetAcpSessions({ keepIsolated: true }); });
  pi.on("session_shutdown", (_event, ctx) => { clearAgyPlanPanel(ctx); return resetAcpSessions(); });
  pi.registerCommand("agy-status", {
    description: "Check the Antigravity CLI (agy) install and sign-in",
    handler: async (_args, ctx) => {
      // An explicit check skips the 10-minute reuse of a good answer and the ordinary failure backoff, but never the
      // 30 s floor or a throttle wait; the message says when the answer is cached and why.
      const status = await agyStatus(ctx.signal, { force: true });
      if (!status.ok) { ctx.ui.notify(status.error.message, "error"); return; }
      ctx.ui.notify(`agy is installed and signed in (${status.models} models on this plan${status.note ? `; ${status.note}` : ""}). Install command if needed: ${INSTALL_COMMAND}`, "info");
    },
  });
}

export { createAgyProvider } from "./provider.ts";
export { streamAgy } from "./stream.ts";
export { streamAgyAcp } from "./acp/stream.ts";
