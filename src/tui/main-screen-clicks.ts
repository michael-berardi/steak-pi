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
 *
 * The position probe is robust to a busy event loop: a timeout only counts once stdin has been
 * drained (a reply already waiting behind a long render is not "unanswered"), an unanswered probe
 * is retried once, and late replies are always consumed so they never reach the editor as text.
 * Probe problems are debug-level only (see `clickExpandLogPath`). The user sees at most one notice
 * per session, and only when they forced the feature on (`STEAK_PI_CLICK_EXPAND=1`) and it cannot
 * work at all; after repeated unanswered probes the bridge silently turns reporting off so plain
 * terminal selection keeps working.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";

export const ENABLE_CLICK_REPORTING = "\x1b[?1000h\x1b[?1006h";
export const DISABLE_CLICK_REPORTING = "\x1b[?1006l\x1b[?1000l";
const CURSOR_POSITION_REQUEST = "\x1b[6n";
/** Per-attempt wait for the DSR 6n reply. tmux answers DSR itself, so a real reply is fast; this covers load. */
export const CURSOR_REPLY_TIMEOUT_MS = 1500;
/**
 * An owed DSR reply is forgotten after this long, so a key that looks like one (ESC[1;5R is ctrl+F3) is not swallowed forever
 * after a terminal dropped a probe.
 */
export const OWED_REPLY_EXPIRY_MS = 10_000;
/** Clicks in a row whose probe (and its retry) went unanswered before the bridge gives up. */
export const MAX_UNANSWERED_CLICKS = 2;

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

/** True only when the user explicitly turned click-to-expand on (not merely the UltraTerm default). */
export function isClickExpandExplicit(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "on", "true", "yes"].includes((env.STEAK_PI_CLICK_EXPAND ?? "").trim().toLowerCase());
}

/**
 * Where probe diagnostics go: `STEAK_PI_CLICK_EXPAND_LOG` (empty or "0" disables), else
 * `$XDG_CACHE_HOME/steak-pi/click-expand.log`.
 */
export function clickExpandLogPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.STEAK_PI_CLICK_EXPAND_LOG;
  if (override !== undefined) return override.trim() === "" || override.trim() === "0" ? undefined : override;
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "steak-pi", "click-expand.log");
}

/**
 * How the bridge reports. `debug` is for diagnostics nobody needs to see; `unavailable` means
 * click-to-expand cannot work at all in this terminal (the caller decides whether to show it).
 */
export interface ClickLog {
  debug(message: string): void;
  unavailable(message: string): void;
}

/** The debug log never grows past this: it rotates to `<path>.1` (one old copy kept). */
export const CLICK_EXPAND_LOG_MAX_BYTES = 256 * 1024;

export function fileDebugLog(path: string | undefined, maxBytes = CLICK_EXPAND_LOG_MAX_BYTES): (message: string) => void {
  return (message) => {
    if (!path) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      try { if (statSync(path).size >= maxBytes) renameSync(path, `${path}.1`); } catch { /* no log yet */ }
      appendFileSync(path, `${new Date().toISOString()} pid=${process.pid} ${message}\n`, { mode: 0o600 });
    } catch { /* debug log is best-effort */ }
  };
}

let noticeShown = false;

/**
 * The default policy: everything goes to the debug log; `notify` is called at most once per
 * session, and only for an `unavailable` problem when the user explicitly enabled the feature.
 */
export function createClickLog(
  env: NodeJS.ProcessEnv,
  notify?: (message: string) => void,
  debug: (message: string) => void = fileDebugLog(clickExpandLogPath(env)),
): ClickLog {
  const explicit = isClickExpandExplicit(env);
  return {
    debug,
    unavailable(message) {
      debug(message);
      if (!explicit || noticeShown || !notify) return;
      noticeShown = true;
      notify(message);
    },
  };
}

/** Test hook: forget that the once-per-session notice was shown. */
export function resetClickExpandNotice(): void {
  noticeShown = false;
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
  /** Probes written for this click (1, or 2 after the retry). */
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ClickBridge {
  dispose(): void;
}

/**
 * Install the bridge on a regular-mode TUI. Returns undefined (and changes nothing) when the TUI
 * is not in regular mode or lacks the bookkeeping the mapping needs.
 */
export function installMainScreenClicks(tui: ClickTui, log?: ClickLog): ClickBridge | undefined {
  if (tui.mode !== "regular") return undefined;
  const bookkeeping = tui as unknown as { hardwareCursorRow?: unknown; previousLines?: unknown };
  if (typeof bookkeeping.hardwareCursorRow !== "number" || !Array.isArray(bookkeeping.previousLines)) {
    log?.unavailable("click-to-expand off: this Pi TUI has no main-screen cursor bookkeeping");
    return undefined;
  }
  if (typeof tui.handleMouse !== "function") {
    log?.unavailable("click-to-expand off: this Pi TUI has no mouse dispatch");
    return undefined;
  }

  const terminal = tui.terminal;
  let disposed = false;
  let press: { col: number; row: number } | undefined;
  let pending: PendingClick | undefined;
  /**
   * DSR replies still owed by the terminal, oldest first, one per probe written: the click it was for and Pi's cursor line
   * when it was written (output after it cannot affect the reply). Terminals answer in order, so each reply belongs to the
   * oldest entry; it is consumed even when late, but only dispatched when its click is still the pending one.
   */
  let owed: Array<{ click: PendingClick; cursorLine: number; at: number }> = [];
  const expireOwed = () => {
    const now = Date.now();
    owed = owed.filter((entry) => entry.click === pending || now - entry.at < OWED_REPLY_EXPIRY_MS);
  };
  let unansweredClicks = 0;

  const write = (data: string) => {
    try { terminal.write(data); } catch (error) { log?.debug(`click-to-expand terminal write failed: ${String(error)}`); }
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

  const dispatch = (click: PendingClick, cursorRow: number, cursorLine: number) => {
    const lines = bookkeeping.previousLines as unknown[];
    const line = lineIndexForClick(click.row, cursorRow, cursorLine);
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

  const probe = (click: PendingClick) => {
    click.attempts += 1;
    expireOwed();
    owed.push({ click, cursorLine: bookkeeping.hardwareCursorRow as number, at: Date.now() });
    click.timer = setTimeout(() => {
      // A stalled event loop runs timers before it reads stdin, so a reply may already be waiting.
      // setImmediate runs after the next poll phase: only then is the probe really unanswered.
      setImmediate(() => onProbeTimeout(click));
    }, CURSOR_REPLY_TIMEOUT_MS);
    click.timer.unref?.();
    write(CURSOR_POSITION_REQUEST);
  };

  const onProbeTimeout = (click: PendingClick) => {
    if (disposed || pending !== click) return;
    if (click.attempts < 2) {
      log?.debug(`click-to-expand: no cursor position reply after ${CURSOR_REPLY_TIMEOUT_MS}ms; retrying once`);
      probe(click);
      return;
    }
    pending = undefined;
    unansweredClicks += 1;
    log?.debug(`click-to-expand: terminal did not answer the cursor position request (click ${unansweredClicks}/${MAX_UNANSWERED_CLICKS}, after retry)`);
    if (unansweredClicks >= MAX_UNANSWERED_CLICKS && state.active) {
      // Degrade to the plain terminal: no reporting, so drag-select and native clicks work as before.
      state.active = false;
      owed = [];
      write(DISABLE_CLICK_REPORTING);
      log?.unavailable("click-to-expand off: this terminal does not answer cursor position requests (ESC[6n)");
    }
  };

  const unsubscribe = tui.addInputListener((data) => {
    if (disposed) return undefined;
    if (owed.length) expireOwed();
    const reply = owed.length > 0 ? CURSOR_REPLY.exec(data) : null;
    if (reply) {
      const entry = owed.shift()!;
      unansweredClicks = 0;
      if (pending && entry.click === pending) {
        const click = pending;
        if (click.timer) clearTimeout(click.timer);
        pending = undefined;
        try { dispatch(click, Number(reply[1]), entry.cursorLine); } catch (error) { log?.debug(`click-to-expand dispatch failed: ${String(error)}`); }
      }
      return { consume: true };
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
    if (!state.active) return { consume: true };
    if (pending?.timer) clearTimeout(pending.timer);
    const click: PendingClick = {
      col: mouse.col,
      row: mouse.row,
      shift: (mouse.button & 4) !== 0,
      alt: (mouse.button & 8) !== 0,
      ctrl: (mouse.button & 16) !== 0,
      attempts: 0,
    };
    pending = click;
    probe(click);
    return { consume: true };
  });

  state.active = true;
  write(ENABLE_CLICK_REPORTING);

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      if (pending?.timer) clearTimeout(pending.timer);
      pending = undefined;
      owed = [];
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
/**
 * `notify` is the user-visible channel; it is used at most once per session and only when the
 * user explicitly enabled click-to-expand and it cannot work. Everything else is debug-only.
 */
export function ensureMainScreenClicks(tui: unknown, env: NodeJS.ProcessEnv = process.env, notify?: (message: string) => void): void {
  if (!tui || typeof tui !== "object") return;
  if (activeBridge?.tui === tui) return;
  disposeMainScreenClicks();
  if (!isClickExpandEnabled(env)) return;
  const bridge = installMainScreenClicks(tui as ClickTui, createClickLog(env, notify));
  if (bridge) activeBridge = { tui, bridge };
}

export function disposeMainScreenClicks(): void {
  activeBridge?.bridge.dispose();
  activeBridge = undefined;
}
