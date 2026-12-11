// The MCP client (agy) can time out a slow tools/call and close the HTTP socket while the call is parked. The
// bridge must unpark that call, release its response, and keep serving the next tools/call immediately.
import { describe, expect, it } from "vitest";
import { startMcpBridge } from "../../extensions/agy/acp/mcp-bridge.ts";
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
