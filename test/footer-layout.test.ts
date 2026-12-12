import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { stripAnsi } from "../src/tui/format.ts";
import { initialCompanionState } from "../src/tui/model.ts";
import {
  collectUsage,
  plainPalette,
  renderComposerBands,
  type FooterSnapshot,
} from "../src/tui/render.ts";
import { setRoutingConfigOverride } from "../src/routing-config.ts";
import { isFlatPlanRoute } from "../src/subscription-first-routing.ts";

const WIDTHS = [40, 60, 80, 120, 200];

function snapshot(overrides: Partial<FooterSnapshot> = {}): FooterSnapshot {
  return {
    state: { ...initialCompanionState(), phase: "thinking" },
    cwd: "/work",
    model: { id: "qwen-sample-model", name: "qwen-sample-model" },
    thinking: "high",
    usage: { input: 200_000, output: 50_000, cacheRead: 1_000_000, cacheWrite: 10_000, cost: 0, requests: 12 },
    context: { percent: 10, contextWindow: 1_000_000 },
    ...overrides,
  };
}

const rowsAt = (width: number, value: FooterSnapshot) =>
  renderComposerBands(width, value, plainPalette).map(stripAnsi);

describe("footer layout never overflows the pane", () => {
  it.each(WIDTHS)("keeps every row within %i columns and leaves the last column blank", (width) => {
    for (const planRoute of [false, true]) {
      for (const cost of [0, 1.234]) {
        const rows = rowsAt(width, snapshot({ planRoute, usage: { ...snapshot().usage, cost } }));
        expect(rows.length).toBeGreaterThanOrEqual(1);
        for (const row of rows) {
          expect(visibleWidth(row), `${width}: ${row}`).toBeLessThanOrEqual(width - 1);
        }
      }
    }
  });

  it.each(WIDTHS)("always keeps the cost atom at %i columns", (width) => {
    const metered = rowsAt(width, snapshot({ usage: { ...snapshot().usage, cost: 1.234 } })).join("\n");
    expect(metered).toContain("$1.234");
    const plan = rowsAt(width, snapshot({ planRoute: true })).join("\n");
    expect(plan).toMatch(/plan/);
  });

  it("uses the full line on wide panes and the one-row stats line on narrow ones", () => {
    expect(rowsAt(200, snapshot())).toHaveLength(1);
    expect(rowsAt(40, snapshot())).toHaveLength(2);
  });

  it("never lets a tiny pane exceed its width", () => {
    for (let width = 1; width <= 40; width += 1) {
      for (const row of rowsAt(width, snapshot({ planRoute: true }))) {
        expect(visibleWidth(row), `${width}: ${row}`).toBeLessThanOrEqual(width);
      }
    }
  });
});

describe("flat-plan routes show plan usage instead of $0.000", () => {
  it("shows prorated USD spend on a plan route when available and falls back to plain plan without $0.000", () => {
    for (const width of WIDTHS) {
      const priced = rowsAt(width, snapshot({ planRoute: true, proratedCost: 0.039 })).join("\n");
      expect(priced, `${width}`).toContain("$0.039");
      expect(priced, `${width}`).not.toContain("~$");
      expect(priced, `${width}`).not.toMatch(/plan \d+\s*req/i);

      const unpriced = rowsAt(width, snapshot({ planRoute: true, proratedCost: null })).join("\n");
      expect(unpriced, `${width}`).toContain("plan");
      expect(unpriced, `${width}`).not.toMatch(/plan \d+\s*req/i);
      expect(unpriced, `${width}`).not.toContain("$");
    }
  });

  it("suppresses duplicate footer thinking/tool badge when suppressActiveStatus is set", () => {
    const active = rowsAt(120, snapshot({ suppressActiveStatus: true })).join("\n");
    expect(active).not.toContain("thinking");
    expect(active).toContain("qwen-sample-model");
    expect(active).toContain("high");

    const toolState = rowsAt(120, snapshot({
      suppressActiveStatus: true,
      state: { ...initialCompanionState(), phase: "tool", activeTools: { t1: "bash" } },
    })).join("\n");
    expect(toolState).not.toContain("tool bash");

    // Transient mid-turn tool error stays suppressed while compact burst owns active status,
    // whereas settled errors remain visible.
    const midTurnError = rowsAt(120, snapshot({
      suppressActiveStatus: true,
      state: { ...initialCompanionState(), agentActive: true, phase: "error", detail: "bash", hadError: true },
    })).join("\n");
    expect(midTurnError).not.toContain("! error");

    const settledError = rowsAt(120, snapshot({
      suppressActiveStatus: true,
      state: { ...initialCompanionState(), agentActive: false, phase: "error", detail: "bash", hadError: true },
    })).join("\n");
    expect(settledError).toContain("! error");

    // Non-duplicate phases stay visible even with suppressActiveStatus.
    const complete = rowsAt(120, snapshot({
      suppressActiveStatus: true,
      state: { ...initialCompanionState(), phase: "complete" },
    })).join("\n");
    expect(complete).toContain("✓ complete");
  });

  it("keeps the dollar figure for metered routes, including a zero-cost metered route", () => {
    const output = rowsAt(120, snapshot({ planRoute: false })).join("\n");
    expect(output).toContain("$0.000");
    expect(output).not.toContain("plan");
  });

  it("counts assistant requests from persisted entries only", () => {
    const usage = collectUsage([
      { type: "message", message: { role: "assistant", usage: { input: 1, output: 1, cost: { total: 0 } } } },
      { type: "message", message: { role: "assistant", usage: { input: 1, output: 1, cost: { total: 0 } } } },
      { type: "message", message: { role: "toolResult", usage: { input: 1 } } },
      { type: "message", message: { role: "user" } },
    ]);
    expect(usage.requests).toBe(2);
  });
});

describe("plan classification reuses subscriptionRouteChecks", () => {
  afterEach(() => setRoutingConfigOverride(undefined));

  it("marks a configured non-OAuth subscription endpoint as a plan route", () => {
    setRoutingConfigOverride({
      subscriptionRouteChecks: [{ provider: "provider-a", host: "plan.example.test" }],
    });
    expect(isFlatPlanRoute({ provider: "provider-a", baseUrl: "https://plan.example.test/v1" })).toBe(true);
  });

  it("keeps metered, OAuth-only, and unknown endpoints on the dollar label", () => {
    setRoutingConfigOverride({
      subscriptionRouteChecks: [
        { provider: "provider-a", host: "plan.example.test" },
        { provider: "provider-b", host: "oauth.example.test", oauth: true },
      ],
    });
    expect(isFlatPlanRoute({ provider: "provider-a", baseUrl: "https://metered.example.test/v1" })).toBe(false);
    expect(isFlatPlanRoute({ provider: "provider-b", baseUrl: "https://oauth.example.test/v1" })).toBe(false);
    expect(isFlatPlanRoute({ provider: "provider-a", baseUrl: "http://plan.example.test/v1" })).toBe(false);
  });

  it("treats an unconfigured route as metered", () => {
    setRoutingConfigOverride({});
    expect(isFlatPlanRoute({ provider: "provider-a", baseUrl: "https://plan.example.test/v1" })).toBe(false);
  });

  it("marks built-in flat-plan CLI adapters (claude-code and agy) as plan routes without config", () => {
    setRoutingConfigOverride({});
    expect(isFlatPlanRoute({ provider: "claude-code", baseUrl: "process://claude-code" })).toBe(true);
    expect(isFlatPlanRoute({ provider: "agy", baseUrl: "process://agy" })).toBe(true);
    expect(isFlatPlanRoute({ provider: "agy", baseUrl: "https://api.example.test/v1" })).toBe(false);
  });

  it("uses occupancyFallback only when granular buckets are all zero (never double-counts across steps)", () => {
    // Pure occupancy-only messages (e.g. transcript unavailable): take high-water mark, never sum occupancy across turns.
    const occupancyOnly = collectUsage([
      { type: "message", message: { role: "assistant", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 120_000, cost: { total: 0 } } } },
      { type: "message", message: { role: "assistant", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 190_000, cost: { total: 0 } } } },
    ]);
    expect(occupancyOnly.occupancyFallback).toBe(190_000);
    expect(occupancyOnly.requests).toBe(2);
    expect(occupancyOnly.planRequests).toBe(2);
    const occOut = rowsAt(120, snapshot({ planRoute: true, usage: occupancyOnly })).join("\n");
    expect(occOut).toContain("190k tok");
    expect(occOut).toContain("plan");
    expect(occOut).not.toMatch(/plan \d+\s*req/i);
    expect(occOut).not.toContain("$0.000");

    // Once granular buckets arrive (e.g. after a transcript flush race), granular buckets alone drive tok (zero double-counting).
    const flushed = collectUsage([
      { type: "message", message: { role: "assistant", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 42_000, cost: { total: 0 } } } },
      { type: "message", message: { role: "assistant", usage: { input: 10_000, output: 500, cacheRead: 35_000, cacheWrite: 0, totalTokens: 45_500, cost: { total: 0 } } } },
    ]);
    const flushedOut = rowsAt(120, snapshot({ planRoute: true, usage: flushed })).join("\n");
    expect(flushedOut).toContain("45.5k tok");
    expect(flushedOut).not.toContain("87.5k");
  });

  it("classifies oauth: true subscriptionRouteChecks only when oauth is proven per provider", () => {
    setRoutingConfigOverride({
      subscriptionRouteChecks: [
        { provider: "anthropic", host: "api.anthropic.com", oauth: true },
        { provider: "openai-codex", host: "chatgpt.com", pathPattern: "^/backend-api(?:/|$)", oauth: true },
        { provider: "google-gemini-cli", host: "cloudcode-pa.googleapis.com", oauth: true },
        { provider: "google-ai-ultra", host: "generativelanguage.googleapis.com", pathPattern: "^/v1beta$", oauth: true, exact: true },
        { provider: "opencode-go", host: "opencode.ai", pathPattern: "^/zen/go(?:/|$)" },
      ],
    });
    const oauthRoutes = [
      { provider: "anthropic", baseUrl: "https://api.anthropic.com" },
      { provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api" },
      { provider: "google-gemini-cli", baseUrl: "https://cloudcode-pa.googleapis.com" },
      { provider: "google-ai-ultra", api: "google-interactions", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
    ];
    for (const route of oauthRoutes) {
      expect(isFlatPlanRoute(route)).toBe(false);
      expect(isFlatPlanRoute(route, false)).toBe(false);
      expect(isFlatPlanRoute(route, true)).toBe(true);
    }
    expect(isFlatPlanRoute({ provider: "google", baseUrl: "https://generativelanguage.googleapis.com/v1beta" }, true)).toBe(false);
    expect(isFlatPlanRoute({ provider: "google-ai-ultra", baseUrl: "https://example.org/v1beta" }, true)).toBe(false);
    const nonOAuth = { provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1" };
    expect(isFlatPlanRoute(nonOAuth)).toBe(true);
    expect(isFlatPlanRoute(nonOAuth, false)).toBe(true);
    expect(isFlatPlanRoute(nonOAuth, true)).toBe(true);
  });

  it("excludes catalog list cost on OAuth plan messages and renders prorated $ instead of list $", () => {
    const isPlanMessage = ({ provider }: { provider: string }) => provider === "anthropic";
    const entries = [
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-example",
          api: "anthropic-messages",
          usage: { input: 20_000, output: 2_000, cacheRead: 80_000, cacheWrite: 5_000, cost: { total: 1.85 } },
        },
      },
    ];
    const usage = collectUsage(entries, { isPlanMessage });
    expect(usage.cost).toBe(0);
    expect(usage.requests).toBe(1);
    expect(usage.planRequests).toBe(1);
    expect(usage.planInput).toBe(20_000);
    expect(usage.planOutput).toBe(2_000);
    expect(usage.planCacheRead).toBe(80_000);
    expect(usage.planCacheWrite).toBe(5_000);
    expect(usage.planByProvider?.["anthropic"]?.total).toEqual({
      input: 20_000,
      output: 2_000,
      cacheRead: 80_000,
      cacheWrite: 5_000,
    });
    const pricedOut = rowsAt(140, snapshot({ planRoute: true, proratedCost: 0.042, usage })).join("\n");
    expect(pricedOut).toContain("$0.042");
    expect(pricedOut).not.toContain("$1.850");
    expect(pricedOut).not.toContain("$1.892");
    const unpricedOut = rowsAt(140, snapshot({ planRoute: true, proratedCost: null, usage })).join("\n");
    expect(unpricedOut).toContain("plan");
    expect(unpricedOut).not.toContain("$1.850");
  });

  it("keeps metered $ and adds prorated plan $ without double-counting OAuth list cost in mixed sessions", () => {
    const isPlanMessage = ({ provider }: { provider: string }) => provider === "anthropic";
    const mixed = collectUsage([
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "openrouter",
          model: "vendor/metered-model",
          usage: { input: 5_000, output: 500, cacheRead: 0, cacheWrite: 0, cost: { total: 0.42 } },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-example",
          api: "anthropic-messages",
          usage: { input: 10_000, output: 1_000, cacheRead: 40_000, cacheWrite: 0, cost: { total: 1.85 } },
        },
      },
    ], { isPlanMessage });
    expect(mixed.requests).toBe(2);
    expect(mixed.planRequests).toBe(1);
    expect(mixed.cost).toBeCloseTo(0.42, 6);
    expect(mixed.planByProvider?.["openrouter"]).toBeUndefined();
    expect(mixed.planByProvider?.["anthropic"]?.total).toEqual({
      input: 10_000,
      output: 1_000,
      cacheRead: 40_000,
      cacheWrite: 0,
    });
    const pricedOut = rowsAt(140, snapshot({ planRoute: true, proratedCost: 0.042, usage: mixed })).join("\n");
    expect(pricedOut).toContain("$0.462");
    expect(pricedOut).not.toContain("$2.312");
  });

  it("preserves metered dollar spend and separates planRequests in mixed sessions", () => {
    const mixed = collectUsage([
      { type: "message", message: { role: "assistant", usage: { input: 5000, output: 500, cacheRead: 0, cacheWrite: 0, cost: { total: 0.42 } } } },
      { type: "message", message: { role: "assistant", usage: { input: 3000, output: 300, cacheRead: 2000, cacheWrite: 0, cost: { total: 0 } } } },
      { type: "message", message: { role: "assistant", usage: { input: 1000, output: 200, cacheRead: 4000, cacheWrite: 0, cost: { total: 0 } } } },
    ]);
    expect(mixed.requests).toBe(3);
    expect(mixed.planRequests).toBe(2);
    expect(mixed.cost).toBeCloseTo(0.42, 6);
    expect(mixed.planInput).toBe(4000);
    expect(mixed.planOutput).toBe(500);
    expect(mixed.planCacheRead).toBe(6000);
    const unpricedOut = rowsAt(140, snapshot({ planRoute: true, usage: mixed })).join("\n");
    expect(unpricedOut).toContain("$0.420");
    expect(unpricedOut).not.toMatch(/plan \d+\s*req/i);
    const pricedOut = rowsAt(140, snapshot({ planRoute: true, proratedCost: 0.039, usage: mixed })).join("\n");
    expect(pricedOut).toContain("$0.459");
    expect(pricedOut).not.toContain("~$");
  });
});
