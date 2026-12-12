/**
 * Steak Pi compact contextual tool-call rendering.
 *
 * Stacks and collapses consecutive tool calls into a concise, outcome-focused
 * summary (1–3 lines) using Pi's native `registerToolRenderer` + `renderShell: "self"`.
 * - Single-click on a collapsed burst (live or finished) reveals a clean 1-line-per-step breakdown.
 * - `ctrl+o` expands full native tool output (including syntax-highlighted diffs); only the live
 *   burst shows the `ctrl+o` hint.
 * - `/tools [compact|verbose]` toggles mode live; `STEAK_PI_COMPACT_TOOLS=0` disables.
 * - Suppresses repeated `Thinking...` placeholder lines inside tool bursts;
 *   `ctrl+t` reveals thinking, while per-block placeholders inside bursts are hidden.
 */

import {
  AssistantMessageComponent,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Text, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import {
  ensureThinkingCollapseInstalled,
  installThinkingCollapseForPrototype,
  requestActiveTuiRender,
  setThinkingCollapsePredicate,
  uninstallThinkingCollapse,
} from "../src/tui/thinking-collapse.ts";
import { ToolBurstStore, isQuietHubAction, registerCompactBurstProbe, setCompactToolsActive } from "../src/tui/tool-collapse.ts";

const COMPACT_WRAPPER_TAG = Symbol.for("steak-pi.compact-tools.wrapper.v1");
import { extractResultText, sanitizeInline } from "../src/tui/tool-summary.ts";

type ToolRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

const EMPTY_COMPONENT: Component = {
  render: () => [],
  invalidate() {},
};

const DISABLED_VALUES = new Set(["0", "off", "false", "no", "verbose"]);

export function isCompactToolsEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.STEAK_PI_COMPACT_TOOLS?.trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_VALUES.has(raw);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function clampComponent(component: Component): Component {
  return {
    render(width: number): string[] {
      if (width <= 0) return [];
      return component.render(width).map((line) =>
        visibleWidth(line) <= width ? line : truncateToWidth(line, width, "…"),
      );
    },
    invalidate() {
      component.invalidate();
    },
  };
}

function fallbackGenericCall(toolName: string, args: unknown, theme: Theme): Component {
  const summary = sanitizeInline(JSON.stringify(args ?? {}));
  const label = theme.fg("toolTitle", theme.bold(toolName));
  return new Text(summary && summary !== "{}" ? `${label} ${theme.fg("muted", summary)}` : label, 0, 0);
}

function fallbackGenericResult(result: unknown, expanded: boolean, theme: Theme): Component {
  const output = extractResultText(result).trim();
  if (!output) return EMPTY_COMPONENT;
  const lines = output.split("\n");
  const shown = expanded ? lines : lines.slice(0, 10);
  const rest = lines.length - shown.length;
  let text = shown.map((line) => theme.fg("toolOutput", line)).join("\n");
  if (rest > 0) text += theme.fg("muted", `\n... (${rest} more lines, ctrl+o to expand)`);
  return new Text(text, 0, 0);
}

export default function compactToolsExtension(pi: ExtensionAPI): void {
  const envEnabled = isCompactToolsEnvEnabled();
  const store = new ToolBurstStore(envEnabled);
  let activeCtx: ExtensionContext | undefined;
  let probedSessionKey: object | undefined;
  let elapsedTimer: ReturnType<typeof setInterval> | undefined;

  const syncBurstProbe = (ctx: ExtensionContext | undefined) => {
    const nextKey = ctx?.sessionManager as object | undefined;
    if (probedSessionKey && probedSessionKey !== nextKey) {
      registerCompactBurstProbe(probedSessionKey, undefined);
      probedSessionKey = undefined;
    }
    if (nextKey && envEnabled) {
      probedSessionKey = nextKey;
      registerCompactBurstProbe(nextKey, () => store.isLiveBurstActive());
    }
  };
  interface VerboseBoxSlot {
    useStockBox: boolean;
    callBuilder?: (hasFinalResult: boolean) => Component;
    resultBuilder?: () => Component;
    state?: Record<string, unknown>;
    isPartial: boolean;
    isError: boolean;
    theme: Theme;
    cachedBox?: Component;
  }
  const verboseSlots = new Map<string, VerboseBoxSlot>();
  const mountedCallIds = new Set<string>();
  setCompactToolsActive(envEnabled && store.isCompactEnabled());

  const stopElapsedTimer = () => {
    if (elapsedTimer !== undefined) {
      clearInterval(elapsedTimer);
      elapsedTimer = undefined;
    }
  };

  const ensureElapsedTimer = () => {
    if (!store.isCompactEnabled() || activeCtx?.mode !== "tui") {
      stopElapsedTimer();
      return;
    }
    if (elapsedTimer !== undefined) return;
    if (!store.hasRunningTools()) return;
    elapsedTimer = setInterval(() => {
      if (!store.isCompactEnabled() || !store.tickRunningBurst()) {
        stopElapsedTimer();
      }
    }, 1000);
    elapsedTimer.unref?.();
  };

  const syncGlobalExpanded = () => {
    const expanded = Boolean(activeCtx?.ui?.getToolsExpanded?.());
    if (expanded !== store.isGlobalExpanded()) {
      store.setGlobalExpanded(expanded, false);
    }
  };

  const syncThinkingCollapse = () => {
    if (activeCtx && activeCtx.mode !== "tui") return;
    if (store.isCompactEnabled()) {
      setThinkingCollapsePredicate({
        isActive: () => store.isCompactEnabled(),
        hasOpenBurst: () => store.hasOpenBurst(),
      });
      if (!installThinkingCollapseForPrototype(AssistantMessageComponent?.prototype)) {
        ensureThinkingCollapseInstalled();
      }
    } else {
      setThinkingCollapsePredicate(undefined);
      uninstallThinkingCollapse();
    }
  };

  // Install thinking suppression directly at load when compact mode is active (M8: independent of statusline header).
  if (envEnabled) {
    syncThinkingCollapse();
  }

  const rebuildFromSession = (ctx: ExtensionContext) => {
    stopElapsedTimer();
    verboseSlots.clear();
    mountedCallIds.clear();
    activeCtx = ctx;
    if (ctx.mode !== "tui") return;
    syncGlobalExpanded();
    const mgr = ctx.sessionManager as {
      buildContextEntries?: () => unknown[];
      getBranch?: () => unknown[];
      getEntries?: () => unknown[];
    } | undefined;
    const entries = typeof mgr?.buildContextEntries === "function"
      ? mgr.buildContextEntries()
      : typeof mgr?.getBranch === "function"
        ? mgr.getBranch()
        : mgr?.getEntries?.() ?? [];
    store.indexSessionBranch(entries, ctx.cwd);
    syncThinkingCollapse();
    syncBurstProbe(ctx);
  };

  // Register tool renderer interceptor once at extension load.
  // When STEAK_PI_COMPACT_TOOLS=0 at launch, pass straight through to stock Pi renderers.
  if (typeof pi.registerToolRenderer === "function") {
    pi.registerToolRenderer((toolName: string, next: () => ToolRenderers | undefined) => {
      if (!envEnabled) return next();

      const rawNext = next();
      // On cross-version /reload where two Steak Pi packages load, unwrap an earlier compact-tools
      // wrapper so the newer release wraps Pi's stock renderer cleanly instead of double-wrapping.
      const tagged = rawNext as (ToolRenderers & { [COMPACT_WRAPPER_TAG]?: ToolRenderers | undefined }) | undefined;
      const fallback = tagged && COMPACT_WRAPPER_TAG in tagged ? tagged[COMPACT_WRAPPER_TAG] : rawNext;

      const isQuietHub = (args: unknown, result?: unknown): boolean => {
        if (toolName !== "ultraterm_hub") return false;
        const action = sanitizeInline(asRecord(args).action ?? asRecord(asRecord(result).details).action).toLowerCase();
        return isQuietHubAction(action);
      };
      const isPendingHubAction = (args: unknown, argsComplete?: boolean): boolean => {
        if (toolName !== "ultraterm_hub") return false;
        const action = sanitizeInline(asRecord(args).action);
        return !action && argsComplete !== true;
      };

      const useStockBox = fallback?.renderShell !== "self";
      const makeBoxBgFn = (theme: Theme, isPartial: boolean, isError: boolean) => {
        if (typeof (theme as { bg?: unknown }).bg !== "function") return undefined;
        const token = isPartial ? "toolPendingBg" : isError ? "toolErrorBg" : "toolSuccessBg";
        return (text: string) => theme.bg(token, text);
      };

      const wrapped: ToolRenderers & { [COMPACT_WRAPPER_TAG]?: ToolRenderers | undefined } = {
        [COMPACT_WRAPPER_TAG]: fallback,
        renderShell: "self",
        renderCall(args: unknown, theme: Theme, context: ToolRenderContext): Component {
          syncGlobalExpanded();
          const callIdEarly = context.toolCallId;
          if (toolName === "ultraterm_hub" && (isQuietHub(args) || isPendingHubAction(args, context.argsComplete))) {
            store.registerHubCall(callIdEarly, args, context.invalidate);
            const action = asRecord(args).action;
            const fallbackCtx = { ...context, lastComponent: undefined };
            let cachedQuietCall: Component | undefined;
            return {
              render(width: number) {
                if (store.isCompactEnabled() && !store.isGlobalExpanded() && (!sanitizeInline(action) || isQuietHubAction(action))) {
                  return [];
                }
                if (!cachedQuietCall) {
                  try {
                    cachedQuietCall = fallback?.renderCall ? fallback.renderCall(args, theme, fallbackCtx) : EMPTY_COMPONENT;
                  } catch {
                    cachedQuietCall = EMPTY_COMPONENT;
                  }
                }
                return cachedQuietCall.render(width);
              },
              invalidate() { cachedQuietCall = undefined; },
            };
          }
          mountedCallIds.add(callIdEarly);
          store.registerCall(context.toolCallId, toolName, args, context.cwd, {
            argsComplete: context.argsComplete,
            executionStarted: context.executionStarted,
            expanded: context.expanded,
            invalidate: context.invalidate,
            fallbackRenderers: fallback,
            renderContext: context,
          });

          const callId = context.toolCallId;
          const activeTheme = theme;
          // Built-in Pi renderers expect lastComponent to be their own component instance (never our wrapper).
          const buildCall = (hasFinalResult: boolean): Component => {
            const fallbackCtx = {
              ...context,
              lastComponent: undefined,
              argsComplete: hasFinalResult ? false : context.argsComplete,
            };
            try {
              return fallback?.renderCall
                ? clampComponent(fallback.renderCall(args, activeTheme, fallbackCtx))
                : fallbackGenericCall(toolName, args, activeTheme);
            } catch {
              return fallbackGenericCall(toolName, args, activeTheme);
            }
          };

          const existingSlot = verboseSlots.get(callId);
          verboseSlots.set(callId, {
            useStockBox,
            callBuilder: buildCall,
            resultBuilder: existingSlot?.resultBuilder,
            state: (context.state as Record<string, unknown> | undefined) ?? existingSlot?.state,
            isPartial: existingSlot?.resultBuilder ? existingSlot.isPartial : context.isPartial,
            isError: existingSlot?.resultBuilder ? existingSlot.isError : context.isError,
            theme: activeTheme,
            cachedBox: undefined,
          });

          return {
            render(width: number) {
              if (!store.isCompactEnabled()) {
                const slot = verboseSlots.get(callId);
                if (slot) {
                  if (!slot.cachedBox) {
                    const hasFinalResult = Boolean(slot.resultBuilder && !slot.isPartial);
                    if (hasFinalResult && slot.state) {
                      const stale = slot.state.callComponent as { previewPending?: boolean; previewArgsKey?: unknown } | undefined;
                      if (stale?.previewPending) {
                        stale.previewArgsKey = undefined;
                        delete slot.state.callComponent;
                      }
                    }
                    // Build both call and result BEFORE rendering either so self-shelled renderers
                    // like Pi's built-in `edit` mutate `state.callComponent` with the diff and
                    // settled background before the first frame paints.
                    const callComp = slot.callBuilder ? slot.callBuilder(hasFinalResult) : undefined;
                    const resultComp = slot.resultBuilder ? slot.resultBuilder() : undefined;
                    const wrapper = slot.useStockBox
                      ? new Box(1, 1, makeBoxBgFn(slot.theme, slot.isPartial, slot.isError))
                      : new Container();
                    if (callComp) wrapper.addChild(callComp);
                    if (resultComp) wrapper.addChild(resultComp);
                    slot.cachedBox = clampComponent(wrapper);
                  }
                  return slot.cachedBox.render(width);
                }
                return buildCall(false).render(width);
              }
              return store.renderForToolCall(callId, width, activeTheme);
            },
            invalidate() {
              const slot = verboseSlots.get(callId);
              if (slot) slot.cachedBox = undefined;
            },
          };
        },
        renderResult(result, options, theme, context): Component {
          syncGlobalExpanded();
          const callIdEarly = context.toolCallId;
          const envelope = asRecord(result);
          const detailsAction = asRecord(envelope.details).action;
          const failed = envelope.isError === true || context.isError === true;
          if (toolName === "ultraterm_hub" && (isQuietHub(context.args, result) || store.isQuietHubCall(callIdEarly))) {
            store.registerHubCall(callIdEarly, { action: detailsAction ?? asRecord(context.args).action }, context.invalidate);
            const fallbackCtx = { ...context, lastComponent: undefined };
            let cachedQuietRes: Component | undefined;
            return {
              render(width: number) {
                if (store.isCompactEnabled() && !options?.expanded && !failed) {
                  return [];
                }
                if (!cachedQuietRes) {
                  try {
                    cachedQuietRes = fallback?.renderResult ? fallback.renderResult(result, options, theme, fallbackCtx) : EMPTY_COMPONENT;
                  } catch {
                    cachedQuietRes = EMPTY_COMPONENT;
                  }
                }
                return cachedQuietRes.render(width);
              },
              invalidate() { cachedQuietRes = undefined; },
            };
          }
          // Always track call & result even while in verbose mode so `/tools compact` <-> `/tools verbose`
          // round-trips cleanly across every existing tool component in the session.
          store.registerCall(context.toolCallId, toolName, context.args, context.cwd, {
            argsComplete: true,
            executionStarted: true,
            expanded: options.expanded,
            invalidate: context.invalidate,
            fallbackRenderers: fallback,
            renderContext: context,
          });
          store.applyResult(context.toolCallId, result, {
            isError: failed,
            isPartial: options.isPartial,
            expanded: options.expanded,
            showImages: context.showImages,
          });

          const callId = context.toolCallId;
          const activeTheme = theme;
          const fallbackCtx = { ...context, lastComponent: undefined };
          const buildResult = (): Component => {
            try {
              return fallback?.renderResult
                ? clampComponent(fallback.renderResult(result, options, activeTheme, fallbackCtx))
                : clampComponent(fallbackGenericResult(result, options.expanded, activeTheme));
            } catch {
              return clampComponent(fallbackGenericResult(result, options.expanded, activeTheme));
            }
          };

          const existingSlot = verboseSlots.get(callId);
          verboseSlots.set(callId, {
            useStockBox,
            callBuilder: existingSlot?.callBuilder,
            resultBuilder: buildResult,
            state: (context.state as Record<string, unknown> | undefined) ?? existingSlot?.state,
            isPartial: options.isPartial,
            isError: context.isError,
            theme: activeTheme,
            cachedBox: undefined,
          });

          let cachedFallback: Component | undefined;
          return {
            render(width: number) {
              // In compact mode, and in verbose mode whenever `renderCall` owns the combined slot,
              // output is rendered strictly by `renderCall` so call+result stay ordered and never double.
              if (store.isCompactEnabled()) return mountedCallIds.has(callId) ? [] : store.renderForToolCall(callId, width, activeTheme);
              const slot = verboseSlots.get(callId);
              if (slot?.callBuilder) return [];
              if (!cachedFallback) {
                cachedFallback = buildResult();
              }
              return cachedFallback.render(width);
            },
            invalidate() {
              cachedFallback = undefined;
              const slot = verboseSlots.get(callId);
              if (slot) slot.cachedBox = undefined;
            },
          };
        },
      };
      return wrapped;
    });
  }

  // Session lifecycle hooks (session_start / session_tree / session_compact fire before renderInitialMessages).
  pi.on("session_start", async (_event, ctx) => {
    rebuildFromSession(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    rebuildFromSession(ctx);
  });

  pi.on("session_compact", async (_event, ctx) => {
    rebuildFromSession(ctx);
  });

  pi.on("session_shutdown", async () => {
    stopElapsedTimer();
    verboseSlots.clear();
    mountedCallIds.clear();
    store.reset();
    setCompactToolsActive(false);
    if (probedSessionKey) {
      registerCompactBurstProbe(probedSessionKey, undefined);
      probedSessionKey = undefined;
    }
    setThinkingCollapsePredicate(undefined);
    uninstallThinkingCollapse();
    activeCtx = undefined;
  });

  pi.on("agent_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    activeCtx = ctx;
    syncBurstProbe(ctx);
    store.onAgentStart();
  });

  // Event-driven burst topology (never derived from render order).
  pi.on("message_start", async (event, ctx) => {
    if (ctx.mode !== "tui") return;
    activeCtx = ctx;
    const msg = asRecord(event.message);
    if (msg.role === "custom" && msg.customType === "ultraterm-subagents-complete") {
      store.applySubagentCompletionDetails(msg.details);
    }
    if (msg.role === "user" || (msg.role === "custom" && msg.display !== false)) {
      store.sealOpenBurst();
    }
  });

  pi.on("message_update", async (event, ctx) => {
    if (ctx.mode !== "tui") return;
    activeCtx = ctx;
    const message = asRecord(event.message);
    if (message.role !== "assistant") return;

    const content = Array.isArray(message.content) ? message.content : [];
    const hasToolOrVisibleText = content.some((rawBlock) => {
      const b = asRecord(rawBlock);
      return b.type === "toolCall" || (b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0);
    });
    const delta = asRecord(event.assistantMessageEvent);
    if ((delta.type === "thinking_start" || delta.type === "thinking_delta") && !hasToolOrVisibleText) {
      store.setThinkingAfterOpenBurst(true);
    } else if (delta.type === "text_delta" && typeof delta.delta === "string" && delta.delta.trim().length > 0) {
      store.sealOpenBurst();
    }

    // Register tool calls in assistant message order so parallel calls anchor on the last call.
    for (const rawBlock of content) {
      const block = asRecord(rawBlock);
      if (block.type !== "toolCall") continue;
      const id = typeof block.id === "string" ? block.id : "";
      const name = typeof block.name === "string" ? block.name : "";
      if (!id || !name) continue;
      if (name === "ultraterm_hub") {
        const action = sanitizeInline(asRecord(block.arguments).action).toLowerCase();
        if (!action || isQuietHubAction(action)) {
          store.registerHubCall(id, block.arguments);
        } else {
          store.registerCall(id, name, block.arguments, ctx.cwd, { argsComplete: false });
        }
      } else {
        store.registerCall(id, name, block.arguments, ctx.cwd, { argsComplete: false });
      }
    }
  });

  pi.on("message_end", async (event, ctx) => {
    if (ctx.mode !== "tui") return;
    activeCtx = ctx;
    const message = asRecord(event.message);
    if (message.role !== "assistant") return;

    const content = Array.isArray(message.content) ? message.content : [];
    const hasToolCalls = content.some((b) => asRecord(b).type === "toolCall");
    const hasVisibleText = content.some((b) => {
      const item = asRecord(b);
      return item.type === "text" && typeof item.text === "string" && item.text.trim().length > 0;
    });
    const stopReason = message.stopReason;

    if (stopReason === "aborted" || stopReason === "error") {
      const errMsg = typeof message.errorMessage === "string"
        ? message.errorMessage
        : stopReason === "aborted"
          ? "Operation aborted"
          : "Error";
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (block.type !== "toolCall" || typeof block.id !== "string") continue;
        const call = store.getCall(block.id);
        if (call && (call.status === "preparing" || call.status === "running")) {
          store.applyResult(block.id, { content: [{ type: "text", text: errMsg }], isError: true }, {
            isError: true,
            isPartial: false,
            interrupted: stopReason === "aborted",
          });
        }
      }
      store.sealOpenBurst();
      stopElapsedTimer();
      return;
    }

    if (hasVisibleText && !hasToolCalls) {
      store.sealOpenBurst();
    }
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    if (ctx.mode !== "tui") return;
    activeCtx = ctx;
    if ((event as { parentToolCallId?: string }).parentToolCallId) return;
    if (event.toolName === "ultraterm_hub") {
      const action = sanitizeInline(asRecord(event.args).action).toLowerCase();
      if (!action || isQuietHubAction(action)) {
        store.registerHubCall(event.toolCallId, event.args);
        return;
      }
    }
    store.markExecutionStarted(event.toolCallId, event.toolName, event.args, ctx.cwd);
    ensureElapsedTimer();
  });

  pi.on("tool_execution_update", async (event, ctx) => {
    if (ctx.mode !== "tui") return;
    activeCtx = ctx;
    if (event.toolName === "ultraterm_hub" && store.isQuietHubCall(event.toolCallId)) return;
    store.applyResult(event.toolCallId, event.partialResult, {
      isError: false,
      isPartial: true,
    });
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    if (ctx.mode !== "tui") return;
    activeCtx = ctx;
    if (event.toolName === "ultraterm_hub" && (store.isQuietHubCall(event.toolCallId) || isQuietHubAction(asRecord(asRecord(event.result).details).action))) {
      return;
    }
    store.applyResult(event.toolCallId, event.result, {
      isError: event.isError,
      isPartial: false,
    });
    if (!store.hasRunningTools()) {
      stopElapsedTimer();
      store.onToolExecutionEnd();
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    activeCtx = ctx;
    stopElapsedTimer();
    store.onAgentEnd();
  });

  // `/tools [compact|verbose|status]` toggle for the active session.
  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("tools", {
      description: "Switch tool-call display between compact (stacked) and verbose",
      handler: async (args, ctx) => {
        activeCtx = ctx;
        const token = sanitizeInline(args).toLowerCase();
        if (token === "status") {
          ctx.ui.notify(
            `Tool display: ${store.isCompactEnabled() ? "compact (stacked)" : "verbose (stock)"}`,
            "info",
          );
          return;
        }
        let nextEnabled: boolean;
        if (token === "compact" || token === "on") {
          nextEnabled = true;
        } else if (token === "verbose" || token === "off" || token === "stock") {
          nextEnabled = false;
        } else if (!token) {
          nextEnabled = !store.isCompactEnabled();
        } else {
          ctx.ui.notify("Usage: /tools [compact|verbose|status]", "warning");
          return;
        }

        if (!envEnabled && nextEnabled) {
          ctx.ui.notify("Compact tools were disabled by STEAK_PI_COMPACT_TOOLS=0 at launch.", "warning");
          return;
        }

        store.setCompactEnabled(nextEnabled);
        setCompactToolsActive(nextEnabled);
        if (!nextEnabled) stopElapsedTimer();
        else ensureElapsedTimer();
        syncThinkingCollapse();
        requestActiveTuiRender();
        ctx.ui.notify(
          `Tool display: ${nextEnabled ? "compact (stacked)" : "verbose (stock)"}`,
          "info",
        );
      },
    });
  }
}
