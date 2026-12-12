import { truncateToWidth } from "@earendil-works/pi-tui";
import {
  displayWidth,
  fitSides,
  formatTokens,
  oneLine,
  shortModel,
  truncatePlain,
} from "./format.ts";
import { statusPresentation, type CompanionState, type StatusTone } from "./model.ts";
import { isFreeModelId, type TokenBuckets } from "./prorated-spend.ts";

export interface SemanticPalette {
  accent(text: string): string;
  text(text: string): string;
  muted(text: string): string;
  dim(text: string): string;
  success(text: string): string;
  warning(text: string): string;
  error(text: string): string;
  bold(text: string): string;
}

export const plainPalette: SemanticPalette = {
  accent: (text) => text,
  text: (text) => text,
  muted: (text) => text,
  dim: (text) => text,
  success: (text) => text,
  warning: (text) => text,
  error: (text) => text,
  bold: (text) => text,
};

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** High-water `usage.totalTokens` occupancy when granular buckets are absent (never summed across steps). */
  occupancyFallback?: number;
  cost: number;
  /** Assistant requests in this session. */
  requests?: number;
  /** Zero-cost assistant requests attributed to flat-plan routes (excludes metered messages in mixed sessions). */
  planRequests?: number;
  /** Zero-cost flat-plan token buckets separated from metered calls for mixed-session prorating. */
  planInput?: number;
  planOutput?: number;
  planCacheRead?: number;
  planCacheWrite?: number;
  planOccupancyFallback?: number;
  /** Per-provider and per-model zero-cost flat-plan token buckets (excludes free models). */
  planByProvider?: Record<string, {
    total: TokenBuckets;
    byModel: Record<string, TokenBuckets>;
  }>;
}

export interface ContextSnapshot {
  percent: number | null;
  contextWindow: number;
  tokens?: number | null;
  pressure?: boolean;
}

export interface FooterSnapshot {
  state: CompanionState;
  cwd: string;
  home?: string;
  branch?: string;
  sessionName?: string;
  model?: unknown;
  provider?: string;
  /** The physical route that answered the latest assistant message while a virtual
   * model is selected (`provider/id`); the selection itself keeps the virtual name. */
  routed?: string;
  thinking?: string;
  usage: UsageTotals;
  context?: ContextSnapshot;
  /** The active route spends flat-plan quota (see isFlatPlanRoute). */
  planRoute?: boolean;
  /** Prorated USD share of the active subscription plan consumed by this session (null/undefined when unknown). */
  proratedCost?: number | null;
  weeklySpend?: number;
  gptMeterPending?: boolean;
  /** Suppress duplicate footer `thinking`/`tool` badge while an active compact burst already renders it above. */
  suppressActiveStatus?: boolean;
  extensionStatuses?: readonly string[];
}

export function emptyUsage(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, requests: 0 };
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function usageCost(usage: unknown): number {
  if (!usage || typeof usage !== "object") return 0;
  const raw = (usage as { cost?: { total?: unknown } | unknown }).cost;
  return finite(
    typeof raw === "object" && raw !== null
      ? (raw as { total?: unknown }).total
      : raw,
  );
}

export interface PlanMessageRoute {
  provider: string;
  model: string;
  api?: string;
}

export interface CollectUsageOptions {
  /**
   * Classify whether an assistant message's route spends flat-plan quota rather than
   * per-token metered dollars. When provided, plan messages are attributed to plan token
   * buckets and their catalog list `usage.cost` is excluded from `usage.cost`. When
   * omitted, falls back to the zero-cost heuristic (`usageCost(usage) === 0`).
   */
  isPlanMessage?: (route: PlanMessageRoute) => boolean;
  /** Merge proven subscription aliases before pricing a shared meter. */
  planProvider?: (provider: string) => string;
}

function addUsage(total: UsageTotals, usage: unknown, includeCost = true): void {
  if (!usage || typeof usage !== "object") return;
  const value = usage as {
    input?: unknown;
    output?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    totalTokens?: unknown;
    cost?: { total?: unknown } | unknown;
  };
  const input = finite(value.input);
  const output = finite(value.output);
  const cacheRead = finite(value.cacheRead);
  const cacheWrite = finite(value.cacheWrite);
  total.input += input;
  total.output += output;
  total.cacheRead += cacheRead;
  total.cacheWrite += cacheWrite;
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) {
    const reported = finite(value.totalTokens);
    if (reported > 0) total.occupancyFallback = Math.max(total.occupancyFallback ?? 0, reported);
  }
  if (includeCost) total.cost += usageCost(value);
}

/** Collect only usage already persisted by Pi. No hooks, polling, or provider interception. */
export function collectUsage(entries: readonly unknown[], options?: CollectUsageOptions): UsageTotals {
  const total = emptyUsage();
  const isPlanMessage = options?.isPlanMessage;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as {
      type?: unknown;
      message?: { role?: unknown; usage?: unknown };
      usage?: unknown;
    };
    if (item.type === "message") {
      if (item.message?.role === "assistant") {
        total.requests = (total.requests ?? 0) + 1;
        const msgMeta = item.message as { provider?: unknown; model?: unknown; api?: unknown };
        const msgModel = typeof msgMeta.model === "string" ? msgMeta.model.trim() : "";
        const rawProvider = typeof msgMeta.provider === "string" ? msgMeta.provider.trim() : "";
        const msgProvider = rawProvider.toLowerCase();
        const msgApi = typeof msgMeta.api === "string" ? msgMeta.api.trim() : undefined;
        const isPlan = !isFreeModelId(msgModel) && (
          isPlanMessage
            ? Boolean(isPlanMessage({ provider: rawProvider, model: msgModel, api: msgApi }))
            : usageCost(item.message.usage) === 0
        );
        addUsage(total, item.message.usage, !isPlan);
        if (isPlan) {
          total.planRequests = (total.planRequests ?? 0) + 1;
          const u = item.message.usage as {
            input?: unknown;
            output?: unknown;
            cacheRead?: unknown;
            cacheWrite?: unknown;
            totalTokens?: unknown;
          } | undefined;
          if (u && typeof u === "object") {
            const pIn = finite(u.input);
            const pOut = finite(u.output);
            const pRead = finite(u.cacheRead);
            const pWrite = finite(u.cacheWrite);
            const reported = pIn === 0 && pOut === 0 && pRead === 0 && pWrite === 0 ? finite(u.totalTokens) : 0;
            total.planInput = (total.planInput ?? 0) + pIn;
            total.planOutput = (total.planOutput ?? 0) + pOut;
            total.planCacheRead = (total.planCacheRead ?? 0) + pRead;
            total.planCacheWrite = (total.planCacheWrite ?? 0) + pWrite;
            if (reported > 0) total.planOccupancyFallback = Math.max(total.planOccupancyFallback ?? 0, reported);
            if (msgProvider) {
              total.planByProvider ??= {};
              const pool = options?.planProvider?.(msgProvider) ?? msgProvider;
              const provBucket = total.planByProvider[pool] ??= {
                total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                byModel: {},
              };
              provBucket.total.input += pIn;
              provBucket.total.output += pOut;
              provBucket.total.cacheRead += pRead;
              provBucket.total.cacheWrite += pWrite;
              if (reported > 0) {
                provBucket.total.occupancyFallback = Math.max(provBucket.total.occupancyFallback ?? 0, reported);
              }
              const modelKey = msgModel.toLowerCase();
              if (modelKey) {
                const mBucket = provBucket.byModel[modelKey] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
                mBucket.input += pIn;
                mBucket.output += pOut;
                mBucket.cacheRead += pRead;
                mBucket.cacheWrite += pWrite;
                if (reported > 0) {
                  mBucket.occupancyFallback = Math.max(mBucket.occupancyFallback ?? 0, reported);
                }
              }
            }
          }
        }
      } else if (item.message?.role === "toolResult") {
        addUsage(total, item.message.usage);
      }
    } else if (item.type === "compaction" || item.type === "branch_summary") {
      addUsage(total, item.usage);
    }
  }
  return total;
}

/** The physical route of the latest assistant message that names one (`provider/id`),
 * for display under a virtual selection. Failed routing leaves the virtual model on a
 * message; those entries are skipped. Usage/cost attribution itself stays per assistant
 * message in {@link collectUsage}, exactly as Pi persisted it. */
export function lastRoutedModel(entries: readonly unknown[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index] as { type?: unknown; message?: { role?: unknown; provider?: unknown; model?: unknown; api?: unknown } } | undefined;
    if (!entry || entry.type !== "message" || entry.message?.role !== "assistant") continue;
    const { provider, model, api } = entry.message;
    if (typeof provider !== "string" || !provider || typeof model !== "string" || !model) continue;
    if (api === "pi-virtual") continue;
    return `${provider}/${model}`;
  }
  return undefined;
}

function paintSides(
  left: string,
  right: string,
  width: number,
  palette: SemanticPalette,
  paintLeft: (text: string) => string,
  paintRight: (text: string) => string,
): string {
  const fitted = fitSides(left, right, width);
  return paintLeft(fitted.left) + fitted.gap + paintRight(fitted.right);
}

export function renderCompanionHeader(width: number, palette: SemanticPalette): string[] {
  const safeWidth = Math.max(1, width);
  // Keep the emoji gutter outside plain-text normalization, which collapses spaces.
  const prefix = "🥩  ";
  const prefixWidth = displayWidth(prefix);
  if (safeWidth <= prefixWidth) {
    return [palette.bold(palette.accent(truncateToWidth(prefix, safeWidth, "")))];
  }
  const brand = "STEAK PI";
  const contentWidth = safeWidth - prefixWidth;
  const paintedPrefix = palette.bold(palette.accent(prefix));
  const hints = safeWidth >= 64
    ? "/ commands · /model · /resume"
    : safeWidth >= 40
      ? "/ · /model · /resume"
      : "";
  if (!hints) {
    return [paintedPrefix + palette.bold(palette.accent(truncatePlain(brand, contentWidth)))];
  }
  return [
    paintedPrefix + paintSides(
      brand,
      hints,
      contentWidth,
      palette,
      (text) => palette.bold(palette.accent(text)),
      (text) => palette.muted(text),
    ),
  ];
}

function tonePainter(palette: SemanticPalette, tone: StatusTone): (text: string) => string {
  switch (tone) {
    case "accent": return palette.accent;
    case "success": return palette.success;
    case "warning": return palette.warning;
    case "error": return palette.error;
    case "dim": return palette.dim;
  }
}

interface ComposerSegment {
  text: string;
  paint: (text: string) => string;
}

function contextPercent(snapshot: FooterSnapshot): number | null {
  const percent = snapshot.context?.percent;
  return typeof percent === "number" && Number.isFinite(percent)
    ? Math.max(0, Math.min(100, percent))
    : null;
}

function contextPainter(
  snapshot: FooterSnapshot,
  palette: SemanticPalette,
): (text: string) => string {
  const percent = contextPercent(snapshot);
  if (percent !== null && percent >= 90) return palette.error;
  if (percent !== null && percent >= 70) return palette.warning;
  return palette.muted;
}

function contextMeterPainter(
  snapshot: FooterSnapshot,
  palette: SemanticPalette,
): (text: string) => string {
  const percent = contextPercent(snapshot);
  if (percent !== null && percent >= 90) return palette.error;
  if (percent !== null && percent >= 70) return palette.warning;
  return palette.accent;
}

export function usageSummary(snapshot: FooterSnapshot, width: number): string {
  const parts: string[] = [];
  const context = snapshot.context;
  if (context) {
    const percent = contextPercent(snapshot);
    parts.push(
      `◫ ${percent === null ? "?" : `${percent.toFixed(0)}%`}/${formatTokens(context.contextWindow)}`,
    );
  }

  const total = usageTokenCount(snapshot.usage);
  if (width >= 88 && total > 0) parts.push(`${formatTokens(total)} tok`);

  const prompt = snapshot.usage.input + snapshot.usage.cacheRead + snapshot.usage.cacheWrite;
  if (width >= 120 && prompt > 0 && (snapshot.usage.cacheRead > 0 || snapshot.usage.cacheWrite > 0)) {
    parts.push(`${((snapshot.usage.cacheRead / prompt) * 100).toFixed(0)}% cache`);
  }
  if (width >= 64 && snapshot.usage.cost > 0) parts.push(`$${snapshot.usage.cost.toFixed(3)}`);
  return parts.join(" · ") || "◫ —";
}

function renderContextMeter(
  width: number,
  snapshot: FooterSnapshot,
  palette: SemanticPalette,
): string {
  if (width <= 0) return "";
  const percent = contextPercent(snapshot);
  const used = percent === null || percent <= 0
    ? 0
    : percent >= 100
      ? width
      : Math.max(1, Math.ceil((width * percent) / 100));
  return contextMeterPainter(snapshot, palette)("━".repeat(used)) + palette.dim("─".repeat(width - used));
}

function segmentWidth(segments: readonly ComposerSegment[]): number {
  return displayWidth(segments.map(({ text }) => text).join(""));
}

function paintSegments(segments: readonly ComposerSegment[]): string {
  return segments.map(({ text, paint }) => paint(text)).join("");
}

function scientific(value: number, precision = 2): string {
  return value.toExponential(precision).replace(/\.?0+e/, "e").replace("e+", "e");
}

/** Bounded numeric atoms: large persisted totals must not crowd out other metrics. */
function composerTokens(value: number): string {
  const count = finite(value);
  for (const [scale, suffix] of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "k"]] as const) {
    if (count >= 1e15) return scientific(count);
    if (count >= scale) return `${Number((count / scale).toPrecision(3))}${suffix}`;
  }
  return String(Math.round(count));
}

function usageTokenCount(usage: UsageTotals): number {
  const granular = finite(usage.input) + finite(usage.output) + finite(usage.cacheRead) + finite(usage.cacheWrite);
  if (granular > 0) return granular;
  return finite(usage.occupancyFallback);
}

function totalTokens(usage: UsageTotals): string {
  const granularValues = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].map(finite);
  const granularSum = granularValues.reduce((total, value) => total + value, 0);
  if (granularSum > 0) {
    if (Number.isFinite(granularSum)) return composerTokens(granularSum);
    // Scaling first preserves a meaningful total even if several finite counters overflow a sum.
    const [mantissa, exponent] = scientific(granularValues.reduce((total, value) => total + value / 1e6, 0)).split("e");
    return `${mantissa}e${Number(exponent) + 6}`;
  }
  return composerTokens(finite(usage.occupancyFallback));
}

function composerMetrics(
  snapshot: FooterSnapshot,
  palette: SemanticPalette,
  density: "full" | "compact" | "tight",
): ComposerSegment[] {
  const compact = density !== "full";
  const tight = density === "tight";
  const percent = contextPercent(snapshot);
  const context = snapshot.context
    ? `${percent === null ? "?" : `${percent.toFixed(0)}%`}/${composerTokens(snapshot.context.contextWindow)}${snapshot.context.pressure && snapshot.context.tokens != null ? ` ctx ${composerTokens(snapshot.context.tokens)}` : ""}`
    : "—";
  const metrics: ComposerSegment[] = [
    { text: `◫${compact ? "" : " "}${context}`, paint: contextPainter(snapshot, palette) },
    { text: `${totalTokens(snapshot.usage)}${tight ? "t" : " tok"}`, paint: palette.muted },
  ];
  const input = finite(snapshot.usage.input);
  const read = finite(snapshot.usage.cacheRead);
  const write = finite(snapshot.usage.cacheWrite);
  const scale = Math.max(input, read, write);
  // No prompt is not a zero-percent cache hit. Scale before summing to avoid overflow.
  if (scale > 0 && (read > 0 || write > 0)) {
    const ratio = Math.round(100 * (read / scale) / (input / scale + read / scale + write / scale));
    metrics.push({ text: tight ? `c${ratio}%` : `${ratio}% cache`, paint: palette.muted });
  }
  const cost = finite(snapshot.usage.cost);
  const formatDollars = (amount: number) => {
    const dollars = amount >= (tight ? 1e4 : 1e6) || (amount > 0 && amount < 0.0005)
      ? scientific(amount, tight ? 1 : 2)
      : amount.toFixed(3);
    return `$${dollars}`;
  };
  if (snapshot.planRoute) {
    // Flat-plan routes show honest prorated USD spend (matching UltraTerm's proportional window accounting).
    // When plan pricing or quota evidence is unavailable, show a plain `plan` label rather than a bogus "$0.000".
    const prorated = typeof snapshot.proratedCost === "number" && Number.isFinite(snapshot.proratedCost) && snapshot.proratedCost >= 0
      ? snapshot.proratedCost
      : null;
    if (prorated !== null) {
      metrics.push({ text: formatDollars(prorated + cost), paint: palette.muted });
      return metrics;
    }
    if (cost > 0) {
      metrics.push({ text: formatDollars(cost), paint: palette.muted });
      return metrics;
    }
    // A labeled weekly value is an account reading. Never sum it with session costs.
    const week = snapshot.weeklySpend;
    const text = typeof week === "number" && Number.isFinite(week) && week >= 0
      ? `week ${formatDollars(week)}`
      : snapshot.gptMeterPending ? "meter pending" : "plan";
    metrics.push({ text, paint: palette.muted });
    return metrics;
  }
  metrics.push({ text: formatDollars(cost), paint: palette.muted });
  return metrics;
}

function joinSegments(
  segments: readonly ComposerSegment[],
  separator: string,
  palette: SemanticPalette,
): ComposerSegment[] {
  return segments.flatMap((segment, index) => index
    ? [{ text: separator, paint: palette.muted }, segment]
    : [segment]);
}

/** The selection name, plus the physical route that answered when a virtual model is selected. */
function modelLabel(snapshot: FooterSnapshot): string {
  const name = shortModel(snapshot.model);
  return snapshot.routed ? `${name} → ${snapshot.routed}` : name;
}

function composerIdentity(
  width: number,
  snapshot: FooterSnapshot,
  palette: SemanticPalette,
): ComposerSegment[] {
  const omitStatus = Boolean(
    snapshot.suppressActiveStatus &&
    (snapshot.state.phase === "thinking" ||
      snapshot.state.phase === "tool" ||
      (snapshot.state.agentActive && snapshot.state.phase === "error")),
  );
  const status = statusPresentation(snapshot.state);
  const paintStatus = tonePainter(palette, status.tone);
  const statusText = omitStatus ? "" : oneLine(status.text);
  if (width < 14) {
    return [{ text: truncatePlain(statusText || modelLabel(snapshot), width), paint: statusText ? paintStatus : palette.text }];
  }

  const thinking = oneLine(snapshot.thinking);
  const reasoning = thinking && thinking !== "off" ? thinking : "";
  const full = [
    { text: "◆ ", paint: palette.accent },
    { text: modelLabel(snapshot), paint: palette.text },
    ...(reasoning ? [
      { text: " · ", paint: palette.muted },
      { text: reasoning, paint: palette.text },
    ] : []),
    ...(statusText ? [
      { text: " · ", paint: palette.muted },
      { text: statusText, paint: paintStatus },
    ] : []),
  ];
  if (segmentWidth(full) <= width) return full;

  // Keep reasoning separate from the model so a long model cannot swallow it.
  const statusBudget = statusText ? Math.min(displayWidth(statusText), Math.max(4, Math.floor(width * 0.45))) : 0;
  const thinkingText = reasoning ? truncatePlain(reasoning, Math.max(1, Math.floor(width / 5))) : "";
  const separator = statusText ? (width >= 40 ? " · " : " ") : "";
  const modelBudget = width - statusBudget - displayWidth(separator)
    - (thinkingText ? displayWidth(thinkingText) + 1 : 0);
  return [
    { text: truncatePlain(modelLabel(snapshot), modelBudget), paint: palette.text },
    ...(thinkingText ? [{ text: ` ${thinkingText}`, paint: palette.text }] : []),
    ...(statusText ? [
      { text: separator, paint: palette.muted },
      { text: truncatePlain(statusText, statusBudget), paint: paintStatus },
    ] : []),
  ];
}

/** Fill `spare` columns between two regions: " ━━━─── " when roomy, else a separator. */
function meterGap(spare: number, snapshot: FooterSnapshot, palette: SemanticPalette): string {
  if (spare >= 6) return ` ${renderContextMeter(spare - 2, snapshot, palette)} `;
  const sep = spare >= 3 ? " · " : " ";
  return palette.muted(sep) + " ".repeat(spare - sep.length);
}

/** Metadata is indivisible; decoration is admitted only after all useful data fits. */
export function renderComposerBands(
  width: number,
  snapshot: FooterSnapshot,
  palette: SemanticPalette,
): string[] {
  const requested = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
  // Keep the last pane column blank: the stats end one column inside the pane edge, so an
  // edge-hugging pane cannot clip the cost. Tiny panes keep every column.
  const safeWidth = requested >= 20 ? requested - 1 : requested;
  const identity = composerIdentity(safeWidth, snapshot, palette);
  const fullMetrics = joinSegments(composerMetrics(snapshot, palette, "full"), " · ", palette);
  const spare = safeWidth - segmentWidth(identity) - segmentWidth(fullMetrics);
  if (spare >= 1) {
    // The meter stretches across the free space so the stats sit flush right.
    // Decoration is admitted only after every metric fits.
    return [palette.bold(paintSegments(identity)) + meterGap(spare, snapshot, palette) + paintSegments(fullMetrics)];
  }

  for (const density of ["full", "compact", "tight"] as const) {
    const metrics = joinSegments(composerMetrics(snapshot, palette, density), density === "full" ? " · " : " ", palette);
    const room = safeWidth - segmentWidth(metrics);
    if (room >= 0) {
      // Second row: pressure meter on the left, stats flush right.
      return [palette.bold(paintSegments(identity)), (room >= 6 ? meterGap(room, snapshot, palette) : "") + paintSegments(metrics)];
    }
  }

  // Genuinely tiny panes get at most two metadata rows. Omit an atom that cannot
  // fit rather than slicing a numeric value or leaving a misleading currency prefix.
  const maxRows = safeWidth < 40 ? 2 : 1;
  const rows: ComposerSegment[][] = [[]];
  for (const metric of composerMetrics(snapshot, palette, "tight")) {
    if (displayWidth(metric.text) > safeWidth) continue;
    let row = rows[rows.length - 1]!;
    if (segmentWidth(row) + (row.length ? 1 : 0) + displayWidth(metric.text) > safeWidth) {
      if (rows.length >= maxRows) continue;
      rows.push([]);
      row = rows[rows.length - 1]!;
    }
    if (row.length) row.push({ text: " ", paint: palette.muted });
    row.push(metric);
  }
  return [palette.bold(paintSegments(identity)), ...rows.filter((row) => row.length).map(paintSegments)];
}

export function renderCompanionFooter(
  width: number,
  snapshot: Pick<FooterSnapshot, "extensionStatuses">,
  palette: SemanticPalette,
): string[] {
  const safeWidth = Math.max(1, width);
  const lines: string[] = [];
  const statuses = (snapshot.extensionStatuses ?? [])
    .map((status) => status.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim())
    .filter(Boolean);
  if (statuses.length > 0) {
    lines.push(truncateToWidth(statuses.join(" "), safeWidth, palette.dim("…")));
  }
  return lines;
}
