import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Average month length (365.25 / 12 days), matching UltraTerm's spend accounting. */
export const AVERAGE_MONTH_SECONDS = 2_629_800;
export const WEEK_SECONDS = 7 * 86_400;
export const MONTH_SECONDS = 30 * 86_400;
export const MIN_GOVERNING_WINDOW_SECONDS = 5 * 86_400;
export const SNAPSHOT_STALE_SECONDS = 6 * 3_600;
const DEFAULT_REFRESH_MS = 30_000;
const SQLITE_TIMEOUT_MS = 2_500;

export interface PlanPriceConfig {
  provider: string;
  account?: string | null;
  planName?: string;
  priceUsd: number;
  billingMonths: number;
  allowanceCredits?: number | null;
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

export interface ProratedSpendInput {
  plan: PlanPriceConfig | null | undefined;
  quota?: QuotaWindowReading | null;
  sessionTokens: TokenBuckets;
  windowTokens?: TokenBuckets | null;
  baselineUsedPercent?: number | null;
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

function finiteNonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Compute cost-weighted token units for apportioning a shared quota window across
 * concurrent sessions: uncached input = 1x, cache write = 1.25x, cache read = 0.1x,
 * output = 5x. Falls back to high-water occupancy only when granular buckets are absent.
 */
export function weightedTokens(buckets: TokenBuckets): number {
  const input = finiteNonNeg(buckets.input);
  const output = finiteNonNeg(buckets.output);
  const cacheRead = finiteNonNeg(buckets.cacheRead);
  const cacheWrite = finiteNonNeg(buckets.cacheWrite);
  const weighted = input + cacheWrite * 1.25 + cacheRead * 0.1 + output * 5;
  if (weighted > 0) return weighted;
  return finiteNonNeg(buckets.occupancyFallback);
}

/**
 * Proportional share of a monthly or annual subscription price covered by one
 * governing quota window (`windowSeconds / (AVERAGE_MONTH_SECONDS * billingMonths)`).
 */
export function windowPriceUsd(plan: PlanPriceConfig, windowSeconds: number): number | null {
  if (!Number.isFinite(plan.priceUsd) || plan.priceUsd < 0) return null;
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) return null;
  const months = Number.isFinite(plan.billingMonths) && plan.billingMonths >= 1
    ? Math.floor(plan.billingMonths)
    : 1;
  const cycleSeconds = AVERAGE_MONTH_SECONDS * months;
  const fraction = windowSeconds / cycleSeconds;
  if (!Number.isFinite(fraction) || fraction <= 0 || fraction > 1) return null;
  return plan.priceUsd * fraction;
}

/**
 * Compute a session's honest prorated USD spend for a flat-plan subscription.
 * Returns `null` whenever plan pricing or quota evidence is absent or stale.
 */
export function computeProratedSessionSpend(input: ProratedSpendInput): ProratedSpendResult | null {
  const { plan, quota, sessionTokens, windowTokens, baselineUsedPercent } = input;
  if (!plan || !Number.isFinite(plan.priceUsd) || plan.priceUsd < 0) return null;

  const sessionWeighted = weightedTokens(sessionTokens);

  // Credit-allowance subscriptions price directly from token credits against the allowance.
  if (typeof plan.allowanceCredits === "number" && Number.isFinite(plan.allowanceCredits) && plan.allowanceCredits > 0) {
    if (sessionWeighted <= 0) return { usd: 0, method: "zero" };
    return {
      usd: (sessionWeighted / plan.allowanceCredits) * plan.priceUsd,
      method: "credits",
    };
  }

  // Quota-window subscriptions require a fresh governing-window reading.
  const nowSec = input.nowSeconds ?? Math.floor(Date.now() / 1000);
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

  const windowWeighted = windowTokens ? weightedTokens(windowTokens) : 0;
  if (windowWeighted > 0) {
    const effectivePool = Math.max(windowWeighted, sessionWeighted);
    const share = clamp(sessionWeighted / effectivePool, 0, 1);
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
  return {
    provider: row.provider.trim().toLowerCase(),
    account: typeof row.account === "string" && row.account.trim() ? row.account.trim().toLowerCase() : null,
    planName: typeof row.planName === "string" ? row.planName : undefined,
    priceUsd: row.priceUsd,
    billingMonths,
    allowanceCredits,
  };
}

/**
 * Load configured subscription plans from UltraTerm's `spend.json` and any optional
 * operator overlay (`~/.config/ultraterm/spend-plans.json`). Overlay rows take precedence
 * over `spend.json` for the same `(provider, account)` key.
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
  const addRow = (raw: unknown) => {
    const parsed = parsePlanRow(raw);
    if (!parsed) return;
    const key = `${parsed.provider}::${parsed.account ?? ""}`;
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
    for (const row of overlayDoc.plans ?? []) addRow(row);
    for (const row of overlayDoc.additionalPlans ?? []) addRow(row);
  }

  return [...byKey.values()];
}

/** Resolve the active Claude subscription account id from env + login metadata (neutral). */
function resolveClaudeAccountId(home: string, env: NodeJS.ProcessEnv): string {
  const loginDoc = readJsonFile(join(home, ".ultraterm", "provider-accounts", "claude-login.json")) as {
    accounts?: Record<string, { configDir?: string }>;
  } | undefined;
  const accounts = loginDoc?.accounts;
  const activeDir = env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : "";
  if (activeDir && accounts && typeof accounts === "object") {
    for (const [id, meta] of Object.entries(accounts)) {
      if (typeof meta?.configDir === "string" && resolve(meta.configDir) === activeDir) {
        return id.toLowerCase();
      }
    }
  }
  return "primary";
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
): { plan?: PlanPriceConfig; account?: string } {
  const normalized = provider.trim().toLowerCase();
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;

  if (normalized === "agy" || normalized === "antigravity" || normalized === "google-ai-plan") {
    const plan = plans.find((p) => p.provider === "antigravity" || p.provider === "agy" || p.provider === "google-ai-plan");
    return { plan };
  }

  if (normalized === "claude-code") {
    const account = resolveClaudeAccountId(home, env);
    if (account === "primary") {
      return { plan: plans.find((p) => p.provider === "claude-code" && !p.account), account };
    }
    if (account === "b") {
      return { plan: plans.find((p) => p.provider === "claude-code-b"), account };
    }
    const extra = plans.find((p) => p.provider === "claude-code-extra" && p.account === account)
      ?? plans.find((p) => p.provider === "claude-code" && p.account === account);
    return { plan: extra, account };
  }

  if (normalized === "openai-codex" || normalized === "codex") {
    const account = resolveCodexAccountId(env);
    const key = account === "fallback" ? "codex-fallback" : "codex";
    return { plan: plans.find((p) => p.provider === key) ?? plans.find((p) => p.provider === "codex"), account };
  }

  return { plan: plans.find((p) => p.provider === normalized && !p.account) };
}

function inferWindowSeconds(name: unknown): number | undefined {
  if (typeof name !== "string") return undefined;
  const lower = name.trim().toLowerCase();
  if (lower.includes("30-day") || lower.includes("30_day") || lower.includes("monthly") || lower === "month") {
    return MONTH_SECONDS;
  }
  if (lower.includes("seven_day") || lower.includes("7-day") || lower.includes("7_day") || lower.includes("weekly") || lower === "week") {
    return WEEK_SECONDS;
  }
  return undefined;
}

/** Read the governing quota-window snapshot for a provider from local non-PII usage files. */
export function readQuotaWindow(
  provider: string,
  options: { homeDir?: string; account?: string; env?: NodeJS.ProcessEnv } = {},
): QuotaWindowReading | null {
  const normalized = provider.trim().toLowerCase();
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;

  if (normalized === "agy" || normalized === "antigravity" || normalized === "google-ai-plan") {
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

  if (normalized === "claude-code") {
    const account = options.account ?? resolveClaudeAccountId(home, env);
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
      ?? snap.windows.find((w) => typeof w?.name === "string" && w.name.includes("seven_day") && !w.name.includes("overage"));
    if (!weekly || typeof weekly.usedPercent !== "number" || !Number.isFinite(weekly.usedPercent)) return null;
    const winSec = typeof weekly.windowSeconds === "number" && weekly.windowSeconds >= MIN_GOVERNING_WINDOW_SECONDS
      ? weekly.windowSeconds
      : WEEK_SECONDS;
    return {
      usedPercent: clamp(weekly.usedPercent, 0, 100),
      windowSeconds: winSec,
      resetsAt: typeof weekly.resetAt === "number" && Number.isFinite(weekly.resetAt) ? weekly.resetAt : null,
      capturedAt: snap.updatedAt,
    };
  }

  if (normalized === "openai-codex" || normalized === "codex") {
    const account = options.account ?? resolveCodexAccountId(env);
    const snap = readJsonFile(join(home, ".ultraterm", "provider-accounts", "usage", `codex-${account}.json`)) as {
      signedIn?: unknown;
      quota?: unknown;
      updatedAt?: unknown;
      windows?: Array<{ name?: unknown; label?: unknown; usedPercent?: unknown; resetAt?: unknown; windowSeconds?: unknown }>;
    } | undefined;
    if (!snap || snap.signedIn === false || snap.quota === "unsupported") return null;
    if (typeof snap.updatedAt !== "number" || !Array.isArray(snap.windows)) return null;
    let best: QuotaWindowReading | null = null;
    for (const win of snap.windows) {
      if (!win || typeof win.usedPercent !== "number" || !Number.isFinite(win.usedPercent)) continue;
      const winSec = typeof win.windowSeconds === "number" && Number.isFinite(win.windowSeconds)
        ? win.windowSeconds
        : (inferWindowSeconds(win.name) ?? inferWindowSeconds(win.label));
      if (!winSec || winSec < MIN_GOVERNING_WINDOW_SECONDS) continue;
      if (!best || winSec > best.windowSeconds) {
        best = {
          usedPercent: clamp(win.usedPercent, 0, 100),
          windowSeconds: winSec,
          resetsAt: typeof win.resetAt === "number" && Number.isFinite(win.resetAt) ? win.resetAt : null,
          capturedAt: snap.updatedAt,
        };
      }
    }
    return best;
  }

  return null;
}

/** Provider names in UltraTerm's `telemetry.sqlite3` corresponding to a Steak Pi provider. */
export function telemetryProvidersFor(provider: string): readonly string[] {
  const normalized = provider.trim().toLowerCase();
  if (normalized === "agy" || normalized === "antigravity" || normalized === "google-ai-plan") {
    // Primary transcript stream is `antigravity`; fall back to `agy` only if empty so ACP isn't double-counted.
    return ["antigravity", "agy"];
  }
  if (normalized === "claude-code") return ["claude-code"];
  if (normalized === "openai-codex" || normalized === "codex") return ["openai-codex", "codex"];
  return [normalized];
}

function parseSqliteTokenRow(stdout: string): TokenBuckets | null {
  const line = stdout.trim().split(/\r?\n/)[0]?.trim();
  if (!line) return null;
  const parts = line.split("|").map((p) => Number(p));
  if (parts.length < 4 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return { input: parts[0], output: parts[1], cacheRead: parts[2], cacheWrite: parts[3] };
}

/**
 * Query total tokens recorded in UltraTerm's read-only `telemetry.sqlite3` for a provider
 * inside `[windowStartSeconds, now]`. Strictly read-only, non-blocking, and bounded.
 */
export function queryTelemetryWindowTokens(
  dbPath: string,
  providers: readonly string[],
  windowStartSeconds: number,
): Promise<TokenBuckets | null> {
  return new Promise((resolvePromise) => {
    if (!dbPath || !existsSync(dbPath) || providers.length === 0) {
      resolvePromise(null);
      return;
    }
    const safeStart = Math.max(0, Math.floor(windowStartSeconds));
    const safeProviders = providers
      .map((p) => p.replace(/[^a-z0-9_.-]/gi, ""))
      .filter(Boolean);
    if (safeProviders.length === 0) {
      resolvePromise(null);
      return;
    }

    // Query candidate providers in priority order; pick the first non-empty bucket to avoid double-counting.
    const tryIndex = (idx: number) => {
      if (idx >= safeProviders.length) {
        resolvePromise(null);
        return;
      }
      const prov = safeProviders[idx];
      const sql =
        `SELECT COALESCE(SUM(input),0), COALESCE(SUM(output),0), COALESCE(SUM(cache_read),0), COALESCE(SUM(cache_write),0) ` +
        `FROM telemetry_records WHERE timestamp >= ${safeStart} AND provider = '${prov}';`;
      execFile(
        "sqlite3",
        ["-readonly", "-cmd", ".timeout 500", dbPath, sql],
        { timeout: SQLITE_TIMEOUT_MS, maxBuffer: 16 * 1024 },
        (error, stdout) => {
          if (error) {
            tryIndex(idx + 1);
            return;
          }
          const parsed = parseSqliteTokenRow(stdout);
          if (parsed && weightedTokens(parsed) > 0) {
            resolvePromise(parsed);
            return;
          }
          tryIndex(idx + 1);
        },
      );
    };
    tryIndex(0);
  });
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
  queryWindowTokens?: (dbPath: string, providers: readonly string[], windowStartSeconds: number) => Promise<TokenBuckets | null>;
}

interface CachedProviderState {
  provider: string;
  plan?: PlanPriceConfig;
  account?: string;
  quota: QuotaWindowReading | null;
  windowStart: number;
  windowTokens: TokenBuckets | null;
  lastRefreshMs: number;
  inFlight: boolean;
  baselineResetsAt?: number | null;
  baselineUsedPercent?: number;
}

/**
 * Non-blocking, read-only tracker that caches configured plan pricing, live quota
 * snapshots, and UltraTerm window token totals so `render()` stays 100% synchronous.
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
  private readonly queryTokens: (dbPath: string, providers: readonly string[], windowStartSeconds: number) => Promise<TokenBuckets | null>;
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
    this.queryTokens = options.queryWindowTokens ?? queryTelemetryWindowTokens;
  }

  private refreshSyncMetadata(provider: string): CachedProviderState {
    const key = provider.trim().toLowerCase();
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const plans = loadConfiguredPlans({
      homeDir: this.homeDir,
      spendFile: this.spendFile,
      overlayFile: this.overlayFile,
    });
    const { plan, account } = resolvePlanForProvider(key, plans, {
      homeDir: this.homeDir,
      env: this.env,
    });
    const quota = readQuotaWindow(key, { homeDir: this.homeDir, account, env: this.env });
    const windowStart = quota
      ? (typeof quota.resetsAt === "number" ? quota.resetsAt - quota.windowSeconds : nowSec - quota.windowSeconds)
      : nowSec - WEEK_SECONDS;

    const existing = this.cache.get(key);
    const sameWindow = existing && quota && existing.baselineResetsAt === (quota.resetsAt ?? null);
    const state: CachedProviderState = {
      provider: key,
      plan,
      account,
      quota,
      windowStart,
      windowTokens: existing && Math.abs(existing.windowStart - windowStart) <= 60 ? existing.windowTokens : null,
      lastRefreshMs: nowMs,
      inFlight: existing?.inFlight ?? false,
      baselineResetsAt: quota ? (quota.resetsAt ?? null) : existing?.baselineResetsAt,
      baselineUsedPercent: sameWindow
        ? existing.baselineUsedPercent
        : quota?.usedPercent,
    };
    this.cache.set(key, state);
    return state;
  }

  /** Trigger a bounded background refresh of plan config, quota snapshot, and window tokens. */
  refresh(provider: string, force = false): void {
    if (this.disposed || !provider) return;
    const key = provider.trim().toLowerCase();
    const nowMs = this.now();
    const existing = this.cache.get(key);
    if (!force && existing && nowMs - existing.lastRefreshMs < this.refreshIntervalMs) return;

    const state = this.refreshSyncMetadata(key);
    if (!state.plan || !state.quota || state.inFlight) return;
    if (typeof state.plan.allowanceCredits === "number" && state.plan.allowanceCredits > 0) return;

    state.inFlight = true;
    const targetWindowStart = state.windowStart;
    void this.queryTokens(this.telemetryDbPath, telemetryProvidersFor(key), targetWindowStart)
      .then((tokens) => {
        const current = this.cache.get(key);
        if (!current || this.disposed) return;
        current.inFlight = false;
        if (tokens) {
          const prevWeighted = current.windowTokens ? weightedTokens(current.windowTokens) : -1;
          const nextWeighted = weightedTokens(tokens);
          current.windowTokens = tokens;
          if (Math.abs(nextWeighted - prevWeighted) > 0) {
            this.onUpdate?.();
          }
        }
      })
      .catch(() => {
        const current = this.cache.get(key);
        if (current) current.inFlight = false;
      });
  }

  /** Synchronously estimate this session's prorated USD spend from cached metadata (refreshed every 30 s; sqlite window query runs asynchronously). */
  estimate(provider: string, sessionTokens: TokenBuckets): ProratedSpendResult | null {
    if (this.disposed || !provider) return null;
    const key = provider.trim().toLowerCase();
    let state = this.cache.get(key);
    if (!state || this.now() - state.lastRefreshMs >= this.refreshIntervalMs) {
      this.refresh(key, !state);
      state = this.cache.get(key);
    }
    if (!state) return null;
    return computeProratedSessionSpend({
      plan: state.plan,
      quota: state.quota,
      sessionTokens,
      windowTokens: state.windowTokens,
      baselineUsedPercent: state.baselineUsedPercent,
      nowSeconds: Math.floor(this.now() / 1000),
    });
  }

  dispose(): void {
    this.disposed = true;
    this.cache.clear();
  }
}
