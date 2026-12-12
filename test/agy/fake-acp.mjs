#!/usr/bin/env node
// Fake `agy acp`: JSON-RPC 2.0 over stdio, with real HTTP MCP tools/call round trips to the bridge.
// A tools/call stays parked while Pi runs its own tool loop; only Pi's toolResult lets this ACP turn continue.
// Scenarios: success | tool | parallel | missing | cancel | tool-cancel | tool-drop | tool-drop-late | permission | auth |
// prompt-auth | no-acp-help | error-banner | thinking-400 | later-error-banner (from the second prompt on) |
// warning-reply (a real reply with usage) | tool-warning (a tool turn, no usage).
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const scenario = process.env.FAKE_ACP_SCENARIO || "success";
const log = (event) => { if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(event) + "\n"); };
log({ event: "argv", args });

// The same fake stands in for headless agy, so auto-transport fallback can be exercised with one binary.
if (args[0] !== "acp") {
  if (!process.env.FAKE_ACP_HEADLESS_BIN) { process.stderr.write("no headless fake configured\n"); process.exit(3); }
  await import(pathToFileURL(process.env.FAKE_ACP_HEADLESS_BIN).href);
  process.exit(0);
}
if (args[1] === "--help") {
  if (scenario === "no-acp-help") { process.stderr.write("unrecognized command: acp\n"); process.exit(2); }
  if (scenario === "slow-acp-help" || scenario === "slow-once-acp-help") {
    const { existsSync, writeFileSync } = await import("node:fs");
    const mark = `${process.env.FAKE_ACP_LOG}.slow-help`;
    if (scenario === "slow-acp-help" || !existsSync(mark)) { writeFileSync(mark, "1"); await new Promise((r) => setTimeout(r, 5000)); }
  }
  process.stdout.write("agy acp: Agent Client Protocol server\n  --process-per-session\n  --disable-telemetry\n");
  process.exit(0);
}

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const OPTIONS = [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-x-high", options: [{ value: "gemini-x-high", name: "Gemini X (High)" }, { value: "gemini-x-low", name: "Gemini X (Low)" }, { value: "claude-y", name: "Claude Y" }] },
  { id: "thought_level", name: "Thinking level", category: "thought_level", type: "select", currentValue: "Medium", options: ["Low", "Medium", "High", "Extra", "Max"].map((v) => ({ value: v, name: v })) },
];
let mcpId = 100;
const headersFor = (headers) => Object.fromEntries(headers.map((h) => [h.name, h.value]));

async function mcpJson(server, method, params) {
  const response = await fetch(server.url, { method: "POST", headers: headersFor(server.headers), body: JSON.stringify({ jsonrpc: "2.0", id: ++mcpId, method, params }) });
  return await response.json();
}

/** Streamable HTTP tools/call: headers arrive immediately, keepalive comments arrive while parked. */
async function mcpCall(server, name, arguments_) {
  const id = ++mcpId;
  const response = await fetch(server.url, {
    method: "POST",
    headers: headersFor(server.headers),
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: arguments_ } }),
  });
  log({ event: "mcp/call-headers", status: response.status, contentType: response.headers.get("content-type") });
  if (!response.ok || !response.body) return { error: `HTTP ${response.status}` };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let reply;
  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
    let at;
    while ((at = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data:")) continue; // ': keepalive' frames are deliberately ignored
        try {
          const message = JSON.parse(line.slice(5).trim());
          if (message.id === id) reply = message;
        } catch { /* ignore malformed frame */ }
      }
    }
    if (done) break;
  }
  return reply?.result ? { result: reply.result } : { error: reply?.error ?? "no MCP reply" };
}

/** Streamable HTTP tools/call the client abandons: headers arrive, then the socket closes (its own deadline). */
async function mcpCallDropped(server, name, arguments_, waitMs = 0) {
  const id = ++mcpId;
  const controller = new AbortController();
  const response = await fetch(server.url, {
    method: "POST",
    headers: headersFor(server.headers),
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: arguments_ } }),
    signal: controller.signal,
  });
  log({ event: "mcp/call-headers", status: response.status, contentType: response.headers.get("content-type") });
  if (!response.ok || !response.body) return { error: `HTTP ${response.status}` };
  if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
  controller.abort(); // the client's deadline expired: close the socket
  log({ event: "mcp/drop", name });
  return { error: "client deadline" };
}

const cancelled = [];
let answeredPermission;
let server;
let promptCount = 0;

async function handle(message) {
  const { method, params, id } = message;
  if (id === 900 && !method) { log({ ...message }); answeredPermission?.(message); return; } // Pi's answer to session/request_permission
  if (method === "initialize") {
    log({ event: "initialize", params });
    if (scenario === "auth") { send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }); return; }
    send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    return;
  }
  if (method === "session/new") {
    server = params.mcpServers?.[0];
    log({ event: "session/new", params: { cwd: params.cwd, mcpServers: server ? [{ type: server.type, name: server.name, url: server.url, auth: server.headers?.find((h) => h.name === "Authorization")?.value }] : [] } });
    const list = await mcpJson(server, "tools/list", {});
    log({ event: "mcp/tools/list", result: list.result?.tools?.map((t) => t.name) ?? list.error });
    send({ jsonrpc: "2.0", id, result: { sessionId: "acp-session-1", configOptions: scenario === "missing-model-option" ? OPTIONS.filter((o) => o.id !== "model") : OPTIONS } });
    return;
  }
  if (method === "session/set_config_option") {
    log({ event: "config", configId: params.configId, value: params.value });
    send({ jsonrpc: "2.0", id, result: { configOptions: OPTIONS } });
    return;
  }
  if (method === "session/prompt") {
    log({ event: "prompt", count: ++promptCount, params });
    if (scenario === "prompt-auth") { send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }); return; }
    if (scenario === "hang") { return; }
    if (scenario === "slow-stream") {
      const chunk = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update } });
      for (const piece of ["step 1 ", "step 2 ", "step 3 ", "step 4 ", "step 5 ", "done."]) {
        await new Promise((r) => setTimeout(r, 70));
        chunk({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: piece } });
      }
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }
    const chunk = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update } });
    if (scenario === "tool-drop") {
      // The MCP client gives up after Pi has received the toolUse block. agy waits until Pi cancels the turn.
      chunk({ sessionUpdate: "tool_call", toolCallId: "call_1", title: "pi_read", name: "pi_read", status: "pending" });
      await mcpCallDropped(server, "pi_read", { path: "/tmp/agy-acp-fixture.txt" }, 120);
      await new Promise((resolve) => cancelled.push(resolve));
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      return;
    }
    if (scenario === "tool-drop-late") {
      // First call succeeds so Pi enters the second step waiting on ACP; then a second call drops immediately while waiting.
      chunk({ sessionUpdate: "tool_call", toolCallId: "call_1", title: "pi_read", name: "pi_read", status: "pending" });
      await mcpCall(server, "pi_read", { path: "/tmp/agy-acp-fixture.txt" });
      chunk({ sessionUpdate: "tool_call", toolCallId: "call_2", title: "pi_read", name: "pi_read", status: "pending" });
      await mcpCallDropped(server, "pi_read", { path: "/tmp/agy-acp-fixture.txt" }, 0);
      await new Promise((resolve) => cancelled.push(resolve));
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      return;
    }
    if (scenario === "thinking-400") {
      // Thinking and usage run before the provider rejects the request: still a failure, not an answer.
      chunk({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking about the request" } });
      chunk({ sessionUpdate: "usage_update", used: 70000, size: 123456, inputTokens: 70000, outputTokens: 300, totalTokens: 70000 });
      chunk({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument." } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }
    if (scenario === "error-banner" || (scenario === "later-error-banner" && promptCount > 1)) {
      // A broken executor reported as ordinary assistant text with zero usage and a normal end_turn.
      chunk({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\n" } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }
    if (scenario === "warning-reply" || scenario === "tool-warning") {
      // A genuine answer that starts with a warning sign: it used tokens, or it ran a tool.
      if (scenario === "tool-warning") await mcpCall(server, "pi_read", { path: "/tmp/agy-acp-fixture.txt" });
      else chunk({ sessionUpdate: "usage_update", used: 900, size: 123456 });
      chunk({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Two tests fail on main." } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }
    chunk({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking about " } });
    chunk({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "the request" } });

    const withTools = ["tool", "parallel", "missing", "tool-cancel", "permission"].includes(scenario);
    if (withTools) {
      const calls = scenario === "parallel"
        ? [{ id: "call_1", name: "pi_read", args: { path: "/tmp/agy-acp-fixture.txt" } }, { id: "call_2", name: "pi_write", args: { path: "/tmp/agy-acp-out.txt", content: "written" } }]
        : [{ id: "call_1", name: "pi_read", args: { path: "/tmp/agy-acp-fixture.txt" } }];
      const replies = await Promise.all(calls.map(async (call) => {
        chunk({ sessionUpdate: "tool_call", toolCallId: call.id, title: call.name, name: call.name, status: "pending" });
        const reply = await mcpCall(server, call.name, call.args);
        log({ event: "mcp/tools/call", name: call.name, ...reply });
        chunk({ sessionUpdate: "tool_call_update", toolCallId: call.id, status: "completed", content: [{ type: "content", content: { type: "text", text: JSON.stringify(reply) } }] });
        return reply;
      }));
      if (scenario === "missing") chunk({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "the answer despite a missing result." } });
      else if (scenario === "parallel") chunk({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Both done." } });
      else chunk({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Here is " } });
      if (replies.some((r) => r.error || r.result?.isError) && scenario !== "missing") chunk({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "An error was reported. " } });
    } else {
      chunk({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Here is " } });
    }
    chunk({ sessionUpdate: "usage_update", used: 70000, size: 123456, inputTokens: 70000, outputTokens: 300, cacheReadTokens: 20000, totalTokens: 70000 });
    chunk({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: withTools && scenario !== "missing" && scenario !== "parallel" ? "the answer." : scenario === "parallel" ? "" : scenario === "missing" ? "" : "the answer." } });

    if (scenario === "permission") {
      const answer = new Promise((resolve) => { answeredPermission = resolve; });
      send({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: params.sessionId, toolCall: { toolCallId: "call_1", title: "read a file", name: "pi_read" }, options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }] } });
      await answer;
    }
    if (scenario === "cancel" || scenario === "tool-cancel") {
      await new Promise((resolve) => cancelled.push(resolve));
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }
  if (method === "session/cancel") { log({ event: "cancel", params }); cancelled.splice(0).forEach((resolve) => resolve()); return; }
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
}

let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  pending += chunk;
  let at;
  while ((at = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, at).trim();
    pending = pending.slice(at + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    void handle(message);
  }
});
process.stdin.on("end", () => process.exit(0));
