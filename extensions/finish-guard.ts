import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  finishGuardSettings,
  finishVerdict,
  isErrorTurn,
  textOf,
  todosOfPhases,
  usageTokensOf,
  type GuardTodo,
} from "../src/finish-guard.ts";

const CUSTOM_TYPE = "finish-guard";

/**
 * Finish guard. At Pi's final boundary (`agent_before_settle`) a turn that completed while the todo
 * plan still has open items, or whose final reply reports unfinished work, gets one more model request
 * with the open list instead of settling. Bounded: `maxPushes` per operator message (default 3), never
 * after an abort or error, never when the operator asked to stop or only for an answer.
 *
 * State is O(1) and event-driven: the last operator input, the last reply (its text and whether it
 * failed), the latest todo state and the pushes so far. Nothing rescans the session at settle and
 * nothing reads a file there; settings are read at load and session start. Configure `finishGuard` in
 * steak-pi.json (`enabled`, `maxPushes`, `message`); STEAK_PI_FINISH_GUARD=0 turns it off. See
 * src/finish-guard.ts.
 */
export default function finishGuardExtension(pi: ExtensionAPI): void {
  let settings = finishGuardSettings();
  let todos: GuardTodo[] = [];
  let lastUser = "";
  let finalText = "";
  let pushes = 0;
  // The newest assistant message since the operator's last message or the guard's last push. A failed one (an error, an
  // abort or a zero-usage provider banner) is never pushed on: the model did not get to speak, and a push only re-runs
  // the same failure. "missing": messages came, but no reply.
  let reply: "unseen" | "missing" | "failed" | "given" = "unseen";
  let replyTokens: number | undefined;
  let pushedText = ""; // the reply the last push answered

  const resetReply = () => { finalText = ""; reply = "unseen"; replyTokens = undefined; };
  const resetRequest = () => { resetReply(); pushes = 0; pushedText = ""; };
  const reset = () => { resetRequest(); todos = []; lastUser = ""; };

  const rememberReply = (message: any) => {
    const text = textOf(message.content);
    replyTokens = usageTokensOf(message.usage);
    // Thinking or tool calls show that the model ran, so a generic zero-usage banner is ignored; explicit API
    // status-code banners (`⚠ INVALID_ARGUMENT (code 400): ...`) still match in `isProviderErrorBanner`.
    const modelRan = Array.isArray(message.content) && message.content.some((part: any) => part?.type !== "text");
    const failed = isErrorTurn({ lastStopReason: message.stopReason, errorMessage: message.errorMessage, usageTokens: modelRan ? undefined : replyTokens, finalText: text });
    reply = failed ? "failed" : "given";
    if (!failed && text.trim()) finalText = text;
  };

  // One backward pass from the branch tip, stopping once the last operator message and the latest todo
  // state are both found. Runs when a session becomes active, never at settle.
  // A forked session copies its parent's history, but the todo tool keys plans by session, so a fork
  // starts with an empty plan. Only todo results owned by this session (or unowned legacy ones) count.
  const seed = (entries: readonly unknown[] | undefined, sessionId?: string) => {
    reset();
    if (!entries) return;
    let needUser = true;
    let needTodo = true;
    const replies: unknown[] = []; // newest first, since the newest push (or the operator message)
    for (let i = entries.length - 1; i >= 0 && (needUser || needTodo); i--) {
      const entry = entries[i] as { type?: string; customType?: string; message?: any } | undefined;
      if (!entry) continue;
      if (entry.type === "custom_message") {
        if (needUser && entry.customType === CUSTOM_TYPE) pushes += 1;
        continue;
      }
      if (entry.type !== "message" || !entry.message) continue;
      const message = entry.message;
      if (message.role === "user") {
        if (needUser) { lastUser = textOf(message.content); needUser = false; }
      } else if (message.role === "assistant") {
        if (needUser && pushes === 0) replies.push(message);
        else if (needUser && !pushedText) pushedText = textOf(message.content).trim();
      } else if (message.role === "toolResult" && message.toolName === "todo" && needTodo && !message.isError) {
        const owner = message.details?.ownerSessionId;
        if (sessionId && typeof owner === "string" && owner && owner !== sessionId) { needTodo = false; continue; }
        const found = todosOfPhases(message.details?.state?.phases);
        if (found) { todos = found; needTodo = false; }
      }
    }
    for (const message of replies.reverse()) rememberReply(message);
  };

  const reseed = (_event: unknown, ctx: { sessionManager?: { getBranch?: () => unknown[]; getSessionId?: () => string } }) => {
    try { seed(ctx.sessionManager?.getBranch?.(), ctx.sessionManager?.getSessionId?.()); } catch { reset(); } // an unreadable session never traps the agent
  };

  pi.on("session_start", (event, ctx) => {
    if (event.reason !== "startup") settings = finishGuardSettings();
    reseed(event, ctx);
  });
  pi.on("session_tree", reseed);

  // The operator speaking starts a new request. Messages other extensions send are not the operator.
  pi.on("input", (event) => {
    if (event.source === "extension") return undefined;
    lastUser = event.text;
    resetRequest();
    return undefined;
  });

  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") rememberReply(event.message);
    else if (reply === "unseen") reply = "missing";
    return undefined;
  });

  pi.on("tool_result", (event) => {
    if (event.toolName !== "todo" || event.isError) return undefined;
    const found = todosOfPhases((event.details as { state?: { phases?: unknown } } | undefined)?.state?.phases);
    if (found) todos = found;
    return undefined;
  });

  pi.on("agent_before_settle", (event) => {
    if (!settings.enabled || event.outcome !== "completed" || event.continue) return undefined;
    if (reply === "missing" || reply === "failed") return undefined;
    // The same zero-usage reply to a push: pushing again only repeats it.
    const text = finalText.trim();
    if (text && text === pushedText && replyTokens === 0) return undefined;
    const verdict = finishVerdict({ todos, finalText, lastUserText: lastUser, continuations: pushes, maxPushes: settings.maxPushes, message: settings.message });
    if (!verdict.block) return undefined;
    pushes += 1;
    pushedText = text;
    resetReply(); // only the reply to this push counts next time
    return {
      entries: [...event.entries, { type: "custom_message", customType: CUSTOM_TYPE, content: verdict.reason, display: true }],
      continue: true,
    };
  });
}
