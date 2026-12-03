/**
 * Old large tool outputs, shortened in later requests.
 *
 * A 40 KB test log or grep dump is read once, then re-sent with every later turn until the session compacts. On the
 * operator machine that was ~1.7B cache-read tokens a week (2026-12-03). Once such an output is `afterTurns` assistant
 * turns old, later requests carry only its first and last part and a note saying how to get the rest back. The session
 * file is never changed: this is a per-request lens, like snap frames.
 *
 * Cache: shortening an output rewrites everything after it in the provider's prompt cache. So outputs are shortened in
 * batches, only once at least `batchChars` of ripe output has accumulated, and the decision is replayed from the history
 * itself, never from timing or in-memory state: two builds of the same history are byte-identical. On last week's
 * history that gave 91 batches instead of ~1,500 single cuts, ~182M input-token equivalents saved for ~1M spent on rewrites.
 */
import type { AgentLikeMessage } from "./transforms";

export interface ElideSettings {
  enabled: boolean;
  /** Only outputs at least this long (characters) are shortened. */
  minChars: number;
  /** An output is ripe once this many assistant turns followed it. */
  afterTurns: number;
  /** Characters kept: the first `keepChars * 0.4` and the last `keepChars * 0.6` (errors and summaries sit at the end). */
  keepChars: number;
  /** The batch threshold: shortened only once this many ripe characters can be removed at once. */
  batchChars: number;
  /** Tools whose results may be shortened. Results of other tools (edits, subagent reports, recall) are never touched. */
  tools: string[];
}

export const DEFAULT_ELIDE: ElideSettings = {
  enabled: true,
  minChars: 16_000,
  afterTurns: 3,
  keepChars: 6_000,
  batchChars: 200_000,
  tools: ["bash", "grep", "find", "ls", "read"],
};

const MARK = "[ultracompress: ";

function textOf(m: AgentLikeMessage): { length: number; only: boolean } {
  if (typeof m.content === "string") return { length: m.content.length, only: true };
  let length = 0;
  let only = true;
  for (const block of m.content ?? []) {
    if (typeof block?.text === "string") length += (block.text as string).length;
    else only = false; // an image or other block: leave the message alone
  }
  return { length, only };
}

function joined(m: AgentLikeMessage): string {
  if (typeof m.content === "string") return m.content;
  return (m.content ?? []).map((b) => (typeof b?.text === "string" ? (b.text as string) : "")).join("\n");
}

function argPath(m: AgentLikeMessage, calls: Map<string, { name: string; args: Record<string, unknown> }>): string | undefined {
  const call = typeof m.toolCallId === "string" ? calls.get(m.toolCallId) : undefined;
  const value = call?.args?.path ?? call?.args?.file_path;
  return typeof value === "string" && value ? value : undefined;
}

function fullOutputPath(m: AgentLikeMessage): string | undefined {
  const details = m.details as { fullOutputPath?: unknown } | undefined;
  return typeof details?.fullOutputPath === "string" ? details.fullOutputPath : undefined;
}

/** Indices of tool results to shorten in this request, replayed turn by turn from the history alone. */
export function elisionPlan(messages: AgentLikeMessage[], s: ElideSettings): Set<number> {
  const out = new Set<number>();
  if (!s.enabled) return out;
  const tools = new Set(s.tools);
  const pending: Array<{ index: number; turn: number; removable: number }> = [];
  let turn = 0;
  messages.forEach((m, index) => {
    if (m.role === "toolResult") {
      if (m.isError === true || typeof m.toolName !== "string" || !tools.has(m.toolName)) return;
      const { length, only } = textOf(m);
      if (!only || length < s.minChars || joined(m).includes(MARK)) return;
      pending.push({ index, turn, removable: length - s.keepChars });
      return;
    }
    if (m.role !== "assistant") return;
    turn += 1;
    const ripe = pending.filter((p) => turn - p.turn > s.afterTurns);
    if (ripe.reduce((sum, p) => sum + p.removable, 0) < s.batchChars) return;
    for (const p of ripe) out.add(p.index);
    for (const p of ripe) pending.splice(pending.indexOf(p), 1);
  });
  return out;
}

/** The shortened text: start, a note naming what was left out and how to get it back, end. */
export function shortened(m: AgentLikeMessage, s: ElideSettings, source?: string): string {
  const text = joined(m);
  const head = Math.floor(s.keepChars * 0.4);
  const tail = s.keepChars - head;
  const left = text.length - head - tail;
  const where = fullOutputPath(m)
    ? `the full output is saved at ${fullOutputPath(m)}`
    : source
      ? `read ${source} again if you need it`
      : "run the command again if you need it";
  return `${text.slice(0, head)}\n\n${MARK}${left} characters of this older ${m.toolName} output are left out to keep requests small; ${where}]\n\n${text.slice(text.length - tail)}`;
}

/** Apply the plan to a request's messages. Returns undefined when nothing changes (the request goes out untouched). */
export function elideOldOutputs(messages: AgentLikeMessage[], s: ElideSettings): AgentLikeMessage[] | undefined {
  const plan = elisionPlan(messages, s);
  if (plan.size === 0) return undefined;
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const block of m.content) {
      if (block?.type === "toolCall" && typeof block.id === "string") {
        calls.set(block.id, { name: String(block.name ?? ""), args: (block.arguments as Record<string, unknown>) ?? {} });
      }
    }
  }
  return messages.map((m, index) => {
    if (!plan.has(index)) return m;
    const source = m.toolName === "read" ? argPath(m, calls) : undefined;
    return { ...m, content: [{ type: "text", text: shortened(m, s, source) }] };
  });
}

export function mergeElide(raw: unknown): ElideSettings {
  const out: ElideSettings = { ...DEFAULT_ELIDE, tools: [...DEFAULT_ELIDE.tools] };
  if (!raw || typeof raw !== "object") return out;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled === "boolean") out.enabled = obj.enabled;
  const int = (v: unknown, min: number, max: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.floor(v))) : undefined);
  out.minChars = int(obj.minChars, 4_000, 1_000_000) ?? out.minChars;
  out.afterTurns = int(obj.afterTurns, 1, 100) ?? out.afterTurns;
  out.keepChars = int(obj.keepChars, 1_000, 50_000) ?? out.keepChars;
  out.batchChars = int(obj.batchChars, 0, 5_000_000) ?? out.batchChars;
  if (out.keepChars >= out.minChars) out.keepChars = Math.floor(out.minChars / 2);
  if (Array.isArray(obj.tools)) out.tools = obj.tools.filter((t): t is string => typeof t === "string" && t !== "ultracompress_recall");
  return out;
}
