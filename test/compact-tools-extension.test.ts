import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditToolDefinition, initTheme, type ExtensionAPI, type Theme, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import compactToolsExtension, { isCompactToolsEnvEnabled } from "../extensions/compact-tools.ts";
import { stripAnsi } from "../src/tui/format.ts";

function makeTheme(): Theme {
  return {
    fg: (_token: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

describe("compact-tools extension integration", () => {
  const originalEnv = process.env.STEAK_PI_COMPACT_TOOLS;

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.STEAK_PI_COMPACT_TOOLS;
    else process.env.STEAK_PI_COMPACT_TOOLS = originalEnv;
  });

  it("parses STEAK_PI_COMPACT_TOOLS opt-out env var", () => {
    expect(isCompactToolsEnvEnabled({})).toBe(true);
    expect(isCompactToolsEnvEnabled({ STEAK_PI_COMPACT_TOOLS: "1" })).toBe(true);
    expect(isCompactToolsEnvEnabled({ STEAK_PI_COMPACT_TOOLS: "0" })).toBe(false);
    expect(isCompactToolsEnvEnabled({ STEAK_PI_COMPACT_TOOLS: "off" })).toBe(false);
    expect(isCompactToolsEnvEnabled({ STEAK_PI_COMPACT_TOOLS: "verbose" })).toBe(false);
  });

  it("wires registerToolRenderer, preserves ultraterm_subagents, and supports /tools toggle", async () => {
    delete process.env.STEAK_PI_COMPACT_TOOLS;
    const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    const resolvers: Array<(name: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined> = [];

    const pi = {
      on(name: string, handler: (event: any, ctx: any) => unknown) {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
      registerToolRenderer(resolver: any) {
        resolvers.push(resolver);
      },
      registerCommand(name: string, opts: any) {
        commands.set(name, opts);
      },
    } as unknown as ExtensionAPI;

    const notifications: string[] = [];
    let globalExpanded = false;
    const ctx = {
      mode: "tui",
      cwd: "/repo",
      sessionManager: {
        getBranch: () => [],
        getEntries: () => [],
      },
      ui: {
        getToolsExpanded: () => globalExpanded,
        notify: (msg: string) => notifications.push(msg),
      },
    };
    const emit = async (name: string, event: any = {}) => {
      for (const h of handlers.get(name) ?? []) await h(event, ctx);
    };

    compactToolsExtension(pi);
    await emit("session_start");
    expect(resolvers).toHaveLength(1);

    const resolve = resolvers[0];
    const theme = makeTheme();

    // ultraterm_subagents wraps with renderShell: "self": stacks as a compact single line while running
    // (no duplicate inline live card over the pinned subagents pane) and shows settled outcome on completion.
    const subagentNative: ToolRenderers = {
      renderShell: "self",
      renderCall: () => new Text("SUBAGENT LIVE CARD", 0, 0),
      renderResult: (res: any) => new Text(`SUBAGENT RESULT ${res?.details?.run?.state ?? ""}`, 0, 0),
    };
    const subRenderer = resolve("ultraterm_subagents", () => subagentNative)!;
    expect(subRenderer.renderShell).toBe("self");
    const subCall = subRenderer.renderCall!({ goal: "audit", tasks: [{ label: "audit-worker" }] }, theme, {
      args: { goal: "audit", tasks: [{ label: "audit-worker" }] },
      toolCallId: "sub-1",
      invalidate: vi.fn(),
      lastComponent: undefined,
      state: {},
      cwd: "/repo",
      executionStarted: true,
      argsComplete: true,
      isPartial: true,
      expanded: false,
      showImages: true,
      isError: false,
    });
    const runningSub = stripAnsi(subCall.render(80).join("\n"));
    expect(runningSub).toContain("◆ Running subagent audit-worker");
    expect(runningSub).not.toContain("SUBAGENT LIVE CARD");
    subRenderer.renderResult!(
      { content: [{ type: "text", text: "done" }], details: { run: { runId: "r-sub-1", state: "done", tasks: [{ label: "audit-worker", state: "done" }] } } } as never,
      { expanded: false, isPartial: false },
      theme,
      {
        args: { goal: "audit", tasks: [{ label: "audit-worker" }] },
        toolCallId: "sub-1",
        invalidate: vi.fn(),
        lastComponent: undefined,
        state: {},
        cwd: "/repo",
        executionStarted: true,
        argsComplete: true,
        isPartial: false,
        expanded: false,
        showImages: true,
        isError: false,
      },
    );
    const settledSub = stripAnsi(subCall.render(80).join("\n"));
    expect(settledSub).toContain("✓ Subagent audit-worker · done");
    expect(settledSub).not.toContain("SUBAGENT LIVE CARD");
    // Seal so the following regular-tool assertions below start a fresh burst.
    await emit("message_start", { message: { role: "user", content: [{ type: "text", text: "next" }] } });

    // Regular tools get renderShell: "self" and stack consecutive calls.
    const stockBash: ToolRenderers = {
      renderCall: () => new Text("STOCK BASH CALL", 0, 0),
      renderResult: () => new Text("STOCK BASH RESULT", 0, 0),
    };
    const bashRenderer = resolve("bash", () => stockBash)!;
    expect(bashRenderer.renderShell).toBe("self");

    const inv1 = vi.fn();
    const inv2 = vi.fn();
    const c1 = bashRenderer.renderCall!({ command: "echo one\necho two" }, theme, {
      args: { command: "echo one\necho two" },
      toolCallId: "b1",
      invalidate: inv1,
      lastComponent: undefined,
      state: {},
      cwd: "/repo",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: true,
      isError: false,
    });
    const r1 = bashRenderer.renderResult!(
      { content: [{ type: "text", text: "one\ntwo" }], details: {} },
      { expanded: false, isPartial: false },
      theme,
      {
        args: { command: "echo one\necho two" },
        toolCallId: "b1",
        invalidate: inv1,
        lastComponent: undefined,
        state: {},
        cwd: "/repo",
        executionStarted: true,
        argsComplete: true,
        isPartial: false,
        expanded: false,
        showImages: true,
        isError: false,
      },
    );
    expect(r1.render(80)).toEqual([]);

    const c2 = bashRenderer.renderCall!({ command: "npm test" }, theme, {
      args: { command: "npm test" },
      toolCallId: "b2",
      invalidate: inv2,
      lastComponent: undefined,
      state: {},
      cwd: "/repo",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: true,
      isError: false,
    });
    bashRenderer.renderResult!(
      { content: [{ type: "text", text: "Tests 12 passed" }], details: {} },
      { expanded: false, isPartial: false },
      theme,
      {
        args: { command: "npm test" },
        toolCallId: "b2",
        invalidate: inv2,
        lastComponent: undefined,
        state: {},
        cwd: "/repo",
        executionStarted: true,
        argsComplete: true,
        isPartial: false,
        expanded: false,
        showImages: true,
        isError: false,
      },
    );

    // b1 collapsed to empty, b2 renders the stacked 2-step summary!
    expect(inv1).toHaveBeenCalled();
    expect(c1.render(80)).toEqual([]);
    const stacked = c2.render(80).map(stripAnsi).join("\n");
    expect(stacked).toContain("2 commands");
    expect(stacked).not.toContain("2 steps · 2 commands");
    expect(stacked).toContain("12 passed");

    // Toggle to `/tools verbose`: renders stock Box containing bash call AND result together!
    await commands.get("tools")!.handler("verbose", ctx);
    expect(notifications.at(-1)).toContain("verbose");
    const verboseBox = c1.render(80).join("\n");
    expect(verboseBox).toContain("STOCK BASH CALL");
    expect(verboseBox).toContain("STOCK BASH RESULT");
    expect(r1.render(80)).toEqual([]);

    // Toggle back to `/tools compact`: stacked again and result component hides!
    await commands.get("tools")!.handler("compact", ctx);
    expect(notifications.at(-1)).toContain("compact");
    expect(c1.render(80)).toEqual([]);
    expect(r1.render(80)).toEqual([]);
    expect(c2.render(80).map(stripAnsi).join("\n")).toContain("2 commands");

    await emit("session_shutdown");
  });

  it("passes straight through to next() when STEAK_PI_COMPACT_TOOLS=0", () => {
    process.env.STEAK_PI_COMPACT_TOOLS = "0";
    const resolvers: Array<(name: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined> = [];
    const pi = {
      on() {},
      registerToolRenderer(resolver: any) {
        resolvers.push(resolver);
      },
      registerCommand() {},
    } as unknown as ExtensionAPI;

    compactToolsExtension(pi);
    const stock: ToolRenderers = { renderCall: () => new Text("STOCK", 0, 0) };
    expect(resolvers[0]("bash", () => stock)).toBe(stock);
  });

  it("never passes our wrapper component as lastComponent to built-in fallback renderers", async () => {
    delete process.env.STEAK_PI_COMPACT_TOOLS;
    const resolvers: Array<(name: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined> = [];
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    const pi = {
      on() {},
      registerToolRenderer(resolver: any) { resolvers.push(resolver); },
      registerCommand(name: string, cmd: any) { commands.set(name, cmd); },
    } as unknown as ExtensionAPI;

    compactToolsExtension(pi);
    const fakeTheme = { fg: (_t: string, s: string) => s, bold: (s: string) => s } as any;
    const stock: ToolRenderers = {
      renderCall: (_args, _theme, ctx) => {
        if (ctx.lastComponent) (ctx.lastComponent as any).setText("should not receive wrapper");
        return new Text("BUILT-IN CALL", 0, 0);
      },
      renderResult: (_res, _opts, _theme, ctx) => {
        if (ctx.lastComponent) (ctx.lastComponent as any).setText("should not receive wrapper");
        return new Text("BUILT-IN RESULT", 0, 0);
      },
    };
    const wrapped = resolvers[0]("bash", () => stock)!;
    const wrapperSentinel = { render: () => [], invalidate() {} };
    const callComp = wrapped.renderCall!({ command: "echo hi" }, fakeTheme, {
      args: { command: "echo hi" },
      toolCallId: "x1",
      invalidate: () => {},
      lastComponent: wrapperSentinel,
      state: {},
      cwd: "/repo",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: true,
      isError: false,
    });
    const resComp = wrapped.renderResult!(
      { content: [{ type: "text", text: "hi" }], details: {} },
      { expanded: false, isPartial: false },
      fakeTheme,
      {
        args: { command: "echo hi" },
        toolCallId: "x1",
        invalidate: () => {},
        lastComponent: wrapperSentinel,
        state: {},
        cwd: "/repo",
        executionStarted: true,
        argsComplete: true,
        isPartial: false,
        expanded: false,
        showImages: true,
        isError: false,
      },
    );
    await commands.get("tools")!.handler("verbose", { ui: { notify() {} } });
    const verboseJoined = callComp.render(80).join("\n");
    expect(verboseJoined).toContain("BUILT-IN CALL");
    expect(verboseJoined).toContain("BUILT-IN RESULT");
    expect(resComp.render(80)).toEqual([]);
  });

  it("uses buildContextEntries on session_start, ignores display:false custom messages, and paints stock Box bg tokens", async () => {
    delete process.env.STEAK_PI_COMPACT_TOOLS;
    const handlers = new Map<string, Array<(ev: any, ctx: any) => Promise<void> | void>>();
    const resolvers: Array<(name: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined> = [];
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    const pi = {
      on(ev: string, fn: any) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      registerToolRenderer(resolver: any) { resolvers.push(resolver); },
      registerCommand(name: string, cmd: any) { commands.set(name, cmd); },
    } as unknown as ExtensionAPI;

    compactToolsExtension(pi);
    const buildContextEntries = vi.fn(() => [
      { type: "compaction", summary: "earlier" },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "kept1", name: "read", arguments: { path: "/repo/k.ts" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "kept1", content: [{ type: "text", text: "ok" }], isError: false } },
    ]);
    const ctx = {
      mode: "tui",
      cwd: "/repo",
      sessionManager: { buildContextEntries, getBranch: vi.fn(() => []) },
      ui: { getToolsExpanded: () => false, notify() {} },
    };
    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
    expect(buildContextEntries).toHaveBeenCalledTimes(1);

    const bgCalls: string[] = [];
    const themed = {
      fg: (_t: string, s: string) => s,
      bg: (t: string, s: string) => { bgCalls.push(t); return s; },
      bold: (s: string) => s,
    } as any;
    const wrapped = resolvers[0]("bash", () => ({
      renderCall: () => new Text("CALL", 0, 0),
      renderResult: () => new Text("RESULT", 0, 0),
    }))!;
    const callComp = wrapped.renderCall!({ command: "echo 1" }, themed, {
      args: { command: "echo 1" },
      toolCallId: "kept1",
      invalidate: () => {},
      lastComponent: undefined,
      state: {},
      cwd: "/repo",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: true,
      isError: false,
    });
    // Hidden custom message does not seal a live burst
    for (const fn of handlers.get("message_start") ?? []) await fn({ message: { role: "custom", display: false } }, ctx);
    await commands.get("tools")!.handler("verbose", ctx);
    callComp.render(80);
    expect(bgCalls).toContain("toolSuccessBg");
    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
  });

  it("renders a finished self-shelled edit with toolSuccessBg and diff immediately on /tools verbose", async () => {
    const dir = mkdtempSync(join(tmpdir(), "steak-pi-verbose-edit-"));
    try {
      writeFileSync(join(dir, "app.ts"), "export const v = 2;\n", "utf8");
      initTheme("dark");
      const editDef = createEditToolDefinition(dir);
      const handlers = new Map<string, Array<(...args: any[]) => any>>();
      const resolvers: Array<any> = [];
      const commands = new Map<string, any>();
      const api = {
        on(ev: string, fn: any) {
          const list = handlers.get(ev) ?? [];
          list.push(fn);
          handlers.set(ev, list);
        },
        registerToolRenderer(resolver: any) { resolvers.push(resolver); },
        registerCommand(name: string, cmd: any) { commands.set(name, cmd); },
      } as unknown as ExtensionAPI;
      compactToolsExtension(api);

      const ctx: any = {
        mode: "tui",
        hasUI: true,
        cwd: dir,
        sessionManager: { buildContextEntries: () => [], getBranch: () => [] },
        ui: { getToolsExpanded: () => false, notify: vi.fn() },
      };
      for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

      const bgCalls: string[] = [];
      const themed = {
        fg: (_t: string, s: string) => s,
        bg: (t: string, s: string) => { bgCalls.push(t); return s; },
        bold: (s: string) => s,
      } as any;

      const wrapped = resolvers[0]("edit", () => ({
        renderShell: editDef.renderShell,
        renderCall: editDef.renderCall,
        renderResult: editDef.renderResult,
      }))!;

      const sharedState: Record<string, unknown> = {};
      const args = { path: "app.ts", oldText: "export const v = 1;", newText: "export const v = 2;" };
      const callComp = wrapped.renderCall!(args, themed, {
        args,
        toolCallId: "ve1",
        invalidate: () => {},
        lastComponent: undefined,
        state: sharedState,
        cwd: dir,
        executionStarted: true,
        argsComplete: true,
        isPartial: false,
        expanded: false,
        showImages: true,
        isError: false,
      });
      const resultComp = wrapped.renderResult!(
        {
          content: [{ type: "text", text: "Successfully replaced text in app.ts." }],
          details: { diff: "-1 export const v = 1;\n+1 export const v = 2;\n", firstChangedLine: 1 },
        } as any,
        { expanded: false, isPartial: false },
        themed,
        {
          args,
          toolCallId: "ve1",
          invalidate: () => {},
          lastComponent: undefined,
          state: sharedState,
          cwd: dir,
          executionStarted: true,
          argsComplete: true,
          isPartial: false,
          expanded: false,
          showImages: true,
          isError: false,
        },
      );

      // First render in compact mode, then toggle /tools verbose: first verbose frame must already have diff + toolSuccessBg.
      expect(callComp.render(90).join("\n")).toContain("app.ts");
      await commands.get("tools")!.handler("verbose", ctx);
      bgCalls.length = 0;

      const callOut = callComp.render(90).join("\n");
      const resOut = resultComp.render(90).join("\n");
      expect(resOut).toBe("");
      expect(callOut).toContain("export const v = 1;");
      expect(callOut).toContain("export const v = 2;");
      expect(callOut).not.toContain("Could not find");
      expect(bgCalls).toContain("toolSuccessBg");
      expect(bgCalls).not.toContain("toolPendingBg");

      await new Promise((r) => setTimeout(r, 150));
      const laterOut = callComp.render(90).join("\n");
      expect(laterOut).toContain("export const v = 2;");
      expect(laterOut).not.toContain("Could not find");

      for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hides quiet ultraterm_hub routes calls in compact mode while preserving error, Ctrl+O, and verbose output", async () => {
    delete process.env.STEAK_PI_COMPACT_TOOLS;
    const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    const resolvers: Array<(name: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined> = [];

    const pi = {
      on(name: string, handler: (event: any, ctx: any) => unknown) {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
      registerToolRenderer(resolver: any) {
        resolvers.push(resolver);
      },
      registerCommand(name: string, opts: any) {
        commands.set(name, opts);
      },
    } as unknown as ExtensionAPI;

    compactToolsExtension(pi);
    const theme = makeTheme();
    const ctx = {
      cwd: process.cwd(),
      mode: "tui",
      ui: { getToolsExpanded: () => false, notify: vi.fn(), theme },
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "hub-routes-test" },
    };
    for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

    const hubFallback: ToolRenderers = {
      renderShell: "self",
      renderCall: () => ({ render: () => ["Subagents · routes"], invalidate() {} }),
      renderResult: (_result: any, opts: { expanded?: boolean }) => ({
        render: () => [opts?.expanded ? "Route evidence: 2066 task record(s)" : "Subagents · route evidence · 2 classes · 2066 records"],
        invalidate() {},
      }),
    };
    const wrapped = resolvers[0]("ultraterm_hub", () => hubFallback)!;
    const routesResult = {
      content: [{ type: "text" as const, text: "Route evidence: 2066 task record(s)" }],
      details: { action: "routes", store: { path: "/tmp/re.jsonl", records: 2066, lastError: null }, reports: [] },
    };
    const baseCtx = {
      state: {},
      invalidate: vi.fn(),
      cwd: process.cwd(),
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: true,
      isError: false,
      args: { action: "routes" },
      lastComponent: undefined,
    };

    const callComp = wrapped.renderCall!({ action: "routes" }, theme, { ...baseCtx, toolCallId: "h-routes-1" });
    const resComp = wrapped.renderResult!(routesResult as never, { expanded: false, isPartial: false }, theme, { ...baseCtx, toolCallId: "h-routes-1" });

    expect(callComp.render(90)).toEqual([]);
    expect(resComp.render(90)).toEqual([]);

    const expandedRes = wrapped.renderResult!(routesResult as never, { expanded: true, isPartial: false }, theme, { ...baseCtx, toolCallId: "h-routes-1", expanded: true });
    expect(expandedRes.render(90).join("\n")).toContain("Route evidence: 2066 task record(s)");

    const errRes = wrapped.renderResult!({ ...routesResult, isError: true } as never, { expanded: false, isPartial: false }, theme, { ...baseCtx, toolCallId: "h-routes-err", isError: true });
    expect(errRes.render(90).length).toBeGreaterThan(0);

    await commands.get("tools")!.handler("verbose", ctx);
    expect(resComp.render(90).join("\n")).toContain("Subagents · route evidence");

    // Quiet diagnose call also stays hidden in compact mode (no raw JSON box) and renders cleanly when verbose/expanded.
    await commands.get("tools")!.handler("compact", ctx);
    const diagResult = {
      content: [{ type: "text" as const, text: JSON.stringify({ runId: "run-9", state: "running", stalledTasks: [] }, null, 2) }],
      details: { action: "diagnose", diagnostics: { runId: "run-9", state: "running", stalledTasks: [], unansweredRequests: [] } },
    };
    const diagCall = wrapped.renderCall!({ action: "diagnose", runId: "run-9" }, theme, { ...baseCtx, args: { action: "diagnose", runId: "run-9" }, toolCallId: "h-diag-1" });
    const diagRes = wrapped.renderResult!(diagResult as never, { expanded: false, isPartial: false }, theme, { ...baseCtx, args: { action: "diagnose", runId: "run-9" }, toolCallId: "h-diag-1" });
    expect(diagCall.render(90)).toEqual([]);
    expect(diagRes.render(90)).toEqual([]);

    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
  });
});
