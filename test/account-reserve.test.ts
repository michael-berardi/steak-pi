import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AccountReserveError, assertAccountReserve, rateLimitIngestPayload, reportRateLimit, reservedAccountId, type RouterCall } from "../extensions/claude-code/account-reserve.ts";
import { parseClaudeStreamLine } from "../src/subagents/claude-worker.ts";

function router(reserve: unknown, calls: Array<{ args: string[]; stdin?: string }> = []): RouterCall {
  return async (args, stdin) => {
    calls.push({ args, stdin });
    if (args[0] === "status") return { providers: { claude: { accounts: [{ id: "lent", label: "Claude (Lent)", reserve }, { id: "own" }] } } };
    return { ok: true, accepted: true };
  };
}

const info = { status: "allowed", isUsingOverage: false, unifiedWindows: { five_hour: { utilization: 0.81, resetsAt: 1_900_000_000 } } };

describe("owner reserve on a lent Claude account", () => {
  it("refuses a request once the router says the reserve is reached, naming why", async () => {
    const run = assertAccountReserve({ ULTRATERM_PROVIDER_ACCOUNT: "lent" },
      router({ ok: false, floor: 20, remaining: 19, why: "keeps the last 20% of its five-hour window (19% left until 17:30)" }));
    await expect(run).rejects.toBeInstanceOf(AccountReserveError);
    await expect(run).rejects.toThrow(/Claude \(Lent\) keeps the last 20% of its five-hour window/);
  });

  it("is never retried by Pi's provider-limit classifier", async () => {
    const error = await assertAccountReserve({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, router({ ok: false, why: "x" })).catch((e) => e);
    expect(String(error.message)).toMatch(/quota exceeded/);
  });

  it("lets requests through while the reserve holds, and for accounts with no reserve", async () => {
    await expect(assertAccountReserve({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, router({ ok: true }))).resolves.toBeUndefined();
    await expect(assertAccountReserve({ ULTRATERM_PROVIDER_ACCOUNT: "own" }, router({ ok: false }))).resolves.toBeUndefined();
    await expect(assertAccountReserve({}, router({ ok: false }))).resolves.toBeUndefined();
  });

  it("fails closed with the cause when a reserved account's verdict cannot be read", async () => {
    const broken: RouterCall = async () => { throw new Error("router timed out"); };
    await expect(assertAccountReserve({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, broken)).rejects.toThrow(/could not be checked for lent: router timed out/);
  });

  it("feeds every turn's official reading to the router under the session's account", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    expect(await reportRateLimit({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, info, undefined, router({ ok: true }, calls))).toBeUndefined();
    expect(calls[0].args).toEqual(["ingest", "--provider", "claude", "--account", "lent"]);
    const sent = JSON.parse(calls[0].stdin!);
    expect(sent).toMatchObject({ account: "lent", type: "rate_limit_event", rate_limit_info: info });
  });

  it("carries the CLI session id, so the router also refreshes the dial's snapshot", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    await reportRateLimit({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, info, "0b8a2f8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b", router({ ok: true }, calls));
    expect(JSON.parse(calls[0].stdin!).session_id).toBe("0b8a2f8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b");
  });

  it("sends nothing for a reading without usage windows or without an account", () => {
    expect(rateLimitIngestPayload("lent", { status: "allowed" })).toBeUndefined();
  });

  it("the headless worker parses the CLI's rate_limit_event", () => {
    const event = parseClaudeStreamLine(JSON.stringify({ type: "rate_limit_event", rate_limit_info: info, session_id: "0b8a2f8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b" }));
    expect(event).toMatchObject({ kind: "rate_limit", info, sessionId: "0b8a2f8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b" });
  });
});

import { buildPiWorkerSystemPrompt, WORKER_CHECK_SCOPE } from "../src/subagents/pi-worker.ts";
import { buildClaudeWorkerPrompt } from "../src/subagents/claude-worker.ts";

describe("worker check scope (2026-11-03: Terra workers refused builds and tests their task required)", () => {
  it("never forbids a build, linter or test suite the task asks for", () => {
    expect(WORKER_CHECK_SCOPE).toMatch(/ask for a build, linter or full test suite, run exactly what they ask/);
    expect(WORKER_CHECK_SCOPE).toMatch(/without an AGENTS\.md is not a reason to stop/);
    expect(WORKER_CHECK_SCOPE).not.toMatch(/^Do not run project-wide/);
  });

  it("both worker prompts carry it and neither keeps the unconditional ban", () => {
    const run = { id: "r", goal: "g", constraints: [], contract: undefined, maxTurns: 8, model: "x/y" } as any;
    const task = { id: "t", label: "l", task: "Run npm test", ownedPaths: ["/tmp/x"], mayEdit: true } as any;
    for (const prompt of [buildPiWorkerSystemPrompt(run, task), buildClaudeWorkerPrompt(run, task)]) {
      expect(prompt).toContain(WORKER_CHECK_SCOPE);
      expect(prompt).not.toMatch(/Do not run project-wide builds, linters, or test suites\./);
    }
  });
});

// --- A session on a refused reserve account moves to the router's next eligible Claude account ---
import { resolveRequestAccount, forgetSessionAccount } from "../extensions/claude-code/account-reserve.ts";

type Call = { args: string[]; stdin?: string };
const own = { id: "primary", label: "Claude 1", launchEnv: { unset: ["CLAUDE_CONFIG_DIR"] } };
const second = { id: "b", label: "Claude 2", launchEnv: { set: { CLAUDE_CONFIG_DIR: "/home/x/.claude-b" } } };

function fleet(opts: { lentReserve: unknown; select?: unknown; calls?: Call[]; reserveOf?: Record<string, unknown> }): RouterCall {
  return async (args, stdin) => {
    opts.calls?.push({ args, stdin });
    if (args[0] === "status") {
      return { providers: { claude: { accounts: [
        { id: "lent", label: "Claude (Lent)", reserve: opts.lentReserve },
        { ...own, reserve: opts.reserveOf?.primary }, { ...second, reserve: opts.reserveOf?.b },
      ] } } };
    }
    if (args[0] === "select") return opts.select ?? { ok: true, account: own, reason: "most headroom" };
    return { ok: true };
  };
}

describe("a reserve refusal moves the session instead of stalling it", () => {
  it("keeps the account untouched while its reserve holds", async () => {
    const out = await resolveRequestAccount({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, "s-ok", fleet({ lentReserve: { ok: true } }));
    expect(out.overrides).toBeUndefined();
    expect(out.notice).toBeUndefined();
  });

  it("moves to the account the router selects, excluding the refused one, with a one-line notice", async () => {
    const calls: Call[] = [];
    const out = await resolveRequestAccount(
      { ULTRATERM_PROVIDER_ACCOUNT: "lent", CLAUDE_CONFIG_DIR: "/home/x/.claude-lent" }, "s-move",
      fleet({ lentReserve: { ok: false, why: "keeps 35% of its week for its owner (35% left, green)" }, calls }));
    expect(calls.find((c) => c.args[0] === "select")!.args).toEqual(["select", "--provider", "claude", "--exclude", "lent"]);
    expect(out.overrides).toEqual({ ULTRATERM_PROVIDER_ACCOUNT: "primary", CLAUDE_CONFIG_DIR: undefined, PI_CLAUDE_CODE_CONFIG_DIR: undefined });
    expect(out.notice).toBe("Claude (Lent) keeps 35% of its week for its owner (35% left, green); this session continues on Claude 1.");
    expect(out.notice).not.toMatch(/\n/);
  });

  it("points the session at the selected account's own config folder", async () => {
    const out = await resolveRequestAccount({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, "s-folder",
      fleet({ lentReserve: { ok: false, why: "x" }, select: { ok: true, account: second } }));
    expect(out.overrides).toEqual({ ULTRATERM_PROVIDER_ACCOUNT: "b", CLAUDE_CONFIG_DIR: "/home/x/.claude-b", PI_CLAUDE_CODE_CONFIG_DIR: undefined });
  });

  it("treats an unreadable usage the same way", async () => {
    const out = await resolveRequestAccount({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, "s-unknown",
      fleet({ lentReserve: { ok: false, remaining: null, why: "no current weekly usage reading, so its owner's reserve cannot be checked" } }));
    expect(out.overrides?.ULTRATERM_PROVIDER_ACCOUNT).toBe("primary");
    expect(out.notice).toMatch(/no current weekly usage reading/);
  });

  it("stays on the new account for the rest of the session without asking to leave it again", async () => {
    const calls: Call[] = [];
    const router = fleet({ lentReserve: { ok: false, why: "x" }, calls });
    await resolveRequestAccount({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, "s-sticky", router);
    calls.length = 0;
    const again = await resolveRequestAccount({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, "s-sticky", router);
    expect(again.overrides?.ULTRATERM_PROVIDER_ACCOUNT).toBe("primary");
    expect(again.notice).toBeUndefined();
    expect(calls.some((c) => c.args[0] === "select")).toBe(false);
    forgetSessionAccount("s-sticky");
  });

  it("skips a selected account whose own reserve is also reached, then names every cause when none is left", async () => {
    let picks = 0;
    const router: RouterCall = async (args) => {
      if (args[0] === "status") return { providers: { claude: { accounts: [
        { id: "lent", label: "Claude (Lent)", reserve: { ok: false, why: "keeps 35%" } },
        { ...own, label: "Claude 1", reserve: { ok: false, why: "keeps 10% for another owner" } } ] } } };
      picks++;
      return picks === 1 ? { ok: true, account: own }
        : { ok: false, error: "no Claude account can take a launch now (Claude 2: cooling down); queued, not failed" };
    };
    const error = await resolveRequestAccount({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, "s-none", router).catch((e) => e);
    expect(error).toBeInstanceOf(AccountReserveError);
    expect(error.message).toMatch(/Claude \(Lent\) keeps 35%/);
    expect(error.message).toMatch(/Claude 1 keeps 10% for another owner/);
    expect(error.message).toMatch(/Claude 2: cooling down/);
    expect(error.message).toMatch(/quota exceeded/);
  });

  it("does nothing for sessions without a named account, and fails closed when the router cannot answer", async () => {
    expect((await resolveRequestAccount({}, "s-none2", fleet({ lentReserve: { ok: false } }))).overrides).toBeUndefined();
    const broken: RouterCall = async () => { throw new Error("router timed out"); };
    await expect(resolveRequestAccount({ ULTRATERM_PROVIDER_ACCOUNT: "lent" }, "s-broken", broken)).rejects.toThrow(/could not be checked for lent/);
  });
});

describe("router call robustness", () => {
  const env = { ULTRATERM_PROVIDER_ACCOUNT: "lent" };
  const okStatus = { providers: { claude: { accounts: [{ id: "lent", reserve: { ok: true } }] } } };

  it("retries a failed status read once and then succeeds", async () => {
    let n = 0;
    const flaky: RouterCall = async () => { if (n++ === 0) throw new Error("account router status timed out after 20s"); return okStatus; };
    await expect(assertAccountReserve(env, flaky)).resolves.toBeUndefined();
    expect(n).toBe(2);
    n = 0;
    await expect(resolveRequestAccount(env, undefined, flaky)).resolves.toEqual({ overrides: undefined });
    expect(n).toBe(2);
  });

  it("fails closed after the single retry, naming the cause", async () => {
    let n = 0;
    const dead: RouterCall = async () => { n++; throw new Error("account router status timed out after 20s (killed by SIGTERM); no JSON output"); };
    await expect(assertAccountReserve(env, dead)).rejects.toThrow(/could not be checked for lent: account router status timed out after 20s/);
    expect(n).toBe(2);
  });

  it("treats a router refusal as unreadable, never as an unreserved account", async () => {
    let n = 0;
    const busy: RouterCall = async () => { n++; return { ok: false, error: "the account state lock was busy for 6s" }; };
    await expect(assertAccountReserve(env, busy)).rejects.toThrow(/could not be checked for lent: account router status refused: the account state lock was busy/);
    expect(n).toBe(2);
    n = 0;
    await expect(resolveRequestAccount(env, undefined, busy)).rejects.toThrow(/could not be checked for lent/);
    expect(n).toBe(2);
  });

  it("never retries ingest", async () => {
    let n = 0;
    const dead: RouterCall = async () => { n++; throw new Error("boom"); };
    const out = await reportRateLimit(env, info, undefined, dead);
    expect(out).toMatch(/not recorded: boom/);
    expect(n).toBe(1);
  });

  it("never retries select", async () => {
    const calls: string[] = [];
    const call: RouterCall = async (args) => {
      calls.push(args[0]);
      if (args[0] === "status") return { providers: { claude: { accounts: [{ id: "lent", reserve: { ok: false, why: "low" } }] } } };
      throw new Error("select died");
    };
    await expect(resolveRequestAccount(env, undefined, call)).rejects.toThrow(/select died/);
    expect(calls.filter((c) => c === "select")).toHaveLength(1);
  });

  function script(body: string): string {
    const path = join(mkdtempSync(join(tmpdir(), "router-")), "router.sh");
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  it("real router: a slow but answering router succeeds", async () => {
    const path = script(`sleep 1; echo '${JSON.stringify(okStatus)}'`);
    await expect(assertAccountReserve({ ...env, ULTRATERM_ACCOUNT_ROUTER: path, ULTRATERM_ACCOUNT_ROUTER_TIMEOUT_MS: "5000" })).resolves.toBeUndefined();
  });

  it("real router: a killed router is reported as timed out with SIGTERM", async () => {
    const path = script("exec sleep 30");
    const error = await assertAccountReserve({ ...env, ULTRATERM_ACCOUNT_ROUTER: path, ULTRATERM_ACCOUNT_ROUTER_TIMEOUT_MS: "1000" }).catch((e) => e);
    expect(String(error.message)).toMatch(/could not be checked for lent: account router status timed out after 1(\.\d)?s \(killed by SIGTERM\); no JSON output/);
  }, 15_000);

  it("real router: exit code and stderr are named", async () => {
    const path = script("echo 'lock busy' >&2; exit 3");
    const error = await assertAccountReserve({ ...env, ULTRATERM_ACCOUNT_ROUTER: path }).catch((e) => e);
    expect(String(error.message)).toMatch(/account router status exited with code 3; no JSON output; stderr: lock busy/);
  });
});

describe("resolving account id from CLAUDE_CONFIG_DIR via operator registry", () => {
  function setupRegistry(entries: unknown[]) {
    const home = mkdtempSync(join(tmpdir(), "acct-reg-"));
    const cfgDir = join(home, ".config", "ultraterm");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "claude-accounts.json"), JSON.stringify(entries), "utf8");
    return home;
  }

  it("resolves CLAUDE_CONFIG_DIR when ULTRATERM_PROVIDER_ACCOUNT is unset, enforcing reserve and reporting rate limits", async () => {
    const home = setupRegistry([
      { id: "own", configDir: "~/.claude" },
      { id: "lent", configDir: "~/.claude-lent", reserve: { floorPercent: 20 } },
    ]);
    const lentDir = join(home, ".claude-lent");
    const env = { HOME: home, CLAUDE_CONFIG_DIR: lentDir };
    expect(reservedAccountId(env)).toBe("lent");

    const calls: Array<{ args: string[]; stdin?: string }> = [];
    await expect(assertAccountReserve(env, router({ ok: false, why: "at floor" }))).rejects.toBeInstanceOf(AccountReserveError);
    expect(await reportRateLimit(env, info, "0b8a2f8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b", router({ ok: true }, calls))).toBeUndefined();
    expect(calls[0].args).toEqual(["ingest", "--provider", "claude", "--account", "lent"]);
  });

  it("overrides a stale inherited ULTRATERM_PROVIDER_ACCOUNT when CLAUDE_CONFIG_DIR points to another configured account", async () => {
    const home = setupRegistry([
      { id: "own", configDir: "~/.claude" },
      { id: "lent", configDir: "~/.claude-lent", reserve: { floorPercent: 20 } },
    ]);
    const env = { HOME: home, ULTRATERM_PROVIDER_ACCOUNT: "own", CLAUDE_CONFIG_DIR: `${join(home, ".claude-lent")}/` };
    expect(reservedAccountId(env)).toBe("lent");
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    await reportRateLimit(env, info, undefined, router({ ok: true }, calls));
    expect(calls[0].args).toEqual(["ingest", "--provider", "claude", "--account", "lent"]);
  });

  it("prefers PI_CLAUDE_CODE_CONFIG_DIR over CLAUDE_CONFIG_DIR and resolves symlinks", () => {
    const home = setupRegistry([
      { id: "own", configDir: "~/.claude" },
      { id: "lent", configDir: "~/.claude-lent", reserve: { floorPercent: 20 } },
    ]);
    const realDir = join(home, ".claude-lent");
    const linkDir = join(home, "lent-link");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);
    expect(reservedAccountId({ HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), PI_CLAUDE_CODE_CONFIG_DIR: linkDir })).toBe("lent");
  });

  it("reports default ~/.claude usage without requiring ULTRATERM_PROVIDER_ACCOUNT, and enforces reserve if declared", async () => {
    const homeUnreserved = setupRegistry([{ id: "own", configDir: "~/.claude" }]);
    expect(reservedAccountId({ HOME: homeUnreserved })).toBeUndefined();
    expect(reservedAccountId({ HOME: homeUnreserved }, { includeUnreservedDefault: true })).toBe("own");

    const calls: Array<{ args: string[]; stdin?: string }> = [];
    await reportRateLimit({ HOME: homeUnreserved }, info, undefined, router({ ok: true }, calls));
    expect(calls[0].args).toEqual(["ingest", "--provider", "claude", "--account", "own"]);

    const homeReserved = setupRegistry([{ id: "own", configDir: "~/.claude", reserve: { floorPercent: 15 } }]);
    expect(reservedAccountId({ HOME: homeReserved })).toBe("own");
  });
});
