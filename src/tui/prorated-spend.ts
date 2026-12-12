import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Average month length (365.25 / 12 days), matching UltraTerm's spend accounting. */
export const AVERAGE_MONTH_SECONDS = 2_629_800;
export const WEEK_SECONDS = 7 * 86_400;
export const MONTH_SECONDS = 30 * 86_400;
export const MIN_GOVERNING_WINDOW_SECONDS = 5 * 86_400;
export const SNAPSHOT_STALE_SECONDS = 6 * 3_600;
const DEFAULT_REFRESH_MS = 15_000;
const MIN_FORCED_REFRESH_MS = 4_000;
const SQLITE_TIMEOUT_MS = 3_000;

export interface CreditModelRate {
  /** Plan credits charged per fresh input token (and cache write when `cacheWrite` is omitted). */
  input: number;
  /** Plan credits charged per cached input token. */
  cacheRead: number;
  /** Plan credits charged per output token. */
  output: number;
  /** Optional explicit credits per cache-write token; defaults to `input`. */
  cacheWrite?: number;
  /** Optional UTC off-peak multiplier (e.g. 0.8). */
  offPeakMultiplier?: number;
  /** Inclusive UTC start hour `[0, 23]` for the off-peak window. */
  offPeakStartHourUtc?: number;
  /** Exclusive UTC end hour `(0, 24]` for the off-peak window. */
  offPeakEndHourUtc?: number;
}

export interface PlanPriceConfig {
  provider: string;
  account?: string | null;
  planName?: string;
  priceUsd: number;
  billingMonths: number;
  allowanceCredits?: number | null;
  /** Optional operator-configured per-model credit rates for credit-allowance plans. */
  creditRates?: Record<string, CreditModelRate>;
}

export interface QuotaWindowReading {
  usedPercent: number;
  windowSeconds: number;
  resetsAt?: number | null;
  capturedAt: number;
}

export interface TokenBuckets {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  occupancyFallback?: number;
}

export interface ModelCostRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface TelemetryWindowUsage {
  total: TokenBuckets;
  byModel: Record<string, TokenBuckets>;
  /** True when the current session file was excluded from SQLite so live session tokens should be added to the pool. */
  excludedSelf: boolean;
  /** Same SQLite snapshot as the denominator, limited to this session and meter interval. */
  indexedSession?: { total: TokenBuckets; byModel: Record<string, TokenBuckets> };
}

export interface TelemetryWindowQuery {
  dbPath: string;
  providers: readonly string[];
  windowStartSeconds: number;
  /** Pool aliases together and return the indexed session share through the meter's capture time. */
  sharedMeter?: { sessionFile: string; capturedAt: number; account: string };
  /** Optional canonical path prefix (e.g. `<claudeConfigDir>/projects/`) for per-account isolation. */
  filePathPrefix?: string;
  /** Optional per-provider path prefix override (e.g. isolate `claude-code` without filtering `anthropic` Pi logs). */
  filePathPrefixByProvider?: Readonly<Record<string, string>>;
  /** Optional current Pi session file to exclude from SQLite for zero-lag Pi-indexed pools. */
  excludeFilePath?: string;
}

export interface ProratedSpendInput {
  plan?: PlanPriceConfig | null;
  quota?: QuotaWindowReading | null;
  sessionTokens: TokenBuckets;
  /** Optional per-model breakdown of this session's tokens on this provider for model-aware weighting & credit pricing. */
  sessionByModel?: Record<string, TokenBuckets> | null;
  /** Optional active model id when `sessionByModel` is not populated. */
  activeModel?: string;
  /** Aggregate window tokens (legacy/simple callers). */
  windowTokens?: TokenBuckets | null;
  /** Detailed window usage with per-model buckets and self-exclusion flag. */
  windowUsage?: TelemetryWindowUsage | null;
  /** Dynamic model API reference cost rates (per 1M tokens) from Pi's loaded catalog for relative weighting. */
  modelCostRates?: (modelId: string) => ModelCostRates | undefined;
  /** Session-start governing window `usedPercent` fallback when telemetry history is unavailable. */
  baselineUsedPercent?: number;
  nowSeconds?: number;
}

export interface ProratedSpendResult {
  usd: number;
  windowPriceUsd?: number;
  windowSpendUsd?: number;
  usedPercent?: number;
  sessionShare?: number;
  method: "window-share" | "quota-delta" | "credits" | "zero";
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** True when a model id designates a zero-cost free route that never consumes paid subscription quota. */
export function isFreeModelId(modelId: string | undefined | null): boolean {
  if (!modelId) return false;
  const lower = modelId.trim().toLowerCase();
  if (!lower) return false;
  return lower.endsWith("-free") || lower.endsWith(":free") || lower.includes("/free");
}

/**
 * Compute the USD price of one governing quota window as its exact proportional share
 * of the plan's billing cycle (`window_seconds / (AVERAGE_MONTH_SECONDS * billing_months)`),
 * matching UltraTerm's `spend::window_share`.
 */
export function windowPriceUsd(plan: PlanPriceConfig, windowSeconds: number): number | null {
  if (!Number.isFinite(plan.priceUsd) || plan.priceUsd < 0) return null;
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) return null;
  const billingMonths = Number.isFinite(plan.billingMonths) && plan.billingMonths >= 1
    ? Math.floor(plan.billingMonths)
    : 1;
  const cycleSeconds = AVERAGE_MONTH_SECONDS * billingMonths;
  const fraction = windowSeconds / cycleSeconds;
  if (!Number.isFinite(fraction) || fraction <= 0 || fraction > 1) return null;
  return plan.priceUsd * fraction;
}

/**
 * Relative token weight across input/output/cache buckets (1x fresh input, 5x output,
 * 0.1x cache read, 1.25x cache write). Used consistently on both session and window totals
 * whenever per-model API reference rates are unavailable.
 */
export function weightedTokens(tokens: TokenBuckets): number {
  const input = finiteNonNegative(tokens.input);
  const output = finiteNonNegative(tokens.output);
  const cacheRead = finiteNonNegative(tokens.cacheRead);
  const cacheWrite = finiteNonNegative(tokens.cacheWrite);
  const granular = input + output * 5 + cacheRead * 0.1 + cacheWrite * 1.25;
  if (granular > 0) return granular;
  return finiteNonNegative(tokens.occupancyFallback);
}

function normalizeModelKey(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  const slash = trimmed.indexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function lookupCreditRate(
  rates: Record<string, CreditModelRate> | undefined,
  modelId: string,
): CreditModelRate | undefined {
  if (!rates) return undefined;
  const exact = modelId.trim().toLowerCase();
  if (rates[exact]) return rates[exact];
  const bare = normalizeModelKey(modelId);
  if (rates[bare]) return rates[bare];
  for (const [key, value] of Object.entries(rates)) {
    const normalizedKey = normalizeModelKey(key);
    if (normalizedKey === bare || bare.startsWith(`${normalizedKey}-`) || bare.startsWith(`${normalizedKey}:`)) {
      return value;
    }
  }
  return undefined;
}

function offPeakFactor(rate: CreditModelRate, nowSeconds: number): number {
  if (
    typeof rate.offPeakMultiplier !== "number"
    || !Number.isFinite(rate.offPeakMultiplier)
    || rate.offPeakMultiplier <= 0
    || typeof rate.offPeakStartHourUtc !== "number"
    || typeof rate.offPeakEndHourUtc !== "number"
  ) {
    return 1;
  }
  const hour = new Date(nowSeconds * 1000).getUTCHours();
  const start = rate.offPeakStartHourUtc;
  const end = rate.offPeakEndHourUtc;
  const inWindow = start < end ? hour >= start && hour < end : hour >= start || hour < end;
  return inWindow ? rate.offPeakMultiplier : 1;
}

function computeModelCredits(
  buckets: TokenBuckets,
  rate: CreditModelRate,
  nowSeconds: number,
): number {
  const input = finiteNonNegative(buckets.input);
  const cacheWrite = finiteNonNegative(buckets.cacheWrite);
  const cacheRead = finiteNonNegative(buckets.cacheRead);
  const output = finiteNonNegative(buckets.output);
  const writeRate = typeof rate.cacheWrite === "number" && Number.isFinite(rate.cacheWrite) && rate.cacheWrite >= 0
    ? rate.cacheWrite
    : rate.input;
  const raw = input * rate.input + cacheWrite * writeRate + cacheRead * rate.cacheRead + output * rate.output;
  return raw * offPeakFactor(rate, nowSeconds);
}

function apiEquivalentWeight(buckets: TokenBuckets, rates: ModelCostRates): number {
  const input = finiteNonNegative(buckets.input);
  const output = finiteNonNegative(buckets.output);
  const cacheRead = finiteNonNegative(buckets.cacheRead);
  const cacheWrite = finiteNonNegative(buckets.cacheWrite);
  const granular =
    input * finiteNonNegative(rates.input)
    + output * finiteNonNegative(rates.output)
    + cacheRead * finiteNonNegative(rates.cacheRead)
    + cacheWrite * finiteNonNegative(rates.cacheWrite);
  if (granular > 0) return granular / 1_000_000;
  const fallback = finiteNonNegative(buckets.occupancyFallback);
  if (fallback > 0 && finiteNonNegative(rates.input) > 0) {
    return (fallback * finiteNonNegative(rates.input)) / 1_000_000;
  }
  return 0;
}

function hasPositiveCostRates(rates: ModelCostRates | undefined): rates is ModelCostRates {
  if (!rates) return false;
  return finiteNonNegative(rates.input) > 0 || finiteNonNegative(rates.output) > 0;
}

/**
 * Compute consistent relative weights for session vs window usage.
 * Uses per-model API reference rates when EVERY non-empty model in both pools has
 * positive reference rates (capturing tier ratios like heavy vs light models);
 * otherwise uses uniform token weights `(1, 5, 0.1, 1.25)` across both pools.
 */
function computeComparableWeights(
  sessionTokens: TokenBuckets,
  sessionByModel: Record<string, TokenBuckets> | null | undefined,
  windowTotal: TokenBuckets | null | undefined,
  windowByModel: Record<string, TokenBuckets> | null | undefined,
  modelCostRates?: (modelId: string) => ModelCostRates | undefined,
): { sessionWeight: number; windowWeight: number } {
  const fallbackSession = weightedTokens(sessionTokens);
  const fallbackWindow = windowTotal ? weightedTokens(windowTotal) : 0;

  if (!modelCostRates || !sessionByModel || !windowByModel) {
    return { sessionWeight: fallbackSession, windowWeight: fallbackWindow };
  }

  const sessionEntries = Object.entries(sessionByModel).filter(
    ([model, buckets]) => !isFreeModelId(model) && weightedTokens(buckets) > 0,
  );
  const windowEntries = Object.entries(windowByModel).filter(
    ([model, buckets]) => !isFreeModelId(model) && weightedTokens(buckets) > 0,
  );
  if (sessionEntries.length === 0 || windowEntries.length === 0) {
    return { sessionWeight: fallbackSession, windowWeight: fallbackWindow };
  }

  let sessionApi = 0;
  for (const [model, buckets] of sessionEntries) {
    const rates = model ? modelCostRates(model) : undefined;
    if (!hasPositiveCostRates(rates)) {
      return { sessionWeight: fallbackSession, windowWeight: fallbackWindow };
    }
    sessionApi += apiEquivalentWeight(buckets, rates);
  }

  let windowApi = 0;
  for (const [model, buckets] of windowEntries) {
    const rates = model ? modelCostRates(model) : undefined;
    if (!hasPositiveCostRates(rates)) {
      return { sessionWeight: fallbackSession, windowWeight: fallbackWindow };
    }
    windowApi += apiEquivalentWeight(buckets, rates);
  }

  if (sessionApi > 0 && windowApi > 0) {
    return { sessionWeight: sessionApi, windowWeight: windowApi };
  }
  return { sessionWeight: fallbackSession, windowWeight: fallbackWindow };
}

/**
 * Prorate a flat-plan subscription's cost to the current session.
 * Returns `null` whenever honest pricing evidence is absent (unconfigured plan, stale or
 * missing governing quota window, missing credit rates, or zero telemetry without a positive quota delta).
 */
export function computeProratedSessionSpend(input: ProratedSpendInput): ProratedSpendResult | null {
  const { plan, quota, sessionTokens, sessionByModel, activeModel, windowTokens, windowUsage, baselineUsedPercent } = input;
  if (!plan || !Number.isFinite(plan.priceUsd) || plan.priceUsd < 0) return null;

  const nowSec = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const sessionWeighted = weightedTokens(sessionTokens);

  // Credit-allowance plans require operator-configured per-model credit rates to avoid
  // order-of-magnitude errors from dividing raw token counts by credit allowances.
  if (typeof plan.allowanceCredits === "number" && Number.isFinite(plan.allowanceCredits) && plan.allowanceCredits > 0) {
    if (sessionWeighted <= 0) return { usd: 0, method: "zero" };
    if (!plan.creditRates || Object.keys(plan.creditRates).length === 0) return null;

    const modelEntries: Array<[string, TokenBuckets]> =
      sessionByModel && Object.keys(sessionByModel).length > 0
        ? Object.entries(sessionByModel).filter(([m, b]) => !isFreeModelId(m) && weightedTokens(b) > 0)
        : activeModel && !isFreeModelId(activeModel)
          ? [[activeModel, sessionTokens]]
          : [];
    if (modelEntries.length === 0) return null;

    let totalCredits = 0;
    for (const [model, buckets] of modelEntries) {
      const rate = lookupCreditRate(plan.creditRates, model);
      if (!rate) return null;
      totalCredits += computeModelCredits(buckets, rate, nowSec);
    }
    return {
      usd: (totalCredits / plan.allowanceCredits) * plan.priceUsd,
      method: "credits",
    };
  }

  // Quota-window subscriptions require a fresh governing-window reading.
  if (!quota) return null;
  if (!Number.isFinite(quota.usedPercent) || !Number.isFinite(quota.windowSeconds)) return null;
  if (quota.windowSeconds < MIN_GOVERNING_WINDOW_SECONDS) return null;
  if (!Number.isFinite(quota.capturedAt) || nowSec - quota.capturedAt > SNAPSHOT_STALE_SECONDS) return null;
  if (typeof quota.resetsAt === "number" && Number.isFinite(quota.resetsAt) && quota.resetsAt <= nowSec) return null;

  const winPrice = windowPriceUsd(plan, quota.windowSeconds);
  if (winPrice === null) return null;

  const usedPct = clamp(quota.usedPercent, 0, 100);
  const winSpend = (usedPct / 100) * winPrice;

  if (sessionWeighted <= 0) {
    return {
      usd: 0,
      windowPriceUsd: winPrice,
      windowSpendUsd: winSpend,
      usedPercent: usedPct,
      sessionShare: 0,
      method: "zero",
    };
  }

  const effectiveWindowTotal = windowUsage?.total ?? windowTokens ?? null;
  const { sessionWeight, windowWeight } = computeComparableWeights(
    sessionTokens,
    sessionByModel,
    effectiveWindowTotal,
    windowUsage?.byModel,
    input.modelCostRates,
  );

  if (windowWeight > 0) {
    // When SQLite excluded this session's own file (Pi-indexed providers), the total pool
    // is otherSessions + thisSession for zero-lag accuracy; otherwise SQLite already includes
    // this session's external transcript so we guard with max(windowWeight, sessionWeight).
    const effectivePool = windowUsage?.excludedSelf
      ? windowWeight + sessionWeight
      : Math.max(windowWeight, sessionWeight);
    const share = clamp(sessionWeight / effectivePool, 0, 1);
    return {
      usd: winSpend * share,
      windowPriceUsd: winPrice,
      windowSpendUsd: winSpend,
      usedPercent: usedPct,
      sessionShare: share,
      method: "window-share",
    };
  }

  if (typeof baselineUsedPercent === "number" && Number.isFinite(baselineUsedPercent)) {
    const deltaPct = clamp(usedPct - clamp(baselineUsedPercent, 0, 100), 0, 100);
    if (deltaPct > 0) {
      return {
        usd: (deltaPct / 100) * winPrice,
        windowPriceUsd: winPrice,
        windowSpendUsd: winSpend,
        usedPercent: usedPct,
        method: "quota-delta",
      };
    }
  }

  return null;
}

function readJsonFile(path: string): unknown {
  try {
    if (!existsSync(path)) return undefined;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function parseCreditRates(raw: unknown): Record<string, CreditModelRate> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, CreditModelRate> = {};
  for (const [model, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const r = entry as Record<string, unknown>;
    if (
      typeof r.input !== "number" || !Number.isFinite(r.input) || r.input < 0
      || typeof r.cacheRead !== "number" || !Number.isFinite(r.cacheRead) || r.cacheRead < 0
      || typeof r.output !== "number" || !Number.isFinite(r.output) || r.output < 0
    ) {
      continue;
    }
    out[model.trim().toLowerCase()] = {
      input: r.input,
      cacheRead: r.cacheRead,
      output: r.output,
      cacheWrite: typeof r.cacheWrite === "number" && Number.isFinite(r.cacheWrite) && r.cacheWrite >= 0 ? r.cacheWrite : undefined,
      offPeakMultiplier: typeof r.offPeakMultiplier === "number" && Number.isFinite(r.offPeakMultiplier) && r.offPeakMultiplier > 0 ? r.offPeakMultiplier : undefined,
      offPeakStartHourUtc: typeof r.offPeakStartHourUtc === "number" && Number.isInteger(r.offPeakStartHourUtc) ? r.offPeakStartHourUtc : undefined,
      offPeakEndHourUtc: typeof r.offPeakEndHourUtc === "number" && Number.isInteger(r.offPeakEndHourUtc) ? r.offPeakEndHourUtc : undefined,
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parsePlanRow(raw: unknown): PlanPriceConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (typeof row.provider !== "string" || !row.provider.trim()) return undefined;
  if (typeof row.priceUsd !== "number" || !Number.isFinite(row.priceUsd) || row.priceUsd < 0) return undefined;
  const billingMonths = typeof row.billingMonths === "number" && Number.isFinite(row.billingMonths) && row.billingMonths >= 1
    ? Math.floor(row.billingMonths)
    : 1;
  const allowanceCredits = typeof row.allowanceCredits === "number" && Number.isFinite(row.allowanceCredits) && row.allowanceCredits > 0
    ? row.allowanceCredits
    : null;
  const creditRates = parseCreditRates(row.creditRates);
  return {
    provider: row.provider.trim().toLowerCase(),
    account: typeof row.account === "string" && row.account.trim() ? row.account.trim().toLowerCase() : null,
    planName: typeof row.planName === "string" ? row.planName : undefined,
    priceUsd: row.priceUsd,
    billingMonths,
    allowanceCredits,
    creditRates,
  };
}

/**
 * Load configured subscription plans from UltraTerm's `spend.json` and any optional
 * operator overlay (`~/.config/ultraterm/spend-plans.json`). Overlay rows merge/override
 * `spend.json` for the same `(provider, account)` key.
 */
export function loadConfiguredPlans(options: {
  homeDir?: string;
  spendFile?: string;
  overlayFile?: string;
} = {}): PlanPriceConfig[] {
  const home = options.homeDir ?? homedir();
  const spendPath = options.spendFile ?? join(home, ".ultraterm", "spend.json");
  const overlayPath = options.overlayFile
    ?? process.env.STEAK_PI_SPEND_PLANS_FILE
    ?? join(home, ".config", "ultraterm", "spend-plans.json");

  const byKey = new Map<string, PlanPriceConfig>();
  const addRow = (raw: unknown, mergeRates = false) => {
    const parsed = parsePlanRow(raw);
    if (!parsed) return;
    const key = `${parsed.provider}::${parsed.account ?? ""}`;
    const existing = byKey.get(key);
    if (mergeRates && existing) {
      byKey.set(key, {
        ...existing,
        ...parsed,
        allowanceCredits: parsed.allowanceCredits ?? existing.allowanceCredits,
        creditRates: parsed.creditRates ?? existing.creditRates,
      });
      return;
    }
    byKey.set(key, parsed);
  };

  const spendDoc = readJsonFile(spendPath) as {
    settings?: { plans?: unknown[]; additionalPlans?: unknown[] };
    plans?: unknown[];
  } | undefined;
  if (spendDoc && typeof spendDoc === "object") {
    for (const row of spendDoc.settings?.plans ?? spendDoc.plans ?? []) addRow(row);
    for (const row of spendDoc.settings?.additionalPlans ?? []) addRow(row);
  }

  const overlayDoc = readJsonFile(overlayPath) as {
    plans?: unknown[];
    additionalPlans?: unknown[];
  } | undefined;
  if (overlayDoc && typeof overlayDoc === "object") {
    for (const row of overlayDoc.plans ?? []) addRow(row, true);
    for (const row of overlayDoc.additionalPlans ?? []) addRow(row, true);
  }

  return [...byKey.values()];
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

/** Resolve the active Claude subscription account id and config directory from env + login metadata (neutral). */
function resolveClaudeAccountInfo(home: string, env: NodeJS.ProcessEnv): { account: string; configDir?: string } {
  const loginDoc = readJsonFile(join(home, ".ultraterm", "provider-accounts", "claude-login.json")) as {
    accounts?: Record<string, { configDir?: string }>;
  } | undefined;
  const accounts = loginDoc?.accounts;
  const activeDir = env.CLAUDE_CONFIG_DIR ? canonicalDir(env.CLAUDE_CONFIG_DIR) : "";
  if (activeDir && accounts && typeof accounts === "object") {
    for (const [id, meta] of Object.entries(accounts)) {
      if (typeof meta?.configDir === "string" && canonicalDir(meta.configDir) === activeDir) {
        return { account: id.toLowerCase(), configDir: canonicalDir(meta.configDir) };
      }
    }
    return { account: "primary", configDir: activeDir };
  }
  const primaryDir = accounts?.primary?.configDir
    ? canonicalDir(accounts.primary.configDir)
    : canonicalDir(join(home, ".claude"));
  return { account: "primary", configDir: primaryDir };
}

const CODEX_PROVIDERS = ["openai", "openai-codex", "codex"];

/** Accounting aliases only. Callers must first prove the route spends subscription quota. */
export function planPool(provider: string): string {
  const key = provider.trim().toLowerCase();
  return CODEX_PROVIDERS.includes(key) ? "codex" : key;
}

function resolveCodexAccountId(env: NodeJS.ProcessEnv): string {
  const dir = (env.PI_CODING_AGENT_DIR ?? "").toLowerCase();
  if (dir.includes("/codex/fallback/")) return "fallback";
  return "primary";
}

/** Map a Steak Pi provider id to the matching configured plan in `spend.json` / overlay. */
export function resolvePlanForProvider(
  provider: string,
  plans: readonly PlanPriceConfig[],
  options: { homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): { plan?: PlanPriceConfig; account?: string; accountConfigDir?: string } {
  const normalized = provider.trim().toLowerCase();
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;

  if (normalized === "agy" || normalized === "antigravity" || normalized === "google-gemini-cli") {
    const plan = plans.find((p) => p.provider === "antigravity" || p.provider === "agy" || p.provider === "google-gemini-cli");
    return { plan };
  }

  if (normalized === "claude-code" || normalized === "anthropic") {
    const { account, configDir } = resolveClaudeAccountInfo(home, env);
    if (account === "primary") {
      return { plan: plans.find((p) => p.provider === "claude-code" && !p.account), account, accountConfigDir: configDir };
    }
    if (account === "b") {
      return { plan: plans.find((p) => p.provider === "claude-code-b"), account, accountConfigDir: configDir };
    }
    const extra = plans.find((p) => p.provider === "claude-code-extra" && p.account === account)
      ?? plans.find((p) => p.provider === "claude-code" && p.account === account);
    return { plan: extra, account, accountConfigDir: configDir };
  }

  if (planPool(normalized) === "codex") {
    const account = resolveCodexAccountId(env);
    const explicit = plans.find((p) => CODEX_PROVIDERS.includes(p.provider) && p.account === account);
    const key = account === "fallback" ? "codex-fallback" : "codex";
    const plan = explicit ?? plans.find((p) => p.provider === key && !p.account)
      ?? (account === "primary" ? plans.find((p) => CODEX_PROVIDERS.includes(p.provider) && !p.account) : undefined);
    return { plan, account };
  }

  return { plan: plans.find((p) => p.provider === normalized && !p.account) };
}

function inferWindowSeconds(name: unknown): number | undefined {
  if (typeof name !== "string") return undefined;
  const lower = name.trim().toLowerCase();
  if (lower.includes("30-day") || lower.includes("30_day") || lower.includes("monthly") || lower === "month") {
    return MONTH_SECONDS;
  }
  if (/\b(?:seven[ _-]days?|7[ _-]?d(?:ays?)?|week(?:ly)?)\b/.test(lower)) {
    return WEEK_SECONDS;
  }
  return undefined;
}

/** Read the governing quota-window snapshot for a provider from local non-PII usage files. */
export function readQuotaWindow(
  provider: string,
  options: { homeDir?: string; account?: string; env?: NodeJS.ProcessEnv; spendFile?: string } = {},
): QuotaWindowReading | null {
  const normalized = provider.trim().toLowerCase();
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;

  // Eligible coding apps share a separate monthly allowance. Neither Antigravity's weekly
  // status nor an unverified ledger sample proves the remaining direct-plan balance.
  if (normalized === "google-ai-ultra" || normalized === "google-ai-plan") return null;
  if (normalized === "agy" || normalized === "antigravity" || normalized === "google-gemini-cli") {
    const snap = readJsonFile(join(home, ".ultraterm", "antigravity", "usage.json")) as {
      available?: unknown;
      capturedAt?: unknown;
      sevenDay?: { usedPercent?: unknown; resetsAt?: unknown } | null;
    } | undefined;
    if (!snap || snap.available !== true || typeof snap.capturedAt !== "number") return null;
    const seven = snap.sevenDay;
    if (!seven || typeof seven.usedPercent !== "number" || !Number.isFinite(seven.usedPercent)) return null;
    return {
      usedPercent: clamp(seven.usedPercent, 0, 100),
      windowSeconds: WEEK_SECONDS,
      resetsAt: typeof seven.resetsAt === "number" && Number.isFinite(seven.resetsAt) ? seven.resetsAt : null,
      capturedAt: snap.capturedAt,
    };
  }

  if (normalized === "claude-code" || normalized === "anthropic") {
    const account = options.account ?? resolveClaudeAccountInfo(home, env).account;
    const snap = readJsonFile(join(home, ".ultraterm", "provider-accounts", "usage", `claude-${account}.json`)) as {
      available?: unknown;
      signedIn?: unknown;
      quota?: unknown;
      updatedAt?: unknown;
      windows?: Array<{ name?: unknown; usedPercent?: unknown; resetAt?: unknown; windowSeconds?: unknown }>;
    } | undefined;
    if (!snap || snap.signedIn === false || snap.available === false || snap.quota === "unsupported") return null;
    if (typeof snap.updatedAt !== "number" || !Array.isArray(snap.windows)) return null;
    const weekly = snap.windows.find((w) => w?.name === "seven_day")
      ?? snap.windows.find((w) => typeof w?.name === "string" && w.name.includes("seven_day"));
    if (!weekly || typeof weekly.usedPercent !== "number" || !Number.isFinite(weekly.usedPercent)) return null;
    const windowSeconds = typeof weekly.windowSeconds === "number" && weekly.windowSeconds >= MIN_GOVERNING_WINDOW_SECONDS
      ? weekly.windowSeconds
      : WEEK_SECONDS;
    return {
      usedPercent: clamp(weekly.usedPercent, 0, 100),
      windowSeconds,
      resetsAt: typeof weekly.resetAt === "number" && Number.isFinite(weekly.resetAt) ? weekly.resetAt : null,
      capturedAt: snap.updatedAt,
    };
  }

  const codexAccount = planPool(normalized) === "codex" ? options.account ?? resolveCodexAccountId(env) : undefined;
  if (codexAccount) {
    const snap = readJsonFile(join(home, ".ultraterm", "provider-accounts", "usage", `codex-${codexAccount}.json`)) as {
      signedIn?: unknown;
      available?: unknown;
      quota?: unknown;
      updatedAt?: unknown;
      windows?: Array<{ name?: unknown; label?: unknown; usedPercent?: unknown; resetAt?: unknown; windowSeconds?: unknown; windowMinutes?: unknown }>;
    } | undefined;
    if (snap?.signedIn === false || snap?.available === false || snap?.quota === "unsupported" || snap?.quota === "unknown") return null;
    const capturedAt = snap?.updatedAt;
    for (const w of Array.isArray(snap?.windows) ? snap.windows : []) {
      if (typeof capturedAt !== "number" || !Number.isFinite(capturedAt)) break;
      if (!w || typeof w.usedPercent !== "number" || !(w.usedPercent >= 0 && w.usedPercent <= 100)) continue;
      const seconds = w.windowSeconds ?? (typeof w.windowMinutes === "number" ? w.windowMinutes * 60
        : inferWindowSeconds(w.name) ?? inferWindowSeconds(w.label));
      // Never price the short burst limit, the most-limiting top-level percentage or a prior week.
      if (seconds !== WEEK_SECONDS || typeof w.resetAt !== "number" || !Number.isFinite(w.resetAt)
        || w.resetAt <= capturedAt || w.resetAt - seconds > capturedAt) continue;
      return { usedPercent: w.usedPercent, windowSeconds: seconds, resetsAt: w.resetAt, capturedAt };
    }
  }

  // A recorded meter sample can also prove the weekly window when the router has no snapshot.
  const spendDoc = readJsonFile(options.spendFile ?? join(home, ".ultraterm", "spend.json")) as {
    ledger?: {
      samples?: Array<{
        provider?: unknown;
        account?: unknown;
        windowSeconds?: unknown;
        usedPercent?: unknown;
        resetsAt?: unknown;
        sampledAt?: unknown;
      }>;
    };
  } | undefined;
  const samples = spendDoc?.ledger?.samples;
  if (!Array.isArray(samples)) return null;
  let latest: QuotaWindowReading | null = null;
  for (const s of samples) {
    if (!s || typeof s.provider !== "string") continue;
    const key = s.provider.trim().toLowerCase();
    if (codexAccount) {
      const account = s.account ?? (key === "codex-fallback" ? "fallback" : "primary");
      if (account !== codexAccount || (planPool(key) !== "codex" && key !== "codex-fallback")) continue;
    } else if (key !== normalized) continue;
    if (typeof s.usedPercent !== "number" || !Number.isFinite(s.usedPercent)) continue;
    if (typeof s.windowSeconds !== "number" || s.windowSeconds < MIN_GOVERNING_WINDOW_SECONDS) continue;
    if (typeof s.sampledAt !== "number" || !Number.isFinite(s.sampledAt)) continue;
    if (codexAccount && (s.windowSeconds !== WEEK_SECONDS || s.usedPercent < 0 || s.usedPercent > 100
      || typeof s.resetsAt !== "number" || !Number.isFinite(s.resetsAt)
      || s.resetsAt <= s.sampledAt || s.resetsAt - WEEK_SECONDS > s.sampledAt)) continue;
    if (!latest || s.sampledAt > latest.capturedAt) {
      latest = {
        usedPercent: clamp(s.usedPercent, 0, 100),
        windowSeconds: s.windowSeconds,
        resetsAt: typeof s.resetsAt === "number" && Number.isFinite(s.resetsAt) ? s.resetsAt : null,
        capturedAt: s.sampledAt,
      };
    }
  }
  return latest;
}

/** Ordered list of `telemetry_records.provider` values representing a Steak Pi provider's pool. */
export function telemetryProvidersFor(provider: string): string[] {
  const normalized = provider.trim().toLowerCase();
  if (normalized === "agy" || normalized === "antigravity" || normalized === "google-gemini-cli") {
    // Prefer the canonical Antigravity CLI transcript stream (which captures both direct
    // and Steak Pi `agy acp` sessions without double-counting); fall back to Pi's `agy`
    // (and `google-gemini-cli` when queried for Gemini CLI OAuth).
    return normalized === "google-gemini-cli"
      ? ["antigravity", "agy", "google-gemini-cli"]
      : ["antigravity", "agy"];
  }
  if (normalized === "anthropic") return ["claude-code", "anthropic"];
  if (planPool(normalized) === "codex") return [...CODEX_PROVIDERS];
  return [normalized];
}

function usesExternalTranscripts(provider: string): boolean {
  const normalized = provider.trim().toLowerCase();
  return normalized === "agy" || normalized === "antigravity" || normalized === "claude-code";
}

function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function escapeSqlLikePrefix(value: string): string {
  return escapeSqlLiteral(value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_"));
}

function parseSqliteModelRows(stdout: string): { total: TokenBuckets; byModel: Record<string, TokenBuckets> } | null {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  const total: TokenBuckets = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const byModel: Record<string, TokenBuckets> = {};
  let parsedAny = false;
  for (const line of lines) {
    const parts = line.split("|");
    if (parts.length < 5) continue;
    const model = parts[0]!.trim();
    const input = Number(parts[1]);
    const output = Number(parts[2]);
    const cacheRead = Number(parts[3]);
    const cacheWrite = Number(parts[4]);
    if (![input, output, cacheRead, cacheWrite].every((n) => Number.isFinite(n) && n >= 0)) continue;
    parsedAny = true;
    total.input += input;
    total.output += output;
    total.cacheRead += cacheRead;
    total.cacheWrite += cacheWrite;
    const key = model.toLowerCase();
    const existing = byModel[key];
    if (existing) {
      existing.input += input;
      existing.output += output;
      existing.cacheRead += cacheRead;
      existing.cacheWrite += cacheWrite;
    } else {
      byModel[key] = { input, output, cacheRead, cacheWrite };
    }
  }
  return parsedAny ? { total, byModel } : null;
}

function runSqliteQuery(dbPath: string, sql: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile(
      "sqlite3",
      ["-readonly", "-cmd", ".timeout 1500", dbPath, sql],
      { timeout: SQLITE_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          resolvePromise({ ok: false, stdout: "", stderr: stderr || error.message });
          return;
        }
        resolvePromise({ ok: true, stdout, stderr });
      },
    );
  });
}

function buildDeduplicatedSql(
  providers: string[],
  windowStartSeconds: number,
  options: Pick<TelemetryWindowQuery, "filePathPrefix" | "excludeFilePath" | "sharedMeter">,
): string {
  const winFilters = [
    `timestamp >= ${windowStartSeconds}`,
    `provider IN (${providers.map((p) => `'${p}'`).join(",")})`,
    `LOWER(COALESCE(model, '')) NOT LIKE '%-free'`,
    `LOWER(COALESCE(model, '')) NOT LIKE '%:free'`,
  ];
  let sessionColumn = "";
  if (options.sharedMeter) {
    const { sessionFile, capturedAt, account } = options.sharedMeter;
    winFilters.push(`timestamp <= ${Math.floor(capturedAt)}`);
    // The router isolates the second login in a separate agent tree.
    winFilters.push(`file_path ${account === "fallback" ? "LIKE" : "NOT LIKE"} '%/provider-accounts/codex/fallback/%'`);
    sessionColumn = `, (w.file_path = '${escapeSqlLiteral(sessionFile)}')`;
  }
  if (options.filePathPrefix) {
    winFilters.push(`file_path LIKE '${escapeSqlLikePrefix(options.filePathPrefix)}%' ESCAPE '\\'`);
  }
  if (options.excludeFilePath) {
    winFilters.push(`file_path != '${escapeSqlLiteral(options.excludeFilePath)}'`);
  }
  return (
    `WITH win AS MATERIALIZED (` +
    `SELECT file_path, COALESCE(model, '') AS model, input, output, cache_read, cache_write ` +
    `FROM telemetry_records WHERE ${winFilters.join(" AND ")}` +
    `), dedup_files AS (` +
    `SELECT path FROM (` +
    `SELECT tf.path AS path, ` +
    `ROW_NUMBER() OVER (PARTITION BY CASE WHEN tf.device IS NOT NULL AND tf.inode IS NOT NULL THEN tf.device || ':' || tf.inode ELSE tf.path END ORDER BY tf.path) AS rn_phys, ` +
    `ROW_NUMBER() OVER (PARTITION BY CASE WHEN tf.source_session_id IS NOT NULL AND tf.source_session_id != '' THEN tf.source_session_id ELSE tf.path END ORDER BY tf.path) AS rn_sess ` +
    `FROM telemetry_files tf WHERE tf.path IN (SELECT DISTINCT file_path FROM win)` +
    `) WHERE rn_phys = 1 AND rn_sess = 1` +
    `) ` +
    `SELECT w.model, COALESCE(SUM(w.input),0), COALESCE(SUM(w.output),0), COALESCE(SUM(w.cache_read),0), COALESCE(SUM(w.cache_write),0)${sessionColumn} ` +
    `FROM win w JOIN dedup_files f ON f.path = w.file_path GROUP BY w.model${sessionColumn};`
  );
}

function buildRecordsOnlySql(
  provider: string,
  windowStartSeconds: number,
  options: { filePathPrefix?: string; excludeFilePath?: string },
): string {
  const filters = [
    `timestamp >= ${windowStartSeconds}`,
    `provider = '${provider}'`,
    `LOWER(COALESCE(model, '')) NOT LIKE '%-free'`,
    `LOWER(COALESCE(model, '')) NOT LIKE '%:free'`,
  ];
  if (options.filePathPrefix) {
    filters.push(`file_path LIKE '${escapeSqlLikePrefix(options.filePathPrefix)}%' ESCAPE '\\'`);
  }
  if (options.excludeFilePath) {
    filters.push(`file_path != '${escapeSqlLiteral(options.excludeFilePath)}'`);
  }
  return (
    `SELECT COALESCE(model, ''), COALESCE(SUM(input),0), COALESCE(SUM(output),0), COALESCE(SUM(cache_read),0), COALESCE(SUM(cache_write),0) ` +
    `FROM telemetry_records WHERE ${filters.join(" AND ")} ` +
    `GROUP BY COALESCE(model, '');`
  );
}

/**
 * Query UltraTerm's read-only `telemetry.sqlite3` asynchronously via `sqlite3` CLI.
 * Deduplicates physical files (`device`, `inode`) and copied sessions (`source_session_id`),
 * isolates per-account transcript trees when `filePathPrefix` is supplied, excludes free
 * models (`*-free`), and groups by model so numerator and denominator can be weighted identically.
 */
export async function queryTelemetryWindowUsage(query: TelemetryWindowQuery): Promise<TelemetryWindowUsage | null> {
  if (!existsSync(query.dbPath) || query.providers.length === 0) return null;
  const safeStart = Math.max(0, Math.floor(query.windowStartSeconds));
  const safeProviders = query.providers
    .map((p) => p.trim().toLowerCase())
    .filter((p) => /^[a-z0-9._-]+$/.test(p));
  if (safeProviders.length === 0) return null;

  const excludedSelf = Boolean(query.excludeFilePath);
  if (query.sharedMeter) {
    // Query all aliases at once. An account-wide percentage (or its delta) cannot tell us
    // which of several overlapping sessions spent it. Require deduplicated session proof.
    if (!Number.isFinite(query.sharedMeter.capturedAt) || !query.sharedMeter.sessionFile) return null;
    const sql = buildDeduplicatedSql(safeProviders, safeStart, { sharedMeter: query.sharedMeter });
    const res = await runSqliteQuery(query.dbPath, sql);
    if (!res.ok) return null;
    const pool = parseSqliteModelRows(res.stdout);
    const indexedSession = parseSqliteModelRows(res.stdout.split(/\r?\n/).filter((line) => line.endsWith("|1")).join("\n"));
    return pool && indexedSession ? { ...pool, indexedSession, excludedSelf: false } : null;
  }

  for (const prov of safeProviders) {
    const filePathPrefix = query.filePathPrefixByProvider?.[prov] ?? query.filePathPrefix;
    const dedupSql = buildDeduplicatedSql([prov], safeStart, {
      filePathPrefix,
      excludeFilePath: query.excludeFilePath,
    });
    let res = await runSqliteQuery(query.dbPath, dedupSql);
    if (!res.ok && /no such (table|column)/i.test(res.stderr)) {
      const fallbackSql = buildRecordsOnlySql(prov, safeStart, {
        filePathPrefix,
        excludeFilePath: query.excludeFilePath,
      });
      res = await runSqliteQuery(query.dbPath, fallbackSql);
    }
    if (!res.ok) continue;
    const parsed = parseSqliteModelRows(res.stdout);
    if (parsed && weightedTokens(parsed.total) > 0) {
      return { total: parsed.total, byModel: parsed.byModel, excludedSelf };
    }
  }
  return null;
}

/** Backwards-compatible aggregate token query wrapper around `queryTelemetryWindowUsage`. */
export async function queryTelemetryWindowTokens(
  dbPath: string,
  providers: readonly string[],
  windowStartSeconds: number,
  options: { filePathPrefix?: string; excludeFilePath?: string } = {},
): Promise<TokenBuckets | null> {
  const usage = await queryTelemetryWindowUsage({
    dbPath,
    providers,
    windowStartSeconds,
    filePathPrefix: options.filePathPrefix,
    excludeFilePath: options.excludeFilePath,
  });
  return usage?.total ?? null;
}

export interface ProratedSpendTrackerOptions {
  homeDir?: string;
  spendFile?: string;
  overlayFile?: string;
  telemetryDbPath?: string;
  env?: NodeJS.ProcessEnv;
  refreshIntervalMs?: number;
  now?: () => number;
  onUpdate?: () => void;
  queryWindowUsage?: (query: TelemetryWindowQuery) => Promise<TelemetryWindowUsage | null>;
  /** Legacy hook kept for unit tests that supply only aggregate window token totals. */
  queryWindowTokens?: (dbPath: string, providers: readonly string[], windowStartSeconds: number) => Promise<TokenBuckets | null>;
}

export interface ProratedEstimateOptions {
  sessionByModel?: Record<string, TokenBuckets>;
  activeModel?: string;
  sessionFile?: string;
  modelCostRates?: (modelId: string) => ModelCostRates | undefined;
}

interface CachedProviderState {
  provider: string;
  sessionFile?: string;
  plan?: PlanPriceConfig;
  account?: string;
  accountConfigDir?: string;
  quota: QuotaWindowReading | null;
  windowStart: number;
  windowUsage: TelemetryWindowUsage | null;
  lastRefreshMs: number;
  baselineResetsAt?: number | null;
  baselineUsedPercent?: number;
}

/**
 * Non-blocking, read-only tracker that caches configured plan pricing, live quota
 * snapshots, and deduplicated UltraTerm window usage so `render()` stays 100% synchronous.
 */
export class ProratedSpendTracker {
  private readonly homeDir: string;
  private readonly spendFile?: string;
  private readonly overlayFile?: string;
  private readonly telemetryDbPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly refreshIntervalMs: number;
  private readonly now: () => number;
  private readonly onUpdate?: () => void;
  private readonly queryUsage: (query: TelemetryWindowQuery) => Promise<TelemetryWindowUsage | null>;
  private readonly cache = new Map<string, CachedProviderState>();
  private disposed = false;

  constructor(options: ProratedSpendTrackerOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.spendFile = options.spendFile;
    this.overlayFile = options.overlayFile;
    this.telemetryDbPath = options.telemetryDbPath ?? join(this.homeDir, ".ultraterm", "telemetry.sqlite3");
    this.env = options.env ?? process.env;
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_MS;
    this.now = options.now ?? Date.now;
    this.onUpdate = options.onUpdate;
    if (options.queryWindowUsage) {
      this.queryUsage = options.queryWindowUsage;
    } else if (options.queryWindowTokens) {
      const legacy = options.queryWindowTokens;
      this.queryUsage = async (query) => {
        const total = await legacy(query.dbPath, query.providers, query.windowStartSeconds);
        return total ? { total, byModel: {}, excludedSelf: false } : null;
      };
    } else {
      this.queryUsage = queryTelemetryWindowUsage;
    }
  }

  private refreshSyncMetadata(key: string, sessionFile?: string): CachedProviderState {
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const plans = loadConfiguredPlans({
      homeDir: this.homeDir,
      spendFile: this.spendFile,
      overlayFile: this.overlayFile,
    });
    const { plan, account, accountConfigDir } = resolvePlanForProvider(key, plans, {
      homeDir: this.homeDir,
      env: this.env,
    });
    const quota = readQuotaWindow(key, { homeDir: this.homeDir, account, env: this.env, spendFile: this.spendFile });
    const windowStart = quota
      ? (typeof quota.resetsAt === "number" ? quota.resetsAt - quota.windowSeconds : nowSec - quota.windowSeconds)
      : nowSec - WEEK_SECONDS;

    const existing = this.cache.get(key);
    const sameWindow = existing && quota && existing.account === account && existing.sessionFile === sessionFile
      && existing.baselineResetsAt === (quota.resetsAt ?? null);
    const state: CachedProviderState = {
      provider: key,
      sessionFile,
      plan,
      account,
      accountConfigDir,
      quota,
      windowStart,
      windowUsage: sameWindow && Math.abs(existing.windowStart - windowStart) <= 60
        && (key !== "codex" || existing.quota?.capturedAt === quota.capturedAt) ? existing.windowUsage : null,
      lastRefreshMs: nowMs,
      baselineResetsAt: quota ? (quota.resetsAt ?? null) : existing?.baselineResetsAt,
      baselineUsedPercent: sameWindow
        ? existing.baselineUsedPercent
        : quota?.usedPercent,
    };
    this.cache.set(key, state);
    return state;
  }

  /** A labeled account total while telemetry is still indexing this session. */
  weeklySpend(provider: string): number | undefined {
    if (this.disposed || planPool(provider) !== "codex") return;
    const state = this.cache.get("codex");
    const quota = state?.quota;
    const nowSeconds = Math.floor(this.now() / 1000);
    if (!state?.plan || !quota || quota.windowSeconds !== WEEK_SECONDS
        || quota.capturedAt > nowSeconds || !quota.resetsAt || quota.resetsAt <= nowSeconds) return;
    return computeProratedSessionSpend({
      plan: state.plan, quota, nowSeconds,
      sessionTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })?.windowSpendUsd;
  }

  /** Trigger a bounded background refresh of plan config, quota snapshot, and window usage. */
  refresh(provider: string, force = false, sessionFile?: string): void {
    if (this.disposed || !provider) return;
    const key = planPool(provider);
    const nowMs = this.now();
    const existing = this.cache.get(key);
    const resetMs = (existing?.quota?.resetsAt ?? Infinity) * 1000;
    const crossedReset = existing && existing.lastRefreshMs < resetMs && nowMs >= resetMs;
    if (existing && existing.sessionFile === sessionFile && !crossedReset) {
      const elapsed = nowMs - existing.lastRefreshMs;
      if (!force && elapsed < this.refreshIntervalMs) return;
      if (force && elapsed < MIN_FORCED_REFRESH_MS) return;
    }

    const state = this.refreshSyncMetadata(key, sessionFile);
    if (!state.plan || !state.quota) return;
    if (key === "codex" && (!sessionFile || state.quota.capturedAt > nowMs / 1000)) return;
    if (typeof state.plan.allowanceCredits === "number" && state.plan.allowanceCredits > 0) return;

    const claudeProjectsPrefix = state.accountConfigDir
      ? `${join(state.accountConfigDir, "projects")}/`
      : undefined;
    const filePathPrefix = key === "claude-code" ? claudeProjectsPrefix : undefined;
    const filePathPrefixByProvider = key === "anthropic" && claudeProjectsPrefix
      ? { "claude-code": claudeProjectsPrefix }
      : undefined;
    const localSession = !usesExternalTranscripts(key) && sessionFile
      ? canonicalDir(sessionFile)
      : undefined;

    void this.queryUsage({
      dbPath: this.telemetryDbPath,
      providers: telemetryProvidersFor(key),
      windowStartSeconds: state.windowStart,
      filePathPrefix,
      filePathPrefixByProvider,
      excludeFilePath: key === "codex" ? undefined : localSession,
      sharedMeter: key === "codex" && localSession && state.account
        ? { sessionFile: localSession, account: state.account, capturedAt: state.quota.capturedAt }
        : undefined,
    })
      .catch(() => null)
      .then((usage) => {
        if (this.cache.get(key) !== state || this.disposed) return;
        if (!usage && key !== "codex") return;
        const previous = state.windowUsage;
        state.windowUsage = usage;
        if (previous !== usage && (key === "codex" || !previous || !usage || weightedTokens(previous.total) !== weightedTokens(usage.total))) {
          this.onUpdate?.();
        }
      });
  }

  /** Synchronously estimate this session's prorated USD spend from cached metadata (refreshed asynchronously). */
  estimate(
    provider: string,
    sessionTokens: TokenBuckets,
    options: ProratedEstimateOptions = {},
  ): ProratedSpendResult | null {
    if (this.disposed || !provider) return null;
    if (options.activeModel && isFreeModelId(options.activeModel)) {
      return { usd: 0, method: "zero" };
    }
    const key = planPool(provider);
    this.refresh(key, false, options.sessionFile);
    const state = this.cache.get(key);
    if (!state) return null;
    const shared = key === "codex" && !state.plan?.allowanceCredits;
    const hasUsage = weightedTokens(sessionTokens) > 0;
    const indexed = shared && hasUsage ? state.windowUsage?.indexedSession : undefined;
    if (shared && (!state.quota || state.quota.capturedAt > this.now() / 1000
      || (hasUsage && (!indexed || weightedTokens(indexed.total) <= 0)))) return null;
    // The same provider also serves API calls. If this file's indexed usage cannot be
    // explained by its proven plan messages, don't count those metered turns again.
    if (indexed && options.sessionByModel) {
      for (const [model, tokens] of Object.entries(indexed.byModel)) {
        const proven = options.sessionByModel[model] ?? options.sessionByModel[normalizeModelKey(model)];
        if (!proven || weightedTokens(tokens) > weightedTokens(proven)) return null;
      }
    }
    return computeProratedSessionSpend({
      plan: state.plan,
      quota: state.quota,
      sessionTokens: indexed?.total ?? sessionTokens,
      sessionByModel: indexed?.byModel ?? options.sessionByModel,
      activeModel: options.activeModel,
      windowUsage: state.windowUsage,
      modelCostRates: options.modelCostRates,
      baselineUsedPercent: shared ? undefined : state.baselineUsedPercent,
      nowSeconds: Math.floor(this.now() / 1000),
    });
  }

  dispose(): void {
    this.disposed = true;
    this.cache.clear();
  }
}
