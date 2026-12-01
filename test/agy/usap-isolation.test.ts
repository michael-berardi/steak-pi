import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerPermission, closeAcpSession, getAcpSession, isDeclaredPiBridgeTool, resetAcpSessions } from "../../extensions/agy/acp/session.ts";
import { buildAcpPrompt, streamAgyAcp } from "../../extensions/agy/acp/stream.ts";
import { createAgyProvider } from "../../extensions/agy/provider.ts";
import { createUltratermSubagentsExtension } from "../../extensions/ultraterm-subagents.ts";
import { parseRoutingConfig, RoutingConfigError, setRoutingConfigOverride } from "../../src/routing-config.ts";
import { isSubscriptionOrLocalRoute } from "../../src/subscription-first-routing.ts";
import { HARNESS_IDS, type WorkerRunContext } from "../../src/subagents/types.ts";

const FAKE = new URL("./fake-acp.mjs", import.meta.url).pathname;

describe("Antigravity CLI (agy) subscription boundary", () => {
  it("accepts only the built-in process://agy route, with or without OAuth", () => {
    expect(isSubscriptionOrLocalRoute({ provider: "agy", baseUrl: "process://agy" }, false)).toBe(true);
    expect(isSubscriptionOrLocalRoute({ provider: "agy", baseUrl: "process://agy" }, true)).toBe(true);
  });

  it.each([
    "https://generativelanguage.googleapis.com",
    "process://agy/extra",
    "process://other",
    "process://user@agy",
    "https://agy",
  ])("does not authorize agy on %s", (baseUrl) => {
    expect(isSubscriptionOrLocalRoute({ provider: "agy", baseUrl }, false)).toBe(false);
  });

  it("does not exempt another provider using process://agy", () => {
    expect(isSubscriptionOrLocalRoute({ provider: "openrouter", baseUrl: "process://agy" }, false)).toBe(false);
  });
});

describe("Antigravity ACP per-session isolation for concurrent USAP workers", () => {
  let dir: string;
  const saved = { ...process.env };

  beforeEach(async () => {
    await resetAcpSessions();
    dir = mkdtempSync(join(tmpdir(), "agy-usap-isolation-"));
    const log = join(dir, "acp.log");
    writeFileSync(log, "");
    Object.assign(process.env, {
      STEAK_PI_AGY_BIN: FAKE,
      FAKE_ACP_LOG: log,
      STEAK_PI_AGY_TRANSPORT: "acp",
    });
  });

  afterEach(async () => {
    await resetAcpSessions();
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  });

  it("isolates distinct sessionKeys and closes one without disrupting siblings", async () => {
    const [a, b] = await Promise.all([
      getAcpSession({ bin: FAKE, cwd: dir, env: process.env, sessionKey: "leaf-a" }),
      getAcpSession({ bin: FAKE, cwd: dir, env: process.env, sessionKey: "leaf-b" }),
    ]);
    expect(a).not.toBe(b);
    expect(a.closed).toBe(false);
    expect(b.closed).toBe(false);

    // Same key reuses its own session
    const aAgain = await getAcpSession({ bin: FAKE, cwd: dir, env: process.env, sessionKey: "leaf-a" });
    expect(aAgain).toBe(a);

    // Closing leaf-a leaves leaf-b open and untouched
    await closeAcpSession("leaf-a");
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(false);
    const bAgain = await getAcpSession({ bin: FAKE, cwd: dir, env: process.env, sessionKey: "leaf-b" });
    expect(bAgain).toBe(b);
  });

  it("exposes pre-populated initialModels on createAgyProvider without probing agy models", () => {
    const initial = {
      id: "synthetic-model-1",
      name: "Synthetic Model 1",
      api: "agy-stream-json" as const,
      provider: "agy",
      baseUrl: "process://agy",
      input: ["text"] as ("text" | "image")[],
      reasoning: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    };
    const provider = createAgyProvider({ sessionKey: "leaf-initial", cwd: dir, initialModels: [initial] });
    expect(provider.getModels().map((m) => m.id)).toEqual(["synthetic-model-1"]);
  });

  it("streams cleanly with a frozen Model object (as USAP freezes worker runtimes)", async () => {
    const frozenModel = Object.freeze({
      id: "synthetic-frozen-1",
      name: "Synthetic Frozen 1",
      api: "agy-stream-json" as const,
      provider: "agy",
      baseUrl: "process://agy",
      input: ["text"] as ("text" | "image")[],
      reasoning: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    });
    const stream = streamAgyAcp(frozenModel as any, {
      messages: [{ role: "user", content: [{ type: "text", text: "Say hello" }], timestamp: Date.now() }],
    } as any, { sessionKey: "leaf-frozen", cwd: dir });
    const events: any[] = [];
    for await (const ev of stream) events.push(ev);
    const done = events.find((e) => e.type === "done");
    expect(done, `expected done event, got ${JSON.stringify(events.map((e) => e.type))}`).toBeTruthy();
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("forwards declared loopback pi-tools permissions while keeping native agy tools denied in headless leaves", async () => {
    const declared = new Set(["read", "bash"]);
    const opts = [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ];
    expect(isDeclaredPiBridgeTool("mcp_pi-tools_pi_read", declared)).toBe(true);
    expect(isDeclaredPiBridgeTool("mcp__pi-tools__pi_bash", declared)).toBe(true);
    expect(isDeclaredPiBridgeTool("mcp_pi-tools_pi_write", declared)).toBe(false);
    expect(isDeclaredPiBridgeTool("run_command", declared)).toBe(false);

    // Declared Pi bridge tool is allowed through to Pi's guarded sandbox even when headless (no handler)
    const allowed = await answerPermission(
      { toolCall: { name: "mcp_pi-tools_pi_read", title: "Run mcp_pi-tools_pi_read" }, options: opts },
      undefined,
      false,
      declared,
    );
    expect(allowed).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

    // Native agy tool or undeclared tool stays strictly denied without handler approval
    const deniedNative = await answerPermission(
      { toolCall: { name: "run_command", title: "Run shell" }, options: opts },
      undefined,
      false,
      declared,
    );
    expect(deniedNative).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });

    const deniedUndeclared = await answerPermission(
      { toolCall: { name: "mcp_pi-tools_pi_write", title: "Write file" }, options: opts },
      undefined,
      false,
      declared,
    );
    expect(deniedUndeclared).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
  });

  it("extracts Pi 1.0.4 system message sections and adds pi-tools routing in buildAcpPrompt", () => {
    const prompt = buildAcpPrompt([
      { role: "system", content: "", sections: { preamble: "USAP leaf brief: inspect commit e29f53749.", cwd: "<cwd>/tmp/repo</cwd>" } },
      { role: "user", content: [{ type: "text", text: "Execute the assigned leaf." }] },
    ], true, true);
    expect(prompt).toContain("USAP leaf brief: inspect commit e29f53749.");
    expect(prompt).toContain("<cwd>/tmp/repo</cwd>");
    expect(prompt).toContain("pi-tools MCP tools");
    expect(prompt).toContain("Execute the assigned leaf.");
  });
});

describe("USAP harness: agy and agyDefaults", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agy-usap-harness-"));
    setRoutingConfigOverride({});
  });

  afterEach(() => {
    setRoutingConfigOverride(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  const agyModel = {
    id: "synthetic-agy-1",
    name: "Synthetic Agy 1",
    api: "agy-stream-json",
    provider: "agy",
    baseUrl: "process://agy",
    input: ["text"],
    reasoning: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 64_000,
  } as any;

  function makeHost(runner: (ctx: WorkerRunContext) => Promise<any>) {
    const tools = new Map<string, any>();
    const pi = {
      registerTool: (tool: any) => tools.set(tool.name, tool),
      on: () => {},
      appendEntry: () => {},
      sendMessage: () => {},
      registerCommand: () => {},
      registerShortcut: () => {},
    } as any;
    const ext = createUltratermSubagentsExtension({ createRunner: () => runner, profiles: [], startupWindowMs: 500 });
    ext(pi);
    const registry = {
      find: (provider: string, id: string) => (provider === "agy" && id === agyModel.id ? agyModel : undefined),
      getAll: () => [agyModel],
      getAvailable: () => [agyModel],
      hasConfiguredAuth: () => true,
      isUsingOAuth: () => false,
      getProvider: (provider: string) => (provider === "agy" ? { streamSimple: () => {} } : undefined),
    } as any;
    const ctx = {
      cwd: dir,
      model: agyModel,
      thinkingLevel: "medium",
      modelRegistry: registry,
      sessionManager: { getSessionId: () => "sess-agy", getSessionFile: () => undefined },
      ui: { setStatus: () => {}, notify: () => {} },
    } as any;
    return { tool: tools.get("ultraterm_subagents")!, ctx };
  }

  it("includes agy in HARNESS_IDS and validates agyDefaults in routing.json", () => {
    expect(HARNESS_IDS).toContain("agy");
    const parsed = parseRoutingConfig({
      agyDefaults: { worker: "agy/synthetic-agy-1", reviewer: "synthetic-agy-1", thinking: "high" },
    });
    expect(parsed.agyDefaults).toEqual({
      worker: "agy/synthetic-agy-1",
      reviewer: "synthetic-agy-1",
      thinking: "high",
    });
    expect(() => parseRoutingConfig({ agyDefaults: { thinking: "ultra" } })).toThrow(RoutingConfigError);
  });

  it("dispatches harness: agy with explicit bare or prefixed model and records harness=agy", async () => {
    const seen: Array<{ harness?: string; model: string; thinking: string }> = [];
    const runner = vi.fn(async (context: WorkerRunContext) => {
      seen.push({ harness: context.run.harness, model: context.run.model, thinking: context.run.thinkingLevel });
      return { state: "done", output: "ok", turns: 1, toolErrors: 0, toolSuccesses: 0, truncated: false, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    });
    const { tool, ctx } = makeHost(runner);
    const result = await tool.execute("call-1", {
      goal: "Verify agy harness dispatch",
      harness: "agy",
      model: "synthetic-agy-1",
      tasks: [{ label: "review", role: "reviewer", task: "Inspect changes" }],
    }, undefined, undefined, ctx);
    expect(result.isError).not.toBe(true);
    expect(seen).toEqual([{ harness: "agy", model: "agy/synthetic-agy-1", thinking: "medium" }]);
  });

  it("resolves agyDefaults.reviewer and agyDefaults.thinking when harness: agy omits model and thinking", async () => {
    setRoutingConfigOverride({
      agyDefaults: { worker: "agy/synthetic-agy-1", reviewer: "synthetic-agy-1", thinking: "high" },
    });

    const seen: Array<{ harness?: string; model: string; thinking: string }> = [];
    const runner = vi.fn(async (context: WorkerRunContext) => {
      seen.push({ harness: context.run.harness, model: context.run.model, thinking: context.run.thinkingLevel });
      return { state: "done", output: "ok", turns: 1, toolErrors: 0, toolSuccesses: 0, truncated: false, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    });
    const { tool, ctx } = makeHost(runner);
    const result = await tool.execute("call-2", {
      goal: "Defaulted agy review",
      harness: "agy",
      tasks: [{ label: "review", role: "reviewer", task: "Inspect changes" }],
    }, undefined, undefined, ctx);
    expect(result.isError).not.toBe(true);
    expect(seen).toEqual([{ harness: "agy", model: "agy/synthetic-agy-1", thinking: "high" }]);
  });

  it("refuses profile, claudeAccount, foreign provider models, missing agyDefaults, and requireImages on text-only agy", async () => {
    setRoutingConfigOverride({});

    const { tool, ctx } = makeHost(vi.fn());
    await expect(tool.execute("c1", {
      goal: "g", harness: "agy", profile: "steak-pi/x", tasks: [{ label: "r", role: "reviewer", task: "t" }],
    }, undefined, undefined, ctx)).rejects.toThrow(/profile selectors are refused/i);
    await expect(tool.execute("c2", {
      goal: "g", harness: "agy", claudeAccount: "primary", model: "agy/synthetic-agy-1", tasks: [{ label: "r", role: "reviewer", task: "t" }],
    }, undefined, undefined, ctx)).rejects.toThrow(/does not apply to harness agy/i);
    await expect(tool.execute("c3", {
      goal: "g", harness: "agy", model: "openai/gpt-5", tasks: [{ label: "r", role: "reviewer", task: "t" }],
    }, undefined, undefined, ctx)).rejects.toThrow(/runs only agy\/<model-id>/i);
    await expect(tool.execute("c4", {
      goal: "g", harness: "agy", tasks: [{ label: "r", role: "reviewer", task: "t" }],
    }, undefined, undefined, ctx)).rejects.toThrow(/agyDefaults\.reviewer/);
    await expect(tool.execute("c5", {
      goal: "g", harness: "agy", model: "agy/synthetic-agy-1", requireImages: true, tasks: [{ label: "r", role: "reviewer", task: "t" }],
    }, undefined, undefined, ctx)).rejects.toThrow(/does not advertise image input/i);
  });

  it("auto-forwards pi-tools permissions (name or title), auto-rejects shadowed external USAP tools, and recycles ACP when tools grow", async () => {
    const { answerPermission, isDeclaredPiBridgeTool, isShadowedDuplicateUsapTool } = await import("../../extensions/agy/acp/session.ts");
    const declared = new Set(["read", "ultraterm_subagents", "ultraterm_hub"]);
    expect(isDeclaredPiBridgeTool("mcp_pi-tools_pi_ultraterm_hub", declared)).toBe(true);
    expect(isDeclaredPiBridgeTool("mcp__pi-tools__pi_ultraterm_subagents", declared)).toBe(true);
    expect(isDeclaredPiBridgeTool(undefined, declared, "MCP Tool pi_ultraterm_hub")).toBe(true);
    expect(isDeclaredPiBridgeTool("pi_read", declared, "read a file")).toBe(false);
    expect(isDeclaredPiBridgeTool(undefined, declared, "MCP Tool ultraterm_hub")).toBe(false);
    expect(isDeclaredPiBridgeTool("read_file", declared)).toBe(false);
    expect(isShadowedDuplicateUsapTool(undefined, "MCP Tool ultraterm_hub", declared)).toBe(true);
    expect(isShadowedDuplicateUsapTool("mcp_steak-antigravity_usap_ultraterm_subagents", undefined, declared)).toBe(true);
    expect(isShadowedDuplicateUsapTool("mcp_pi-tools_pi_ultraterm_hub", "MCP Tool pi_ultraterm_hub", declared)).toBe(false);
    expect(isShadowedDuplicateUsapTool("read_file", "Read File", declared)).toBe(false);

    let prompted = false;
    const handler = async () => { prompted = true; return "allow-once"; };
    const options = [
      { optionId: "allow-once", kind: "allow_once", name: "Yes" },
      { optionId: "reject-once", kind: "reject_once", name: "No" },
    ];
    // Declared pi-tools call: auto-allowed without prompting the user.
    const piRes = await answerPermission({ toolCall: { title: "MCP Tool pi_ultraterm_hub" }, options }, handler, false, declared);
    expect(piRes).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
    expect(prompted).toBe(false);
    // Shadowed duplicate external USAP tool: auto-rejected without prompting the user.
    const dupRes = await answerPermission({ toolCall: { title: "MCP Tool ultraterm_hub" }, options }, handler, false, declared);
    expect(dupRes).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
    expect(prompted).toBe(false);
    // Built-in agy tool shadowed by a declared Pi tool (read_file when pi_read is declared): auto-rejected without hanging on confirm.
    const shadowedNative = await answerPermission({ toolCall: { name: "read_file", title: "Read File" }, options }, handler, false, declared);
    expect(shadowedNative).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
    expect(prompted).toBe(false);
    // Genuine unshadowed native agy tool (e.g. search_web, or edit_file when edit is not declared): still goes through the user's approval handler.
    const nativeRes = await answerPermission({ toolCall: { name: "search_web", title: "Search Web" }, options }, handler, false, declared);
    expect(nativeRes).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
    expect(prompted).toBe(true);
  });

  it("compacts oversized Pi tool schemas below agy's eager tool cap and emits a system-prompt reference", async () => {
    const { AGY_EAGER_TOOL_MAX_BYTES, compactBridgeTool, formatCompactedToolReference } = await import("../../extensions/agy/acp/mcp-bridge.ts");
    const tools = [
      {
        name: "write",
        description: "Write a file.",
        parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
      },
      {
        name: "read",
        description: "Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to 2000 lines or 50KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path to the file to read (relative or absolute)" },
            offset: { type: "number", description: "Line number to start reading from (1-indexed)" },
            limit: { type: "number", description: "Maximum number of lines to read" },
          },
          required: ["path"],
        },
      },
      {
        name: "edit",
        description: "Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path to the file to edit" },
            edits: {
              type: "array",
              description: "One or more targeted replacements.",
              items: {
                type: "object",
                properties: {
                  oldText: { type: "string", description: "Exact text to replace." },
                  newText: { type: "string", description: "Replacement text." },
                },
                required: ["oldText", "newText"],
              },
            },
          },
          required: ["path", "edits"],
        },
      },
      {
        name: "ultraterm_subagents",
        description: "Dispatch parallel subagent tasks through UltraTerm USAP with isolated workspaces, DAG dependencies, and automatic routing across available providers.",
        parameters: {
          type: "object",
          required: ["goal", "tasks"],
          properties: Object.fromEntries([
            ["goal", { type: "string", description: "Overall goal" }],
            ["tasks", { type: "array", items: { type: "object", properties: { label: { type: "string" }, task: { type: "string" }, role: { type: "string" } }, required: ["label", "task"] } }],
            ["background", { type: "boolean", description: "Run in background" }],
            ["concurrency", { type: "integer", description: "Max parallel workers" }],
            ["harness", { type: "string" }],
            ["model", { type: "string" }],
            ["profile", { type: "string" }],
            ["thinking", { type: "string" }],
            ["workspace", { type: "string" }],
            ["timeoutMs", { type: "integer" }],
            ["maxTurns", { type: "integer" }],
            ["requireImages", { type: "boolean" }],
            ["claudeAccount", { type: "string" }],
            ["constraints", { type: "array", items: { type: "string" } }],
            ["contract", { type: "string" }],
            ["routeReason", { type: "string" }],
            ["thinkingReason", { type: "string" }],
          ]),
        },
      },
    ];
    for (const tool of tools) {
      const { entry, compacted } = compactBridgeTool(tool);
      expect(Buffer.byteLength(JSON.stringify(entry)), tool.name).toBeLessThanOrEqual(AGY_EAGER_TOOL_MAX_BYTES);
      expect(entry.name).toBe(`pi_${tool.name}`);
      if (tool.name === "write") expect(compacted).toBe(false);
      else expect(compacted).toBe(true);
    }
    const ref = formatCompactedToolReference(tools);
    expect(ref).toContain("[Pi tool schemas]");
    expect(ref).toContain("pi_read:");
    expect(ref).toContain("pi_edit:");
    expect(ref).toContain("oldText:string");
    expect(ref).toContain("pi_ultraterm_subagents:");
    expect(ref).not.toContain("pi_write:");
    const prompt = buildAcpPrompt([{ role: "user", content: [{ type: "text", text: "Hi" }] }], true, tools);
    expect(prompt).toContain("[Pi tool schemas]");
    expect(prompt).toContain("pi_edit:");
  });

  it("preserves TypeBox anyOf literal enums for pi_todo, shadows update_steps, and mirrors ACP plan updates", async () => {
    const { AGY_EAGER_TOOL_MAX_BYTES, compactBridgeTool, formatCompactedToolReference } = await import("../../extensions/agy/acp/mcp-bridge.ts");
    const { acpPlanToTodoState, setAcpPlanHandler } = await import("../../extensions/agy/acp/session.ts");
    const { default: agyExtension } = await import("../../extensions/agy/index.ts");
    const { setPinnedPanel, getPinnedPanelSource } = await import("../../src/tui/pinned-panels.ts");
    const { createTodoPanel } = await import("../../src/todo-render.ts");

    const todoTool = {
      name: "todo",
      description: "Phased task tracker for multi-step work and tracked plans. Ops: init|start|done|drop|block|unblock|append|rm|view.",
      parameters: {
        type: "object",
        required: ["op"],
        properties: {
          op: {
            description: "State-changing operation, or view to render the list",
            anyOf: ["init", "start", "done", "drop", "block", "unblock", "append", "rm", "view"].map((v) => ({ const: v })),
          },
          list: {
            type: "array",
            items: {
              type: "object",
              required: ["phase", "items"],
              properties: {
                phase: { type: "string", description: "Phase name" },
                items: { type: "array", items: { type: "string", description: "Task content" } },
              },
            },
          },
          task: { type: "string", description: "Task content or unique prefix" },
          phase: { type: "string", description: "Phase name" },
          items: { type: "array", items: { type: "string" } },
          reason: { type: "string", description: "block only: why the task is blocked" },
        },
      },
    };

    const { entry, compacted } = compactBridgeTool(todoTool);
    expect(compacted).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThanOrEqual(AGY_EAGER_TOOL_MAX_BYTES);
    expect((entry.inputSchema as any).properties.op).toEqual({
      type: "string",
      enum: ["init", "start", "done", "drop", "block", "unblock", "append", "rm", "view"],
    });

    const ref = formatCompactedToolReference([todoTool]);
    expect(ref).toContain('op:"init"|"start"|"done"|"drop"|"block"|"unblock"|"append"|"rm"|"view"');

    const prompt = buildAcpPrompt([{ role: "user", content: [{ type: "text", text: "Fix three bugs" }] }], true, [todoTool]);
    expect(prompt).toContain("pi_todo");
    expect(prompt).toContain("update_steps");

    const options = [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ];
    let prompted = false;
    const rejected = await answerPermission(
      { toolCall: { name: "update_steps", title: "Update Steps" }, options },
      async () => { prompted = true; return "allow-once"; },
      false,
      new Set(["todo"]),
    );
    expect(rejected).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
    expect(prompted).toBe(false);

    // ACP plan entries convert cleanly to Steak Pi TodoState.
    expect(acpPlanToTodoState([
      { content: "Inspect theme", status: "completed" },
      { content: "Patch bridge", status: "in_progress" },
      { content: "Verify release", status: "pending" },
      { content: "Blocked check", status: "failed" },
    ])).toEqual({
      phases: [{
        name: "Plan",
        items: [
          { content: "Inspect theme", status: "done" },
          { content: "Patch bridge", status: "in_progress" },
          { content: "Verify release", status: "pending" },
          { content: "Blocked check", status: "blocked", reason: "failed" },
        ],
      }],
    });

    // agyExtension mirrors ACP plan updates into the pinned TODO panel without clobbering a pi_todo plan.
    const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
    const widgets: Array<[string, any]> = [];
    const ui = {
      notify: () => {},
      confirm: async () => false,
      setWidget: (key: string, value: any) => { widgets.push([key, value]); },
    };
    const ctx = { hasUI: true, ui } as any;
    agyExtension({
      registerProvider: () => {},
      registerCommand: () => {},
      on(name: string, fn: any) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
    } as any);
    for (const fn of handlers.get("agent_start") ?? []) await fn({}, ctx);

    const planDir = mkdtempSync(join(tmpdir(), "agy-plan-bridge-"));
    try {
      // Triggering a plan update populates the pinned panel when pi_todo doesn't own it.
      const fakeSession = await getAcpSession({
        bin: FAKE,
        cwd: planDir,
        env: { ...process.env, FAKE_ACP_SCENARIO: "success", STEAK_PI_AGY_BIN: FAKE, STEAK_PI_AGY_TRANSPORT: "acp" },
        sessionKey: "plan-bridge",
      });
      (fakeSession as any).receiveUpdate({
        sessionUpdate: "plan",
        entries: [
          { content: "Step A", status: "completed" },
          { content: "Step B", status: "in_progress" },
        ],
      });
      expect(getPinnedPanelSource(ctx, "todo")).toBe("agy-plan");
      const mounted = widgets.findLast(([k, v]) => k === "steak-pinned-panels" && typeof v === "function")?.[1];
      expect(mounted).toBeTypeOf("function");
      const rendered = mounted({ requestRender: () => {} }, undefined).render(80).join("\n");
      expect(rendered).toContain("Step A");
      expect(rendered).toContain("Step B");

      // Once pi_todo owns the panel, ACP plan updates never clobber it.
      const nativeState = { phases: [{ name: "Native", items: [{ content: "Real todo", status: "in_progress" as const }] }] };
      setPinnedPanel(ctx, "todo", (_tui, theme) => createTodoPanel(nativeState, theme), JSON.stringify(nativeState), "todo-tool");
      (fakeSession as any).receiveUpdate({
        sessionUpdate: "plan",
        entries: [{ content: "Stale plan", status: "pending" }],
      });
      expect(getPinnedPanelSource(ctx, "todo")).toBe("todo-tool");
      const stillNative = mounted({ requestRender: () => {} }, undefined).render(80).join("\n");
      expect(stillNative).toContain("Real todo");
      expect(stillNative).not.toContain("Stale plan");
    } finally {
      await closeAcpSession("plan-bridge");
      setAcpPlanHandler(undefined);
      rmSync(planDir, { recursive: true, force: true });
    }
  });
});
