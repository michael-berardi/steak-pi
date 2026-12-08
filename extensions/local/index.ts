import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { ensure, pidHolder, release, systemDeps, type EnsureResult, type ServerRecord } from "../../src/local/runtime.ts";
import { LocalError, localDir, readJson, readProfile } from "../../src/local/store.ts";
import type { LaunchProfile } from "../../src/local/profile.ts";
import { systemGpuProbe, type GpuProbe } from "../../src/local/gpu-probe.ts";
import { checkRequest, createGovernor, estimatePromptTokens, requestedOutputTokens, resolveLimits, type Governor, type LocalLimits } from "../../src/local/limits.ts";
import { movePerTurnTail } from "../../src/prompt-order.ts";
import { budgetSystemMessage, readPromptBudgetConfig } from "../../src/prompt-budget.ts";

/** The one-line cause of a refused or failed start, in the form the CLI and the USAP profile-ensure hook print. */
export const refusalText = (error: unknown): string =>
  error instanceof LocalError ? `steak-pi local: REFUSED (${error.code}): ${error.message}` : `steak-pi local: ${error instanceof Error ? error.message : String(error)}`;

type Model = ExtensionContext["model"];
interface Refusal { modelId: string; text: string; aborted: boolean }
export interface LocalHookDeps {
  ensure(id: string): Promise<EnsureResult>;
  release(): Promise<unknown>;
  /** The launch profile of a local model (read-only), for its limits. Defaults to the profile file on disk. */
  profile?(id: string): LaunchProfile | undefined;
  /**
   * The context the server for `id` runs at right now (server.json), read before every request so the prompt cap follows a
   * restart that stepped the context down mid-run. Undefined (or absent) keeps the context the last start reported.
   */
  running?(id: string): { ctx: number; askedCtx?: number } | undefined;
  /** GPU utilisation probe. Defaults to the unprivileged `ioreg` read; injected in tests. */
  probe?: GpuProbe;
  now?(): number;
  /** Sleep that resolves early when the signal aborts. */
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
}

/** A sleep that a request's abort signal can cut short, so a wait is never a stall the operator cannot cancel. */
const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});

/**
 * The assistant message a refusal's `ctx.abort()` produced. Pi has finalized it two ways: `stopReason: "aborted"`, and (Pi 1.x,
 * when the abort lands before the request is sent) `stopReason: "error"` with the abort signal's own text and no content.
 * Both carry the refusal's cause instead; an error with content or another text is a real failure and is left alone.
 */
const abortedByUs = (message: { stopReason?: string; errorMessage?: string; content?: unknown }): boolean =>
  message.stopReason === "aborted"
  || (message.stopReason === "error" && !(Array.isArray(message.content) && message.content.length) && /^\s*(?:this )?(?:operation|request) was aborted\.?\s*$/i.test(message.errorMessage ?? ""));

/** The provider the local module writes to `models.json`; a model on it is served by an on-demand llama-server. */
const LOCAL_PROVIDER = "local";

/**
 * Keep the local model server up only while this Pi process is really using it: one lease from the start of a run on a
 * `local/...` model (`agent_start`) until Pi settles (`agent_settled`: nothing more will run on its own). Between
 * prompts a session holds nothing, so a pane left open at its prompt no longer pins gigabytes of weights and memory; the
 * server stops after its idle grace once the last run anywhere has settled (2026-11-05: one idle pane kept a model loaded
 * for seven hours). Selecting a local model (session start or a switch) warms the server with a lease it lets go at once,
 * so the first prompt does not wait for the weights unless the grace has already passed. Other models are untouched.
 */
export function createLocalHook(deps: LocalHookDeps): (pi: ExtensionAPI) => void {
  return (pi) => {
    let held: string | undefined; // the model this process holds a lease on: only while a run is active
    let warmed: string | undefined; // the selected local model already warmed, so a repeat selection is not a second start
    let compacting = false; // a lease taken only for a compaction outside a run (manual /compact)
    let pending: Promise<void> = Promise.resolve();
    const queue = (step: () => Promise<void>): Promise<void> => (pending = pending.then(step, step));

    const report = (ctx: ExtensionContext, error: unknown) => {
      const text = refusalText(error);
      ctx.ui.notify(text, "error");
      if (ctx.hasUI === false) process.stderr.write(`${text}\n`); // print mode has no notification area
    };
    // A wait is never silent: it goes to the status line, and to the log when there is no UI.
    const notice = (ctx: ExtensionContext, text: string) => {
      ctx.ui.notify(text, "info");
      if (ctx.hasUI === false) process.stderr.write(`${text}\n`);
    };
    const now = deps.now ?? (() => Date.now());
    const sleep = deps.sleep ?? abortableSleep;
    const probe = deps.probe ?? systemGpuProbe;
    const profileOf = deps.profile ?? ((id: string) => readProfile(localDir(), id));
    // The local route's own limits, per model: request size, duty-cycle pacing and the GPU headroom check.
    let governed: { id: string; ctx: number; limits: LocalLimits; governor: Governor } | undefined;
    // The context each model's server really runs at (below the profile's when its start had to step down for memory):
    // the prompt cap follows it, so an over-long prompt is compacted instead of being sent to a server that cannot hold it.
    const runningCtx = new Map<string, { ctx: number; askedCtx: number }>();
    let requestStartedAt: number | undefined;
    let saidClamp = false;
    const governorFor = (id: string, ctx: ExtensionContext) => {
      if (governed?.id === id) return governed;
      const profile = profileOf(id);
      if (!profile) return undefined;
      let limits: LocalLimits;
      try { limits = resolveLimits(profile); }
      catch (error) { report(ctx, error); return undefined; } // a bad limits block is named, never silently ignored
      const governor = createGovernor({ limits, probe, now, sleep, notice: (text) => notice(ctx, text) });
      governed = { id, ctx: runningCtx.get(id)?.ctx ?? profile.ctx, limits, governor };
      return governed;
    };
    const letGo = async () => {
      if (held === undefined) return;
      held = undefined;
      await deps.release().catch(() => undefined);
    };
    let refusal: Refusal | undefined; // why the run that is starting must not reach the dead endpoint; shown as its error
    const take = async (id: string, ctx: ExtensionContext, inRun = false): Promise<boolean> => {
      try {
        const result = await deps.ensure(id);
        const reduced = typeof result.ctx === "number" && typeof result.askedCtx === "number" && result.ctx < result.askedCtx;
        if (typeof result.ctx === "number") {
          runningCtx.set(id, { ctx: result.ctx, askedCtx: result.askedCtx ?? result.ctx });
          if (governed?.id === id) governed.ctx = result.ctx;
        }
        if (result.started) ctx.ui.notify(`Local model ${id} is ready at ${result.baseUrl}${reduced ? ` with a ${result.ctx}-token context (asked ${result.askedCtx}: not enough memory free for more)` : ""}.`, "info");
        return true;
      } catch (error) {
        if (inRun) refusal = { modelId: id, text: refusalText(error), aborted: false }; // the run's own error carries it: no second notice
        else report(ctx, error);
        return false;
      }
    };
    const localId = (model: Model) => (model?.provider === LOCAL_PROVIDER ? model.id : undefined);

    /** A local model was selected: start it in the background and let go at once, so its idle grace runs from now. */
    const select = (model: Model, ctx: ExtensionContext) => {
      const wanted = localId(model);
      if (wanted === warmed) return;
      warmed = wanted;
      void queue(async () => {
        if (held !== undefined && held !== wanted) await letGo();
        if (!wanted || held === wanted) return;
        ctx.ui.notify(`Starting local model ${wanted}; the first start loads the weights and can take a minute.`, "info");
        if (await take(wanted, ctx)) await deps.release().catch(() => undefined);
        else if (warmed === wanted) warmed = undefined;
      });
    };

    // A model whose harness adapter was trained with thinking off starts a session there (the level the adapter was
    // evaluated at); the operator's /thinking still changes it, and only the first selection of that model sets it.
    let trainedFor: string | undefined;
    const trainedThinking = (model: Model) => {
      const id = localId(model);
      if (!id || id === trainedFor) return;
      trainedFor = id;
      if (profileOf(id)?.trainedThinking === "off" && pi.getThinkingLevel() !== "off") pi.setThinkingLevel("off");
    };
    pi.on("session_start", (_event, ctx) => { trainedThinking(ctx.model); select(ctx.model, ctx); });
    pi.on("model_select", (event, ctx) => { trainedThinking(event.model); select(event.model, ctx); });
    // A run holds the server: the prompt waits for it to be up (the weights reload if it stopped while idle), and a start
    // that failed (memory, a busy port, another server) is tried again on the next prompt instead of until /reload.
    //
    // A start that cannot happen must stop this run before any request. The decision lives in `agent_start`, not
    // `before_agent_start`: Pi awaits `agent_start` before every provider request, and it fires for every run, including a
    // triggered turn (`sendMessage` with `triggerTurn`) and a retry that never pass through `before_agent_start`. An error
    // thrown from `before_agent_start` is swallowed (the prompt goes out anyway), so the start is made here and, when it is
    // refused, the run is aborted before its request. The refusal is bound to the model it was made for (the wait can be
    // long and the model can change meanwhile); the aborted assistant message is then finalized as an error carrying the
    // refusal text (`message_end`), so the screen and the history name the cause instead of `Connection error`.
    pi.on("agent_start", async (_event, ctx) => {
      refusal = undefined;
      const wanted = localId(ctx.model);
      await queue(async () => {
        if (held !== undefined && held !== wanted) await letGo();
        if (!wanted || held === wanted) return;
        if (await take(wanted, ctx, true)) { held = wanted; warmed = wanted; }
      });
      const refused = refusal as Refusal | undefined; // set by `take` inside the queued step above
      if (refused === undefined) return;
      if (localId(ctx.model) === refused.modelId) { refused.aborted = true; ctx.abort(); }
      else refusal = undefined; // the model changed during the wait: this run is not the one that was refused
    });
    pi.on("message_end", async (event) => {
      // The request that just finished: its duration sets the idle gap before the next one.
      if (requestStartedAt !== undefined) {
        const duration = now() - requestStartedAt;
        requestStartedAt = undefined;
        governed?.governor.afterRequest(duration);
      }
      if (refusal === undefined || !refusal.aborted || event.message.role !== "assistant" || !abortedByUs(event.message)) return undefined;
      const text = refusal.text;
      refusal = undefined;
      return { message: { ...event.message, stopReason: "error", errorMessage: text } };
    });
    // Every request on a local model passes here, which is where the local route's own limits apply: the output cap,
    // the prompt cap (compacted through Pi's own path, never truncated), the duty-cycle gap after the previous request
    // and the GPU headroom check before this one. The wait happens here, in the session, and never inside the lease
    // lock, so `release` and `local stop` are never blocked by it.
    pi.on("before_provider_request", async (event, ctx) => {
      const id = localId(ctx.model);
      if (!id) return undefined;
      const state = governorFor(id, ctx);
      if (!state) return undefined;
      const live = deps.running?.(id);
      if (live && Number.isInteger(live.ctx) && live.ctx > 0) {
        runningCtx.set(id, { ctx: live.ctx, askedCtx: live.askedCtx ?? runningCtx.get(id)?.askedCtx ?? live.ctx });
        state.ctx = live.ctx;
      }
      // Apply the local fixed-prompt budget to the final system message (catches sections appended by external
      // extensions loaded after prompt-budget's before_agent_start), then move per-turn blocks behind the
      // conversation so the local server's prompt cache stays intact across turns.
      const budgeted = budgetSystemMessage(event.payload, { contextWindow: state.ctx, provider: LOCAL_PROVIDER, config: readPromptBudgetConfig(process.env).config });
      const ordered = movePerTurnTail(budgeted.payload);
      const payload = ordered.payload;
      // A request that never reached `message_end` (an error, a dropped stream) still sets the gap for the next one.
      if (requestStartedAt !== undefined) { state.governor.afterRequest(now() - requestStartedAt); requestStartedAt = undefined; }
      const verdict = checkRequest(state.limits, state.ctx, { promptTokens: estimatePromptTokens(payload), outputTokens: requestedOutputTokens(payload) });
      // A compaction request carries the whole transcript by design: it is the way out of an over-cap prompt, so it is
      // never refused for being over the cap (that would loop: compact, refuse, compact).
      if (verdict.kind === "compact" && !compacting) {
        // Over the prompt cap: compact through the existing path and hold this request, naming the cause.
        const text = `steak-pi local: REFUSED (prompt-over-cap): the prompt is about ${verdict.promptTokens} tokens and the local route sends at most ${verdict.cap} (${Math.round(state.limits.promptCapRatio * 100)}% of the ${state.ctx}-token context${(runningCtx.get(id)?.askedCtx ?? state.ctx) > state.ctx ? ` the server is running at, reduced from ${runningCtx.get(id)?.askedCtx} because memory was short` : ""}); compacting the session, then the next request fits`;
        refusal = { modelId: id, text, aborted: true };
        ctx.compact();
        ctx.abort();
        return undefined;
      }
      let replaced: unknown = (budgeted.plan?.changed || ordered.moved.length > 0) ? payload : undefined;
      if (verdict.kind === "clamp-output" && payload && typeof payload === "object") {
        const body = payload as Record<string, unknown>;
        for (const key of ["max_tokens", "max_completion_tokens"] as const) if (typeof body[key] === "number") body[key] = verdict.to;
        replaced = body;
        if (!saidClamp) {
          saidClamp = true;
          // Routine, and the same every session: a headless run logs it once, the interface shows nothing
          // (`steak-pi local status` prints the limit).
          if (ctx.hasUI === false) process.stderr.write(`local: output capped at ${verdict.to} tokens per request (asked for ${verdict.from}); override with limits.maxOutputTokens in the profile file\n`);
        }
      }
      const wait = await state.governor.beforeRequest(ctx.signal);
      if (wait.aborted) return undefined;
      requestStartedAt = now();
      return replaced;
    });
    // Pi will not continue on its own: the run is over and this process no longer uses the server.
    pi.on("agent_settled", async () => { compacting = false; refusal = undefined; requestStartedAt = undefined; await queue(letGo); });
    // A compaction outside a run (manual /compact, or the check before a prompt) summarizes with the session model: hold the
    // server for it, then let go. When the server cannot start, the compaction is cancelled instead of sent to a dead port.
    pi.on("session_before_compact", async (_event, ctx) => {
      const wanted = localId(ctx.model);
      let refused = false;
      await queue(async () => {
        if (!wanted || held !== undefined) return;
        if (await take(wanted, ctx)) { held = wanted; compacting = true; } else refused = true;
      });
      return refused ? { cancel: true } : undefined;
    });
    const compacted = async () => { if (compacting) { compacting = false; await queue(letGo); } };
    pi.on("session_compact", compacted);
    pi.on("session_compact_failed", compacted);
    pi.on("session_shutdown", async () => { requestStartedAt = undefined; await queue(letGo); });
  };
}

export default function localModels(pi: ExtensionAPI): void {
  const holder = pidHolder(process.pid);
  const system = () => systemDeps(localDir());
  const running = (id: string) => {
    const record = readJson<ServerRecord>(join(localDir(), "server.json"));
    return record?.id === id && typeof record.ctx === "number" ? { ctx: record.ctx, ...(typeof record.askedCtx === "number" ? { askedCtx: record.askedCtx } : {}) } : undefined;
  };
  createLocalHook({ ensure: (id) => ensure(system(), id, holder), release: () => release(system(), holder), running })(pi);
}
