import { describe, expect, it, vi } from "vitest";
import { claudeLoginAccount, claudeLoginBlock, claudeQuotaBlock, isQuotaLaunchFailure, parseResetDurationSeconds, pickClaudeAccount, providerUsageLimit, quotaProviderOf, readProviderQuota, reportsSpentPlan, routeQuotaBlock } from "../src/subagents/provider-quota.ts";
import { clearQuotaTierHolds, computeAvailability, holdQuotaTier, quotaTierHeldUntil } from "../src/subagents/route-availability.ts";
import { setRoutingConfigOverride } from "../src/routing-config.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Shapes mirror a live router `status` answer: every field below is one the router itself emits, and
// nothing here is credential-bearing.
const NOW = 1_793_164_649;
const SOL = { provider: "openai-codex", id: "gpt-6.1-sol" };
const GO = { provider: "opencode-go", id: "deepseek-v4.1-flash" };

const coolingDown = (id: string, label: string, until = NOW + 434_000) => ({
  configured: true, eligible: false, id, label, state: "cooling-down", stateText: "cooling down until Mon 02:59",
  ineligibleReason: "cooling down", cooldown: { at: NOW - 27, hits: 0, kind: "usage", reason: "a plan usage window is at 100%", source: "usage", until },
  resetAt: until, usageKnown: true, usedPercent: 100, windows: [{ name: "Weekly", resetAt: until, usedPercent: 100 }],
});
const eligible = (id: string, label: string, extra: Record<string, unknown> = {}) => ({
  configured: true, eligible: true, id, label, state: "balancing", stateText: "balancing", usageKnown: true, usedPercent: 12,
  windows: [{ name: "five_hour", resetAt: NOW + 3_000, usedPercent: 12 }], ...extra,
});
const status = (providers: Record<string, unknown[]>) => ({
  ok: true, time: NOW,
  providers: Object.fromEntries(Object.entries(providers).map(([key, accounts]) => [key, { accounts, accountsConfigured: accounts.length, balancing: true, mode: "together" }])),
});
const read = (value: unknown) => readProviderQuota(vi.fn(async () => value) as never, NOW * 1000);

describe("provider quota (router status) exhaustion", () => {
  it("treats a provider as exhausted only when every configured account is cooling down, naming the router's cause", async () => {
    const quota = await read(status({ codex: [coolingDown("primary", "GPT 1"), coolingDown("fallback", "GPT 2")], claude: [eligible("primary", "Claude 1")] }));
    expect(quota.known).toBe(true);
    expect(quota.providers.codex).toMatchObject({ exhausted: true, unconfigured: false, accounts: 2 });
    expect(quota.providers.codex?.cause).toMatch(/every GPT account is unavailable \(GPT 1: cooling down until Mon 02:59; GPT 2: cooling down until Mon 02:59\); the earliest returns at/);
    expect(quota.providers.codex?.earliestReturn).toBe(NOW + 434_000);
    expect(routeQuotaBlock(quota, SOL)).toBe(quota.providers.codex?.cause);
    expect(routeQuotaBlock(quota, GO)).toBeUndefined(); // Go absent from the answer: unknown, not exhausted
    expect(claudeQuotaBlock(quota)).toBeUndefined();
  });

  it("one usable account keeps the provider usable", async () => {
    const quota = await read(status({ codex: [coolingDown("primary", "GPT 1"), eligible("fallback", "GPT 2")] }));
    expect(quota.providers.codex?.exhausted).toBe(false);
    expect(routeQuotaBlock(quota, SOL)).toBeUndefined();
  });

  it("counts a signed-out account and a 100% window as unavailable, and a stale 100% window as nothing", async () => {
    const full = { configured: true, eligible: false, id: "primary", label: "Go 1", state: "balancing", windows: [{ name: "five_hour", resetAt: NOW + 600, usedPercent: 100 }] };
    const signedOut = { configured: true, eligible: false, id: "b", label: "Go 2", signedOut: true };
    const quota = await read(status({ "opencode-go": [full, signedOut] }));
    expect(quota.providers["opencode-go"]?.exhausted).toBe(true);
    expect(quota.providers["opencode-go"]?.cause).toMatch(/Go 1: a usage window is at 100%; Go 2: signed out/);
    const stale = await read(status({ "opencode-go": [{ ...full, windows: [{ name: "five_hour", resetAt: NOW - 5, usedPercent: 100 }] }] }));
    expect(stale.providers["opencode-go"]?.exhausted).toBe(false);
  });

  it("counts an account signed in on a plan that cannot run the route as unavailable, whatever headroom its window shows", async () => {
    // The live router answer for a free ChatGPT plan: 19% used of a 30-day window, and state "unsupported".
    const freePlan = (id: string, label: string) => ({
      configured: true, eligible: false, id, label, state: "unsupported", signedIn: true, signedOut: false, cooldown: null,
      stateText: "signed in with a free plan, which cannot run the worker models; sign in again with the paid plan",
      unsupported: "signed in with a free plan, which cannot run the worker models; sign in again with the paid plan",
      usageKnown: true, usedPercent: 19, resetAt: NOW + 2_500_000, windows: [{ name: "30-day", resetAt: NOW + 2_500_000, usedPercent: 19 }],
    });
    const quota = await read(status({ codex: [freePlan("fallback", "GPT 1")] }));
    expect(quota.providers.codex).toMatchObject({ exhausted: true, unsupported: true });
    expect(quota.providers.codex?.earliestReturn).toBeUndefined(); // no window brings it back
    expect(quota.providers.codex?.cause).toMatch(/every GPT account is unavailable \(GPT 1: signed in with a free plan/);
    expect(routeQuotaBlock(quota, SOL)).toBe(quota.providers.codex?.cause);
    const availability = computeAvailability({ snapshot: quota, chain: [SOL, GO], policy: {} });
    expect(availability.steps[0]).toMatchObject({ state: "unavailable" });
    expect(availability.next).toBe(availability.steps[1]?.label);
    expect(availability.line).toMatch(/: UNAVAILABLE \(every GPT account is unavailable/);
    expect(availability.line).not.toMatch(/: COOLING/);
    // A second account that can launch keeps the provider usable; one that is only cooling down gives a return time.
    const mixed = await read(status({ codex: [freePlan("fallback", "GPT 1"), eligible("primary", "GPT 2")] }));
    expect(mixed.providers.codex?.exhausted).toBe(false);
    expect(routeQuotaBlock(mixed, SOL)).toBeUndefined();
    const waiting = await read(status({ codex: [freePlan("fallback", "GPT 1"), coolingDown("primary", "GPT 2")] }));
    expect(computeAvailability({ snapshot: waiting, chain: [SOL], policy: {} }).steps[0]).toMatchObject({ state: "cooling", returnsAt: NOW + 434_000 });
  });

  it.each([
    ["busy at the session limit", { configured: true, eligible: false, id: "primary", label: "GPT 1", state: "balancing", leases: 64, limit: 64, ineligibleReason: "all slots busy" }],
    ["usage not measured", { configured: true, eligible: false, id: "primary", label: "GPT 1", usageKnown: false, usageNote: "no usage snapshot", windows: [] }],
    ["eligible with a stale cooldown record", { ...coolingDown("primary", "GPT 1"), eligible: true, state: "balancing" }],
  ])("never treats %s as exhaustion", async (_name, account) => {
    const quota = await read(status({ codex: [account] }));
    expect(quota.providers.codex?.exhausted).toBe(false);
    expect(routeQuotaBlock(quota, SOL)).toBeUndefined();
  });

  it("treats a provider with no configured account as blocked (nothing can launch), and unlisted ones as unknown", async () => {
    const quota = await read(status({ "opencode-go": [{ configured: false, id: "primary", label: "Go 1" }], codex: [] }));
    expect(quota.providers["opencode-go"]).toMatchObject({ unconfigured: true, exhausted: false });
    expect(routeQuotaBlock(quota, GO)).toMatch(/Go has no configured account/);
    expect(routeQuotaBlock(quota, SOL)).toMatch(/GPT has no configured account/);
    expect(routeQuotaBlock(quota, { provider: "xiaomi", id: "mimo-v2.6-flash" })).toBeUndefined();
  });

  it.each([
    ["a router that throws", () => { throw new Error("spawn ut-provider-accounts ENOENT"); }],
    ["a router that answers nothing usable", () => ({ ok: true })],
    ["a router answering null", () => null],
  ])("treats %s as unknown, never as exhaustion", async (_name, answer) => {
    const quota = await readProviderQuota((async () => answer()) as never, NOW * 1000);
    expect(quota.known).toBe(false);
    expect(quota.providers).toEqual({});
    expect(routeQuotaBlock(quota, SOL)).toBeUndefined();
    expect(claudeQuotaBlock(quota)).toBeUndefined();
  });

  it("asks the router with the nonsecret status command only", async () => {
    const command = vi.fn(async () => status({ codex: [eligible("primary", "GPT 1")] }));
    await readProviderQuota(command as never, NOW * 1000);
    expect(command.mock.calls).toEqual([[["status"]]]);
  });

  it("proves Claude ineligible only when the router marked every configured account ineligible", async () => {
    const both = await read(status({ claude: [{ configured: true, eligible: false, id: "primary", label: "Claude 1", ineligibleReason: "signed out" }, { configured: true, eligible: false, id: "b", label: "Claude 2", ineligibleReason: "signed out" }] }));
    expect(claudeQuotaBlock(both)).toMatch(/every Claude account is ineligible \(Claude 1: signed out; Claude 2: signed out\)/);
    const one = await read(status({ claude: [{ configured: true, eligible: false, id: "primary", label: "Claude 1" }, eligible("b", "Claude 2")] }));
    expect(claudeQuotaBlock(one)).toBeUndefined();
    const none = await read(status({ claude: [] }));
    expect(claudeQuotaBlock(none)).toBeUndefined();
  });

  it("gates only the routes that launch on a router reservation", () => {
    expect(quotaProviderOf(SOL)).toBe("codex");
    expect(quotaProviderOf(GO)).toBe("opencode-go");
    // The default worker head since 2026-10-31: OpenRouter DeepSeek is a tracked chain tier.
    expect(quotaProviderOf({ provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1017:exacto" })).toBe("openrouter");
    expect(quotaProviderOf({ provider: "openai-codex", id: "gpt-6-astra" })).toBeUndefined();
    expect(quotaProviderOf({ provider: "xiaomi", id: "mimo-v2.6-flash" })).toBeUndefined();
  });

  it("tracks OpenRouter as a chain tier without inventing a router meter for it", async () => {
    // The account router manages Go/Codex/Claude only; a snapshot never carries an OpenRouter meter, so an
    // OpenRouter route is never preflight-blocked — only its own 402/no-endpoint refusal proves it spent.
    const snap = await read(status({ codex: [coolingDown("primary", "GPT 1")], "opencode-go": [coolingDown("primary", "Go 1")] }));
    expect(snap.providers.openrouter).toBeUndefined();
    expect(routeQuotaBlock(snap, { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1017:exacto" })).toBeUndefined();
  });
});

describe("picking the Claude account an automatic fallback worker is pinned on", () => {
  const busy = (id: string, label: string) => ({ configured: true, eligible: false, id, label, state: "balancing", leases: 64, limit: 64, ineligibleReason: "all slots busy", windows: [] });

  it("never picks an account the router marks ineligible, whichever side it is on", async () => {
    const first = pickClaudeAccount(await read(status({ claude: [coolingDown("primary", "Claude 1"), eligible("b", "Claude 2")] })));
    expect(first).toEqual({ account: { id: "b", label: "Claude 2" } });
    const second = pickClaudeAccount(await read(status({ claude: [eligible("primary", "Claude 1"), busy("b", "Claude 2")] })));
    expect(second).toEqual({ account: { id: "primary", label: "Claude 1" } });
  });

  it("balances across eligible accounts: least-used window, then fewest leases, then router order", async () => {
    const pick = async (...accounts: Array<Record<string, unknown>>) => pickClaudeAccount(await read(status({ claude: accounts }))).account?.id;
    expect(await pick(eligible("primary", "Claude 1", { usedPercent: 70 }), eligible("b", "Claude 2", { usedPercent: 25 }))).toBe("b");
    expect(await pick(eligible("primary", "Claude 1", { usedPercent: 5 }), eligible("b", "Claude 2", { usedPercent: 25 }))).toBe("primary");
    expect(await pick(eligible("primary", "Claude 1", { usedPercent: 25, leases: 3 }), eligible("b", "Claude 2", { usedPercent: 25, leases: 1 }))).toBe("b");
    expect(await pick(eligible("primary", "Claude 1", { usedPercent: 25 }), eligible("b", "Claude 2", { usedPercent: 25 }))).toBe("primary");
    // An unmeasured account is chosen only when nothing measured is eligible.
    expect(await pick(eligible("primary", "Claude 1", { usedPercent: undefined }), eligible("b", "Claude 2", { usedPercent: 90 }))).toBe("b");
    expect(await pick(eligible("primary", "Claude 1", { usedPercent: undefined }), coolingDown("b", "Claude 2"))).toBe("primary");
  });

  it("picks a draining eligible account before the least-used rank", async () => {
    const pick = async (...accounts: Array<Record<string, unknown>>) => pickClaudeAccount(await read(status({ claude: accounts }))).account?.id;
    // A draining account wins outright, even though a non-draining account is less used.
    expect(await pick(eligible("primary", "Claude 1", { usedPercent: 5 }), eligible("b", "Claude 2", { usedPercent: 90, spill: { draining: true, under: 30, why: "draining the green allowance to pace parity" } }))).toBe("b");
    // Several draining accounts keep the existing least-used rank among them.
    expect(await pick(eligible("primary", "Claude 1", { usedPercent: 70, spill: { draining: true } }), eligible("b", "Claude 2", { usedPercent: 25, spill: { draining: true } }))).toBe("b");
  });

  it("never picks a draining account the router marks ineligible", async () => {
    const pick = async (...accounts: Array<Record<string, unknown>>) => pickClaudeAccount(await read(status({ claude: accounts }))).account?.id;
    // Draining but ineligible is skipped, so the eligible account is chosen.
    expect(await pick({ ...coolingDown("primary", "Claude 1"), spill: { draining: true } }, eligible("b", "Claude 2", { usedPercent: 90 }))).toBe("b");
    // Only draining-ineligible accounts: nothing is picked and the cause is named.
    const none = pickClaudeAccount(await read(status({ claude: [{ ...coolingDown("primary", "Claude 1"), spill: { draining: true } }] })));
    expect(none.account).toBeUndefined();
    expect(none.cause).toContain("no eligible Claude account");
  });

  it("keeps the old least-used rank when no account is draining", async () => {
    const pick = async (...accounts: Array<Record<string, unknown>>) => pickClaudeAccount(await read(status({ claude: accounts }))).account?.id;
    expect(await pick(eligible("primary", "Claude 1", { usedPercent: 70 }), eligible("b", "Claude 2", { usedPercent: 25 }))).toBe("b");
    expect(await pick(eligible("primary", "Claude 1", { usedPercent: 5 }), eligible("b", "Claude 2", { usedPercent: 25 }))).toBe("primary");
    // A non-boolean spill shape is treated as not draining, so the true-draining account still wins.
    expect(await pick(eligible("primary", "Claude 1", { usedPercent: 70, spill: { draining: true } }), eligible("b", "Claude 2", { usedPercent: 25, spill: { draining: "yes" } }))).toBe("primary");
  });

  it("names the cause when the router lists Claude accounts but none is eligible", async () => {
    const none = pickClaudeAccount(await read(status({ claude: [coolingDown("primary", "Claude 1"), busy("b", "Claude 2")] })));
    expect(none.account).toBeUndefined();
    expect(none.cause).toBe("the router shows no eligible Claude account (Claude 1: cooling down until Mon 02:59; Claude 2: all slots busy)");
    const unreported = pickClaudeAccount(await read(status({ claude: [{ configured: true, id: "primary", label: "Claude 1", windows: [] }] })));
    expect(unreported.cause).toBe("the router shows no eligible Claude account (Claude 1: the router did not report it eligible)");
  });

  it("picks any eligible registry-defined account id, such as a third one", async () => {
    expect(pickClaudeAccount(await read(status({ claude: [eligible("team-2", "Claude (Team)")] }))).account).toEqual({ id: "team-2", label: "Claude (Team)" });
    const spread = pickClaudeAccount(await read(status({ claude: [eligible("primary", "Claude 1", { usedPercent: 60 }), eligible("b", "Claude 2", { usedPercent: 50 }), eligible("team-2", "Claude (Team)", { usedPercent: 10 })] })));
    expect(spread.account).toEqual({ id: "team-2", label: "Claude (Team)" });
  });

  it("never pins a router row whose id is not a valid account id", async () => {
    for (const id of ["Third", "../b", "team-2-", "team--2", "x".repeat(25), "bad id"]) {
      const pick = pickClaudeAccount(await read(status({ claude: [eligible(id, "Claude 3")] })));
      expect(pick.account, id).toBeUndefined();
      expect(pick.cause, id).toContain("no eligible Claude account");
    }
  });

  it("proves nothing from an unreadable router or one that lists no Claude account: no account, no cause", async () => {
    expect(pickClaudeAccount(await readProviderQuota((async () => { throw new Error("spawn ut-provider-accounts ENOENT"); }) as never, NOW * 1000))).toEqual({});
    expect(pickClaudeAccount(await read(status({ codex: [eligible("primary", "GPT 1")] })))).toEqual({});
    expect(pickClaudeAccount(await read(status({ claude: [] })))).toEqual({});
  });
});

describe("the Claude login an unpinned launch runs on", () => {
  const home = "/tmp/claude-login-home";
  const account = (id: string, label: string, configDir: string, extra: Record<string, unknown> = {}) => ({ ...eligible(id, label), configDir, ...extra });
  const primary = (extra: Record<string, unknown> = {}) => ({ ...coolingDown("primary", "Claude 1"), configDir: `${home}/.claude`, launchEnv: { unset: ["CLAUDE_CONFIG_DIR"] }, ...extra });
  const registry = (...accounts: Array<Record<string, unknown>>) => status({ claude: accounts });

  it("maps CLAUDE_CONFIG_DIR to the account whose folder it is, and no folder to the default login", async () => {
    const quota = await read(registry(primary(), account("b", "Claude 2", `${home}/.claude-b`)));
    expect(claudeLoginAccount(quota, {}, home)?.id).toBe("primary");
    expect(claudeLoginAccount(quota, { CLAUDE_CONFIG_DIR: `${home}/.claude-b` }, home)?.id).toBe("b");
    // A trailing slash is the same folder; an empty variable is the default login.
    expect(claudeLoginAccount(quota, { CLAUDE_CONFIG_DIR: `${home}/.claude-b/` }, home)?.id).toBe("b");
    expect(claudeLoginAccount(quota, { CLAUDE_CONFIG_DIR: "" }, home)?.id).toBe("primary");
  });

  it("proves nothing about a login the router cannot map, an unreadable router, or a provider it does not list", async () => {
    const quota = await read(registry(primary(), account("b", "Claude 2", `${home}/.claude-b`)));
    expect(claudeLoginAccount(quota, { CLAUDE_CONFIG_DIR: "/tmp/claude-login-home/unregistered" }, home)).toBeUndefined();
    expect(claudeLoginBlock(quota, { CLAUDE_CONFIG_DIR: "/tmp/claude-login-home/unregistered" }, home)).toBeUndefined();
    const unreadable = await readProviderQuota((async () => { throw new Error("spawn ut-provider-accounts ENOENT"); }) as never, NOW * 1000);
    expect(claudeLoginAccount(unreadable, {}, home)).toBeUndefined();
    expect(claudeLoginBlock(await read(status({ codex: [eligible("primary", "GPT 1")] })), {}, home)).toBeUndefined();
  });

  it("names the spent login with the router's own cause, and stays silent for an eligible or busy one", async () => {
    const spent = await read(registry(primary(), account("b", "Claude 2", `${home}/.claude-b`)));
    const block = claudeLoginBlock(spent, {}, home);
    expect(block?.account.id).toBe("primary");
    expect(block?.cause).toBe("Claude 1 (the Claude login an unpinned route uses): cooling down until Mon 02:59");
    const healthy = await read(registry(account("primary", "Claude 1", `${home}/.claude`, { eligible: true, launchEnv: { unset: ["CLAUDE_CONFIG_DIR"] } })));
    expect(claudeLoginBlock(healthy, {}, home)).toBeUndefined();
    // Busy is ineligible, not spent: it is not evidence the login cannot launch.
    const busyRow = { configured: true, eligible: false, id: "primary", label: "Claude 1", configDir: `${home}/.claude`, launchEnv: { unset: ["CLAUDE_CONFIG_DIR"] }, ineligibleReason: "all slots busy", windows: [] };
    expect(claudeLoginBlock(await read(registry(busyRow)), {}, home)).toBeUndefined();
  });

  it("propagates router reserve metadata onto QuotaAccount rows without marking unreserved accounts", async () => {
    const own = account("primary", "Claude 1", `${home}/.claude`, { eligible: false, usedPercent: 100 });
    const lent = account("lent", "Claude (Reserve)", `${home}/.claude-r`, {
      eligible: true,
      usedPercent: 2,
      reserve: { floor: 35, ok: true, remaining: 98, why: "" },
    });
    const snap = await read(registry(own, lent));
    const rows = snap.providers.claude?.rows ?? [];
    expect(rows.find((r) => r.id === "primary")?.reserve).toBeUndefined();
    expect(rows.find((r) => r.id === "lent")?.reserve).toBe(true);
  });
});

describe("provider usage-limit wording", () => {
  it.each([
    ['429: {"type":"GoUsageLimitError","message":"Go usage limit exceeded"}', "Go usage limit exceeded"],
    ["Go usage limit exceeded", "Go usage limit exceeded"],
    ["The usage limit has been reached", "usage limit reached"],
    ["429 usage_limit_reached: weekly window", "usage limit reached"],
    ["subscription_quota_exceeded", "subscription_quota_exceeded"],
    // The exact sentence Pi turns every Codex usage_limit_reached / 429 into.
    ["You have hit your ChatGPT usage limit (pro plan). Try again in ~120 min.", "ChatGPT usage limit reached"],
    // Subscription-sharing usage limit phrasing returned on shared subscription accounts.
    ["The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.", "usage limit reached"],
    // The Claude Code CLI's own pre-output refusal, in this adapter's fixed wording (J-3759: it matched nothing).
    ["Claude CLI synthetic error: quota limit reached; resets 1pm (America/Buenos_Aires); check Claude usage and retry the same route only after reset; synthetic frame is not a model response or approval", "quota limit reached"],
    // OpenCode Go's answer once a plan was not renewed: a 403 permission_error that says the plan itself is over.
    ['opencode-go API error (403): {"type":"permission_error","message":"The OpenCode Go subscription for this API key\'s workspace has ended. An owner or admin can get it back."}', "subscription ended"],
  ])("recognises plan exhaustion in %s", (text, label) => {
    expect(providerUsageLimit(text)).toBe(label);
    expect(isQuotaLaunchFailure(text)).toBe(true);
  });

  it.each([
    "Provider account router refused: every GPT account is cooling down (GPT 1, GPT 2); the earliest returns at Mon 02:59",
    "Provider account router refused: every Go account is cooling down",
    "quota exhausted",
  ])("treats %s as a quota launch failure", (text) => {
    expect(isQuotaLaunchFailure(text)).toBe(true);
  });

  it.each([
    "429 Too Many Requests",
    "429 rate_limit_exceeded: slow down",
    "Provider account router unavailable or no account eligible (exit 1)",
    "Provider account router refused: signed out",
    "Reserved Codex account has no exact Sol model with configured OAuth authentication",
    "OAuth access token expired; sign in again",
    "spawn ut-provider-accounts ENOENT",
    "401 invalid_api_key",
    '403: {"type":"permission_error","message":"This API key may not use the subscription models."}',
    "cooling down",
  ])("does not treat %s as a quota cause", (text) => {
    expect(providerUsageLimit(text)).toBeUndefined();
    expect(isQuotaLaunchFailure(text)).toBe(false);
  });

  it("reports Pi's ChatGPT sentence as a spent plan only when it names a reset time", () => {
    expect(reportsSpentPlan("You have hit your ChatGPT usage limit (pro plan). Try again in ~120 min.")).toBe(true);
    // Pi gives a short burst rate_limit_exceeded the same sentence without a reset: that is a rate limit.
    expect(reportsSpentPlan("You have hit your ChatGPT usage limit (pro plan).")).toBe(false);
    expect(isQuotaLaunchFailure("You have hit your ChatGPT usage limit (pro plan).")).toBe(true);
    expect(reportsSpentPlan('429: {"type":"GoUsageLimitError","message":"Go usage limit exceeded"}')).toBe(true);
    expect(reportsSpentPlan("429 Too Many Requests")).toBe(false);
  });

  it("never falls through on an unproven lease release, whatever quota wording it quotes", () => {
    const text = 'Go account lease release failed (Go 1, lease=abc); router TTL retains a bounded lease; earlier failure: 429: {"type":"GoUsageLimitError","message":"Go usage limit exceeded"}';
    expect(isQuotaLaunchFailure(text)).toBe(false);
  });

  it("parses reset durations and supports local usageFile buckets and quota-tier holdouts", async () => {
    expect(parseResetDurationSeconds("⚠ Third-party quota reached. Resets in 137h43m16s.")).toBe(137 * 3600 + 43 * 60 + 16);
    expect(parseResetDurationSeconds("Try again in ~15 min.")).toBe(15 * 60);
    expect(parseResetDurationSeconds("429 Too Many Requests")).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), "steak-pi-usage-file-"));
    try {
      const usagePath = join(dir, "usage.json");
      const nowSec = 1_800_000_000;
      writeFileSync(usagePath, JSON.stringify({
        schemaVersion: 1,
        capturedAt: nowSec - 60,
        available: true,
        fiveHour: { usedPercent: 2.0, resetsAt: nowSec + 3600 },
        sevenDay: { usedPercent: 4.0, resetsAt: nowSec + 86400 },
        altBucket: {
          fiveHour: { usedPercent: 0.0, resetsAt: null },
          sevenDay: { usedPercent: 100.0, resetsAt: nowSec + 50_000 },
        },
      }));

      setRoutingConfigOverride({
        providerQuotaFallback: [
          { quota: "gateway-alt", provider: "gw", models: ["alt-model"], metered: false, label: "Alt Bucket", usageFile: usagePath, usageBucket: "altBucket" },
          { quota: "gateway-main", provider: "gw", models: ["main-model"], metered: false, label: "Main Bucket", usageFile: usagePath },
        ],
      });

      const snap = await readProviderQuota(async () => ({ time: nowSec, providers: {} }), nowSec * 1000);
      expect(snap.known).toBe(true);
      expect(snap.providers["gateway-alt"]?.exhausted).toBe(true);
      expect(snap.providers["gateway-alt"]?.earliestReturn).toBe(nowSec + 50_000);
      expect(snap.providers["gateway-main"]?.exhausted).toBe(false);
      expect(routeQuotaBlock(snap, { provider: "gw", id: "alt-model" })).toMatch(/Alt Bucket is unavailable/);
      expect(routeQuotaBlock(snap, { provider: "gw", id: "main-model" })).toBeUndefined();

      // In-process quota-tier holdout cools down a non-account-router tier across turns.
      clearQuotaTierHolds();
      holdQuotaTier("gateway-main", nowSec * 1000, 600_000);
      expect(quotaTierHeldUntil("gateway-main", nowSec * 1000 + 1000)).toBe(nowSec * 1000 + 600_000);
      const avail = computeAvailability({
        snapshot: snap,
        chain: [{ provider: "gw", id: "alt-model" }, { provider: "gw", id: "main-model" }],
        policy: {},
        now: nowSec * 1000 + 1000,
      });
      expect(avail.steps.map((s) => s.state)).toEqual(["cooling", "cooling"]);
      clearQuotaTierHolds();
    } finally {
      setRoutingConfigOverride(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
