import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AVERAGE_MONTH_SECONDS,
  ProratedSpendTracker,
  WEEK_SECONDS,
  computeProratedSessionSpend,
  loadConfiguredPlans,
  readQuotaWindow,
  resolvePlanForProvider,
  weightedTokens,
  windowPriceUsd,
  type PlanPriceConfig,
} from "../src/tui/prorated-spend.ts";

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
    // 10% of $45.995893 = $4.599589 across the whole window.
    // Session is 10% of the window's weighted tokens -> $0.459959.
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

    // Zero quota delta with nonzero session tokens and no window telemetry -> honest null (never false $0.000)
    expect(computeProratedSessionSpend({
      plan,
      quota,
      sessionTokens: { input: 50_000, output: 5_000, cacheRead: 0, cacheWrite: 0 },
      baselineUsedPercent: quota.usedPercent,
      nowSeconds: now,
    })).toBeNull();

    // Stale snapshot (> 6h old) -> honest null
    expect(computeProratedSessionSpend({
      plan,
      quota: { ...quota, capturedAt: now - 7 * 3_600 },
      sessionTokens: { input: 50_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      baselineUsedPercent: 12.0,
      nowSeconds: now,
    })).toBeNull();

    // Short 5h secondary throttle is never priced as a governing entitlement
    expect(computeProratedSessionSpend({
      plan,
      quota: { ...quota, windowSeconds: 5 * 3_600 },
      sessionTokens: { input: 50_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      baselineUsedPercent: 12.0,
      nowSeconds: now,
    })).toBeNull();

    // Unconfigured plan -> honest null
    expect(computeProratedSessionSpend({
      plan: null,
      quota,
      sessionTokens: { input: 50_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      nowSeconds: now,
    })).toBeNull();
  });

  it("prices credit-based subscriptions from configured price and allowance", () => {
    const plan: PlanPriceConfig = {
      provider: "credit-plan",
      priceUsd: 100,
      billingMonths: 1,
      allowanceCredits: 10_000_000,
    };
    const tokens = { input: 500_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };
    // weighted = 500k + 500k = 1M credits = 10% of 10M allowance = $10
    expect(weightedTokens(tokens)).toBe(1_000_000);
    const res = computeProratedSessionSpend({ plan, sessionTokens: tokens });
    expect(res?.method).toBe("credits");
    expect(res?.usd).toBeCloseTo(10, 6);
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
    expect(resolvePlanForProvider("claude-code", plans, {
      homeDir: home,
      env: { CLAUDE_CONFIG_DIR: join(home, ".claude-team-2") },
    }).plan?.priceUsd).toBe(100);

    const quota = readQuotaWindow("agy", { homeDir: home });
    expect(quota?.usedPercent).toBe(8.5);
    expect(quota?.windowSeconds).toBe(WEEK_SECONDS);

    // Unsupported/free or signed-out account snapshots return null instead of bogus $0.000
    writeFileSync(join(home, ".ultraterm", "provider-accounts", "usage", "codex-primary.json"), JSON.stringify({
      signedIn: true,
      quota: "unsupported",
      updatedAt: now - 10,
      windows: [{ name: "30-day", usedPercent: 0, resetAt: now + 86_400 }],
    }));
    expect(readQuotaWindow("openai-codex", { homeDir: home })).toBeNull();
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
    // 10% of 10% of $45.995893 = $0.459959
    expect(est?.usd).toBeCloseTo(0.459959, 4);
    tracker.dispose();
  });
});
