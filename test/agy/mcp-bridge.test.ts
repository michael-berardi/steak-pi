// The MCP client (agy) can time out a slow tools/call and close the HTTP socket while the call is parked. The
// bridge must unpark that call, release its response, and keep serving the next tools/call immediately.
import { describe, expect, it } from "vitest";
import {
  AGY_MCP_BASH_MAX_TIMEOUT_S,
  AGY_MCP_MAX_TEXT_BYTES,
  clampBashToolArgs,
  clampMcpTextContent,
  compactBridgeTool,
  startMcpBridge,
} from "../../extensions/agy/acp/mcp-bridge.ts";
import { imagesFromCurrentPrompt } from "../../extensions/agy/acp/stream.ts";
import { AcpToolLoop, type ParkedCall } from "../../extensions/agy/acp/tool-loop.ts";

const TOOL = { name: "read", description: "Read a file", parameters: { type: "object" } };
const toolCall = (id: number, name = "pi_read") => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
const headers = (token: string) => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });
const waitFor = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return cond();
};
const calls = (turn: { calls: Map<string, ParkedCall> }) => [...turn.calls.values()];
const allAnswered = (turn: { calls: Map<string, ParkedCall> }) => calls(turn).every((call) => call.answered);

/** Read SSE frames until `text` shows up (or the stream ends), so a test never waits on a socket that stays open. */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes(needle)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

describe("the MCP bridge when the client drops a parked tools/call", () => {
  it("unparks the call and tells the turn when the client closes the socket", async () => {
    const loop = new AcpToolLoop();
    const turn = loop.startTurn();
    loop.setTools([TOOL]);
    const dropped: string[] = [];
    loop.setDropHandler((call) => dropped.push(call.name));
    const bridge = await startMcpBridge(loop.source(), { keepAliveMs: 10 });
    try {
      const controller = new AbortController();
      const response = await fetch(bridge.url, { method: "POST", headers: headers(bridge.token), body: toolCall(1), signal: controller.signal });
      const reader = response.body!.getReader();
      await reader.read(); // headers and the first keepalive: the call is parked
      expect(calls(turn)).toHaveLength(1);
      expect(allAnswered(turn)).toBe(false);

      controller.abort(); // the client deadline expired
      expect(await waitFor(() => allAnswered(turn))).toBe(true);
      expect(calls(turn)[0]).toMatchObject({ name: "read", answered: true, dropped: true });
      expect(dropped).toEqual(["read"]);
    } finally {
      await bridge.close();
    }
  });

  it("unparks a call whose client left before the SSE response existed", async () => {
    // The drop lands while the bridge is still awaiting tools/list: `close` fires before the response is written,
    // so a listener attached only once the response exists never sees it and the call waits forever.
    const loop = new AcpToolLoop();
    const turn = loop.startTurn();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const bridge = await startMcpBridge({
      list: async () => { await gate; return [TOOL]; },
      call: loop.source().call,
    }, { keepAliveMs: 10 });
    try {
      const controller = new AbortController();
      const pending = fetch(bridge.url, { method: "POST", headers: headers(bridge.token), body: toolCall(1), signal: controller.signal }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 50));
      controller.abort();
      await new Promise((r) => setTimeout(r, 100)); // let the socket close reach the server
      release();
      await pending;
      // Either the call was never parked (the client was already gone) or it was unparked: never left waiting.
      expect(await waitFor(() => !turn.hasUnansweredCalls())).toBe(true);
      expect(calls(turn).every((call) => call.answered)).toBe(true);
    } finally {
      await bridge.close();
    }
  });

  it("serves the next tools/call immediately after a drop", async () => {
    const loop = new AcpToolLoop();
    const turn = loop.startTurn();
    loop.setTools([TOOL]);
    const bridge = await startMcpBridge(loop.source(), { keepAliveMs: 10 });
    try {
      const controller = new AbortController();
      const first = await fetch(bridge.url, { method: "POST", headers: headers(bridge.token), body: toolCall(1), signal: controller.signal });
      await first.body!.getReader().read();
      controller.abort();
      expect(await waitFor(() => allAnswered(turn))).toBe(true);

      const second = await fetch(bridge.url, { method: "POST", headers: headers(bridge.token), body: toolCall(2) });
      const reader = second.body!.getReader();
      await reader.read();
      expect(calls(turn)).toHaveLength(2);
      const next = calls(turn).find((call) => !call.answered)!;
      expect(turn.answer(next.id, { content: [{ type: "text", text: "done" }] })).toBe(true);
      expect(await readUntil(reader, "done")).toContain("done");
    } finally {
      await bridge.close();
    }
  });

  it("does not cancel the turn while another call is still parked", async () => {
    const loop = new AcpToolLoop();
    const turn = loop.startTurn();
    loop.setTools([TOOL]);
    const dropped: string[] = [];
    loop.setDropHandler((call) => dropped.push(call.id));
    const bridge = await startMcpBridge(loop.source(), { keepAliveMs: 10 });
    try {
      const controller = new AbortController();
      const first = await fetch(bridge.url, { method: "POST", headers: headers(bridge.token), body: toolCall(1), signal: controller.signal });
      await first.body!.getReader().read();
      const second = await fetch(bridge.url, { method: "POST", headers: headers(bridge.token), body: toolCall(2) });
      const reader = second.body!.getReader();
      await reader.read();
      expect(calls(turn)).toHaveLength(2);

      controller.abort();
      expect(await waitFor(() => calls(turn).filter((call) => call.dropped).length === 1)).toBe(true);
      const survivor = calls(turn).find((call) => !call.dropped)!;
      expect(survivor.answered).toBe(false);
      expect(dropped).toEqual([calls(turn).find((call) => call.dropped)!.id]);
      // The parked call that is still there answers normally.
      expect(turn.answer(survivor.id, { content: [{ type: "text", text: "kept" }] })).toBe(true);
      expect(await readUntil(reader, "kept")).toContain("kept");
    } finally {
      await bridge.close();
    }
  });

  it("rejects a call that is parked with an already-aborted signal", async () => {
    const loop = new AcpToolLoop();
    const turn = loop.startTurn();
    const controller = new AbortController();
    controller.abort();
    const parked = loop.source().call({ id: "call-1", name: "read", arguments: {}, signal: controller.signal });
    await expect(parked).rejects.toThrow();
    // Never emitted to Pi: there is nothing left to run.
    expect(calls(turn)[0]).toMatchObject({ answered: true });
    expect(turn.takePendingCalls()).toHaveLength(0);
  });
});

describe("agy MCP 10 KiB output clamp, 165 s bash timeout cap, and prompt images", () => {
  it("clamps oversized non-error MCP text below agy's 10 KiB spill cliff while keeping images and well-formed UTF-16", async () => {
    const emoji = "HEAD_MARK\n" + "🔥".repeat(4000) + "\nTAIL_MARK";
    const clamped = clampMcpTextContent([
      { type: "text", text: emoji },
      { type: "image", data: "QUJD", mimeType: "image/png" },
    ], AGY_MCP_MAX_TEXT_BYTES);
    expect(clamped).toHaveLength(2);
    expect(clamped[0].type).toBe("text");
    expect((clamped[0].text as unknown as { isWellFormed(): boolean }).isWellFormed()).toBe(true);
    expect(Buffer.byteLength(clamped[0].text!, "utf8")).toBeLessThanOrEqual(AGY_MCP_MAX_TEXT_BYTES);
    expect(AGY_MCP_MAX_TEXT_BYTES).toBeLessThan(10240);
    expect(clamped[0].text).toContain("HEAD_MARK");
    expect(clamped[0].text).toContain("TAIL_MARK");
    expect(clamped[1]).toEqual({ type: "image", data: "QUJD", mimeType: "image/png" });

    // End-to-end through startMcpBridge SSE
    const loop = new AcpToolLoop();
    const turn = loop.startTurn();
    loop.setTools([TOOL]);
    const bridge = await startMcpBridge(loop.source(), { keepAliveMs: 100 });
    try {
      const res = await fetch(bridge.url, { method: "POST", headers: headers(bridge.token), body: toolCall(10) });
      const reader = res.body!.getReader();
      await waitFor(() => calls(turn).length === 1);
      const c = calls(turn)[0];
      turn.answer(c.id, { content: [{ type: "text", text: "BEGIN\n" + "x".repeat(25_000) + "\nEND" }] });
      const ssePayload = await readUntil(reader, "\"id\":10");
      const dataLine = ssePayload.split("\n").find((l) => l.startsWith("data: "));
      expect(dataLine).toBeTruthy();
      const parsed = JSON.parse(dataLine!.slice(6));
      const outText: string = parsed.result.content[0].text;
      expect(Buffer.byteLength(outText, "utf8")).toBeLessThanOrEqual(AGY_MCP_MAX_TEXT_BYTES);
      expect(outText).toContain("BEGIN");
      expect(outText).toContain("END");
    } finally {
      await bridge.close();
    }
  });

  it("defaults and clamps pi_bash timeout below agy's 180 s MCP deadline and advertises the ceiling in tools/list", async () => {
    const bashTool = {
      name: "bash",
      description: "Execute a bash command.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command" },
          timeout: { type: "number", description: "Timeout in seconds (optional, no default timeout)" },
        },
        required: ["command"],
      },
    };
    const compacted = compactBridgeTool(bashTool);
    const timeoutProp = (compacted.entry.inputSchema.properties as any).timeout;
    expect(timeoutProp.maximum).toBe(AGY_MCP_BASH_MAX_TIMEOUT_S);
    expect(timeoutProp.description).toContain(String(AGY_MCP_BASH_MAX_TIMEOUT_S));
    // Original schema object was not mutated
    expect((bashTool.parameters.properties.timeout as any).maximum).toBeUndefined();

    expect(clampBashToolArgs("bash", { command: "echo hi" })).toEqual({
      args: { command: "echo hi", timeout: AGY_MCP_BASH_MAX_TIMEOUT_S },
      clamped: false,
      defaulted: true,
    });
    expect(clampBashToolArgs("bash", { command: "echo hi", timeout: 300 })).toEqual({
      args: { command: "echo hi", timeout: AGY_MCP_BASH_MAX_TIMEOUT_S },
      clamped: true,
      defaulted: false,
      requestedTimeout: 300,
    });
    expect(clampBashToolArgs("bash", { command: "echo hi", timeout: 45 })).toEqual({
      args: { command: "echo hi", timeout: 45 },
      clamped: false,
      defaulted: false,
    });

    // End-to-end through startMcpBridge: clamped timeout + detached guidance on timeout error
    const loop = new AcpToolLoop();
    const turn = loop.startTurn();
    loop.setTools([bashTool]);
    const bridge = await startMcpBridge(loop.source(), { keepAliveMs: 100 });
    try {
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "pi_bash", arguments: { command: "sleep 300", timeout: 300 } },
      });
      const res = await fetch(bridge.url, { method: "POST", headers: headers(bridge.token), body });
      const reader = res.body!.getReader();
      await waitFor(() => calls(turn).length === 1);
      const c = calls(turn)[0];
      expect(c.arguments.timeout).toBe(AGY_MCP_BASH_MAX_TIMEOUT_S);
      turn.answer(c.id, { content: [{ type: "text", text: "Command timed out after 165 seconds" }], isError: true });
      const ssePayload = await readUntil(reader, "\"id\":20");
      const dataLine = ssePayload.split("\n").find((l) => l.startsWith("data: "));
      const parsed = JSON.parse(dataLine!.slice(6));
      const allText = parsed.result.content.map((p: any) => p.text).join("\n");
      expect(allText).toContain("capped at 165s (requested 300s)");
      expect(allText).toContain("nohup");
    } finally {
      await bridge.close();
    }
  });

  it("extracts image blocks from the current unfinished user message(s) for ACP session/prompt", () => {
    const imgs = imagesFromCurrentPrompt([
      { role: "user", content: [{ type: "image", data: "OLD", mimeType: "image/png" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: "check" }, { type: "image", data: "NEW1", mimeType: "image/png" }, { type: "image", data: "NEW2", mime: "image/jpeg" }] },
    ]);
    expect(imgs).toEqual([
      { data: "NEW1", mimeType: "image/png" },
      { data: "NEW2", mimeType: "image/jpeg" },
    ]);
  });

  it("advertises tools.listChanged and emits notifications/tools/list_changed over SSE when a call activates lazy tools", async () => {
    const loop = new AcpToolLoop();
    const turn = loop.startTurn();
    const loader = { name: "load_tools", description: "Load tools", parameters: { type: "object" } };
    const todo = { name: "todo", description: "Todo tracker", parameters: { type: "object" } };
    loop.setTools([loader]);
    const listedSets: string[][] = [];
    const bridge = await startMcpBridge(loop.source(), {
      keepAliveMs: 100,
      onToolsListed: (tools) => listedSets.push(tools.map((t) => t.name)),
    });
    try {
      const initRes = await fetch(bridge.url, {
        method: "POST",
        headers: headers(bridge.token),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      const initJson = await initRes.json() as any;
      expect(initJson.result.capabilities.tools.listChanged).toBe(true);

      await fetch(bridge.url, {
        method: "POST",
        headers: headers(bridge.token),
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      expect(listedSets).toEqual([["load_tools"]]);

      const callRes = await fetch(bridge.url, {
        method: "POST",
        headers: headers(bridge.token),
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pi_load_tools", arguments: {} } }),
      });
      const reader = callRes.body!.getReader();
      await waitFor(() => calls(turn).length === 1);
      // Simulate load_tools activating todo mid-turn before answering
      loop.setTools([loader, todo]);
      turn.answer(calls(turn)[0].id, { content: [{ type: "text", text: "Tools now available: todo" }] });
      const ssePayload = await readUntil(reader, "\"id\":3");
      expect(ssePayload).toContain("notifications/tools/list_changed");
      expect(ssePayload).toContain("Tools now available: todo");
    } finally {
      await bridge.close();
    }
  });
});
