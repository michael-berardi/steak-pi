import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolBurstStore } from "../src/tui/tool-collapse.ts";
import {
  CURSOR_REPLY_TIMEOUT_MS,
  DISABLE_CLICK_REPORTING,
  ENABLE_CLICK_REPORTING,
  OWED_REPLY_EXPIRY_MS,
  clickExpandLogPath,
  createClickLog,
  disposeMainScreenClicks,
  ensureMainScreenClicks,
  installMainScreenClicks,
  isClickExpandExplicit,
  resetClickExpandNotice,
  isClickExpandEnabled,
  lineIndexForClick,
  parseSgrMouse,
  type ClickBridge,
  type ClickTui,
} from "../src/tui/main-screen-clicks.ts";
import { stripAnsi } from "../src/tui/format.ts";

function runCommand(store: ToolBurstStore, id: string, command: string, fail = false) {
  store.registerCall(id, "bash", { command }, "/repo", { argsComplete: true, executionStarted: true });
  store.applyResult(id, { content: [{ type: "text", text: fail ? "Traceback (most recent call last):" : "ok" }] }, { isError: fail, isPartial: false });
}

describe("ctrl+o hint only on the live burst", () => {
  it("drops the hint from finished bursts and keeps it on the open one", () => {
    const store = new ToolBurstStore(true);
    runCommand(store, "a1", "ls site");
    runCommand(store, "a2", "cat AGENTS.md");
    expect(stripAnsi(store.renderForToolCall("a2", 120)[0])).toContain("ctrl+o");

    // Assistant prose seals the burst: it is finished, so no hint.
    store.sealOpenBurst();
    const sealed = store.renderForToolCall("a2", 120).map(stripAnsi);
    expect(sealed.join("\n")).not.toContain("ctrl+o");

    runCommand(store, "b1", "cat brief.md", true);
    expect(stripAnsi(store.renderForToolCall("b1", 120)[0])).toContain("ctrl+o");
    store.sealOpenBurst();
    const failed = store.renderForToolCall("b1", 120).map(stripAnsi).join("\n");
    expect(failed).toContain("Traceback");
    expect(failed).not.toContain("ctrl+o");
    // The earlier finished burst never got its hint back.
    expect(store.renderForToolCall("a2", 120).map(stripAnsi).join("\n")).not.toContain("ctrl+o");
  });

  it("repaints the anchor once when a burst is sealed so the hint disappears", () => {
    const store = new ToolBurstStore(true);
    const invalidate = vi.fn();
    store.registerCall("c1", "bash", { command: "npm test" }, "/repo", { argsComplete: true, executionStarted: true, invalidate });
    store.applyResult("c1", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    invalidate.mockClear();
    store.sealOpenBurst();
    expect(invalidate).toHaveBeenCalledTimes(1);
    store.sealOpenBurst();
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("history replay (session resume) shows no hint on any finished burst", () => {
    const store = new ToolBurstStore(true);
    store.indexSessionBranch([
      { type: "message", message: { role: "user", content: "go" } },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "h1", name: "bash", arguments: { command: "ls" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "h1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
    ], "/repo");
    const lines = store.renderForToolCall("h1", 120).map(stripAnsi).join("\n");
    expect(lines).not.toContain("ctrl+o");
  });
});

describe("main-screen click-to-expand bridge", () => {
  const bridges: ClickBridge[] = [];
  const install = (...args: Parameters<typeof installMainScreenClicks>): ClickBridge | undefined => {
    const bridge = installMainScreenClicks(...args);
    if (bridge) bridges.push(bridge);
    return bridge;
  };
  afterEach(() => {
    while (bridges.length) bridges.pop()?.dispose();
    disposeMainScreenClicks();
    vi.useRealTimers();
  });

  function fakeTui(lines: number, cursorLine: number) {
    const writes: string[] = [];
    let listener: ((data: string) => { consume?: boolean } | undefined) | undefined;
    const mouse: unknown[] = [];
    const tui = {
      mode: "regular",
      hardwareCursorRow: cursorLine,
      previousLines: Array.from({ length: lines }, (_, i) => `line ${i}`),
      terminal: {
        columns: 100,
        write: (d: string) => { writes.push(d); },
        start: vi.fn(),
        stop: vi.fn(),
      },
      addInputListener(fn: (data: string) => { consume?: boolean } | undefined) {
        listener = fn;
        return () => { listener = undefined; };
      },
      handleMouse: (event: unknown) => { mouse.push(event); return { handled: true }; },
      requestRender: vi.fn(),
    };
    return { tui, writes, mouse, send: (d: string) => listener?.(d), hasListener: () => Boolean(listener) };
  }

  it("is enabled only when the host keeps drag-select working, or when forced", () => {
    expect(isClickExpandEnabled({})).toBe(false);
    expect(isClickExpandEnabled({ ULTRATERM_MOUSE_CLICKS: "1" })).toBe(true);
    expect(isClickExpandEnabled({ ULTRATERM_MOUSE_CLICKS: "1", STEAK_PI_CLICK_EXPAND: "0" })).toBe(false);
    expect(isClickExpandEnabled({ STEAK_PI_CLICK_EXPAND: "1" })).toBe(true);
  });

  it("parses SGR reports and maps a screen row to a rendered line", () => {
    expect(parseSgrMouse("\x1b[<0;5;3M")).toEqual({ button: 0, col: 5, row: 3, release: false });
    expect(parseSgrMouse("\x1b[<0;5;3m")?.release).toBe(true);
    expect(parseSgrMouse("hello")).toBeUndefined();
    // Cursor on line 80 at screen row 40: screen row 10 is line 50.
    expect(lineIndexForClick(10, 40, 80)).toBe(50);
  });

  it("turns a left click into a Pi click on the right line and consumes every mouse report", () => {
    const f = fakeTui(100, 80);
    const bridge = install(f.tui as unknown as ClickTui)!;
    expect(f.writes).toContain(ENABLE_CLICK_REPORTING);
    expect(f.send("\x1b[<0;7;10M")).toEqual({ consume: true });
    expect(f.send("\x1b[<0;7;10m")).toEqual({ consume: true });
    expect(f.writes).toContain("\x1b[6n");
    expect(f.send("\x1b[40;1R")).toEqual({ consume: true });
    expect(f.mouse).toHaveLength(1);
    expect(f.mouse[0]).toMatchObject({ type: "click", button: "left", x: 6, y: 50, width: 100, height: 100 });
    expect(f.tui.requestRender).toHaveBeenCalled();

    // Right click, wheel and a press/release on different cells are swallowed without a click.
    expect(f.send("\x1b[<2;7;10M")).toEqual({ consume: true });
    expect(f.send("\x1b[<64;7;10M")).toEqual({ consume: true });
    f.send("\x1b[<0;7;10M");
    f.send("\x1b[<0;9;12m");
    expect(f.mouse).toHaveLength(1);

    // Ordinary keys pass through untouched.
    expect(f.send("a")).toBeUndefined();
    // A cursor reply with no click pending is not ours.
    expect(f.send("\x1b[5;1R")).toBeUndefined();

    bridge.dispose();
    expect(f.writes[f.writes.length - 1]).toBe(DISABLE_CLICK_REPORTING);
    expect(f.hasListener()).toBe(false);
  });

  it("ignores clicks outside the rendered lines", () => {
    const f = fakeTui(10, 9);
    install(f.tui as unknown as ClickTui);
    f.send("\x1b[<0;1;1M");
    f.send("\x1b[<0;1;1m");
    f.send("\x1b[40;1R"); // line 9 - 39 < 0
    expect(f.mouse).toHaveLength(0);
  });

  it("disables reporting whenever the terminal stops and re-enables on start", () => {
    const f = fakeTui(5, 4);
    const bridge = install(f.tui as unknown as ClickTui)!;
    f.writes.length = 0;
    f.tui.terminal.stop();
    expect(f.writes).toEqual([DISABLE_CLICK_REPORTING]);
    f.tui.terminal.start();
    expect(f.writes).toEqual([DISABLE_CLICK_REPORTING, ENABLE_CLICK_REPORTING]);
    bridge.dispose();
    f.writes.length = 0;
    f.tui.terminal.stop();
    expect(f.writes).toEqual([]);
  });

  it("does nothing in fullscreen mode, which owns the mouse already", () => {
    const f = fakeTui(5, 4);
    f.tui.mode = "fullscreen";
    expect(install(f.tui as unknown as ClickTui)).toBeUndefined();
    expect(f.writes).toEqual([]);
  });

  // Advance past one probe timeout and let the post-poll setImmediate check run.
  async function expireProbe() {
    await vi.advanceTimersByTimeAsync(CURSOR_REPLY_TIMEOUT_MS + 10);
  }

  function click(f: ReturnType<typeof fakeTui>, col = 1, row = 1) {
    f.send(`\x1b[<0;${col};${row}M`);
    f.send(`\x1b[<0;${col};${row}m`);
  }

  it("records an unanswered probe at debug level only and never notifies by default (UltraTerm)", async () => {
    vi.useFakeTimers();
    resetClickExpandNotice();
    const notices: string[] = [];
    const debug: string[] = [];
    const f = fakeTui(5, 4);
    install(f.tui as unknown as ClickTui, createClickLog({ ULTRATERM_MOUSE_CLICKS: "1" }, (m) => notices.push(m), (m) => debug.push(m)));
    for (let i = 0; i < 4; i++) { click(f); await expireProbe(); await expireProbe(); }
    expect(notices).toEqual([]);
    expect(debug.join("\n")).toContain("did not answer the cursor position request");
    expect(debug.join("\n")).toContain("cursor position requests (ESC[6n)");
  });

  it("retries an unanswered probe once and dispatches on the retry's reply", async () => {
    vi.useFakeTimers();
    const debug: string[] = [];
    const f = fakeTui(100, 80);
    install(f.tui as unknown as ClickTui, { debug: (m) => debug.push(m), unavailable: (m) => debug.push(m) });
    click(f, 7, 10);
    expect(f.writes.filter((w) => w === "\x1b[6n")).toHaveLength(1);
    await expireProbe();
    expect(f.writes.filter((w) => w === "\x1b[6n")).toHaveLength(2);
    expect(f.send("\x1b[40;1R")).toEqual({ consume: true });
    expect(f.mouse).toHaveLength(1);
    expect(f.mouse[0]).toMatchObject({ y: 50 });
    // The first probe's late reply is still consumed instead of leaking into the editor.
    expect(f.send("\x1b[40;1R")).toEqual({ consume: true });
    expect(f.mouse).toHaveLength(1);
    // Nothing owed any more: an unrelated reply passes through.
    expect(f.send("\x1b[40;1R")).toBeUndefined();
    expect(debug.join("\n")).not.toContain("did not answer");
  });

  it("a late reply for the first probe uses the cursor line it was written at, and the retry's reply is only consumed", async () => {
    vi.useFakeTimers();
    const f = fakeTui(100, 80);
    install(f.tui as unknown as ClickTui, { debug: () => {}, unavailable: () => {} });
    click(f, 7, 10); // probe 1 at cursor line 80
    f.tui.hardwareCursorRow = 85; // Pi rendered 5 more lines before the retry
    await expireProbe(); // probe 2 at cursor line 85
    expect(f.writes.filter((w) => w === "\x1b[6n")).toHaveLength(2);
    // The first reply is probe 1's: cursor on screen row 40 when the cursor line was 80.
    expect(f.send("\x1b[40;1R")).toEqual({ consume: true });
    expect(f.mouse).toEqual([expect.objectContaining({ y: 50 })]);
    // The retry's reply comes next: consumed, never dispatched again.
    expect(f.send("\x1b[45;1R")).toEqual({ consume: true });
    expect(f.mouse).toHaveLength(1);
  });

  it("a reply owed to an earlier click never dispatches the next one", async () => {
    vi.useFakeTimers();
    const f = fakeTui(100, 80);
    install(f.tui as unknown as ClickTui, { debug: () => {}, unavailable: () => {} });
    click(f, 7, 10); // click A, probe at line 80
    f.tui.hardwareCursorRow = 90;
    click(f, 7, 20); // click B replaces A, probe at line 90
    expect(f.send("\x1b[40;1R")).toEqual({ consume: true }); // A's reply
    expect(f.mouse).toHaveLength(0);
    expect(f.send("\x1b[50;1R")).toEqual({ consume: true }); // B's reply: line 90 + (20 - 50) = 60
    expect(f.mouse).toEqual([expect.objectContaining({ y: 60 })]);
  });

  it("forgets owed replies after a while, so ctrl+F3 (ESC[1;5R) reaches the editor", async () => {
    vi.useFakeTimers();
    const f = fakeTui(5, 4);
    install(f.tui as unknown as ClickTui, { debug: () => {}, unavailable: () => {} });
    click(f); await expireProbe(); await expireProbe(); // two probes, never answered
    expect(f.send("\x1b[1;5R")).toEqual({ consume: true }); // within the window it still counts as a late reply
    await vi.advanceTimersByTimeAsync(OWED_REPLY_EXPIRY_MS);
    expect(f.send("\x1b[1;5R")).toBeUndefined();
  });

  it("never expires the owed entry for a still-pending click when the clock jumps past expiry", async () => {
    // Real setImmediate so the probe stays pending when timers/Date jump past OWED_REPLY_EXPIRY_MS.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fakeTui(100, 80);
    install(f.tui as unknown as ClickTui, { debug: () => {}, unavailable: () => {} });
    click(f, 7, 10);
    vi.advanceTimersByTime(OWED_REPLY_EXPIRY_MS + 1000);
    expect(f.send("\x1b[40;1R")).toEqual({ consume: true });
    expect(f.mouse).toEqual([expect.objectContaining({ y: 50 })]);
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("owes nothing once reporting is turned off", async () => {
    vi.useFakeTimers();
    const f = fakeTui(5, 4);
    install(f.tui as unknown as ClickTui, { debug: () => {}, unavailable: () => {} });
    click(f); await expireProbe(); await expireProbe();
    click(f); await expireProbe(); await expireProbe(); // degraded: reporting off
    expect(f.writes[f.writes.length - 1]).toBe(DISABLE_CLICK_REPORTING);
    expect(f.send("\x1b[1;5R")).toBeUndefined();
  });

  it("does not time out when the reply is already queued behind a stalled event loop", async () => {
    // Real setImmediate: the post-poll check must see input that arrived in the same loop turn.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const debug: string[] = [];
    const f = fakeTui(100, 80);
    install(f.tui as unknown as ClickTui, { debug: (m) => debug.push(m), unavailable: (m) => debug.push(m) });
    click(f, 7, 10);
    // The timer fires late (loop was stalled), but the reply is read before the setImmediate check.
    vi.advanceTimersByTime(CURSOR_REPLY_TIMEOUT_MS + 10);
    f.send("\x1b[40;1R");
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.mouse).toHaveLength(1);
    expect(f.writes.filter((w) => w === "\x1b[6n")).toHaveLength(1);
    expect(debug).toEqual([]);
  });

  it("degrades silently to plain terminal behaviour after repeated unanswered clicks", async () => {
    vi.useFakeTimers();
    const f = fakeTui(5, 4);
    const unavailable: string[] = [];
    install(f.tui as unknown as ClickTui, { debug: () => {}, unavailable: (m) => unavailable.push(m) });
    click(f); await expireProbe(); await expireProbe();
    expect(unavailable).toEqual([]);
    click(f); await expireProbe(); await expireProbe();
    expect(unavailable).toHaveLength(1);
    expect(f.writes[f.writes.length - 1]).toBe(DISABLE_CLICK_REPORTING);
    // No further probes once degraded, and a later terminal restart does not re-enable reporting.
    const probes = f.writes.filter((w) => w === "\x1b[6n").length;
    click(f);
    expect(f.writes.filter((w) => w === "\x1b[6n")).toHaveLength(probes);
    f.writes.length = 0;
    f.tui.terminal.start();
    expect(f.writes).toEqual([]);
  });

  it("shows at most one concise notice per session when the user explicitly enabled it", async () => {
    vi.useFakeTimers();
    resetClickExpandNotice();
    const notices: string[] = [];
    const env = { STEAK_PI_CLICK_EXPAND: "1" };
    for (let n = 0; n < 2; n++) {
      const f = fakeTui(5, 4);
      install(f.tui as unknown as ClickTui, createClickLog(env, (m) => notices.push(m), () => {}));
      for (let i = 0; i < 3; i++) { click(f); await expireProbe(); await expireProbe(); }
    }
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("does not answer cursor position requests");
  });

  it("does not notify about missing TUI support unless explicitly enabled", () => {
    resetClickExpandNotice();
    const notices: string[] = [];
    const tui = { mode: "regular", terminal: { columns: 80, write() {} }, addInputListener: () => () => {}, requestRender() {} };
    ensureMainScreenClicks(tui, { ULTRATERM_MOUSE_CLICKS: "1", STEAK_PI_CLICK_EXPAND_LOG: "" }, (m) => notices.push(m));
    expect(notices).toEqual([]);
    ensureMainScreenClicks({ ...tui }, { STEAK_PI_CLICK_EXPAND: "1", STEAK_PI_CLICK_EXPAND_LOG: "" }, (m) => notices.push(m));
    expect(notices).toEqual(["click-to-expand off: this Pi TUI has no main-screen cursor bookkeeping"]);
    disposeMainScreenClicks();
  });

  it("knows explicit opt-in from the UltraTerm default and where the debug log goes", () => {
    expect(isClickExpandExplicit({ ULTRATERM_MOUSE_CLICKS: "1" })).toBe(false);
    expect(isClickExpandExplicit({ STEAK_PI_CLICK_EXPAND: "on" })).toBe(true);
    expect(clickExpandLogPath({ XDG_CACHE_HOME: "/tmp/x" })).toBe("/tmp/x/steak-pi/click-expand.log");
    expect(clickExpandLogPath({ STEAK_PI_CLICK_EXPAND_LOG: "0" })).toBeUndefined();
  });
});


describe("click-expand debug log", () => {
  it("rotates at its size bound and keeps one old copy", async () => {
    const { mkdtempSync, readFileSync, existsSync, rmSync, statSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { fileDebugLog } = await import("../src/tui/main-screen-clicks.ts");
    const dir = mkdtempSync(join(tmpdir(), "click-log-"));
    try {
      const path = join(dir, "click-expand.log");
      const log = fileDebugLog(path, 200);
      for (let i = 0; i < 20; i++) log(`line ${i} ${"x".repeat(40)}`);
      expect(statSync(path).size).toBeLessThan(200 + 120);
      expect(existsSync(`${path}.1`)).toBe(true);
      expect(existsSync(`${path}.2`)).toBe(false);
      expect(readFileSync(path, "utf8")).toMatch(/line 19/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
