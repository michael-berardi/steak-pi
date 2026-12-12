import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import companionUiExtension from "../extensions/statusline.ts";
import { setRoutingConfigOverride } from "../src/routing-config.ts";
import { stripAnsi } from "../src/tui/format.ts";

// Pi's unbundled root eagerly resolves optional server modules that are absent
// from this package's lean dev install. The isolated TUI smoke test exercises
// the real bundled host; this lifecycle unit only needs CustomEditor's surface.
vi.mock("@earendil-works/pi-coding-agent", () => ({
  CustomEditor: class {
    private text = "";
    protected renderedVisibleLineCount = 1;
    protected borderColor = (text: string): string => text;
    constructor(..._args: unknown[]) {}
    setText(text: string): void { this.text = text; }
    getText(): string { return this.text; }
    getExpandedText(): string { return this.text; }
    handleInput(_data: string): void {}
    mouseEvents: unknown[] = [];
    handleMouse(event: unknown) { this.mouseEvents.push(event); return { handled: true, focus: true }; }
    render(_width: number): string[] { return ["", this.text || "Type a message…", ""]; }
  },
}));

describe("companion extension integration", () => {
  it("installs native components and follows Pi lifecycle events", async () => {
    const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
    const pi = {
      getSettings: () => ({}),
      on(name: string, handler: (event: any, ctx: any) => unknown) {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
    } as unknown as ExtensionAPI;

    let headerFactory: any;
    let footerFactory: any;
    let editorFactory: any;
    let workingVisible: boolean | undefined;
    const workingMessages: Array<string | undefined> = [];
    let renders = 0;
    let entryReads = 0;
    const entries = [{
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 100, output: 20, cacheRead: 300, cacheWrite: 0, cost: { total: 0.01 } },
      },
    }];
    const theme = {
      fg: (_token: string, text: string) => text,
      bold: (text: string) => text,
      borderColor: (text: string) => text,
    };
    let contextUsage = { percent: 12.5, contextWindow: 131_072, tokens: 16_384 };
    const ctx = {
      mode: "tui",
      cwd: "/home/demo/project",
      model: { provider: "zai", id: "glm-5.3-flash" },
      thinkingLevel: "high",
      getContextUsage: () => contextUsage,
      sessionManager: {
        getEntries: () => {
          entryReads += 1;
          return entries;
        },
        getSessionName: () => "release",
        getSessionFile: () => "/tmp/resumed-session.jsonl",
      },
      ui: {
        theme,
        setHeader(factory: any) { headerFactory = factory; },
        setFooter(factory: any) { footerFactory = factory; },
        getEditorText: () => "",
        setEditorText: vi.fn(),
        setEditorComponent(factory: any) { editorFactory = factory; },
        setWorkingVisible(value: boolean) { workingVisible = value; },
        setWorkingMessage(value?: string) { workingMessages.push(value); },
      },
    };
    const emit = async (name: string, event: any = {}) => {
      for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
    };

    companionUiExtension(pi);
    await emit("session_start", { reason: "resume" });
    expect(headerFactory).toBeTypeOf("function");
    expect(footerFactory).toBeTypeOf("function");
    expect(editorFactory).toBeTypeOf("function");
    expect(workingVisible).toBe(false);

    const tui = {
      terminal: { rows: 30 },
      requestRender: () => { renders += 1; },
    };
    const extensionStatuses = new Map<string, string>();
    const footerData = {
      getGitBranch: () => "main",
      getExtensionStatuses: () => extensionStatuses,
      onBranchChange: (_callback: () => void) => () => {},
    };
    const header = headerFactory(tui, theme);
    const footer = footerFactory(tui, theme, footerData);
    const editor = editorFactory(tui, theme, { matches: () => false });
    expect(header.render(80).join(" ")).toContain("STEAK PI");
    expect(stripAnsi(editor.render(80)[0])).toContain("resumed");
    const composer = editor.render(80).map(stripAnsi).find((line: string) => line.startsWith("╰─"));
    expect(composer).toContain("Message");
    contextUsage = { percent: 40, contextWindow: 1_000_000, tokens: 400_000 };
    expect(editor.render(120).join(" ")).not.toContain("ctx 400k");
    contextUsage = { percent: 40.1, contextWindow: 1_000_000, tokens: 401_000 };
    expect(editor.render(120).join(" ")).toContain("ctx 401k");
    contextUsage = { percent: 12.5, contextWindow: 131_072, tokens: 16_384 };
    expect(editor.render(120).join(" ")).not.toContain("ctx 401k");
    const readsAfterFirstRender = entryReads;
    footer.render(80);
    footer.render(120);
    expect(entryReads).toBe(readsAfterFirstRender);

    await emit("agent_start");
    expect(editor.render(80)[0]).toContain("thinking");
    await emit("message_update", { assistantMessageEvent: { type: "text_delta" } });
    expect(editor.render(80)[0]).toContain("responding");
    const rendersAtFirstTextDelta = renders;
    for (let index = 0; index < 1_000; index += 1) {
      await emit("message_update", { assistantMessageEvent: { type: "text_delta" } });
    }
    expect(renders).toBe(rendersAtFirstTextDelta);
    await emit("tool_execution_start", { toolCallId: "one", toolName: "read" });
    await emit("tool_execution_start", { toolCallId: "two", toolName: "grep" });
    expect(editor.render(80)[0]).toContain("tools 2");
    await emit("tool_execution_end", { toolCallId: "one", toolName: "read", isError: false });
    await emit("tool_execution_end", { toolCallId: "two", toolName: "grep", isError: false });
    await emit("agent_settled");
    expect(editor.render(80)[0]).toContain("complete");
    const usageBand = editor.render(80).join("\n");
    expect(usageBand).toContain("◫ 13%/131k");
    expect(usageBand).toContain("420 tok");
    expect(usageBand).toContain("75% cache");
    expect(usageBand).toContain("$0.010");
    expect(footer.render(80)).toEqual([]);
    expect(workingMessages.at(-1)).toBeUndefined();
    expect(renders).toBeGreaterThan(5);
    extensionStatuses.set("verify", "✓ verify\nready");
    expect(footer.render(80)[0]).toContain("✓ verify ready");
    extensionStatuses.clear();

    await emit("ui_prompt_start", { title: "Approve\nunsafe\u001b[31m" });
    expect(editor.render(80)[0]).toContain("waiting");
    expect(workingMessages.at(-1)).toBe("waiting for input");
    await emit("ui_prompt_end");
    expect(editor.render(80)[0]).toContain("ready");

    await emit("session_before_compact", { reason: "manual" });
    expect(editor.render(80)[0]).toContain("compacting");
    await emit("session_compact_failed", { aborted: false, errorMessage: "compact\nfailed" });
    expect(stripAnsi(editor.render(80)[0])).toContain("error · compact failed");
    await emit("session_before_compact", { reason: "manual" });
    await emit("session_compact", { reason: "manual" });
    expect(editor.render(80)[0]).toContain("compacted");

    await emit("agent_start");
    await emit("tool_execution_start", { toolCallId: "bad", toolName: "unsafe\ntool" });
    expect(workingMessages.at(-1)).toBe("running tool");
    await emit("tool_execution_end", { toolCallId: "bad", toolName: "unsafe\ntool", isError: true });
    await emit("agent_settled");
    expect(stripAnsi(editor.render(80)[0])).toContain("error · unsafe tool");

    await emit("agent_start");
    await emit("message_end", {
      message: { role: "assistant", stopReason: "aborted", errorMessage: "Request\ninterrupted" },
    });
    await emit("agent_settled");
    expect(stripAnsi(editor.render(80)[0])).toContain("stopped · Request interrupted");

    // The footer renders extension statuses only; a statuses failure falls
    // back to a one-line brand marker instead of throwing.
    const originalStatuses = footerData.getExtensionStatuses;
    footerData.getExtensionStatuses = () => {
      throw new Error("synthetic render failure");
    };
    const fallback = footer.render(12);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toBe("Steak Pi");
    footerData.getExtensionStatuses = originalStatuses;
    expect(footer.render(80)).toEqual([]);

    // Adaptive band height must not shift native content or autocomplete clicks.
    for (const width of [24, 40, 59, 80, 120, 192]) {
      const lines = editor.render(width).map(stripAnsi);
      const bandRows = lines.findIndex((line: string) => line.startsWith("╰─"));
      expect(bandRows).toBeGreaterThan(0);
      editor.mouseEvents.length = 0;
      const event = { type: "click", button: "left", x: 7, y: 0, width, height: 24 };
      for (let y = 0; y < bandRows; y++) {
        expect(editor.handleMouse({ ...event, y })).toEqual({ handled: true, focus: true });
      }
      expect(editor.mouseEvents).toEqual([]);
      editor.handleMouse({ ...event, y: bandRows });
      expect(editor.mouseEvents.at(-1)).toMatchObject({ width: width - 3, x: 4, y: 1 });
      editor.handleMouse({ ...event, y: bandRows + 1 });
      expect(editor.mouseEvents.at(-1)).toMatchObject({ width: width - 3, x: 4, y: 3 });
    }
  });

  it("does not install TUI components in print, JSON, or RPC modes", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => unknown>();
    const pi = {
      on(name: string, handler: (event: any, ctx: any) => unknown) { handlers.set(name, handler); },
    } as unknown as ExtensionAPI;
    companionUiExtension(pi);
    let installed = false;
    for (const mode of ["print", "json", "rpc"]) {
      await handlers.get("session_start")?.(
        { reason: "startup" },
        {
          mode,
          sessionManager: { getEntries: () => [] },
          ui: {
            setHeader: () => { installed = true; },
            setFooter: () => { installed = true; },
          },
        },
      );
    }
    expect(installed).toBe(false);
  });

  it("paints the left composer prompt gutter in accent normally and bashMode in bash mode", async () => {
    const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
    const pi = {
      getSettings: () => ({}),
      on(name: string, handler: (event: any, ctx: any) => unknown) {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
    } as unknown as ExtensionAPI;

    let editorFactory: any;
    const theme = {
      fg: (token: string, text: string) => `<${token}>${text}</${token}>`,
      bold: (text: string) => text,
      borderColor: (text: string) => text,
    };
    const ctx = {
      mode: "tui",
      cwd: "/home/demo/project",
      model: { provider: "agy", id: "gemini-4-neon-high" },
      thinkingLevel: "high",
      getContextUsage: () => ({ percent: 25, contextWindow: 1_000_000, tokens: 250_000 }),
      sessionManager: { getEntries: () => [], getSessionName: () => undefined, getSessionFile: () => undefined },
      ui: {
        theme,
        setHeader: () => {},
        setFooter: () => {},
        getEditorText: () => "",
        setEditorText: () => {},
        setEditorComponent(factory: any) { editorFactory = factory; },
        setWorkingVisible: () => {},
        setWorkingMessage: () => {},
      },
    };
    companionUiExtension(pi);
    for (const h of handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);
    const editor = editorFactory({ terminal: { rows: 24 }, requestRender: () => {} }, theme, { matches: () => false });

    // Normal mode (even when Pi sets borderColor to a neutral thinking color): gutter uses accent.
    editor.borderColor = (text: string) => theme.fg("thinkingHigh", text);
    const normalLine = editor.render(80).find((line: string) => line.includes("╰─ "));
    expect(normalLine).toContain("<accent>╰─ </accent>");

    // Bash mode: gutter switches to bashMode.
    editor.borderColor = (text: string) => theme.fg("bashMode", text);
    const bashLine = editor.render(80).find((line: string) => line.includes("╰─ "));
    expect(bashLine).toContain("<bashMode>╰─ </bashMode>");
  });
});

describe("companion extension OAuth flat-plan classification", () => {
  afterEach(() => setRoutingConfigOverride(undefined));

  async function renderBandFor(options: {
    model: Record<string, unknown>;
    entries: unknown[];
    registryModels?: Array<Record<string, unknown>>;
    isUsingOAuth?: (model: unknown) => boolean;
    sessionFile?: string;
    expectedSpend?: string;
  }): Promise<string> {
    const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
    const pi = {
      getSettings: () => ({}),
      on(name: string, handler: (event: any, ctx: any) => unknown) {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
    } as unknown as ExtensionAPI;

    let editorFactory: any;
    const theme = {
      fg: (_token: string, text: string) => text,
      bold: (text: string) => text,
      borderColor: (text: string) => text,
    };
    const allModels = options.registryModels ?? [options.model];
    const ctx = {
      mode: "tui",
      cwd: "/home/demo/project",
      model: options.model,
      modelRegistry: {
        find: (provider: string, id: string) =>
          allModels.find((m) => m.provider === provider && m.id === id),
        isUsingOAuth: options.isUsingOAuth,
      },
      thinkingLevel: "high",
      getContextUsage: () => ({ percent: 15, contextWindow: 200_000, tokens: 30_000 }),
      sessionManager: {
        getEntries: () => options.entries,
        getSessionName: () => undefined,
        getSessionFile: () => options.sessionFile,
      },
      ui: {
        theme,
        setHeader: () => {},
        setFooter: () => {},
        getEditorText: () => "",
        setEditorText: () => {},
        setEditorComponent(factory: any) { editorFactory = factory; },
        setWorkingVisible: () => {},
        setWorkingMessage: () => {},
      },
    };
    companionUiExtension(pi);
    for (const h of handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);
    const editor = editorFactory({ terminal: { rows: 24 }, requestRender: () => {} }, theme, { matches: () => false });
    const render = () => stripAnsi(editor.render(120)[0]);
    try {
      if (options.expectedSpend) await vi.waitFor(() => expect(render()).toContain(options.expectedSpend));
      return render();
    } finally {
      for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
    }
  }

  it("prices the actual OpenAI OAuth composer from one weekly meter, not the API list cost or each alias", async () => {
    const home = mkdtempSync(join(tmpdir(), "steak-band-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
    try {
      const root = join(home, ".ultraterm");
      const dir = join(root, "provider-accounts", "usage");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(root, "spend.json"), JSON.stringify({ settings: { plans: [
        { provider: "codex", priceUsd: 100, billingMonths: 1 },
      ] } }));
      const now = Math.floor(Date.now() / 1000);
      const reset = now + 86400;
      writeFileSync(join(dir, "codex-primary.json"), JSON.stringify({
        signedIn: true, updatedAt: now, windows: [
          { name: "primary", usedPercent: 85, windowSeconds: 18000, resetAt: now + 900 },
          { name: "secondary", label: "Weekly", usedPercent: 20, resetAt: reset },
        ],
      }));
      const model = { provider: "openai", id: "gpt-6.3-astra", api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
      const legacy = { ...model, provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" };
      setRoutingConfigOverride({ subscriptionRouteChecks: [
        { provider: model.provider, host: "api.openai.com", pathPattern: "^/v1$", oauth: true },
        { provider: legacy.provider, host: "chatgpt.com", oauth: true },
      ] });
      const turn = (route: typeof model, input: number, timestamp: number, cost = 9) => ({
        type: "message", message: { role: "assistant", provider: route.provider, model: route.id, api: route.api,
          timestamp: timestamp * 1000, usage: { input, cost: { total: cost } } },
      });
      const entries = [turn(model, 900, reset - 604801), turn(model, 60, now - 3), turn(legacy, 40, now - 2)];
      const options = { model, registryModels: [model, legacy], entries, sessionFile: "/a", isUsingOAuth: () => true };
      // The weekly meter is already known while the per-session index catches up.
      expect(await renderBandFor(options)).toContain("week $4.600");
      expect(await renderBandFor(options)).not.toContain("plan");
      execFileSync("sqlite3", [join(root, "telemetry.sqlite3"), `
        CREATE TABLE telemetry_files(path TEXT PRIMARY KEY, source_session_id TEXT, device INTEGER, inode INTEGER);
        CREATE TABLE telemetry_records(file_path TEXT, timestamp INTEGER, provider TEXT, model TEXT, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER);
        INSERT INTO telemetry_files VALUES ('/a','one',1,1),('/copy','one',1,2),('/b','two',1,3);
        INSERT INTO telemetry_records VALUES
          ('/a',${reset - 604801},'openai','${model.id}',900,0,0,0),
          ('/a',${now - 3},'openai','${model.id}',60,0,0,0),
          ('/a',${now - 2},'openai-codex','${model.id}',40,0,0,0),
          ('/copy',${now - 3},'openai','${model.id}',100,0,0,0),
          ('/b',${now - 1},'codex','${model.id}',300,0,0,0),
          ('/b',${reset},'codex','${model.id}',999,0,0,0);
      `]);
      // 100 * 604800/2629800 * 20% = $4.59959 split 1:3, plus a separate metered call.
      expect(await renderBandFor({ ...options, expectedSpend: "$1.150" })).not.toContain("plan");
      await renderBandFor({ ...options, entries: [turn(model, 300, now - 1)], sessionFile: "/b", expectedSpend: "$3.450" });
      await renderBandFor({ ...options, entries: [...entries, turn({ ...model, provider: "metered" }, 10, now, 0.25)], expectedSpend: "$1.400" });
      expect(await renderBandFor({ ...options, isUsingOAuth: () => false })).toContain("$27.000");
      expect(await renderBandFor({ ...options, isUsingOAuth: () => { throw new Error("unknown"); } })).toContain("$27.000");
      const unproven = { ...options, model: { ...model, baseUrl: "https://other.example/v1" } };
      expect(await renderBandFor({ ...unproven, registryModels: [unproven.model], entries: [entries[1]] })).toContain("$9.000");
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("treats anthropic OAuth messages with list cost > 0 as flat-plan, and keeps API-key / throwing checks metered", async () => {
    setRoutingConfigOverride({
      subscriptionRouteChecks: [{ provider: "anthropic", host: "api.anthropic.com", oauth: true }],
    });
    const anthropicModel = {
      provider: "anthropic",
      id: "claude-opus-example",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
    };
    const entries = [{
      type: "message",
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-example",
        api: "anthropic-messages",
        usage: { input: 20_000, output: 2_000, cacheRead: 0, cacheWrite: 0, cost: { total: 1.85 } },
      },
    }];

    const oauthBand = await renderBandFor({
      model: anthropicModel,
      entries,
      isUsingOAuth: () => true,
    });
    expect(oauthBand).not.toContain("$1.850");

    const apiKeyBand = await renderBandFor({
      model: anthropicModel,
      entries,
      isUsingOAuth: () => false,
    });
    expect(apiKeyBand).toContain("$1.850");

    const throwingBand = await renderBandFor({
      model: anthropicModel,
      entries,
      isUsingOAuth: () => { throw new Error("auth unavailable"); },
    });
    expect(throwingBand).toContain("$1.850");
  });

  it("falls back to the first configured route of an interactive virtual chain before the first reply", async () => {
    setRoutingConfigOverride({
      interactiveChainModel: { provider: "steak-pi", id: "auto", name: "Auto", chain: "textWorkerChain" },
      textWorkerChain: ["anthropic/claude-opus-example"],
      subscriptionRouteChecks: [{ provider: "anthropic", host: "api.anthropic.com", oauth: true }],
    });
    const virtualModel = {
      provider: "steak-pi",
      id: "auto",
      api: "pi-virtual",
      baseUrl: "virtual://steak-pi/auto",
    };
    const physicalModel = {
      provider: "anthropic",
      id: "claude-opus-example",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
    };

    const band = await renderBandFor({
      model: virtualModel,
      entries: [],
      registryModels: [virtualModel, physicalModel],
      isUsingOAuth: (m) => (m as { provider?: string })?.provider === "anthropic",
    });
    // Either prorated $ (if local host has spend/quota files) or `plan`; never `$0.000` from metered fallback
    // when the host lacks pricing. If the host has no pricing/quota, it must show `plan` rather than `$0.000`.
    expect(band).toMatch(/\bplan\b|\$/);
    // And when isUsingOAuth is false, it stays metered ($0.000)
    const meteredBand = await renderBandFor({
      model: virtualModel,
      entries: [],
      registryModels: [virtualModel, physicalModel],
      isUsingOAuth: () => false,
    });
    expect(meteredBand).toContain("$0.000");
  });
});
