import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolBurstStore } from "../src/tui/tool-collapse.ts";
import {
  DISABLE_CLICK_REPORTING,
  ENABLE_CLICK_REPORTING,
  installMainScreenClicks,
  isClickExpandEnabled,
  lineIndexForClick,
  parseSgrMouse,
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
  afterEach(() => vi.useRealTimers());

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
    const bridge = installMainScreenClicks(f.tui as unknown as ClickTui)!;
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
    installMainScreenClicks(f.tui as unknown as ClickTui);
    f.send("\x1b[<0;1;1M");
    f.send("\x1b[<0;1;1m");
    f.send("\x1b[40;1R"); // line 9 - 39 < 0
    expect(f.mouse).toHaveLength(0);
  });

  it("disables reporting whenever the terminal stops and re-enables on start", () => {
    const f = fakeTui(5, 4);
    const bridge = installMainScreenClicks(f.tui as unknown as ClickTui)!;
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
    expect(installMainScreenClicks(f.tui as unknown as ClickTui)).toBeUndefined();
    expect(f.writes).toEqual([]);
  });

  it("names the cause when the terminal never answers the position request", () => {
    vi.useFakeTimers();
    const f = fakeTui(5, 4);
    const errors: string[] = [];
    installMainScreenClicks(f.tui as unknown as ClickTui, (m) => errors.push(m));
    f.send("\x1b[<0;1;1M");
    f.send("\x1b[<0;1;1m");
    vi.advanceTimersByTime(600);
    expect(errors.join("\n")).toContain("did not answer the cursor position request");
  });
});
