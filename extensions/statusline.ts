import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { applyDefaultTheme } from "../src/default-theme.ts";
import { companionActivity, createActivitySignal } from "../src/tui/activity-signal.ts";
import { HoldDeleteEditor } from "../src/tui/hold-delete-editor.ts";
import {
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
  type ReadonlyFooterDataProvider,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  initialCompanionState,
  reduceCompanionState,
  type CompanionAction,
  type CompanionState,
} from "../src/tui/model.ts";
import {
  collectUsage,
  emptyUsage,
  lastRoutedModel,
  renderCompanionFooter,
  renderCompanionHeader,
  renderComposerBands,
  type ContextSnapshot,
  type SemanticPalette,
} from "../src/tui/render.ts";
import { contextPressure } from "../src/tui/context-pressure.ts";
import { ensureThinkingCollapseInstalled, registerActiveTui } from "../src/tui/thinking-collapse.ts";
import { isCompactBurstActive } from "../src/tui/tool-collapse.ts";
import { disposeMainScreenClicks, ensureMainScreenClicks } from "../src/tui/main-screen-clicks.ts";
import { isFreeModelId, planPool, ProratedSpendTracker, type ModelCostRates } from "../src/tui/prorated-spend.ts";
import { isFlatPlanRoute } from "../src/subscription-first-routing.ts";
import { interactiveChainModelConfig, interactiveChainSteps, isInteractiveChainModel } from "../src/interactive-chain-model.ts";
import { effectiveAgyContextWindow } from "./agy/acp/options.ts";

/**
 * Steak Pi companion UI.
 *
 * This gives Pi's native editor Steak Pi's integrated status band and prompt gutter,
 * while preserving CustomEditor's editing, autocomplete, history, IME, mouse,
 * application shortcuts, and submission behavior. Transcript and tool renderers
 * remain native. Every color comes from the active Pi theme; there is no polling,
 * subprocess, provider hook, or idle background work.
 */

function paletteFor(theme: Theme): SemanticPalette {
  return {
    accent: (text) => theme.fg("accent", text),
    text: (text) => theme.fg("text", text),
    muted: (text) => theme.fg("muted", text),
    dim: (text) => theme.fg("dim", text),
    success: (text) => theme.fg("success", text),
    warning: (text) => theme.fg("warning", text),
    error: (text) => theme.fg("error", text),
    bold: (text) => theme.bold(text),
  };
}

function sessionHint(reason: string, hasConversation: boolean, sessionFile?: string): string {
  if (reason === "resume" || (reason === "startup" && hasConversation && sessionFile)) return "resumed";
  if (reason === "fork") return "forked";
  if (reason === "new") return "new session";
  return "";
}

function contextSnapshot(ctx: ExtensionContext, pi: ExtensionAPI): ContextSnapshot | undefined {
  const usage = ctx.getContextUsage();
  if (!usage) return undefined;
  let contextWindow = usage.contextWindow;
  let percent = usage.percent ?? null;
  let effectiveModel = ctx.model;
  if (ctx.model?.provider === "agy" && typeof ctx.model.id === "string") {
    const learned = effectiveAgyContextWindow(ctx.model.id);
    if (learned && learned > 0 && learned !== contextWindow) {
      contextWindow = learned;
      percent = usage.tokens !== null ? (usage.tokens / learned) * 100 : null;
      effectiveModel = { ...ctx.model, contextWindow: learned };
    }
  }
  return {
    percent,
    contextWindow,
    tokens: usage.tokens,
    pressure: contextPressure(usage.tokens, contextWindow, effectiveModel, pi.getSettings()),
  };
}

function sameState(left: CompanionState, right: CompanionState): boolean {
  if (
    left.phase !== right.phase ||
    left.detail !== right.detail ||
    left.agentActive !== right.agentActive ||
    left.promptDepth !== right.promptDepth ||
    left.hadError !== right.hadError
  ) return false;
  const leftTools = Object.entries(left.activeTools);
  const rightTools = Object.entries(right.activeTools);
  return leftTools.length === rightTools.length &&
    leftTools.every(([id, name]) => right.activeTools[id] === name);
}

function workingMessage(state: CompanionState): string | undefined {
  switch (state.phase) {
    case "thinking": return "thinking";
    case "responding": return "responding";
    case "tool": return Object.keys(state.activeTools).length > 1 ? "running tools" : "running tool";
    case "waiting": return "waiting for input";
    case "compacting": return "compacting";
    default: return undefined;
  }
}

function isModelUsingOAuth(
  registry: ExtensionContext["modelRegistry"] | undefined,
  model: NonNullable<ExtensionContext["model"]> | undefined,
): boolean {
  if (!registry || !model || typeof registry.isUsingOAuth !== "function") return false;
  try {
    return registry.isUsingOAuth(model) === true;
  } catch {
    return false;
  }
}

export default function companionUiExtension(pi: ExtensionAPI): void {
  let state: CompanionState = initialCompanionState();
  let requestRender = () => {};
  let usageDirty = true;
  let cachedUsage = emptyUsage();
  let cachedRouted: string | undefined;
  let spendTracker = new ProratedSpendTracker({ onUpdate: () => requestRender() });
  const refreshSpend = (ctx: ExtensionContext) => {
    const model = ctx.model;
    if (!model?.provider) return;
    if (planPool(model.provider) === "codex" && (!isModelUsingOAuth(ctx.modelRegistry, model) || !isFlatPlanRoute(model, true))) return;
    spendTracker.refresh(model.provider, true, ctx.sessionManager.getSessionFile() ?? undefined);
  };

  let signalMode = "";
  const signalActivity = createActivitySignal(
    (data) => { process.stdout.write(data); },
    () => ({ mode: signalMode, isTTY: !!process.stdout.isTTY, slot: process.env.ULTRATERM_SLOT }),
  );
  const emitActivity = (ctx: ExtensionContext, reset = false) => {
    signalMode = ctx.mode;
    signalActivity(companionActivity(state), reset);
  };

  const update = (action: CompanionAction, ctx: ExtensionContext) => {
    const next = reduceCompanionState(state, action);
    if (sameState(state, next)) return;
    state = next;
    emitActivity(ctx);
    ctx.ui.setWorkingMessage(workingMessage(state));
    requestRender();
  };

  pi.on("session_start", async (event, ctx) => {
    if (ctx.mode !== "tui") return;
    applyDefaultTheme(ctx.ui, { agentDir: () => getAgentDir(), cwd: ctx.cwd });

    const entries = ctx.sessionManager.getEntries();
    const hasConversation = entries.some((entry) =>
      entry.type === "message" &&
      (entry.message.role === "user" || entry.message.role === "assistant" || entry.message.role === "toolResult")
    );
    state = initialCompanionState(
      sessionHint(
        event.reason,
        hasConversation,
        ctx.sessionManager.getSessionFile() ?? undefined,
      ),
    );
    emitActivity(ctx, true);
    usageDirty = true;

    ctx.ui.setHeader((tui, theme) => {
      registerActiveTui(tui);
      ensureMainScreenClicks(tui, process.env, (message) => ctx.ui.notify(message, "warning"));
      return {
        invalidate() {},
        render(width: number) {
          ensureThinkingCollapseInstalled();
          return renderCompanionHeader(width, paletteFor(theme));
        },
      };
    });

    let footerData: ReadonlyFooterDataProvider | undefined;
    const isPlanModel = (physical: NonNullable<ExtensionContext["model"]>): boolean => {
      const oauth = isModelUsingOAuth(ctx.modelRegistry, physical);
      // Pi's OpenAI endpoint supports both subscriptions and metered keys at the same URL.
      return (planPool(physical.provider) !== "codex" || oauth) && isFlatPlanRoute(physical, oauth);
    };
    const isPlanRouteFor = (provider: string, modelId: string, api?: string): boolean => {
      if (!provider || isFreeModelId(modelId)) return false;
      const physical = ctx.modelRegistry?.find?.(provider, modelId)
        ?? (ctx.model?.provider === provider && ctx.model.id === modelId ? ctx.model : undefined);
      if (physical) {
        if (api && physical.api && api !== physical.api && planPool(provider) === "codex") return false;
        return isPlanModel(physical);
      }
      if (provider === "agy") return isFlatPlanRoute({ provider: "agy", baseUrl: "process://agy" });
      if (provider === "claude-code") return isFlatPlanRoute({ provider: "claude-code", baseUrl: "process://claude-code" });
      return false;
    };

    const snapshot = () => {
      const model = ctx.model as { provider?: string; id?: string; api?: string } | undefined;
      const usage = (() => {
        if (usageDirty) {
          const entries = ctx.sessionManager.getEntries();
          cachedUsage = collectUsage(entries, {
            isPlanMessage: ({ provider, model: modelId, api }) => isPlanRouteFor(provider, modelId, api),
            planProvider: planPool,
          });
          cachedRouted = lastRoutedModel(entries);
          usageDirty = false;
        }
        return cachedUsage;
      })();
      const routed = model?.api === "pi-virtual" ? cachedRouted : undefined;
      const routedProvider = model?.api === "pi-virtual" && routed && routed.includes("/")
        ? routed.slice(0, routed.indexOf("/"))
        : undefined;
      const routedModelId = routedProvider && routed ? routed.slice(routedProvider.length + 1) : undefined;
      const fallbackVirtualRoute = (() => {
        if (routedProvider || model?.api !== "pi-virtual" || !ctx.model) return undefined;
        const config = interactiveChainModelConfig();
        if (!isInteractiveChainModel(ctx.model, config)) return undefined;
        const first = interactiveChainSteps(config)[0];
        return first ? { provider: first.provider, id: first.id } : undefined;
      })();
      const effectiveProvider = routedProvider ?? fallbackVirtualRoute?.provider ?? model?.provider;
      const effectiveModelId = routedModelId ?? fallbackVirtualRoute?.id ?? model?.id;
      const planRoute = (() => {
        if (!ctx.model) return false;
        if (isFreeModelId(effectiveModelId)) return false;
        if (routedProvider && routedModelId) return isPlanRouteFor(routedProvider, routedModelId);
        if (fallbackVirtualRoute) return isPlanRouteFor(fallbackVirtualRoute.provider, fallbackVirtualRoute.id);
        return isPlanModel(ctx.model);
      })();
      const sessionFile = ctx.sessionManager.getSessionFile() ?? undefined;
      const costLookupFor = (prov: string) => (modelId: string): ModelCostRates | undefined => {
        const found = ctx.modelRegistry?.find?.(prov, modelId) as { cost?: ModelCostRates } | undefined;
        return found?.cost;
      };
      const proratedCost = (() => {
        if (!planRoute || !effectiveProvider) return undefined;
        const byProvider = usage.planByProvider;
        const provKeys = byProvider ? Object.keys(byProvider) : [];
        if (provKeys.length > 0) {
          let sum = 0;
          let pricedAny = false;
          const normalizedActive = planPool(effectiveProvider);
          const targets = new Set<string>(provKeys);
          targets.add(normalizedActive);
          for (const prov of targets) {
            const entry = byProvider?.[prov];
            const tokens = entry?.total ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
            const est = spendTracker.estimate(prov, tokens, {
              sessionByModel: entry?.byModel,
              activeModel: prov === normalizedActive ? effectiveModelId : undefined,
              sessionFile,
              modelCostRates: costLookupFor(prov === normalizedActive ? effectiveProvider : prov),
            });
            if (est !== null) {
              sum += est.usd;
              pricedAny = true;
            } else if (prov === normalizedActive) {
              return null;
            }
          }
          return pricedAny ? sum : null;
        }
        return spendTracker.estimate(effectiveProvider, {
          input: usage.cost > 0 ? (usage.planInput ?? 0) : (usage.planInput ?? usage.input),
          output: usage.cost > 0 ? (usage.planOutput ?? 0) : (usage.planOutput ?? usage.output),
          cacheRead: usage.cost > 0 ? (usage.planCacheRead ?? 0) : (usage.planCacheRead ?? usage.cacheRead),
          cacheWrite: usage.cost > 0 ? (usage.planCacheWrite ?? 0) : (usage.planCacheWrite ?? usage.cacheWrite),
          occupancyFallback: usage.cost > 0 ? usage.planOccupancyFallback : (usage.planOccupancyFallback ?? usage.occupancyFallback),
        }, {
          activeModel: effectiveModelId,
          sessionFile,
          modelCostRates: costLookupFor(effectiveProvider),
        })?.usd ?? null;
      })();
      return {
        state,
        cwd: ctx.cwd,
        branch: footerData?.getGitBranch() ?? undefined,
        sessionName: ctx.sessionManager.getSessionName() ?? undefined,
        model: ctx.model,
        provider: model?.provider,
        // Under a virtual selection the band shows the virtual name plus the physical
        // route that answered the latest assistant message; cost stays per-message.
        routed,
        thinking: ctx.thinkingLevel,
        usage,
        context: contextSnapshot(ctx, pi),
        planRoute,
        proratedCost,
        weeklySpend: planRoute && proratedCost == null && effectiveProvider
          ? spendTracker.weeklySpend(effectiveProvider) : undefined,
        gptMeterPending: planRoute && !!effectiveProvider && planPool(effectiveProvider) === "codex",
        suppressActiveStatus: isCompactBurstActive(ctx.sessionManager as object | undefined),
      };
    };

    ctx.ui.setFooter((tui, theme, data: ReadonlyFooterDataProvider) => {
      footerData = data;
      requestRender = () => tui.requestRender();
      const unsubscribe = data.onBranchChange(requestRender);
      return {
        dispose() {
          unsubscribe();
          footerData = undefined;
          requestRender = () => {};
        },
        invalidate() {},
        render(width: number) {
          try {
            return renderCompanionFooter(width, {
              extensionStatuses: Array.from(
          footerData?.getExtensionStatuses().entries() ?? [],
        )
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([, value]) => value),
            }, paletteFor(theme));
          } catch {
            return [theme.fg("dim", "Steak Pi".slice(0, Math.max(0, width)))];
          }
        },
      };
    });

    class SteakBandEditor extends HoldDeleteEditor {
      private bandLineCount = 1;

      constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) {
        super(tui, theme, keybindings, { paddingX: 0 });
      }

      private contentLineCount(): number {
        return (this as unknown as { renderedVisibleLineCount: number })
          .renderedVisibleLineCount;
      }

      override render(width: number): string[] {
        if (width <= 3) return super.render(width);
        const gutterWidth = 3;
        const innerWidth = width - gutterWidth;
        const base = super.render(innerWidth);
        const contentCount = this.contentLineCount();
        const theme = ctx.ui.theme;
        const bashMarker = theme.fg("bashMode", "─");
        const isBashMode = bashMarker !== theme.fg("accent", "─")
          && this.borderColor("─") === bashMarker;
        const paintGutter = isBashMode
          ? (text: string) => this.borderColor(text)
          : (text: string) => theme.fg("accent", text);
        const content = base.slice(1, 1 + contentCount).map((line, index) => {
          let rendered = line;
          if (index === 0 && this.getText().length === 0) {
            const cursor = truncateToWidth(rendered, 1, "");
            const hint = theme.fg(
              "dim",
              truncateToWidth(" Message", innerWidth - 1, ""),
            );
            const used = visibleWidth(cursor) + visibleWidth(hint);
            rendered = cursor + hint + " ".repeat(Math.max(0, innerWidth - used));
          }
          const gutter = index === 0 ? "╰─ " : "   ";
          return paintGutter(gutter) + rendered;
        });
        const autocomplete = base.slice(contentCount + 2).map(
          (line) => paintGutter("   ") + line,
        );
        const bands = renderComposerBands(width, snapshot(), paletteFor(theme));
        this.bandLineCount = bands.length;
        return [...bands, ...content, ...autocomplete];
      }

      override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        if (event.width <= 3) return super.handleMouse(event);
        if (event.y < this.bandLineCount) return { handled: true, focus: true };
        const contentCount = this.contentLineCount();
        const nativeY = event.y - this.bandLineCount + 1;
        return super.handleMouse({
          ...event,
          width: event.width - 3,
          x: Math.max(0, event.x - 3),
          // Native editor has one top border and a bottom border, both replaced
          // by our adaptive bands/gutter. Autocomplete remains below content.
          y: nativeY > contentCount ? nativeY + 1 : nativeY,
        });
      }
    }

    // The first editor is native, so its getText() can still be a paste label.
    // Capture through Pi's expanded UI getter before the host replaces it.
    const startupDraft = ctx.ui.getEditorText();
    ctx.ui.setWorkingVisible(false);
    ctx.ui.setEditorComponent(
      (tui, theme, keybindings) => new SteakBandEditor(tui, theme, keybindings),
    );
    if (startupDraft) ctx.ui.setEditorText(startupDraft);
    spendTracker.dispose();
    spendTracker = new ProratedSpendTracker({ onUpdate: () => requestRender() });
    refreshSpend(ctx);
    requestRender();
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    spendTracker.dispose();
    disposeMainScreenClicks();
    signalMode = ctx.mode;
    signalActivity("idle", true);
  });

  pi.on("agent_start", async (_event, ctx) => update({ type: "agent_start" }, ctx));

  pi.on("message_update", async (event, ctx) => {
    const type = event.assistantMessageEvent.type;
    if (type.startsWith("thinking")) update({ type: "stream", kind: "thinking" }, ctx);
    else if (type.startsWith("text")) update({ type: "stream", kind: "text" }, ctx);
    else if (type.startsWith("toolcall")) update({ type: "stream", kind: "toolcall" }, ctx);
  });

  pi.on("message_end", async (event, ctx) => {
    usageDirty = true;
    requestRender();
    if (event.message.role !== "assistant") return;
    if (event.message.stopReason === "error" || event.message.stopReason === "aborted") {
      update(
        {
          type: "message_error",
          aborted: event.message.stopReason === "aborted",
          message: event.message.errorMessage,
        },
        ctx,
      );
    }
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    update({ type: "tool_start", id: event.toolCallId, name: event.toolName }, ctx);
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    update(
      { type: "tool_end", id: event.toolCallId, name: event.toolName, isError: event.isError },
      ctx,
    );
  });

  pi.on("ui_prompt_start", async (event, ctx) => {
    update({ type: "prompt_start", title: event.title }, ctx);
  });
  pi.on("ui_prompt_end", async (_event, ctx) => update({ type: "prompt_end" }, ctx));

  pi.on("session_before_compact", async (_event, ctx) => {
    update({ type: "compact_start" }, ctx);
    return undefined;
  });
  pi.on("session_compact", async (_event, ctx) => {
    usageDirty = true;
    update({ type: "compact_end" }, ctx);
  });
  pi.on("session_compact_failed", async (event, ctx) => {
    update(
      { type: "compact_fail", aborted: event.aborted, message: event.errorMessage },
      ctx,
    );
  });

  pi.on("session_tree", async (_event, _ctx) => {
    usageDirty = true;
    requestRender();
  });
  pi.on("agent_settled", async (_event, ctx) => {
    update({ type: "settled" }, ctx);
    refreshSpend(ctx);
  });
  pi.on("model_select", async (_event, ctx) => {
    usageDirty = true;
    refreshSpend(ctx);
    requestRender();
  });
  pi.on("thinking_level_select", async (_event, _ctx) => requestRender());
  pi.on("session_info_changed", async (_event, _ctx) => requestRender());
}
