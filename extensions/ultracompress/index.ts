/** Vendored from https://github.com/michael-berardi/ultracompress (MIT). */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runUltraCompress } from "./src/bridge";
import { TextKeyCache } from "./src/text-key-cache";
import { recallArgs, recallProperties, recallText, parseRecallCommand } from "./src/recall";
import {
  isUltraCompressBinAvailable,
  loadSettings,
  packageVersion,
  resolveUltraCompressBin,
  type UltraCompressSettings,
} from "./src/settings";
import { deferredToolsEnabled, setToolActive } from "../../src/deferred-tools.ts";
import { listSnaps, writeSnapEntries } from "./src/snapshot";
import { elideOldOutputs } from "./src/elide";
import {
  AUTO_COMPRESS_EVENT,
  applyVirtualCompaction,
  buildAutoCompressStdin,
  countActiveNonSystemMessages,
  formatAutoCompressNotice,
  isAutoCompressEnvDisabled,
  type AutoCompressCliResult,
  type BranchEntryLike,
  type VirtualCompactionState,
} from "./src/auto-compress";
import {
  applyTransforms,
  cacheKey,
  capCache,
  collectCandidates,
  nextUserIndex,
  type AgentLikeMessage,
  type UltraCompressOp,
  type TransformResponse,
} from "./src/transforms";
import {
  buildCompactStdin,
  capSummary,
  formatStatsLine,
  parseUltraCompressArgs,
  toCompactionResult,
  type CompactEventLike,
  type UltraCompressCompactResult,
} from "./src/compact-hook";

/**
 * UltraCompress — content-aware compaction for Pi.
 *
 * Compaction:  deterministic VCC brief via the UltraCompress binary (no LLM call),
 *              smart keep-tail, token-budget tail rescue, pre-compaction snapshots.
 * Live path:   oversized tool results become snap PNG frames
 *              (fixed vision cost) before each LLM call — memoized by hash.
 * Recall:      ultracompress_recall searches the raw session JSONL, so compacted-away
 *              history stays reachable. Lossless.
 *
 * Failure posture: every UltraCompress call is best-effort. If the binary is missing or
 * errors, compaction falls through to Pi core and the live path degrades to
 * stock text. UltraCompress never bricks a session.
 */

const AUTO_CONTINUE_CUSTOM_TYPE = "ultracompress-auto-continue";

/** Transform attempts allowed for one block before it is left alone for the session. */
const MAX_TRANSFORM_FAILURES = 2;

export default function ultraCompressExtension(pi: ExtensionAPI): void {
  const settings: UltraCompressSettings = loadSettings();
  const ultracompressBin = resolveUltraCompressBin(settings);
  // Resolved once: without the binary, live transforms would spawn a failing
  // process on every request that carries a large tool result.
  const binAvailable = isUltraCompressBinAvailable(ultracompressBin);
  const deferTools = deferredToolsEnabled();
  const transformCache = new Map<string, { op: UltraCompressOp; blocks: Array<Record<string, unknown>> }>();
  // Blocks the core decided to leave as text (no op, `no_gain`, or repeated failure).
  // Without this every request re-sends the same block to the CLI.
  const noGainCache = new Map<string, true>();
  const transformFailures = new Map<string, number>();
  const textKeys = new TextKeyCache();
  let lastCalibratedCpt: number | undefined;
  let visionKnown: boolean | null = null;
  let virtualCompaction: VirtualCompactionState | null = null;
  let pendingPrecomputedCompaction: { result: UltraCompressCompactResult; reason: string } | null = null;

  pi.on("session_start", (_event, ctx) => {
    transformCache.clear();
    noGainCache.clear();
    transformFailures.clear();
    textKeys.clear();
    // Calibration and vision describe one model in one session; never carry
    // a previous session's chars-per-token or vision verdict into the next one.
    lastCalibratedCpt = undefined;
    visionKnown = null;
    virtualCompaction = null;
    pendingPrecomputedCompaction = null;
    if (!deferTools) return;
    // Recall searches history that compaction removed from context; it can do
    // nothing before the first compaction, so it does not ride along every request.
    let compacted = false;
    try { compacted = ctx.sessionManager.getEntries().some((entry: { type?: string }) => entry.type === "compaction"); } catch { /* keep hidden */ }
    setToolActive(pi, "ultracompress_recall", binAvailable && compacted);
  });
  pi.on("session_compact", () => {
    virtualCompaction = null;
    pendingPrecomputedCompaction = null;
    if (binAvailable) setToolActive(pi, "ultracompress_recall", true);
  });
  (pi.on as unknown as (e: string, h: (...args: any[]) => any) => void)("session_tree", () => {
    virtualCompaction = null;
    pendingPrecomputedCompaction = null;
  });

  // ── Auto-compress on unrelated task shift ─────────────────────────────
  (pi.on as unknown as (e: string, h: (...args: any[]) => any) => void)(
    "before_agent_start",
    async (event: { prompt?: string }, ctx: any) => {
      if (!binAvailable || !settings.autoCompress.enabled || isAutoCompressEnvDisabled()) return undefined;
      const prompt = typeof event?.prompt === "string" ? event.prompt.trim() : "";
      if (!prompt || prompt.startsWith("/")) return undefined;

      let branchEntries: BranchEntryLike[] = [];
      try {
        branchEntries = (ctx?.sessionManager?.getBranch?.() ?? ctx?.sessionManager?.getEntries?.() ?? []) as BranchEntryLike[];
      } catch {
        return undefined;
      }
      if (branchEntries.length < 2) return undefined;

      let tokensBefore: number | undefined;
      try {
        const usage = ctx?.getContextUsage?.();
        if (typeof usage?.tokens === "number" && usage.tokens > 0) tokensBefore = usage.tokens;
      } catch {}

      const stdin = buildAutoCompressStdin(branchEntries, prompt, {
        settings: settings.autoCompress,
        virtualState: virtualCompaction,
        tokensBefore,
      });

      const res = await runUltraCompress<AutoCompressCliResult>(ultracompressBin, ["auto-compress"], stdin, 15_000);
      if (!res.ok || !res.data) {
        if (res.error) dbg({ autoCompressError: res.error });
        return undefined;
      }
      dbg({ autoCompressDecision: res.data.decision });
      if (!res.data.should_compress || !res.data.compacted) return undefined;

      const compacted = res.data.compacted;
      const reason = res.data.decision.reason;
      const cappedSummary = capSummary(compacted.summary, settings.autoCompress.summaryMaxBytes);
      const preparedResult: UltraCompressCompactResult = { ...compacted, summary: cappedSummary };

      // Prefer native Pi compaction so the checkpoint is durably stored in the session JSONL.
      let nativeSucceeded = false;
      if (typeof ctx?.compact === "function") {
        pendingPrecomputedCompaction = { result: preparedResult, reason };
        try {
          await new Promise<void>((resolve, reject) => {
            try {
              ctx.compact({
                customInstructions: "/ultracompress keep:0",
                onComplete: () => resolve(),
                onError: (err: Error) => reject(err),
              });
            } catch (err) {
              reject(err);
            }
          });
          nativeSucceeded = true;
        } catch {
          // Expected below Pi core's keepRecentTokens (20k); fall through to virtual compaction.
        } finally {
          pendingPrecomputedCompaction = null;
        }
      }

      if (nativeSucceeded) {
        virtualCompaction = null;
        return undefined;
      }

      const filteredCount = branchEntries.filter((e) => e?.type === "message" || e?.type === "compaction").length;
      virtualCompaction = {
        summary: cappedSummary,
        priorNonSystemCount: countActiveNonSystemMessages(branchEntries),
        priorBranchEntryCount: filteredCount,
        tokensBefore: preparedResult.stats.tokens_before_est,
        tokensAfter: preparedResult.stats.tokens_after_est,
        savingsPct: preparedResult.stats.savings_pct,
        reason,
        createdAt: Date.now(),
      };
      if (binAvailable) setToolActive(pi, "ultracompress_recall", true);
      try {
        (pi as any).events?.emit?.(AUTO_COMPRESS_EVENT, {
          reason,
          virtual: true,
          stats: preparedResult.stats,
        });
      } catch {}
      try {
        ctx?.ui?.notify?.(formatAutoCompressNotice(preparedResult, reason), "info");
      } catch {}
      dbg({ autoCompressVirtual: virtualCompaction });
      return undefined;
    },
  );

  let debugWriteFailed = false;
  const dbg = (data: Record<string, unknown>) => {
    if (!settings.debug) return;
    try {
      writeFileSync(path.join(os.tmpdir(), "ultracompress-debug.json"), JSON.stringify(data, null, 2));
    } catch (error) {
      // Best-effort diagnostics: report the first failure, never spam per request.
      if (debugWriteFailed) return;
      debugWriteFailed = true;
      console.error("[ultracompress] debug write failed:", error);
    }
  };

  /** Whether this request's model can receive inline base64 frames. */
  const detectVision = (ctx: any): boolean | null => {
    try {
      const model = ctx?.model as { input?: string[]; provider?: string } | undefined;
      const registryVision = Array.isArray(model?.input) ? model!.input.includes("image") : false;
      const providerOk = settings.snap.providers.includes(String(model?.provider ?? ""));
      return registryVision && providerOk;
    } catch {
      return null;
    }
  };

  // Remove our invisible-continue marker from LLM payloads (matched by type only).
  pi.on("context", (event) => {
    const messages = event.messages.filter(
      (m: { role?: string; customType?: string }) =>
        !(m.role === "custom" && m.customType === AUTO_CONTINUE_CUSTOM_TYPE),
    );
    if (messages.length !== event.messages.length) return { messages };
    return undefined;
  });

  // ── Live transforms & virtual auto-compress ────────────────────────────
  pi.on("context", async (event, ctx) => {
    const folded = applyVirtualCompaction(event.messages as unknown as AgentLikeMessage[], virtualCompaction);
    const messages = folded ?? (event.messages as unknown as AgentLikeMessage[]);
    const virtualResult = folded ? { messages: folded as unknown as typeof event.messages } : undefined;

    if (!binAvailable || !settings.snap.enabled) return virtualResult;
    // Re-evaluated on every request: a session-start latch would send cached image
    // transforms to whatever text-only model the operator switches to next.
    visionKnown = detectVision(ctx);
    // Without an image-capable model, or under the text-only VCC policy, every scanned
    // block comes back unchanged — do not spawn at all.
    if (visionKnown !== true || settings.policy === "vcc") return virtualResult;
    const minChars = settings.snap.minChars;
    // Context objects are deep-copied by Pi: exact strings, not message IDs,
    // are the safe reuse boundary. Bound retained text and invalidate settings.
    const keyParts = { p: settings.policy, v: visionKnown, s: settings.snap.minChars, cpt: lastCalibratedCpt };
    textKeys.setScope(JSON.stringify(keyParts));
    const requestKeys = new Map<string, string>();
    const requestKeyFor = (text: string): string => {
      let key = requestKeys.get(text);
      if (key === undefined) {
        key = textKeys.get(text, () => cacheKey(keyParts, text));
        requestKeys.set(text, key);
      }
      return key;
    };
    const candidates = collectCandidates(messages, minChars, requestKeyFor);
    // Blocks already decided (snap, no gain, or repeatedly failing) are not re-sent.
    const fresh = candidates.filter((c) => !transformCache.has(c.key) && !noGainCache.has(c.key));
    if (fresh.length > 0) {
      // Batch-compute transforms for unseen blocks in one UltraCompress call. Synthetic
      // minimal messages keep indices stable: one candidate per message.
      const payload = {
        messages: fresh.map((c) => ({
          type: "message",
          id: `rc${c.messageIndex}`,
          message: { role: "toolResult", content: [{ type: "text", text: c.text }] },
        })),
        policy: settings.policy,
        vision: visionKnown ? "on" : "auto",
        modelVision: visionKnown,
        snapMinChars: settings.snap.minChars,
        ...(lastCalibratedCpt ? { charsPerToken: lastCalibratedCpt } : {}),
      };
      const res = await runUltraCompress<TransformResponse>(
        ultracompressBin,
        [
          "transform",
          "--policy",
          String(payload.policy),
          "--vision",
          !settings.snap.enabled ? "off" : (payload.vision as string),
        ],
        payload,
      );
      if (res.ok && res.data?.ops) {
        for (const op of res.data.ops) {
          const c = fresh[op.message_index];
          if (!c) continue;
          if (op.op === "snap") {
            // Snap replacement is assembled at apply time (frames may travel
            // to the next user message); store the op with edge text blocks.
            transformCache.set(c.key, {
              op,
              blocks: [
                {
                  type: "text",
                  text: `${op.head}\n[ultracompress: ${op.frames.length} image frame(s) hold the archived middle — ${op.frames
                    .map((f) => f.id)
                    .join(", ")}]${op.tail}`,
                },
              ],
            });
          }
        }
        // Explicit no-gain decisions from the core; never overwrite a snap.
        for (const position of res.data.no_gain ?? []) {
          const c = fresh[position.message_index];
          if (c && position.block_index === 0 && !transformCache.has(c.key)) noGainCache.set(c.key, true);
        }
        // A successful response is also a decision for every block it left alone:
        // those stay text. Recording them stops a non-snap block (text-only model,
        // VCC routing, older binary without `no_gain`) from being re-sent every request.
        for (const c of fresh) {
          if (!transformCache.has(c.key)) noGainCache.set(c.key, true);
        }
        transformFailures.clear();
        capCache(transformCache);
        capCache(noGainCache);
      } else if (res.error) {
        dbg({ transformError: res.error });
        // Repeated failures stop being retried for the rest of the session. Identical text can
        // appear several times in one request; count the block once, not once per copy.
        const failed = new Set<string>();
        for (const c of fresh) {
          if (failed.has(c.key)) continue;
          failed.add(c.key);
          const failures = (transformFailures.get(c.key) ?? 0) + 1;
          transformFailures.set(c.key, failures);
          if (failures >= MAX_TRANSFORM_FAILURES) noGainCache.set(c.key, true);
        }
        capCache(noGainCache);
      }
    }

    if (transformCache.size === 0) return virtualResult;

    const keyFn = (m: AgentLikeMessage, bi: number): string | undefined => {
      if (m.role !== "toolResult") return undefined;
      const content = m.content;
      if (typeof content === "string") return content.length >= minChars ? requestKeyFor(content) : undefined;
      const block = content?.[bi] as { text?: unknown } | undefined;
      if (!block || typeof block.text !== "string") return undefined;
      return block.text.length >= minChars ? requestKeyFor(block.text) : undefined;
    };

    const result = applyTransforms(messages, transformCache, keyFn, settings.snap.placement);
    if (result.snapApplied === 0) return virtualResult;
    return { messages: result.messages as unknown as typeof event.messages };
  });

  // ── Compaction ─────────────────────────────────────────────────────────
  // Pi exposes this hook at runtime; older extension type declarations omit it.
  const onCompaction = pi.on as unknown as (
    event: "session_before_compact",
    handler: (event: unknown, ctx: any) => Promise<unknown>,
  ) => void;
  onCompaction("session_before_compact", async (event, ctx) => {
    const ev = event as unknown as CompactEventLike;
    const custom = ev.customInstructions?.trim() ?? "";
    const isExplicitUltraCompress = custom === "/ultracompress" || custom.startsWith("/ultracompress ");
    if (!isExplicitUltraCompress && !settings.overrideDefaultCompaction) return undefined;

    if (pendingPrecomputedCompaction && custom === "/ultracompress keep:0") {
      const { result: rc, reason } = pendingPrecomputedCompaction;
      pendingPrecomputedCompaction = null;
      const mapped = toCompactionResult(rc, ev.preparation?.tokensBefore ?? rc.stats.tokens_before_est);
      if (mapped) {
        mapped.summary = capSummary(mapped.summary, settings.autoCompress.summaryMaxBytes);
        try {
          ctx?.ui?.notify?.(formatAutoCompressNotice(rc, reason), "info");
        } catch {}
        dbg({ autoCompressNative: { reason, stats: rc.stats } });
        return { compaction: mapped };
      }
    }

    const args = parseUltraCompressArgs(
      isExplicitUltraCompress ? custom.slice("/ultracompress".length) : custom,
    );
    const modelVision = (() => {
      try {
        const model = ctx?.model as { input?: string[]; provider?: string } | undefined;
        const registryVision = Array.isArray(model?.input) ? model!.input.includes("image") : false;
        return registryVision && settings.snap.providers.includes(String(model?.provider ?? ""));
      } catch {
        return null;
      }
    })();

    // Safety snapshot first — never blocks compaction.
    if (settings.snapshot.enabled) {
      try {
        const entries = ctx.sessionManager.getEntries() ?? [];
        writeSnapEntries(process.cwd(), entries, ev.reason ?? "unknown", Date.now(), settings.snapshot);
      } catch (error) {
        console.error("[ultracompress] snapshot failed:", error);
      }
    }

    const stdin = buildCompactStdin(ev, {
      policy: args.policy ?? settings.policy,
      keepUserTurns: args.keep ?? settings.keepUserTurns,
      smartKeepTail: settings.smartKeepTail,
      modelVision,
      snapMinChars: settings.snap.minChars,
    });

    if (!isExplicitUltraCompress && stdin.previousSummary) stdin.previousSummary = capSummary(stdin.previousSummary, settings.summaryMaxBytes);
    const rcArgs = ["compact", "--policy", stdin.policy, "--vision", stdin.vision as string];
    const res = await runUltraCompress<UltraCompressCompactResult>(ultracompressBin, rcArgs, stdin, 30_000);
    if (!res.ok || !res.data) {
      // Never brick the session: fall through to Pi core compaction.
      dbg({ compactError: res.error, reason: ev.reason });
      try {
        ctx?.ui?.notify?.(`ultracompress: UltraCompress failed, falling back to core (${res.error?.slice(0, 80)})`, "warning");
      } catch {}
      return undefined;
    }

    const rc = res.data;
    if (typeof rc.stats?.chars_per_token === "number" && rc.stats.calibrated) {
      lastCalibratedCpt = rc.stats.chars_per_token;
    }

    const mapped = toCompactionResult(rc, ev.preparation?.tokensBefore);
    if (!mapped) return undefined;
    if (!isExplicitUltraCompress) mapped.summary = capSummary(mapped.summary, settings.summaryMaxBytes);

    try {
      ctx?.ui?.notify?.(formatStatsLine(rc), "info");
    } catch {}
    dbg({ compact: { reason: ev.reason, stats: rc.stats, summaryPreview: rc.summary.slice(0, 400) } });
    return { compaction: mapped };
  });

  // ── Old large tool outputs ─────────────────────────────────────────────
  // Runs on every route (no binary or vision needed) and after snap frames: a block already turned into frames carries the ultracompress mark and is
  // skipped. Deterministic from the history alone, so repeated builds stay byte-identical for the cache.
  pi.on("context", (event) => {
    const elided = elideOldOutputs(event.messages as unknown as AgentLikeMessage[], settings.elide);
    if (!elided) return undefined;
    dbg({ elide: { messages: event.messages.length } });
    return { messages: elided as unknown as typeof event.messages };
  });

  // ── Commands ───────────────────────────────────────────────────────────
  pi.registerCommand("ultracompress", {
    description: "Compact now with UltraCompress (keep:N policy:auto|vcc|snap, optional follow-up prompt)",
    handler: async (args, ctx) => {
      const custom = args?.trim() ? `/ultracompress ${args.trim()}` : "/ultracompress";
      try {
        await ctx.compact({
          customInstructions: custom,
          onComplete: () => ctx.ui.notify("ultracompress: compaction complete", "info"),
          onError: (error: Error) => ctx.ui.notify(`ultracompress failed: ${error.message}`, "error"),
        });
      } catch (error) {
        ctx.ui.notify(`ultracompress failed: ${String(error)}`, "error");
      }
    },
  });

  pi.registerCommand("ultracompress-recall", {
    description: "Search this session's raw history (compacted turns included)",
    handler: async (args, ctx) => {
      try {
        const params = parseRecallCommand(args?.trim() ?? "");
        const argv = recallArgs(params, ctx.sessionManager);
        const res = await runUltraCompress(ultracompressBin, argv, null);
        if (!res.ok || !res.data) throw new Error(res.error ?? "No recall result");
        await ctx.ui.notify(recallText(res.data, Number(params.maxOutputBytes ?? 12000)), "info");
      } catch (error) {
        await ctx.ui.notify(`UltraCompress recall: ${String(error)}`, "error");
      }
    },
  });

  pi.registerCommand("ultracompress-stats", {
    description: "UltraCompress status and settings",
    handler: async (_args, ctx) => {
      const lines = [
        `ultracompress ${packageVersion()}`,
        `UltraCompress binary: ${ultracompressBin}${binAvailable ? "" : " (not found)"}`,
        `policy: ${settings.policy} · override: ${settings.overrideDefaultCompaction} · smart-keep: ${settings.smartKeepTail}`,
        `snap: ${settings.snap.enabled ? "on" : "off"} (placement: ${settings.snap.placement})`,
        `transforms cached: ${transformCache.size}`,
        `snapshots: ${listSnaps(process.cwd()).length} in .steak-pi/snaps`,
      ];
      await ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  pi.registerCommand("snaps", {
    description: "List pre-compaction snapshots",
    handler: async (_args, ctx) => {
      const snaps = listSnaps(process.cwd());
      const text = snaps.length
        ? snaps.map((s) => `${new Date(s.createdAt).toISOString()} · ${s.reason} · ${s.entries} entries · ${s.compactor}`).join("\n")
        : "No snapshots yet.";
      await ctx.ui.notify(text, "info");
    },
  });

  // ── Tools ──────────────────────────────────────────────────────────────
  pi.registerTool({
    name: "ultracompress_recall",
    label: "UltraCompress Recall",
    description:
      "Search raw pre-compaction history before claiming context is lost. Defaults to this session's current " +
      "lineage only. scope:all includes sibling branches of that same session, never other sessions. " +
      "Supply sessionFile explicitly for another session. Narrow by role, tool, entry range and bounded excerpts. " +
      "Results identify the searched session, scope and message count; no automatic widening.",
    promptSnippet:
      "Current session/current lineage by default; all = sibling branches only; another session requires explicit sessionFile. Use narrow filters and small pages.",
    parameters: {
      type: "object",
      properties: recallProperties,
      required: ["query"],
      additionalProperties: false,
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      try {
        const argv = recallArgs(params, ctx.sessionManager);
        const res = await runUltraCompress(ultracompressBin, argv, null);
        if (!res.ok || !res.data) throw new Error(res.error ?? "No recall result");
        return { content: [{ type: "text", text: recallText(res.data, Number(params.maxOutputBytes ?? 12000)) }], details: {} };
      } catch (error) {
        return { content: [{ type: "text", text: `UltraCompress recall failed: ${String(error)}` }], details: {}, isError: true };
      }
    },
  });

}
