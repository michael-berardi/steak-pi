/**
 * Finish guard: a turn may not end while the work the operator asked for is still open.
 *
 * Written rules ("never stop with open items") did not stop agents from marking items `blocked`
 * for reasons they could have worked on, or from ending with a "still not done" list. This turns the
 * rule into a check at the moment a turn ends. The pure decision lives here (no Pi imports, no file
 * reads, regexes compiled once); extensions/finish-guard.ts wires it to Pi and
 * src/finish-guard-hook.ts to the Claude Code Stop hook.
 *
 * It blocks only when something is open, at most `maxPushes` times per operator message, and never
 * when the operator asked to stop or hold or only wanted an answer.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface GuardTodo { content: string; status: string; reason?: string; blockedReason?: string }
export interface GuardVerdict { block: boolean; reason: string }
export interface GuardSettings { enabled: boolean; maxPushes: number; message: string }

/** What the harness knows about how the last assistant turn ended (all optional: unknown stays unknown). */
export interface GuardTurnOutcome {
  /** The harness marked the reply as an API/provider error message. */
  assistantError?: boolean;
  /** Pi/Claude Code stop reason of the last assistant message ("stop", "error", "aborted", ...). */
  lastStopReason?: string;
  /** The harness's own error text for the last assistant message. */
  errorMessage?: string;
  /** Tokens the last assistant message used; undefined when the harness does not report usage. */
  usageTokens?: number;
}

/** Names the push in transcripts; the Claude Code hook counts earlier pushes by it. */
export const FINISH_GUARD_MARK = "FINISH GUARD";
export const FINISH_GUARD_ENV = "STEAK_PI_FINISH_GUARD";
export const FINISH_GUARD_DEFAULT_MAX_PUSHES = 3;
export const FINISH_GUARD_DEFAULT_MESSAGE =
  "You are about to end the turn with requested work still open. Do not stop. Keep working until every item is done and verified. "
  + "Only a real external blocker may remain: then ask for exactly that one thing, with everything else finished.";
/** Only the tail of a long final reply is scanned for unfinished-work wording. */
const SCAN_LIMIT = 32_000;
const MAX_MESSAGE = 2_000;
const MAX_PUSH_CAP = 20;

/** A blocker an agent cannot solve itself: 2FA, an approval, a missing credential, payment, legal sign-off. */
const EXTERNAL_BLOCKER = /\b(?:2fa|two[- ]factor|otp|verification code|credential|password|api key|token expired|log ?in|sign[- ]in|payment|billing|spend|paid route|legal|sign-?off|approval card|operator approval|consent|physical|hardware)\b/i;

/** Wording that reports unfinished work instead of doing it. */
const OPEN_WORK: readonly RegExp[] = [
  /\bstill (?:not done|open|to do|left|pending|failing|unfixed|unresolved|broken)\b/i,
  /\bnot (?:done|fixed|finished|resolved|shipped|verified) yet\b/i,
  /\b(?:haven'?t|have not|didn'?t|did not) (?:fixed|fix|finished|finish|done|shipped|ship|verified|verify)\b/i,
  // The noun phrase alone also appears when describing things ("no longer counts as unfinished work"); it reports open work
  // only as a list header ("Remaining items:") or when the reply says it has some ("there are still open tasks").
  /\b(?:remaining|open|outstanding|unfinished) (?:items|work|tasks|issues)\s*:/i,
  /\b(?:still (?:have|has|got)|there (?:is|are)(?: still)?|we have|i have)\s+(?:some |a few |several |\d+ )?(?:remaining|open|outstanding|unfinished) (?:items|work|tasks|issues)\b/i,
  /\bleft to do\b/i,
  /\bnext (?:step|i'?ll|i will)\b/i,
  // 2026-11-08: a reply ended with "One gap I'm fixing now", "still needs a test and the build", "I haven't published
  // it yet" and "**Next:** I'll add ..." and none of the patterns above caught it.
  /(?:^|\n)\W*next\W*:\W*(?:i'?ll|i will|i'?m)\b/i,
  /\b(?:i'?m|i am) (?:fixing|working on|finishing|building|adding|shipping) (?:it|that|this|them) now\b/i,
  /\b(?:gap|issue|bug|part) (?:i'?m|i am) (?:fixing|working on|finishing) now\b/i,
  /\bstill needs? (?:a |the |an )?(?:test|tests|build|release|fix|review|deploy|install|verification)\b/i,
  /\b(?:haven'?t|have not|didn'?t|did not) (?:published|publish|released|release|deployed|deploy|installed|install|built|build|tested|test|merged|merge|pushed|push)\b/i,
  /\bnot (?:published|released|deployed|installed|built|tested|merged|pushed) yet\b/i,
  /\bwhat'?s left\b/i,
  /\bnot yet (?:fixed|done|addressed)\b/i,
];

/** The operator told the agent to stop or hold, or only wanted an answer: never force more work. */
const OPERATOR_STOP = /^\s*(?:hold|stop|pause)\b|\b(?:just|only) answer\b|\bdon'?t (?:do|change|touch) anything\b|\bno changes\b/i;
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const DONE_STATUS = new Set(["done", "completed", "dropped", "cancelled"]);

/** The operator's own words: harness reminders and attached context are not the operator talking. */
export const operatorText = (text: string): string => (text || "").replace(SYSTEM_REMINDER, "").trim();

const blockedReasonOf = (item: GuardTodo): string => item.blockedReason || item.reason || "";

/** Items that still need work. `blocked` stays open unless its reason is a real external blocker. */
export function openTodos(items: readonly GuardTodo[]): GuardTodo[] {
  return items.filter((item) => {
    const status = (item.status || "").toLowerCase();
    if (DONE_STATUS.has(status)) return false;
    return !(status === "blocked" && EXTERNAL_BLOCKER.test(blockedReasonOf(item)));
  });
}

/** Quoted spans ("...", “...”, `...`) and code blocks are words being cited or shown, not the reply's own report. */
const QUOTED = /```[\s\S]*?```|`[^`\n]*`|"[^"\n]{0,200}"|“[^”\n]{0,200}”/g;

export function openWorkPhrases(text: string): string[] {
  const found: string[] = [];
  if (!text) return found;
  const scan = (text.length > SCAN_LIMIT ? text.slice(-SCAN_LIMIT) : text).replace(QUOTED, " ");
  for (const pattern of OPEN_WORK) {
    const match = pattern.exec(scan);
    if (match) found.push(match[0]);
  }
  return found;
}

/**
 * Decide whether the turn may end. `continuations` counts how often the guard already pushed this operator
 * request on; at `maxPushes` the turn ends anyway (no endless loop) and the agent must name the real blocker.
 */
export function finishVerdict(opts: {
  todos: readonly GuardTodo[]; finalText: string; lastUserText: string; continuations: number; maxPushes?: number; message?: string;
} & GuardTurnOutcome): GuardVerdict {
  if (opts.continuations >= (opts.maxPushes ?? FINISH_GUARD_DEFAULT_MAX_PUSHES)) return { block: false, reason: "push cap reached" };
  if (isErrorTurn(opts)) return { block: false, reason: "the turn ended in an error, not an answer" };
  const open = openTodos(opts.todos);
  const phrases = openWorkPhrases(opts.finalText);
  if (!open.length && !phrases.length) return { block: false, reason: "nothing open" };
  if (OPERATOR_STOP.test(operatorText(opts.lastUserText))) return { block: false, reason: "operator asked to stop or only answer" };
  const lines = [`${FINISH_GUARD_MARK}: ${opts.message || FINISH_GUARD_DEFAULT_MESSAGE}`];
  if (open.length) {
    lines.push("Open todo items:");
    for (const item of open) {
      const why = blockedReasonOf(item);
      lines.push(`- [${item.status}] ${item.content}${why ? ` (blocked: ${why})` : ""}`);
    }
    lines.push("A 'blocked' item counts as open unless its reason is a real external blocker (2FA, credential, payment/spend approval, legal sign-off).");
  }
  if (phrases.length) lines.push(`Your reply reports unfinished work instead of doing it: ${phrases.map((phrase) => `"${phrase}"`).join(", ")}.`);
  return { block: true, reason: lines.join("\n") };
}

/**
 * A provider/CLI failure printed as ordinary reply text: a `⚠` or `Error:` banner at the start of a reply that used
 * zero tokens (e.g. "⚠ failed to construct executor: plan model not specified; you must specify a valid model").
 * Provider-neutral: only the shape counts, never a model or a vendor name. A reply with unknown usage is not one, and
 * since some providers report zero instead of unknown, wording an agent uses itself ("Failed to ...") is not one either.
 */
const PROVIDER_BANNER = /^(?:⚠|error:)/i;
/** Explicit API/gRPC status-code banner (e.g. `⚠ INVALID_ARGUMENT (code 400): ...`): an error whatever the usage. */
const EXPLICIT_PROVIDER_BANNER = /^⚠\s+[A-Z][A-Z0-9_]{2,}\s*\(code\s+\d+\):/;
export function isProviderErrorBanner(text: string, usageTokens?: number): boolean {
  const trimmed = (text ?? "").trim();
  // Explicit status banners count even when tokens/thinking ran before the failure (usage nonzero or unknown):
  // thinking before a 400/429/500 banner is not the model delivering an answer.
  if (EXPLICIT_PROVIDER_BANNER.test(trimmed)) return true;
  if (usageTokens !== 0) return false;
  return PROVIDER_BANNER.test(trimmed);
}

/**
 * The turn ended in an error, an abort or a zero-usage provider banner instead of an answer: the guard must never push
 * on it, because the model never got to speak. Unknown fields (undefined) never count as an error.
 */
export function isErrorTurn(turn: GuardTurnOutcome & { finalText?: string }): boolean {
  if (turn.assistantError === true) return true;
  if (turn.errorMessage && turn.errorMessage.trim()) return true;
  if (turn.lastStopReason === "error" || turn.lastStopReason === "aborted") return true;
  return isProviderErrorBanner(turn.finalText ?? "", turn.usageTokens);
}

/**
 * Largest token count in a harness usage record, 0 only when all are 0: Pi's `{ input, output, cacheRead, cacheWrite,
 * totalTokens }` or Claude Code's `{ input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens }`.
 * Undefined when omitted.
 */
export function usageTokensOf(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const keys = ["totalTokens", "input", "output", "cacheRead", "cacheWrite", "input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
  let max = 0;
  let seen = false;
  for (const key of keys) {
    const value = u[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    seen = true;
    max = Math.max(max, value);
  }
  return seen ? max : undefined;
}

/** Text of a message `content`: a string, or the text parts of a part list (Pi and Claude Code share this shape). */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    if (part && part.type === "text" && typeof part.text === "string") out = out ? `${out}\n${part.text}` : part.text;
  }
  return out;
}

/** Flatten a todo tool's `state.phases` into items; undefined when the value is not a phase list. */
export function todosOfPhases(phases: unknown): GuardTodo[] | undefined {
  if (!Array.isArray(phases)) return undefined;
  const items: GuardTodo[] = [];
  for (const phase of phases) {
    if (!phase || !Array.isArray(phase.items)) continue;
    for (const item of phase.items) {
      if (item && typeof item === "object") items.push({ content: String(item.content ?? ""), status: String(item.status ?? ""), reason: typeof item.reason === "string" ? item.reason : undefined });
    }
  }
  return items;
}

/** Pi's agent folder: PI_CODING_AGENT_DIR when set, else ~/.pi/agent. */
function agentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR;
  return configured && configured.trim() ? configured : join(homedir(), ".pi", "agent");
}

const OFF_VALUES = new Set(["0", "false", "off", "no"]);

/**
 * Operator settings from `finishGuard` in `~/.pi/agent/steak-pi.json` (or steak-pi.json under PI_CODING_AGENT_DIR):
 * `false`, or `{ "enabled": true, "maxPushes": 3, "message": "..." }`. On by default; a missing or malformed
 * file keeps the defaults. STEAK_PI_FINISH_GUARD=0 turns it off whatever the file says.
 */
export function finishGuardSettings(path?: string): GuardSettings {
  const settings: GuardSettings = { enabled: true, maxPushes: FINISH_GUARD_DEFAULT_MAX_PUSHES, message: FINISH_GUARD_DEFAULT_MESSAGE };
  try {
    const raw = JSON.parse(readFileSync(path ?? join(agentDir(), "steak-pi.json"), "utf8"))?.finishGuard;
    if (raw === false) settings.enabled = false;
    else if (raw && typeof raw === "object") {
      if (raw.enabled === false) settings.enabled = false;
      if (Number.isInteger(raw.maxPushes) && raw.maxPushes >= 0) settings.maxPushes = Math.min(raw.maxPushes, MAX_PUSH_CAP);
      if (typeof raw.message === "string" && raw.message.trim()) settings.message = raw.message.trim().slice(0, MAX_MESSAGE);
    }
  } catch {
    // Missing or malformed settings keep the defaults.
  }
  if (OFF_VALUES.has((process.env[FINISH_GUARD_ENV] ?? "").trim().toLowerCase())) settings.enabled = false;
  return settings;
}
