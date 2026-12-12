import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AVERAGE_MONTH_SECONDS,
  ProratedSpendTracker,
  WEEK_SECONDS,
  computeProratedSessionSpend,
  isFreeModelId,
  loadConfiguredPlans,
  queryTelemetryWindowUsage,
  readQuotaWindow,
  resolvePlanForProvider,
  telemetryProvidersFor,
  weightedTokens,
  windowPriceUsd,
  type PlanPriceConfig,
} from "../src/tui/prorated-spend.ts";
import { collectUsage } from "../src/tui/render.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("prorated spend calculation (UltraTerm parity)", () => {
  it("prices a 7-day governing window at its exact proportional share of the monthly/annual plan", () => {
    const monthly: PlanPriceConfig = { provider: "antigravity", priceUsd: 200, billingMonths: 1 };
    const expected = 200 * (WEEK_SECONDS / AVERAGE_MONTH_SECONDS);
    expect(windowPriceUsd(monthly, WEEK_SECONDS)).toBeCloseTo(expected, 6);
    expect(windowPriceUsd(monthly, WEEK_SECONDS)).toBeCloseTo(45.995893, 4);

    const annual: PlanPriceConfig = { provider: "antigravity", priceUsd: 2400, billingMonths: 12 };
    expect(windowPriceUsd(annual, WEEK_SECONDS)).toBeCloseTo(expected, 6);

    expect(windowPriceUsd({ provider: "x", priceUsd: -5, billingMonths: 1 }, WEEK_SECONDS)).toBeNull();
    expect(windowPriceUsd(monthly, 0)).toBeNull();
    expect(windowPriceUsd(monthly, AVERAGE_MONTH_SECONDS * 2)).toBeNull();
  });

  it("prorates window spend by session share of weighted tokens in the same window", () => {
    const now = 1_796_120_000;
    const plan: PlanPriceConfig = { provider: "antigravity", priceUsd: 200, billingMonths: 1 };
    const quota = {
      usedPercent: 10,
      windowSeconds: WEEK_SECONDS,
      resetsAt: now + 3 * 86_400,
      capturedAt: now - 30,
    };
    const sessionTokens = { input: 100_000, output: 10_000, cacheRead: 500_000, cacheWrite: 0 };
    const windowTokens = { input: 1_000_000, output: 100_000, cacheRead: 5_000_000, cacheWrite: 0 };
    const result = computeProratedSessionSpend({
      plan,
      quota,
      sessionTokens,
      windowTokens,
      nowSeconds: now,
    });
    expect(result).not.toBeNull();
    expect(result!.method).toBe("window-share");
    expect(result!.sessionShare).toBeCloseTo(0.1, 6);
    expect(result!.usd).toBeCloseTo(0.459959, 4);
  });

  it("weights mixed model tiers by API reference rates when all pool models have rates", () => {
    const now = 1_796_120_000;
    const plan: PlanPriceConfig = { provider: "sub-plan", priceUsd: 200, billingMonths: 1 };
    const quota = {
      usedPercent: 10,
      windowSeconds: WEEK_SECONDS,
      resetsAt: now + 3 * 86_400,
      capturedAt: now - 30,
    };
    // Session ran 100k input on a heavy model ($10/1M), while window also has 900k input on a light model ($1/1M).
    // Raw unweighted tokens would give 10% share; API-equivalent weighting gives $1.00 / ($1.00 + $0.90) = 52.63%.
    const rates = (modelId: string) => {
      if (modelId === "model-heavy") return { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 };
      if (modelId === "model-light") return { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
      return undefined;
    };
    const res = computeProratedSessionSpend({
      plan,
      quota,
      sessionTokens: { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      sessionByModel: { "model-heavy": { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 } },
      windowUsage: {
        total: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        byModel: {
          "model-heavy": { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 },
          "model-light": { input: 900_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
        excludedSelf: false,
      },
      modelCostRates: rates,
      nowSeconds: now,
    });
    expect(res?.method).toBe("window-share");
    expect(res?.sessionShare).toBeCloseTo(1.0 / 1.9, 5);
    expect(res?.usd).toBeCloseTo(4.599589 * (1.0 / 1.9), 4);
  });

  it("adds live session tokens when SQLite excluded the active session file (zero-lag Pi-indexed pool)", () => {
    const now = 1_796_120_000;
    const plan: PlanPriceConfig = { provider: "opencode-go", priceUsd: 10, billingMonths: 1 };
    const quota = {
      usedPercent: 20,
      windowSeconds: WEEK_SECONDS,
      resetsAt: now + 3 * 86_400,
      capturedAt: now - 30,
    };
    const res = computeProratedSessionSpend({
      plan,
      quota,
      sessionTokens: { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      windowUsage: {
        total: { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        byModel: {},
        excludedSelf: true,
      },
      nowSeconds: now,
    });
    // Pool is 100k (other sessions) + 100k (this session) = 200k -> 50% share (not 100%)
    expect(res?.method).toBe("window-share");
    expect(res?.sessionShare).toBeCloseTo(0.5, 6);
  });

  it("falls back to quota-delta when window telemetry is absent, and returns null when stale or unpriced", () => {
    const now = 1_796_120_000;
    const plan: PlanPriceConfig = { provider: "antigravity", priceUsd: 200, billingMonths: 1 };
    const quota = {
      usedPercent: 12.5,
      windowSeconds: WEEK_SECONDS,
      resetsAt: now + 86_400,
      capturedAt: now - 60,
    };
    const delta = computeProratedSessionSpend({
      plan,
      quota,
      sessionTokens: { input: 50_000, output: 5_000, cacheRead: 0, cacheWrite: 0 },
      baselineUsedPercent: 12.0,
      nowSeconds: now,
    });
    expect(delta?.method).toBe("quota-delta");
    expect(delta?.usd).toBeCloseTo(0.005 * (200 * WEEK_SECONDS / AVERAGE_MONTH_SECONDS), 5);

    expect(computeProratedSessionSpend({
      plan,
      quota,
      sessionTokens: { input: 50_000, output: 5_000, cacheRead: 0, cacheWrite: 0 },
      baselineUsedPercent: quota.usedPercent,
      nowSeconds: now,
    })).toBeNull();

    expect(computeProratedSessionSpend({
      plan,
      quota: { ...quota, capturedAt: now - 7 * 3_600 },
      sessionTokens: { input: 50_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      baselineUsedPercent: 12.0,
      nowSeconds: now,
    })).toBeNull();

    expect(computeProratedSessionSpend({
      plan,
      quota: { ...quota, windowSeconds: 5 * 3_600 },
      sessionTokens: { input: 50_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      baselineUsedPercent: 12.0,
      nowSeconds: now,
    })).toBeNull();

    expect(computeProratedSessionSpend({
      plan: null,
      quota,
      sessionTokens: { input: 50_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      nowSeconds: now,
    })).toBeNull();
  });

  it("prices credit-based plans using configured creditRates (with off-peak discount) and returns null without rates", () => {
    const tokens = { input: 100_000, output: 10_000, cacheRead: 1_000_000, cacheWrite: 0 };
    const planWithoutRates: PlanPriceConfig = {
      provider: "credit-plan",
      priceUsd: 100,
      billingMonths: 1,
      allowanceCredits: 82_000_000_000,
    };
    // Without explicit creditRates, never fabricate a 100x-off raw-token estimate.
    expect(computeProratedSessionSpend({
      plan: planWithoutRates,
      sessionTokens: tokens,
      activeModel: "fast-model",
    })).toBeNull();

    const planWithRates: PlanPriceConfig = {
      ...planWithoutRates,
      creditRates: {
        "fast-model": {
          input: 100,
          cacheRead: 2,
          output: 200,
          offPeakMultiplier: 0.8,
          offPeakStartHourUtc: 16,
          offPeakEndHourUtc: 24,
        },
      },
    };
    // Credits = 100k*100 + 1M*2 + 10k*200 = 10M + 2M + 2M = 14M credits
    const peakTs = Date.UTC(2026, 11, 1, 10, 0, 0) / 1000;
    const peak = computeProratedSessionSpend({
      plan: planWithRates,
      sessionTokens: tokens,
      activeModel: "fast-model",
      nowSeconds: peakTs,
    });
    expect(peak?.method).toBe("credits");
    expect(peak?.usd).toBeCloseTo((14_000_000 / 82_000_000_000) * 100, 8);

    const offPeakTs = Date.UTC(2026, 11, 1, 20, 0, 0) / 1000;
    const offPeak = computeProratedSessionSpend({
      plan: planWithRates,
      sessionTokens: tokens,
      activeModel: "fast-model",
      nowSeconds: offPeakTs,
    });
    expect(offPeak?.method).toBe("credits");
    expect(offPeak?.usd).toBeCloseTo(peak!.usd * 0.8, 8);
  });

  it("deduplicates symlinked files and copied sessions, isolates account paths, and excludes free models in SQLite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "steak-sqlite-"));
    dirs.push(dir);
    const dbPath = join(dir, "telemetry.sqlite3");

    const sql = `
      CREATE TABLE telemetry_files (
        path TEXT PRIMARY KEY,
        source_session_id TEXT,
        device INTEGER,
        inode INTEGER
      );
      CREATE TABLE telemetry_records (
        file_path TEXT NOT NULL,
        record_index INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        model TEXT,
        input INTEGER NOT NULL,
        output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL,
        cache_write INTEGER NOT NULL,
        provider TEXT,
        PRIMARY KEY (file_path, record_index)
      );
      -- Symlinked physical file (same device=1, inode=100) indexed under two paths
      INSERT INTO telemetry_files VALUES ('/home/u/.pi/agent/sessions/s1.jsonl', 'sess-1', 1, 100);
      INSERT INTO telemetry_files VALUES ('/home/u/.ultraterm/provider-accounts/s1.jsonl', 'sess-1', 1, 100);
      INSERT INTO telemetry_records VALUES ('/home/u/.pi/agent/sessions/s1.jsonl', 0, 1796110000, 'paid-model', 1000, 200, 5000, 0, 'opencode-go');
      INSERT INTO telemetry_records VALUES ('/home/u/.ultraterm/provider-accounts/s1.jsonl', 0, 1796110000, 'paid-model', 1000, 200, 5000, 0, 'opencode-go');
      -- Free model rows on same provider must be excluded from paid pool
      INSERT INTO telemetry_records VALUES ('/home/u/.pi/agent/sessions/s1.jsonl', 1, 1796110010, 'trial-free', 999999, 999999, 999999, 0, 'opencode-go');
      -- Active session file excluded via excludeFilePath
      INSERT INTO telemetry_files VALUES ('/home/u/.pi/agent/sessions/self.jsonl', 'sess-self', 1, 101);
      INSERT INTO telemetry_records VALUES ('/home/u/.pi/agent/sessions/self.jsonl', 0, 1796110020, 'paid-model', 500, 100, 0, 0, 'opencode-go');
      -- Multi-account isolation for Claude projects dirs + Pi duplicate
      INSERT INTO telemetry_files VALUES ('/home/u/.claude/projects/p1/a.jsonl', 'c-1', 1, 200);
      INSERT INTO telemetry_files VALUES ('/home/u/.claude-b/projects/p1/b.jsonl', 'c-2', 1, 201);
      INSERT INTO telemetry_files VALUES ('/home/u/.pi/agent/sessions/c-pi.jsonl', 'c-3', 1, 202);
      INSERT INTO telemetry_records VALUES ('/home/u/.claude/projects/p1/a.jsonl', 0, 1796110000, 'tier-pro', 4000, 500, 20000, 100, 'claude-code');
      INSERT INTO telemetry_records VALUES ('/home/u/.claude-b/projects/p1/b.jsonl', 0, 1796110000, 'tier-pro', 9000, 900, 90000, 0, 'claude-code');
      INSERT INTO telemetry_records VALUES ('/home/u/.pi/agent/sessions/c-pi.jsonl', 0, 1796110000, 'tier-pro', 4000, 500, 20000, 100, 'claude-code');
    `;
    execFileSync("sqlite3", [dbPath, sql]);

    const goUsage = await queryTelemetryWindowUsage({
      dbPath,
      providers: ["opencode-go"],
      windowStartSeconds: 1796100000,
      excludeFilePath: "/home/u/.pi/agent/sessions/self.jsonl",
    });
    expect(goUsage).not.toBeNull();
    expect(goUsage!.excludedSelf).toBe(true);
    // Symlink duplicate collapsed to 1x, free model excluded, self excluded!
    expect(goUsage!.total).toEqual({ input: 1000, output: 200, cacheRead: 5000, cacheWrite: 0 });
    expect(goUsage!.byModel["paid-model"]).toEqual({ input: 1000, output: 200, cacheRead: 5000, cacheWrite: 0 });
    expect(goUsage!.byModel["trial-free"]).toBeUndefined();

    const claudePrimary = await queryTelemetryWindowUsage({
      dbPath,
      providers: ["claude-code"],
      windowStartSeconds: 1796100000,
      filePathPrefix: "/home/u/.claude/projects/",
    });
    expect(claudePrimary).not.toBeNull();
    // Only primary account's projects dir; excludes claude-b AND pi duplicate!
    expect(claudePrimary!.total).toEqual({ input: 4000, output: 500, cacheRead: 20000, cacheWrite: 100 });
  });

  it("collectUsage excludes free models from plan totals and separates per-provider plan buckets", () => {
    expect(isFreeModelId("model-free")).toBe(true);
    expect(isFreeModelId("vendor/model:free")).toBe(true);
    expect(isFreeModelId("model-pro")).toBe(false);

    const usage = collectUsage([
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "opencode-go",
          model: "trial-free",
          usage: { input: 50_000, output: 5_000, cacheRead: 100_000, cost: { total: 0 } },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "agy",
          model: "tier-high",
          usage: { input: 10_000, output: 2_000, cacheRead: 30_000, cost: { total: 0 } },
        },
      },
    ]);
    expect(usage.planInput).toBe(10_000);
    expect(usage.planOutput).toBe(2_000);
    expect(usage.planCacheRead).toBe(30_000);
    expect(usage.planByProvider?.["opencode-go"]).toBeUndefined();
    expect(usage.planByProvider?.["agy"]?.total).toEqual({
      input: 10_000,
      output: 2_000,
      cacheRead: 30_000,
      cacheWrite: 0,
    });
    expect(usage.planByProvider?.["agy"]?.byModel["tier-high"]).toEqual({
      input: 10_000,
      output: 2_000,
      cacheRead: 30_000,
      cacheWrite: 0,
    });
  });

  it("loads spend.json plus spend-plans.json overlay and resolves accounts neutrally", () => {
    const home = mkdtempSync(join(tmpdir(), "steak-spend-"));
    dirs.push(home);
    mkdirSync(join(home, ".ultraterm", "antigravity"), { recursive: true });
    mkdirSync(join(home, ".ultraterm", "provider-accounts", "usage"), { recursive: true });
    mkdirSync(join(home, ".config", "ultraterm"), { recursive: true });

    writeFileSync(join(home, ".ultraterm", "spend.json"), JSON.stringify({
      schemaVersion: 1,
      settings: {
        schemaVersion: 1,
        plans: [
          { provider: "codex", planName: "Plan A", priceUsd: 200, billingMonths: 1 },
        ],
        additionalPlans: [
          { provider: "claude-code", planName: "Plan B", priceUsd: 200, billingMonths: 1 },
          { provider: "claude-code-extra", account: "team-2", planName: "Plan C", priceUsd: 100, billingMonths: 1 },
        ],
      },
    }));
    writeFileSync(join(home, ".config", "ultraterm", "spend-plans.json"), JSON.stringify({
      schemaVersion: 1,
      plans: [
        { provider: "antigravity", planName: "Plan G", priceUsd: 200, billingMonths: 1 },
      ],
    }));
    writeFileSync(join(home, ".ultraterm", "provider-accounts", "claude-login.json"), JSON.stringify({
      accounts: {
        primary: { configDir: join(home, ".claude") },
        "team-2": { configDir: join(home, ".claude-team-2") },
      },
    }));
    const now = 1_796_120_000;
    writeFileSync(join(home, ".ultraterm", "antigravity", "usage.json"), JSON.stringify({
      schemaVersion: 1,
      source: "antigravity-statusline",
      capturedAt: now - 10,
      available: true,
      sevenDay: { usedPercent: 8.5, resetsAt: now + 5 * 86_400 },
    }));

    const plans = loadConfiguredPlans({ homeDir: home });
    expect(resolvePlanForProvider("agy", plans, { homeDir: home }).plan?.priceUsd).toBe(200);
    expect(resolvePlanForProvider("google-gemini-cli", plans, { homeDir: home }).plan?.priceUsd).toBe(200);
    const team2 = resolvePlanForProvider("claude-code", plans, {
      homeDir: home,
      env: { CLAUDE_CONFIG_DIR: join(home, ".claude-team-2") },
    });
    expect(team2.plan?.priceUsd).toBe(100);
    expect(team2.accountConfigDir).toContain(".claude-team-2");

    // anthropic (Claude OAuth login) resolves the exact same account & plan as claude-code
    const anthropicPrimary = resolvePlanForProvider("anthropic", plans, { homeDir: home });
    expect(anthropicPrimary.plan?.priceUsd).toBe(200);
    expect(anthropicPrimary.account).toBe("primary");
    const anthropicTeam2 = resolvePlanForProvider("anthropic", plans, {
      homeDir: home,
      env: { CLAUDE_CONFIG_DIR: join(home, ".claude-team-2") },
    });
    expect(anthropicTeam2.plan?.priceUsd).toBe(100);
    expect(anthropicTeam2.accountConfigDir).toContain(".claude-team-2");

    // openai-codex maps to the codex plan
    expect(resolvePlanForProvider("openai-codex", plans, { homeDir: home }).plan?.priceUsd).toBe(200);

    const quota = readQuotaWindow("agy", { homeDir: home });
    expect(quota?.usedPercent).toBe(8.5);
    expect(quota?.windowSeconds).toBe(WEEK_SECONDS);

    // google-gemini-cli reads the same Antigravity/Google quota window
    const geminiCliQuota = readQuotaWindow("google-gemini-cli", { homeDir: home });
    expect(geminiCliQuota?.usedPercent).toBe(8.5);
    expect(geminiCliQuota?.windowSeconds).toBe(WEEK_SECONDS);

    // anthropic reads the same claude-${account}.json quota window as claude-code
    writeFileSync(join(home, ".ultraterm", "provider-accounts", "usage", "claude-team-2.json"), JSON.stringify({
      available: true,
      signedIn: true,
      updatedAt: now - 10,
      windows: [{ name: "seven_day", usedPercent: 31.5, resetAt: now + 4 * 86_400, windowSeconds: WEEK_SECONDS }],
    }));
    const anthropicQuota = readQuotaWindow("anthropic", {
      homeDir: home,
      env: { CLAUDE_CONFIG_DIR: join(home, ".claude-team-2") },
    });
    expect(anthropicQuota?.usedPercent).toBe(31.5);
    expect(anthropicQuota?.windowSeconds).toBe(WEEK_SECONDS);

    // telemetryProvidersFor mappings
    expect(telemetryProvidersFor("anthropic")).toEqual(["claude-code", "anthropic"]);
    expect(telemetryProvidersFor("google-gemini-cli")).toEqual(["antigravity", "agy", "google-gemini-cli"]);
    // Ultra is a separate monthly allowance. The CLI's weekly meter and price cannot price a direct session.
    for (const id of ["google-ai-ultra", "google-ai-plan"]) {
      expect(telemetryProvidersFor(id)).toEqual([id]);
      expect(readQuotaWindow(id, { homeDir: home })).toBeNull();
      expect(resolvePlanForProvider(id, plans, { homeDir: home }).plan).toBeUndefined();
      expect(resolvePlanForProvider("agy", [{ provider: id, priceUsd: 200, billingMonths: 1 }], { homeDir: home }).plan).toBeUndefined();
    }
    for (const provider of ["openai", "openai-codex", "codex"]) {
      expect(telemetryProvidersFor(provider)).toEqual(["openai", "openai-codex", "codex"]);
    }

    writeFileSync(join(home, ".ultraterm", "provider-accounts", "usage", "codex-primary.json"), JSON.stringify({
      signedIn: true,
      quota: "unsupported",
      updatedAt: now - 10,
      windows: [{ name: "30-day", usedPercent: 0, resetAt: now + 86_400 }],
    }));
    expect(readQuotaWindow("openai-codex", { homeDir: home })).toBeNull();
  });

  it("does not price direct Google usage from arbitrary ledger samples or a seven-day CLI snapshot", () => {
    const home = mkdtempSync(join(tmpdir(), "steak-google-pool-"));
    dirs.push(home);
    mkdirSync(join(home, ".ultraterm"));
    for (const provider of ["google-ai-ultra", "google-ai-plan"]) {
      const sample = { provider, windowSeconds: WEEK_SECONDS, usedPercent: 98, sampledAt: 100 };
      writeFileSync(join(home, ".ultraterm", "spend.json"), JSON.stringify({ ledger: { samples: [sample] } }));
      expect(readQuotaWindow(provider, { homeDir: home })).toBeNull();
    }
  });

  it("uses configured prices and real weekly samples only for the selected login", () => {
    const home = mkdtempSync(join(tmpdir(), "steak-meter-"));
    dirs.push(home);
    const root = join(home, ".ultraterm");
    const dir = join(root, "provider-accounts", "usage");
    mkdirSync(dir, { recursive: true });
    const now = 1_796_120_000;
    const sample = { provider: "codex", sampledAt: now, windowSeconds: WEEK_SECONDS, usedPercent: 23, resetsAt: now + 300 };
    writeFileSync(join(root, "spend.json"), JSON.stringify({
      settings: { plans: [{ provider: "codex", priceUsd: 100, billingMonths: 1 }] },
      ledger: { samples: [sample, { ...sample, account: "fallback", usedPercent: 7, sampledAt: now + 1 },
        { ...sample, usedPercent: 88, windowSeconds: 18000, sampledAt: now + 2 }] },
    }));
    const env = { PI_CODING_AGENT_DIR: join(root, "provider-accounts/codex/fallback/agent") };
    const primary = { homeDir: home, env: {} };
    const fallback = { homeDir: home, env };
    const plans = loadConfiguredPlans(primary);
    expect(resolvePlanForProvider("openai", plans, primary).plan?.priceUsd).toBe(100);
    expect(resolvePlanForProvider("openai", plans, fallback).plan).toBeUndefined();
    writeFileSync(join(home, "overlay.json"), JSON.stringify({ plans: [
      { provider: "codex", priceUsd: 720, billingMonths: 12 }, { provider: "codex-fallback", priceUsd: 30 },
    ] }));
    const override = loadConfiguredPlans({ homeDir: home, overlayFile: join(home, "overlay.json") });
    expect(resolvePlanForProvider("openai", override, primary).plan).toMatchObject({ priceUsd: 720, billingMonths: 12 });
    expect(resolvePlanForProvider("openai", override, fallback).plan?.priceUsd).toBe(30);
    expect(readQuotaWindow("openai", primary)?.usedPercent).toBe(23);
    expect(readQuotaWindow("openai", fallback)?.usedPercent).toBe(7);
    writeFileSync(join(dir, "codex-primary.json"), JSON.stringify({ signedIn: false, updatedAt: now, windows: [] }));
    expect(readQuotaWindow("openai", primary)).toBeNull();
  });

  it("rejects stale, impossible, short or unanchored meters and never awards a shared delta without a session", async () => {
    const home = mkdtempSync(join(tmpdir(), "steak-invalid-meter-"));
    dirs.push(home);
    const root = join(home, ".ultraterm");
    const dir = join(root, "provider-accounts", "usage");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, "spend.json"), JSON.stringify({ plans: [{ provider: "codex", priceUsd: 100 }] }));
    const now = 1_796_120_000;
    const weekly = { name: "Weekly", usedPercent: 10, resetAt: now + 300 };
    const write = (window: object, updatedAt = now) => writeFileSync(join(dir, "codex-primary.json"), JSON.stringify({
      signedIn: true, updatedAt, windows: [window],
    }));
    for (const bad of [{ ...weekly, resetAt: undefined }, { ...weekly, resetAt: now - 2 },
      { ...weekly, windowSeconds: 18000 }, { ...weekly, usedPercent: 105 }, { ...weekly, resetAt: now + WEEK_SECONDS + 1 }]) {
      write(bad);
      expect(readQuotaWindow("openai", { homeDir: home, env: {} })).toBeNull();
    }
    const tokens = { input: 5, output: 0, cacheRead: 0, cacheWrite: 0 };
    const opts = { homeDir: home, env: {}, now: () => now * 1000, refreshIntervalMs: 1 };
    for (const time of [now - 7 * 3600, now + 1]) {
      write(weekly, time);
      const tracker = new ProratedSpendTracker(opts);
      expect(tracker.estimate("openai", { ...tokens, input: 0 })).toBeNull();
      tracker.dispose();
    }
    let clock = now;
    const tracker = new ProratedSpendTracker({ ...opts, now: () => clock * 1000, queryWindowUsage: async () => null });
    for (const usedPercent of [10, 13]) {
      write({ ...weekly, usedPercent }, clock);
      const estimate = () => tracker.estimate("openai", tokens, { sessionFile: "/active" });
      expect(estimate()).toBeNull();
      await Promise.resolve();
      expect(estimate()).toBeNull();
      clock += 10;
    }
    tracker.dispose();
  });

  it("does not let a late pre-reset query overwrite the new weekly pool", async () => {
    const home = mkdtempSync(join(tmpdir(), "steak-reset-"));
    dirs.push(home);
    const root = join(home, ".ultraterm");
    const dir = join(root, "provider-accounts", "usage");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, "spend.json"), JSON.stringify({ plans: [{ provider: "codex", priceUsd: 100 }] }));
    let now = 1_796_120_000;
    const reset = now + 1;
    const write = (usedPercent: number, resetAt: number) => writeFileSync(join(dir, "codex-primary.json"), JSON.stringify({
      signedIn: true, updatedAt: now, windows: [{ name: "secondary", windowMinutes: 10080, usedPercent, resetAt }],
    }));
    const tokens = { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 };
    const pool = (input: number) => ({ total: { ...tokens, input }, byModel: {}, excludedSelf: false,
      indexedSession: { total: tokens, byModel: {} } });
    let completeOld!: (value: ReturnType<typeof pool>) => void;
    const old = new Promise<ReturnType<typeof pool>>((resolve) => { completeOld = resolve; });
    const tracker = new ProratedSpendTracker({ homeDir: home, env: {}, now: () => now * 1000,
      queryWindowUsage: async (q) => q.windowStartSeconds < reset ? old : pool(40) });
    const estimate = () => tracker.estimate("openai", tokens, { sessionFile: "/active" });
    write(90, reset);
    expect(estimate()).toBeNull();
    now = reset;
    write(2, reset + WEEK_SECONDS);
    expect(estimate()).toBeNull();
    await vi.waitFor(() => expect(estimate()?.sessionShare).toBe(0.25));
    completeOld(pool(10));
    await new Promise((resolve) => setImmediate(resolve));
    expect(estimate()?.usd).toBeCloseTo(100 * WEEK_SECONDS / AVERAGE_MONTH_SECONDS * 0.02 / 4, 8);
    tracker.dispose();
  });

  it("refreshes window tokens asynchronously in ProratedSpendTracker without blocking render", async () => {
    const home = mkdtempSync(join(tmpdir(), "steak-tracker-"));
    dirs.push(home);
    mkdirSync(join(home, ".ultraterm", "antigravity"), { recursive: true });
    mkdirSync(join(home, ".config", "ultraterm"), { recursive: true });

    const nowSec = 1_796_120_000;
    writeFileSync(join(home, ".config", "ultraterm", "spend-plans.json"), JSON.stringify({
      schemaVersion: 1,
      plans: [{ provider: "antigravity", priceUsd: 200, billingMonths: 1 }],
    }));
    writeFileSync(join(home, ".ultraterm", "antigravity", "usage.json"), JSON.stringify({
      schemaVersion: 1,
      source: "antigravity-statusline",
      capturedAt: nowSec - 15,
      available: true,
      sevenDay: { usedPercent: 10, resetsAt: nowSec + 5 * 86_400 },
    }));

    const onUpdate = vi.fn();
    const tracker = new ProratedSpendTracker({
      homeDir: home,
      now: () => nowSec * 1000,
      onUpdate,
      queryWindowTokens: async () => ({ input: 2_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }),
    });

    tracker.refresh("agy", true);
    await new Promise((r) => setTimeout(r, 20));
    expect(onUpdate).toHaveBeenCalledTimes(1);

    const est = tracker.estimate("agy", { input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(est?.method).toBe("window-share");
    expect(est?.usd).toBeCloseTo(0.459959, 4);
    // Free model short-circuits to $0 without charging paid plan quota
    const freeEst = tracker.estimate("agy", { input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0 }, { activeModel: "sample-free" });
    expect(freeEst?.method).toBe("zero");
    expect(freeEst?.usd).toBe(0);
    tracker.dispose();
  });
});
