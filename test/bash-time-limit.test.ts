import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBashTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import bashTimeLimitExtension, { bashTimeLimit, DEFAULT_BASH_TIMEOUT_S, timeRule } from "../extensions/bash-time-limit.ts";

type Handler = (event: any) => any;

describe("bash time limit", () => {
  let handlers: Map<string, Handler>;
  const saved = process.env.STEAK_PI_BASH_TIMEOUT_S;
  beforeEach(() => {
    handlers = new Map();
    delete process.env.STEAK_PI_BASH_TIMEOUT_S;
    bashTimeLimitExtension({ on: (e: string, h: Handler) => void handlers.set(e, h) } as unknown as ExtensionAPI);
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.STEAK_PI_BASH_TIMEOUT_S; else process.env.STEAK_PI_BASH_TIMEOUT_S = saved;
  });
  const start = (input: Record<string, unknown>, toolName = "bash") => {
    handlers.get("tool_call")!({ toolName, toolCallId: "c1", input });
    return input;
  };

  it("gives a command without a timeout the default one and leaves the others alone", () => {
    expect(start({ command: "true" }).timeout).toBe(DEFAULT_BASH_TIMEOUT_S);
    expect(start({ command: "make", timeout: 1800 }).timeout).toBe(1800);
    expect(start({ path: "a" }, "read")).toEqual({ path: "a" });
  });

  it("reads the setting: a number, 0 for off, and the default for nonsense", () => {
    expect(bashTimeLimit({ STEAK_PI_BASH_TIMEOUT_S: "45" })).toBe(45);
    expect(bashTimeLimit({ STEAK_PI_BASH_TIMEOUT_S: "soon" })).toBe(DEFAULT_BASH_TIMEOUT_S);
    expect(bashTimeLimit({ STEAK_PI_BASH_TIMEOUT_S: "-1" })).toBe(DEFAULT_BASH_TIMEOUT_S);
    process.env.STEAK_PI_BASH_TIMEOUT_S = "0";
    expect(start({ command: "true" })).toEqual({ command: "true" });
    expect(handlers.get("before_agent_start")!({ systemPrompt: "x" })).toBeUndefined();
  });

  it("tells the model the limit once", () => {
    const { systemPrompt } = handlers.get("before_agent_start")!({ systemPrompt: "x" });
    expect(systemPrompt).toBe(`x\n\n${timeRule(DEFAULT_BASH_TIMEOUT_S)}`);
    expect(handlers.get("before_agent_start")!({ systemPrompt })).toBeUndefined();
  });

  it("ends a command that hangs in Pi's own bash and says what to do", async () => {
    process.env.STEAK_PI_BASH_TIMEOUT_S = "1";
    const input = start({ command: "echo started; sleep 30" }) as { command: string; timeout: number };
    const began = Date.now();
    const error = await createBashTool(process.cwd()).execute("c1", input).then(() => undefined, (e: Error) => e);
    expect(Date.now() - began).toBeLessThan(10_000);
    const event = { toolName: "bash", toolCallId: "c1", isError: true, content: [{ type: "text", text: error!.message }] };
    const changed = handlers.get("tool_result")!(event);
    expect(changed.content[0].text).toContain("started");
    expect(changed.content[1].text).toContain("set `timeout`");
  });

  it("adds nothing to a result that did not reach the limit", () => {
    start({ command: "false" });
    expect(handlers.get("tool_result")!({ toolName: "bash", toolCallId: "c1", isError: true, content: [{ type: "text", text: "exit 1" }] })).toBeUndefined();
  });
});
