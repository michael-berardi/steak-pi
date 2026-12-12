/**
 * Keep per-turn content out of a route's reusable prompt prefix.
 *
 * A local llama.cpp server reuses its prompt cache only for an identical prefix, so anything that changes between two
 * consecutive turns *ahead of* the stable text costs a re-evaluation of everything after it. Steak Pi appends two such
 * blocks to the end of the fixed prompt — the route-availability line (refreshed at most once a minute, and it carries
 * clock times) and the active todo plan's guidance — which puts them in front of the whole conversation on every
 * request. One recorded session on a local route re-evaluated 20,504 to 32,736 prompt tokens per ordinary turn for
 * exactly this reason: only the fixed prefix was reusable.
 *
 * Direct Responses can move an updated instruction to a user boundary while keeping its original role.
 * The first change to an existing head instruction can still invalidate history. Stable prompts stay untouched.
 *
 * Local routes merge the blocks into the last user message because some chat templates require a single
 * leading system message.
 */

/**
 * Agent-facing maintenance contract, injected only while an unfinished plan
 * exists. It states the recording duties and never the current status, so the
 * prompt cannot fabricate progress: the model still has to read the tool.
 */
export const TODO_GUIDANCE = [
  "## Active todo plan",
  "",
  'Unfinished plan tracked by `todo` (`op:"view"` is the only checklist): mark `op:"start"` before work, `op:"done"` only after you verified the result yourself, `op:"block"` only for concrete external blockers (2FA, credential, approval, payment, sign-off). Do not move to a later phase while an earlier item is unfinished. Before your final response, run `op:"view"` once and reconcile every item; do not re-view or re-mark the same step.',
].join("\n");

/** Shared with the renderer so a similar heading in project instructions is insufficient to move it. */
export const AVAILABILITY_RULE = "Omit model, profile and harness on ultraterm_subagents and let the router choose; never pin a COOLING, HELD BACK, UNAVAILABLE or NOT ALLOWED route.";

/** The first line of each per-turn block Steak Pi appends to a session's fixed prompt. */
export const PER_TURN_MARKERS = ["USAP route availability", "## Active todo plan"] as const;

const SEPARATOR = "\n\n";

const countOf = (text: string, needle: string): number => text.split(needle).length - 1;

/**
 * End offset of one per-turn block starting at `start` inside `text`.
 *
 * - `USAP route availability` is a single paragraph (up to the next blank line or end of text).
 * - `## Active todo plan` is a heading, a blank line, and its body paragraph/bullets (up to the blank line before
 *   the next block, or end of text).
 */
function blockEnd(text: string, marker: (typeof PER_TURN_MARKERS)[number], start: number): number {
  if (marker === "USAP route availability") {
    const nextBlank = text.indexOf(SEPARATOR, start);
    return nextBlank < 0 ? text.length : nextBlank;
  }
  const afterHeading = text.indexOf(SEPARATOR, start);
  if (afterHeading < 0) return text.length;
  const bodyStart = afterHeading + SEPARATOR.length;
  const afterBody = text.indexOf(SEPARATOR, bodyStart);
  return afterBody < 0 ? text.length : afterBody;
}

/**
 * Split the per-turn blocks out of a fixed prompt while keeping every stable block (before or after) in `stable`.
 *
 * A block is moved only when its marker occurs exactly once in the whole prompt after a blank line — the shape both
 * append sites produce. Anything else is left alone: this never guesses.
 */
export function splitPerTurnTail(head: string, accept?: (block: string) => boolean): { stable: string; tail?: string } {
  const spans: Array<{ marker: (typeof PER_TURN_MARKERS)[number]; cutStart: number; blockStart: number; blockEnd: number }> = [];
  for (const marker of PER_TURN_MARKERS) {
    if (countOf(head, marker) !== 1) continue;
    const cutStart = head.indexOf(SEPARATOR + marker);
    if (cutStart < 0) continue;
    const blockStart = cutStart + SEPARATOR.length;
    const end = blockEnd(head, marker, blockStart);
    if (end < blockStart) continue;
    spans.push({ marker, cutStart, blockStart, blockEnd: end });
  }
  if (spans.length === 0) return { stable: head };
  spans.sort((a, b) => a.cutStart - b.cutStart);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i]!.cutStart < spans[i - 1]!.blockEnd) return { stable: head };
  }
  let stable = "";
  let cursor = 0;
  const moved: string[] = [];
  for (const span of spans) {
    const block = head.slice(span.blockStart, span.blockEnd);
    if (accept && !accept(block)) continue;
    stable += head.slice(cursor, span.cutStart);
    moved.push(block);
    cursor = span.blockEnd;
  }
  if (!moved.length) return { stable: head };
  stable += head.slice(cursor);
  return { stable, tail: moved.join(SEPARATOR) };
}

interface ChatMessage { role?: unknown; content?: unknown }
interface ChatPayload { messages?: unknown }

/**
 * Move the per-turn blocks of the leading system message into the last user message of the request.
 *
 * The stable part stays as the only system message. The blocks are appended to the most recent user message, after its
 * text, so they sit after the whole conversation's cached prefix. A request with no string-content user message to
 * receive them is returned untouched, so the blocks stay where Pi put them (in the system message, which is accepted).
 *
 * Returns the same payload object when there is nothing to move, so a caller can tell "untouched" from "reordered" by
 * identity; otherwise a shallow copy with a reordered `messages` array. Characters are conserved: the blank line that
 * separated a block from the stable text is removed and the same blank line is added before it in the user message.
 */
export function movePerTurnTail<T>(payload: T): { payload: T; moved: string[] } {
  if (payload === null || typeof payload !== "object") return { payload, moved: [] };
  const body = payload as ChatPayload;
  if (!Array.isArray(body.messages) || body.messages.length === 0) return { payload, moved: [] };
  const messages = body.messages as ChatMessage[];
  const head = messages[0];
  if (head === undefined || (head.role !== "system" && head.role !== "developer") || typeof head.content !== "string") {
    return { payload, moved: [] };
  }
  const split = splitPerTurnTail(head.content);
  if (split.tail === undefined) return { payload, moved: [] };
  let target = -1;
  for (let i = messages.length - 1; i > 0; i--) {
    if (messages[i]?.role === "user") { target = i; break; }
  }
  const user = target > 0 ? messages[target] : undefined;
  if (user === undefined || typeof user.content !== "string") return { payload, moved: [] };
  const reordered = messages.map((message, i): ChatMessage => {
    if (i === 0) return { ...message, content: split.stable };
    if (i === target) return { ...message, content: `${user.content as string}${SEPARATOR}${split.tail}` };
    return message;
  });
  return { payload: { ...(payload as Record<string, unknown>), messages: reordered } as T, moved: [split.tail] };
}
