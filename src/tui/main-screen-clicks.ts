/**
 * Click-to-expand for Pi's regular (main-screen) TUI mode.
 *
 * Fullscreen mode already owns the mouse. Regular mode (what UltraTerm launches, inside tmux)
 * never enables mouse reporting, so clicking a finished tool block did nothing and the only way
 * to open it was the global ctrl+o toggle. This bridge:
 *
 * - turns on press/release reporting only (DECSET 1000 + SGR 1006; no motion, no drag), and only
 *   when the host terminal says it keeps plain drag-to-select working (`ULTRATERM_MOUSE_CLICKS=1`,
 *   exported by UltraTerm's harness launcher) or the operator forces it (`STEAK_PI_CLICK_EXPAND=1`);
 *   `STEAK_PI_CLICK_EXPAND=0` turns it off;
 * - turns a left press + release on the same cell into a click;
 * - asks the terminal where its cursor is (DSR 6n) and uses Pi's own cursor bookkeeping to map the
 *   clicked screen row to a rendered line, so the mapping never guesses the viewport;
 * - dispatches a normal Pi `click` mouse event through the TUI's component tree, where Pi's tool,
 *   thinking and editor components already handle it;
 * - turns reporting off whenever the terminal stops (exit, suspend, external editor) and back on
 *   when it starts again, so a shell never receives mouse escape codes.
 */

import type { TuiMouseEvent } from "@earendil-works/pi-tui";

export const ENABLE_CLICK_REPORTING = "\x1b[?1000h\x1b[?1006h";
export const DISABLE_CLICK_REPORTING = "\x1b[?1006l\x1b[?1000l";
const CURSOR_POSITION_REQUEST = "\x1b[6n";
const CURSOR_REPLY_TIMEOUT_MS = 500;

const SGR_MOUSE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;
const CURSOR_REPLY = /^\x1b\[(\d+);(\d+)R$/;
const PATCHED = Symbol.for("steak-pi.main-screen-clicks.terminal.v1");

export interface ClickTerminal {
  write(data: string): void;
  readonly columns: number;
  start?: (...args: unknown[]) => unknown;
  stop?: (...args: unknown[]) => unknown;
}

/** The subset of Pi's TUI the bridge needs. `hardwareCursorRow` and `previousLines` are TuiMainScreen bookkeeping. */
export interface ClickTui {
  mode?: string;
  terminal: ClickTerminal;
  addInputListener(listener: (data: string) => { consume?: boolean; data?: string } | undefined): () => void;
  handleMouse?(event: TuiMouseEvent): unknown;
  requestRender(force?: boolean): void;
}

export function isClickExpandEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const force = (env.STEAK_PI_CLICK_EXPAND ?? "").trim().toLowerCase();
  if (["0", "off", "false", "no"].includes(force)) return false;
  if (["1", "on", "true", "yes"].includes(force)) return true;
  return (env.ULTRATERM_MOUSE_CLICKS ?? "").trim() === "1";
}

export interface ParsedSgrMouse {
  button: number;
  /** 1-based column and row, as the terminal reports them. */
  col: number;
  row: number;
  release: boolean;
}

export function parseSgrMouse(data: string): ParsedSgrMouse | undefined {
  const m = SGR_MOUSE.exec(data);
  if (!m) return undefined;
  return { button: Number(m[1]), col: Number(m[2]), row: Number(m[3]), release: m[4] === "m" };
}

/** Rendered-line index under a clicked screen row, from the cursor's screen row and Pi's cursor line. */
export function lineIndexForClick(clickRow: number, cursorScreenRow: number, cursorLine: number): number {
  return cursorLine + (clickRow - cursorScreenRow);
}

interface PendingClick {
  col: number;
  row: number;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  /** Pi's cursor line when the position request was written; output after it cannot affect the reply. */
  cursorLine: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface ClickBridge {
  dispose(): void;
}

/**
 * Install the bridge on a regular-mode TUI. Returns undefined (and changes nothing) when the TUI
 * is not in regular mode or lacks the bookkeeping the mapping needs.
 */
export function installMainScreenClicks(tui: ClickTui, onError?: (message: string) => void): ClickBridge | undefined {
  if (tui.mode !== "regular") return undefined;
  const bookkeeping = tui as unknown as { hardwareCursorRow?: unknown; previousLines?: unknown };
  if (typeof bookkeeping.hardwareCursorRow !== "number" || !Array.isArray(bookkeeping.previousLines)) {
    onError?.("click-to-expand off: this Pi TUI has no main-screen cursor bookkeeping");
    return undefined;
  }
  if (typeof tui.handleMouse !== "function") {
    onError?.("click-to-expand off: this Pi TUI has no mouse dispatch");
    return undefined;
  }

  const terminal = tui.terminal;
  let disposed = false;
  let press: { col: number; row: number } | undefined;
  let pending: PendingClick | undefined;

  const write = (data: string) => {
    try { terminal.write(data); } catch (error) { onError?.(`click-to-expand terminal write failed: ${String(error)}`); }
  };

  // Keep reporting tied to the terminal's own lifetime (exit, ctrl+z, external editor).
  const holder = terminal as unknown as Record<symbol, { active: boolean } | undefined>;
  let lifecycle = holder[PATCHED];
  if (!lifecycle) {
    lifecycle = { active: false };
    holder[PATCHED] = lifecycle;
    const state = lifecycle;
    const origStop = terminal.stop?.bind(terminal);
    const origStart = terminal.start?.bind(terminal);
    if (origStop) {
      (terminal as { stop: (...args: unknown[]) => unknown }).stop = (...args: unknown[]) => {
        if (state.active) { try { terminal.write(DISABLE_CLICK_REPORTING); } catch { /* terminal already gone */ } }
        return origStop(...args);
      };
    }
    if (origStart) {
      (terminal as { start: (...args: unknown[]) => unknown }).start = (...args: unknown[]) => {
        const result = origStart(...args);
        if (state.active) { try { terminal.write(ENABLE_CLICK_REPORTING); } catch { /* reported on next write */ } }
        return result;
      };
    }
  }
  const state = lifecycle;
  const onExit = () => { if (state.active) { try { process.stdout.write(DISABLE_CLICK_REPORTING); } catch { /* exiting */ } } };
  process.once("exit", onExit);

  const dispatch = (click: PendingClick, cursorRow: number) => {
    const lines = bookkeeping.previousLines as unknown[];
    const line = lineIndexForClick(click.row, cursorRow, click.cursorLine);
    if (line < 0 || line >= lines.length) return;
    const result = tui.handleMouse!({
      type: "click",
      button: "left",
      x: click.col - 1,
      y: line,
      screenX: click.col - 1,
      screenY: click.row - 1,
      width: terminal.columns,
      height: lines.length,
      shift: click.shift,
      alt: click.alt,
      ctrl: click.ctrl,
      clickCount: 1,
    });
    if (result) tui.requestRender();
  };

  const unsubscribe = tui.addInputListener((data) => {
    if (disposed) return undefined;
    if (pending) {
      const reply = CURSOR_REPLY.exec(data);
      if (reply) {
        const click = pending;
        clearTimeout(click.timer);
        pending = undefined;
        try { dispatch(click, Number(reply[1])); } catch (error) { onError?.(`click-to-expand dispatch failed: ${String(error)}`); }
        return { consume: true };
      }
    }
    const mouse = parseSgrMouse(data);
    if (!mouse) return undefined;
    // Every mouse report is consumed so none reaches the editor as text.
    const base = mouse.button & 0b11;
    const motion = (mouse.button & 32) !== 0;
    const wheel = (mouse.button & 64) !== 0;
    if (wheel || motion || base !== 0) return { consume: true };
    if (!mouse.release) {
      press = { col: mouse.col, row: mouse.row };
      return { consume: true };
    }
    const started = press;
    press = undefined;
    if (!started || started.col !== mouse.col || started.row !== mouse.row) return { consume: true };
    if (pending) clearTimeout(pending.timer);
    const click: PendingClick = {
      col: mouse.col,
      row: mouse.row,
      shift: (mouse.button & 4) !== 0,
      alt: (mouse.button & 8) !== 0,
      ctrl: (mouse.button & 16) !== 0,
      cursorLine: bookkeeping.hardwareCursorRow as number,
      timer: setTimeout(() => {
        if (pending === click) {
          pending = undefined;
          onError?.("click-to-expand: terminal did not answer the cursor position request");
        }
      }, CURSOR_REPLY_TIMEOUT_MS),
    };
    click.timer.unref?.();
    pending = click;
    write(CURSOR_POSITION_REQUEST);
    return { consume: true };
  });

  state.active = true;
  write(ENABLE_CLICK_REPORTING);

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      if (pending) clearTimeout(pending.timer);
      pending = undefined;
      unsubscribe();
      process.removeListener("exit", onExit);
      if (state.active) {
        state.active = false;
        write(DISABLE_CLICK_REPORTING);
      }
    },
  };
}

let activeBridge: { tui: object; bridge: ClickBridge } | undefined;

/** Install the bridge once per live TUI (idempotent; replaces a bridge left on an older TUI). */
export function ensureMainScreenClicks(tui: unknown, env: NodeJS.ProcessEnv = process.env, onError?: (message: string) => void): void {
  if (!tui || typeof tui !== "object") return;
  if (activeBridge?.tui === tui) return;
  disposeMainScreenClicks();
  if (!isClickExpandEnabled(env)) return;
  const bridge = installMainScreenClicks(tui as ClickTui, onError);
  if (bridge) activeBridge = { tui, bridge };
}

export function disposeMainScreenClicks(): void {
  activeBridge?.bridge.dispose();
  activeBridge = undefined;
}
