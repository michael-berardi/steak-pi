import { getEventListeners } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearModelCache } from "../../extensions/agy/models.ts";
import { AcpSession, resetAcpSessions, setAcpPermissionHandler } from "../../extensions/agy/acp/session.ts";
import { constantTimeEqual, startMcpBridge } from "../../extensions/agy/acp/mcp-bridge.ts";
import { acpModelSelection, effortForAcp, learnedContextWindows, normalizeAcpUsage, readAgyTranscriptUsageDelta } from "../../extensions/agy/acp/options.ts";
import { forgetInProcessProbes, MODELS_CACHE_ENV, readCachedContextWindows, recordLearnedContextWindow, resolveAgyBinary } from "../../extensions/agy/probe-cache.ts";
import { toPiModel } from "../../extensions/agy/models.ts";
import { acpLogs, clearAcpLog, forgetAcpProbes, probeAcpSupport, probeAcpSupportDetailed, resolveTransport, setAcpLog } from "../../extensions/agy/acp/transport.ts";
import { streamAgyAcp } from "../../extensions/agy/acp/stream.ts";
import { normalizeContext } from "@earendil-works/pi-ai";
import agyExtension from "../../extensions/agy/index.ts";

const FAKE = new URL("./fake-acp.mjs", import.meta.url).pathname;
const HEADLESS_FAKE = new URL("./fake-agy.mjs", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "agy-acp-test-"));
const log = join(dir, "acp.log");
const saved = { ...process.env };

const entries = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });
const TOOLS = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const ctx = (...messages: unknown[]) => normalizeContext({ messages: messages as never, tools: TOOLS as never }) as never;
const model = () => ({ id: "gemini-x-high", api: "agy-stream-json", provider: "agy", contextWindow: 200_000, maxTokens: 64_000 }) as any;
const waitFor = async (cond: () => boolean, ms = 6000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  if (!cond()) throw new Error("timed out waiting for fixture");
};
const permissionAnswers: string[] = [];

beforeEach(() => {
  clearModelCache(); forgetAcpProbes(); resetAcpSessionsForTest(); clearAcpLog(); logs.length = 0;
  writeFileSync(log, "");
  permissionAnswers.length = 0;
  Object.assign(process.env, {
    STEAK_PI_AGY_BIN: FAKE, FAKE_ACP_LOG: log, FAKE_ACP_HEADLESS_BIN: HEADLESS_FAKE,
    FAKE_AGY_LOG: log, FAKE_AGY_SCENARIO: "success", STEAK_PI_AGY_TRANSPORT: "acp",
  });
  delete process.env.FAKE_ACP_SCENARIO; delete process.env.STEAK_DSH_AGY_TRANSPORT;
  setAcpPermissionHandler(async (request) => { permissionAnswers.push(request.title); return request.options.find((o) => o.kind === "allow_once")?.optionId; });
  setAcpLog((message) => { logs.push(message); });
});
const logs: string[] = [];
afterEach(async () => { await resetAcpSessions(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
// Synchronous reset for beforeEach (the async one also closes the HTTP bridge).
function resetAcpSessionsForTest() { void resetAcpSessions(); }

async function collect(modelToUse = model(), messages: unknown[] = [user("hello")], options: Record<string, unknown> = {}) {
  const events: any[] = [];
  for await (const event of streamAgyAcp(modelToUse, ctx(...messages), options as never)) events.push(event);
  let message: any = (events.at(-1) as any)?.message ?? (events.at(-1) as any)?.error;
  if (message?.stopReason === "toolUse") {
    const calls = message.content.filter((block: any) => block.type === "toolCall");
    const results = calls.map((block: any) => ({ role: "toolResult" as const, toolCallId: block.id, toolName: block.name, content: [{ type: "text" as const, text: "file contents" }], isError: false, timestamp: 3 }));
    for await (const event of streamAgyAcp(modelToUse, ctx(...messages, message, ...results), options as never)) events.push(event);
    message = (events.at(-1) as any)?.message ?? (events.at(-1) as any)?.error;
  }
  return { events, message };
}

describe("ACP transport and bridge", () => {
  it("selects acp/headless/auto from either env var and names a bad value", () => {
    expect(resolveTransport({})).toBe("auto");
    expect(resolveTransport({ STEAK_PI_AGY_TRANSPORT: "acp", STEAK_DSH_AGY_TRANSPORT: "headless" })).toBe("headless");
    delete process.env.STEAK_DSH_AGY_TRANSPORT;
    for (const value of ["acp", "headless", "auto"]) expect(resolveTransport({ STEAK_PI_AGY_TRANSPORT: value })).toBe(value);
    expect(() => resolveTransport({ STEAK_PI_AGY_TRANSPORT: "yolo" })).toThrow(/STEAK_PI_AGY_TRANSPORT/);
  });
  it("binds the MCP bridge to loopback only, checks a random token in constant time, and closes it", async () => {
    const bridge = await startMcpBridge({ list: () => [], call: async () => ({ content: [], details: {} }) });
    expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(bridge.token.length).toBeGreaterThan(30);
    expect((bridge.address() as any).address).toBe("127.0.0.1");
    expect(constantTimeEqual(bridge.token, bridge.token)).toBe(true);
    expect(constantTimeEqual(bridge.token, `${bridge.token}x`)).toBe(false);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const send = (authorization: string) => fetch(bridge.url, { method: "POST", headers: { authorization, "content-type": "application/json" }, body });
    expect((await send("Bearer wrong-token")).status).toBe(401);
    const ok = await send(`Bearer ${bridge.token}`);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).result.tools).toEqual([]);
    await bridge.close();
    await expect(fetch(bridge.url, { method: "POST", headers: { authorization: `Bearer ${bridge.token}` }, body })).rejects.toThrow();
  });
  it("spawns one long-lived agy acp child with the documented flags and an HTTP MCP bridge", async () => {
    const session = await AcpSession.create({ bin: FAKE, cwd: process.cwd(), env: process.env, tools: TOOLS });
    const argv = entries().find((e) => e.event === "argv")?.args as string[];
    expect(argv.slice(0, 2)).toEqual(["acp", "--process-per-session"]);
    expect(argv).toContain("--disable-telemetry");
    expect(argv).not.toContain("--dangerously-skip-permissions");
    expect(argv).not.toContain("--gemini-dir");
    expect(argv.join(" ")).not.toContain("credential");
    const created = entries().find((e) => e.event === "session/new");
    const server = created.params.mcpServers[0];
    expect(server.type).toBe("http");
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(server.auth).toMatch(/^Bearer /);
    expect(entries().find((e) => e.event === "mcp/tools/list").result).toEqual(["pi_read"]);
    await session.close();
  });
});

describe("an ACP turn", () => {
  it("streams thinking and text as Pi events, parks the tool call for Pi, and learns window/efforts", async () => {
    process.env.FAKE_ACP_SCENARIO = "tool";
    const m = model();
    const { events, message } = await collect(m, [user("hello")], { reasoning: "high" });
    expect(events.filter((e) => e.type === "thinking_delta").map((e) => e.delta)).toEqual(["thinking about ", "the request"]);
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.delta)).toEqual(["Here is ", "the answer."]);
    expect(message.stopReason).toBe("stop");
    expect(events.some((e) => e.type === "toolcall_start")).toBe(true);
    expect(entries().filter((e) => e.event === "mcp/tools/call")).toHaveLength(1);
    expect(entries().filter((e) => e.event === "prompt")).toHaveLength(1);
    expect(m.contextWindow).toBe(123456);
    expect(m.thinkingLevelMap).toMatchObject({ low: "Low", medium: "Medium", high: "High", xhigh: "Extra", max: "Max" });
    // ACP's prompt buckets are cumulative across steps; scale them to single-call occupancy.
    expect(message.usage).toMatchObject({ totalTokens: 70000, output: 300, cacheRead: 15555, input: 54445 });
    expect(entries().filter((e) => e.event === "config").map((e) => [e.configId, e.value])).toContainEqual(["thought_level", "High"]);
  });
  it("selects a model only if it is in the server's model option list", async () => {
    const m = model(); m.id = "gemini-x-low";
    await collect(m);
    expect(entries().filter((e) => e.event === "config").map((e) => [e.configId, e.value])).toContainEqual(["model", "gemini-x-low"]);
  });
  it("maps a listed effort variant (claude-y-high) to the session's base model plus its effort (2026-12-11)", async () => {
    expect(acpModelSelection("claude-opus-5-5-high", ["gemini-4-neon", "claude-opus-5-5"])).toEqual({ model: "claude-opus-5-5", effort: "high" });
    expect(acpModelSelection("gemini-4-neon", ["gemini-4-neon"])).toEqual({ model: "gemini-4-neon" });
    expect(acpModelSelection("nope-high", ["gemini-4-neon"])).toBeUndefined();
    const m = model(); m.id = "claude-y-high";
    await collect(m, [user("hello")], { reasoning: "high" });
    const configs = entries().filter((e) => e.event === "config").map((e) => [e.configId, e.value]);
    expect(configs).toContainEqual(["model", "claude-y"]);
    expect(configs).toContainEqual(["thought_level", "High"]);
  });
  it("refuses a model the session does not offer instead of running on the default model", async () => {
    const m = model(); m.id = "claude-z-high";
    const { message } = await collect(m);
    expect(message.stopReason).toBe("error");
    expect(String(message.errorMessage)).toMatch(/no model claude-z-high/);
    expect(entries().filter((e) => e.event === "prompt")).toHaveLength(0);
  });
  it("does not charge a default model when a session has no model selector", async () => {
    process.env.FAKE_ACP_SCENARIO = "missing-model-option";
    const m = model(); m.id = "claude-y-high";
    const { message } = await collect(m);
    expect(message.stopReason).toBe("error");
    expect(String(message.errorMessage)).toMatch(/no model claude-y-high.*offered: none/);
    expect(entries().filter((e) => e.event === "prompt")).toHaveLength(0);
  });
  it("uses the server's real effort values instead of inventing levels", () => {
    const options = [{ id: "thought_level", name: "Thinking level", category: "thought_level", type: "select", currentValue: "Medium", options: ["Low", "Medium", "High", "Extra", "Max"].map((value) => ({ value, name: value })) }];
    expect(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((level) => effortForAcp(level, options))).toEqual(["Low", "Low", "Low", "Medium", "High", "Extra", "Max"]);
    expect(normalizeAcpUsage({ inputTokens: 90, cacheReadTokens: 10, outputTokens: 5, totalTokens: 50 })).toMatchObject({ input: 45, cacheRead: 5, totalTokens: 50, output: 5 });
  });
  it("answers an agy permission request through the host's approval path", async () => {
    process.env.FAKE_ACP_SCENARIO = "permission";
    const { message } = await collect();
    expect(message.stopReason).toBe("stop");
    expect(permissionAnswers).toEqual(["read a file"]);
    expect(entries().filter((e) => e.id === 900), JSON.stringify(entries())).toContainEqual(expect.objectContaining({ result: { outcome: { outcome: "selected", optionId: "allow-once" } } }));
  });
  it("cancels the ACP turn with session/cancel and reports an aborted stream", async () => {
    process.env.FAKE_ACP_SCENARIO = "cancel";
    const controller = new AbortController();
    const events: any[] = [];
    const stream = streamAgyAcp(model(), ctx(user("go")), { signal: controller.signal } as never);
    await waitFor(() => entries().some((e) => e.event === "prompt"));
    controller.abort();
    for await (const event of stream) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
    await waitFor(() => entries().some((e) => e.event === "cancel"));
    expect(entries().some((e) => e.event === "cancel")).toBe(true);
  });
});

describe("errors and fallback", () => {
  it("names a -32000 authentication error and never silently falls back in acp mode", async () => {
    process.env.FAKE_ACP_SCENARIO = "auth";
    const { message } = await collect();
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("not signed in");
    expect(entries().filter((e) => e.event === "argv").every((e) => e.args[0] === "acp")).toBe(true);
    expect(logs.join(" ")).not.toMatch(/falling back/i);
  });
  it("names a missing agy binary with the official install command", async () => {
    process.env.STEAK_PI_AGY_BIN = join(dir, "does-not-exist");
    const { message } = await collect();
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("install.sh");
  });
  it("names a zero-usage warning banner as an executor error and recycles the poisoned session", async () => {
    process.env.FAKE_ACP_SCENARIO = "error-banner";
    const controller = new AbortController();
    const first = await collect(model(), [user("go")], { signal: controller.signal });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(first.message.stopReason).toBe("error");
    expect(first.message.errorMessage).toContain("could not construct an executor");
    expect(first.message.errorMessage).toContain("plan model not specified");
    // The banner is the error, not a reply: the failed message must not replay it to the fresh session.
    expect(first.message.content).toEqual([]);
    const sessionsBefore = entries().filter((e) => e.event === "session/new").length;
    delete process.env.FAKE_ACP_SCENARIO;
    const resumed = await collect(model(), [user("go"), first.message, user("recover")]);
    expect(resumed.message.stopReason).toBe("stop");
    expect(entries().filter((e) => e.event === "session/new").length).toBe(sessionsBefore + 1);
    const prompts = entries().filter((e) => e.event === "prompt").map((e) => e.params.prompt[0].text);
    expect(prompts.at(-1)).toContain("recover");
    expect(prompts.at(-1)).not.toContain("failed to construct executor");
  });
  it("names the banner on a later turn too, when the session's earlier usage is all that is left to report", async () => {
    process.env.FAKE_ACP_SCENARIO = "later-error-banner";
    const first = await collect(model(), [user("go")]);
    expect(first.message.stopReason).toBe("stop");
    expect(first.message.usage.totalTokens).toBeGreaterThan(0);
    const second = await collect(model(), [user("go"), first.message, user("again")]);
    expect(second.message.stopReason).toBe("error");
    expect(second.message.errorMessage).toContain("plan model not specified");
  });
  it.each(["warning-reply", "tool-warning"])("keeps a genuine reply that starts with a warning sign (%s)", async (scenario) => {
    process.env.FAKE_ACP_SCENARIO = scenario;
    const { message } = await collect(model(), [user("go")]);
    expect(message.errorMessage).toBeUndefined();
    expect(message.stopReason).toBe("stop");
    expect(message.content.at(-1).text).toBe("⚠ Two tests fail on main.");
  });
  it("auto mode falls back to headless with a logged reason when agy acp --help fails", async () => {
    process.env.FAKE_ACP_SCENARIO = "no-acp-help";
    process.env.STEAK_PI_AGY_TRANSPORT = "auto";
    const { message } = await collect();
    expect(message.stopReason).toBe("stop");
    expect(message.content[0].text).toContain("Git rebase");
    expect(entries().some((e) => e.event === "argv" && e.args[0] === "--input-format")).toBe(true);
    expect(logs.join(" ")).toMatch(/ACP unavailable \(installed agy .* does not support ACP .*unrecognized command: acp.*\); falling back to headless/i);
  });
  it("auto mode falls back with a logged reason when ACP initialize fails", async () => {
    process.env.FAKE_ACP_SCENARIO = "auth";
    process.env.STEAK_PI_AGY_TRANSPORT = "auto";
    const { message } = await collect();
    expect(message.stopReason).toBe("stop");
    expect(logs.join(" ")).toMatch(/ACP initialize failed.*Authentication required/i);
    expect(entries().some((e) => e.event === "argv" && e.args[0] === "--input-format")).toBe(true);
  });
  it("probes agy acp --help without passing credentials or installing anything", async () => {
    expect(await probeAcpSupport({ bin: FAKE, env: process.env })).toBe(true);
    process.env.FAKE_ACP_SCENARIO = "no-acp-help";
    expect(await probeAcpSupport({ bin: FAKE, env: process.env, force: true })).toBe(false);
  });
  it("retries a timed-out ACP probe once instead of dropping a busy machine to headless", async () => {
    forgetAcpProbes();
    process.env.FAKE_ACP_SCENARIO = "slow-once-acp-help";
    const probe = await probeAcpSupportDetailed({ bin: FAKE, env: process.env, force: true, timeoutMs: 300, retryTimeoutMs: 4000 });
    expect(probe.supported).toBe(true);
    expect(logs.join(" ")).toMatch(/timed out after 0.3 s.*retrying once/i);
  });
  it("names both timeouts when the ACP probe never answers", async () => {
    forgetAcpProbes();
    process.env.FAKE_ACP_SCENARIO = "slow-acp-help";
    const probe = await probeAcpSupportDetailed({ bin: FAKE, env: process.env, force: true, timeoutMs: 200, retryTimeoutMs: 300 });
    expect(probe.supported).toBe(false);
    expect(probe.supported ? "" : probe.reason).toMatch(/timed out after 0.2 s and again after 0.3 s/);
  });
  it("remembers a confirmed ACP binary so a later slow probe cannot flip the session to headless", async () => {
    forgetAcpProbes();
    expect(await probeAcpSupport({ bin: FAKE, env: process.env })).toBe(true);
    process.env.FAKE_ACP_SCENARIO = "slow-acp-help";
    const started = Date.now();
    const probe = await probeAcpSupportDetailed({ bin: FAKE, env: process.env, timeoutMs: 200, retryTimeoutMs: 300 });
    expect(probe.supported).toBe(true);
    expect(Date.now() - started).toBeLessThan(150);
  });
  it("a cancelled ACP probe is a cancellation, not a headless fallback", async () => {
    forgetAcpProbes();
    process.env.FAKE_ACP_SCENARIO = "slow-acp-help";
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const probe = await probeAcpSupportDetailed({ bin: FAKE, env: process.env, force: true, signal: controller.signal, timeoutMs: 2000, retryTimeoutMs: 2000 });
    expect(probe.supported).toBe(false);
    expect(probe.supported ? undefined : probe.error?.kind).toBe("cancelled");
  });
});

describe("session lifecycle", () => {
  it("resets the ACP session on branch/compact/start and disposes it on shutdown", async () => {
    const handlers: Record<string, (e: unknown, c: any) => any> = {};
    const uiCtx = { ui: { confirm: async () => true, notify: () => {} }, modelRegistry: { refresh: async () => {} }, getCallableTools: () => [] } as any;
    agyExtension({ registerProvider: () => {}, registerCommand: () => {}, on: (name: string, handler: any) => { handlers[name] = handler; } } as never);
    await collect();
    const first = entries().filter((e) => e.event === "argv").length;
    for (const event of ["session_start", "session_tree", "session_compact"]) await handlers[event]({}, uiCtx);
    expect(entries().filter((e) => e.event === "argv").length).toBe(first); // no child until the next turn
    await collect();
    expect(entries().filter((e) => e.event === "argv").length).toBeGreaterThan(first);
    await handlers.session_shutdown({ reason: "quit" }, uiCtx);
    // A fresh turn after shutdown creates a fresh session, proving the old child and bridge were disposed.
    await collect();
    expect(entries().filter((e) => e.event === "argv").length).toBeGreaterThan(first + 1);
    await resetAcpSessions();
  });

  it("recycles a poisoned ACP session after an abort so the next resume starts cleanly", async () => {
    process.env.FAKE_ACP_SCENARIO = "cancel";
    const controller = new AbortController();
    const events: any[] = [];
    const stream = streamAgyAcp(model(), ctx(user("go")), { signal: controller.signal } as never);
    await waitFor(() => entries().some((e) => e.event === "prompt"));
    controller.abort();
    for await (const event of stream) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
    const sessionsBefore = entries().filter((e) => e.event === "session/new").length;
    delete process.env.FAKE_ACP_SCENARIO;
    const resumed = await collect(model(), [user("resume")]);
    expect(resumed.message.stopReason).toBe("stop");
    expect(entries().filter((e) => e.event === "session/new").length).toBeGreaterThan(sessionsBefore);
    await resetAcpSessions();
  });

  it("reads incremental per-step usage from agy's local brain transcript without double-counting", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "agy-transcript-usage-"));
    const sessionId = "12345678-1234-4abc-8def-1234567890ab";
    const logsDir = join(fakeHome, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
    writeFileSync(join(fakeHome, ".keep"), "");
    // Create transcript dir and write step 1
    mkdirSync(logsDir, { recursive: true });
    const transcript = join(logsDir, "transcript.jsonl");
    writeFileSync(transcript, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", input_tokens: 41647, cache_read_tokens: 0, output_tokens: 1569 }),
    ].join("\n") + "\n");
    const cursor = { offset: 0, seenSteps: new Set<number>() };
    const first = readAgyTranscriptUsageDelta(sessionId, cursor, { HOME: fakeHome });
    expect(first).toMatchObject({ input: 41647, cacheRead: 0, output: 1569, totalTokens: 43216 });
    // Re-reading with no new lines returns undefined (no double counting).
    expect(readAgyTranscriptUsageDelta(sessionId, cursor, { HOME: fakeHome })).toBeUndefined();
    // Append step 3 and verify only the delta is returned.
    appendFileSync(transcript, JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", input_tokens: 5600, cache_read_tokens: 41648, output_tokens: 299 }) + "\n");
    const second = readAgyTranscriptUsageDelta(sessionId, cursor, { HOME: fakeHome });
    expect(second).toMatchObject({ input: 5600, cacheRead: 41648, output: 299, totalTokens: 47547 });
    // Non-UUID session ids are safely ignored.
    expect(readAgyTranscriptUsageDelta("../../../etc/passwd", { offset: 0, seenSteps: new Set() }, { HOME: fakeHome })).toBeUndefined();
  });

  it("persists learned ACP context windows in the shared probe cache for fresh processes", () => {
    const cacheFile = join(mkdtempSync(join(tmpdir(), "agy-ctx-cache-")), "models-cache.json");
    const env = { ...process.env, STEAK_PI_AGY_BIN: FAKE, [MODELS_CACHE_ENV]: cacheFile };
    const key = resolveAgyBinary(FAKE, env);
    const now = Date.now();
    writeFileSync(cacheFile, JSON.stringify({
      version: 1,
      entries: {
        [key]: { at: now, ok: true, models: [{ id: "synthetic-model", name: "Synthetic" }], failures: 0, nextProbeAt: now + 60_000 },
      },
    }) + "\n");
    recordLearnedContextWindow(key, "synthetic-model", 1_048_576, env);
    // Simulate a brand-new process with empty in-memory maps.
    learnedContextWindows.delete("synthetic-model");
    forgetInProcessProbes();
    expect(readCachedContextWindows(key, env)["synthetic-model"]).toBe(1_048_576);
    process.env[MODELS_CACHE_ENV] = cacheFile;
    expect(toPiModel({ id: "synthetic-model", name: "Synthetic" }).contextWindow).toBe(1_048_576);
  });

  it("persists learned ACP context windows even before any models probe has succeeded", () => {
    const cacheFile = join(mkdtempSync(join(tmpdir(), "agy-ctx-no-probe-")), "models-cache.json");
    const env = { ...process.env, STEAK_PI_AGY_BIN: FAKE, [MODELS_CACHE_ENV]: cacheFile };
    const key = resolveAgyBinary(FAKE, env);
    recordLearnedContextWindow(key, "cold-start-model", 1_048_576, env);
    learnedContextWindows.delete("cold-start-model");
    forgetInProcessProbes();
    expect(readCachedContextWindows(key, env)["cold-start-model"]).toBe(1_048_576);
  });

  it("keeps actively streaming ACP turns alive past the idle timeout instead of killing them by wall clock", async () => {
    process.env.FAKE_ACP_SCENARIO = "slow-stream";
    process.env.STEAK_PI_AGY_ACP_IDLE_TIMEOUT_MS = "200";
    try {
      const { message } = await collect(model(), [user("stream slowly")]);
      expect(message.stopReason).toBe("stop");
      const text = message.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
      expect(text).toBe("step 1 step 2 step 3 step 4 step 5 done.");
    } finally {
      delete process.env.STEAK_PI_AGY_ACP_IDLE_TIMEOUT_MS;
      delete process.env.FAKE_ACP_SCENARIO;
      await resetAcpSessions();
    }
  });

  it("times out a genuinely silent ACP turn after idle timeout and recycles the poisoned session", async () => {
    process.env.FAKE_ACP_SCENARIO = "hang";
    process.env.STEAK_PI_AGY_ACP_IDLE_TIMEOUT_MS = "180";
    try {
      const first = await collect(model(), [user("hang forever")]);
      expect(first.message.stopReason).toBe("error");
      expect(first.message.errorMessage).toContain("ACP prompt timed out");
      expect(first.message.errorMessage).toContain("no ACP activity within 180ms");
      const sessionsBefore = entries().filter((e) => e.event === "session/new").length;
      delete process.env.FAKE_ACP_SCENARIO;
      delete process.env.STEAK_PI_AGY_ACP_IDLE_TIMEOUT_MS;
      const resumed = await collect(model(), [user("recover")]);
      expect(resumed.message.stopReason).toBe("stop");
      expect(entries().filter((e) => e.event === "session/new").length).toBeGreaterThan(sessionsBefore);
    } finally {
      delete process.env.STEAK_PI_AGY_ACP_IDLE_TIMEOUT_MS;
      delete process.env.FAKE_ACP_SCENARIO;
      await resetAcpSessions();
    }
  });
});
