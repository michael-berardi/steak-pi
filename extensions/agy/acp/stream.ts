// Translate one ACP prompt turn into Pi stream events. A parked MCP call is emitted as a normal Pi toolCall block;
// Pi executes it through its own validation/hooks/approvals and the next provider step answers it with the toolResult,
// while agy's original session/prompt stays open. No ctx.executeTool() is involved.
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { AgyError, agyErrorBanner, cleanAgyText, errorFromResult } from "../errors.ts";
import { agyBin } from "../process.ts";
import { ASSUMED_CONTEXT_WINDOW } from "../models.ts";
import { readCachedContextWindows, recordLearnedContextWindow, resolveAgyBinary } from "../probe-cache.ts";
import { PROMPT_MAX_BYTES, tailBytes } from "../prompt.ts";
import { streamAgy } from "../stream.ts";
import { learnedContextWindows, learnedEfforts, thinkingLevelMapFromOptions } from "./options.ts";
import { closeAcpSession, getAcpSession, type AcpSession, type TurnUpdate } from "./session.ts";
import { acpLog, probeAcpSupportDetailed, resolveTransport } from "./transport.ts";
import { AcpToolLoop, toolError, type AcpTurn, type ParkedCall } from "./tool-loop.ts";
import { formatCompactedToolReference, type BridgeTool, type BridgeToolResult } from "./mcp-bridge.ts";

/** Give agy a moment to issue every tool call of one parallel step before ending the Pi turn with toolUse. */
const PARALLEL_WINDOW_MS = 75;

const byteLength = (s: string) => Buffer.byteLength(s, "utf8");
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: any) => part?.type === "text" ? part.text : part?.type === "thinking" ? part.thinking : "").filter(Boolean).join("\n");
  return "";
}

/** Pi 1.0.4 carries tool declarations in the normalized transcript's system messages, not in event contexts. */
export function toolsFromContext(context: TranscriptContext): BridgeTool[] {
  const declared = (context as any).tools;
  const tools = Array.isArray(declared) && declared.length ? declared : getCurrentTools(context.messages);
  return tools.map((tool: any) => ({
    name: String(tool.name),
    description: String(tool.description ?? ""),
    parameters: tool.parameters as Record<string, unknown>,
  }));
}

/** Pi's toolResult message is the answer to the parked MCP tools/call request. */
export function bridgeResultFrom(message: any): BridgeToolResult {
  const content = Array.isArray(message?.content) ? message.content : [{ type: "text", text: textOf(message?.content) }];
  return {
    content: content.flatMap((part: any) => part?.type === "image"
      ? [{ type: "image" as const, data: String(part.data ?? ""), mimeType: String(part.mimeType ?? part.mime ?? "application/octet-stream") }]
      : part?.type === "text" ? [{ type: "text" as const, text: String(part.text ?? "") }] : []),
    isError: Boolean(message?.isError),
  };
}

function systemTextOf(message: any): string {
  const parts: string[] = [];
  const direct = textOf(message?.content).trim();
  if (direct) parts.push(direct);
  // Pi 1.0.4 stores structured system prompts (such as USAP task briefs and cwd) in `message.sections` with `content: ""`.
  if (message?.sections && typeof message.sections === "object") {
    for (const value of Object.values(message.sections)) {
      const rendered = textOf(value).trim();
      if (rendered) parts.push(rendered);
    }
  }
  return parts.join("\n\n");
}

/** ACP owns the live conversation: send system instructions plus the user's unfinished request, not a transcript replay. */
export function buildAcpPrompt(messages: readonly any[], fresh: boolean, bridgeTools: boolean | readonly BridgeTool[] = false): string {
  const systemParts = messages.filter((m) => m?.role === "system").map(systemTextOf).filter(Boolean);
  const toolsList = Array.isArray(bridgeTools) ? bridgeTools : [];
  const hasBridgeTools = Array.isArray(bridgeTools) ? bridgeTools.length > 0 : Boolean(bridgeTools);
  if (hasBridgeTools) {
    const hasTodo = toolsList.some((tool) => tool.name === "todo");
    const hasSubagents = toolsList.some((tool) => tool.name === "ultraterm_subagents");
    const hasLoader = toolsList.some((tool) => tool.name === "load_tools");
    const routing = hasTodo
      ? `Tool routing: use ONLY the pi-tools MCP tools (prefixed pi_, including pi_todo for task checklists${hasSubagents ? ", pi_ultraterm_subagents and pi_ultraterm_hub for subagents" : ""}) for reading files, searching, editing, running commands, tracking steps/todos${hasSubagents ? ", and delegating subagents" : ""}; built-in Antigravity tools (including update_steps) and external MCP servers are disabled in this Pi-guarded session. For multi-step work (3+ steps) or tracked plans, use pi_todo (op:\"init\" with list:[{phase, items}], then op:\"start\"/\"done\"/\"block\" as you progress) so Steak Pi's pinned TODO panel updates live.`
      : hasSubagents
        ? "Tool routing: use ONLY the pi-tools MCP tools (prefixed pi_, including pi_ultraterm_subagents and pi_ultraterm_hub for subagents) for reading files, searching, editing, running commands, and delegating subagents; built-in Antigravity tools and external MCP servers are disabled in this Pi-guarded session."
        : hasLoader
          ? "Tool routing: use ONLY the pi-tools MCP tools (prefixed pi_; call pi_load_tools when you need parallel subagents or task/plan tracking) for reading files, searching, editing, and running commands; built-in Antigravity tools (including update_steps) and external MCP servers are disabled in this Pi-guarded session."
          : "Tool routing: use ONLY the pi-tools MCP tools (prefixed pi_) for reading files, searching, editing, and running commands; built-in Antigravity tools and external MCP servers are disabled in this Pi-guarded session.";
    systemParts.push(routing);
    const ref = formatCompactedToolReference(toolsList);
    if (ref) systemParts.push(ref);
  }
  const system = systemParts.join("\n\n");
  let last = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "user") { last = i; break; }
  if (last < 0) throw new AgyError("failed", "ACP needs a user message to answer");
  const current = messages.slice(last).filter((m) => m?.role === "user").map((m) => textOf(m.content).trim()).filter(Boolean).join("\n\n");
  const parts: string[] = [];
  if (system) parts.push(`[Pi system instructions]\n${tailBytes(system, 60_000)}`);
  if (fresh) {
    const earlier = messages.slice(0, last).flatMap((m) => {
      if (m?.role === "user") return [`[user]\n${textOf(m.content).trim()}`];
      if (m?.role === "assistant") { const text = textOf(m.content).trim(); return text ? [`[assistant]\n${text}`] : []; }
      return [];
    }).join("\n\n");
    if (earlier) parts.push(`[Earlier Pi conversation, for context only]\n${tailBytes(earlier, 80_000)}`);
  }
  parts.push(`[Current request]\n${current}`);
  if (fresh) {
    // Work Pi already did for this request belongs in a fresh session's prompt: a session recreated after a
    // dropped MCP call would otherwise ask agy to redo tool work whose result it never sees.
    const trailing = messages.slice(last + 1).flatMap((m) => {
      if (m?.role === "toolResult") { const text = textOf(m.content).trim(); return text ? [`[tool result ${m.toolName ?? "tool"}]\n${tailBytes(text, 8_000)}`] : []; }
      if (m?.role === "assistant") { const text = textOf(m.content).trim(); return text ? [`[assistant]\n${text}`] : []; }
      return [];
    }).join("\n\n");
    if (trailing) parts.push(`[Pi tool work already done, for context only]\n${tailBytes(trailing, 40_000)}`);
  }
  return tailBytes(parts.join("\n\n"), PROMPT_MAX_BYTES + 60_000);
}

/** Extract user-attached image blocks from the current unfinished user message(s) for ACP session/prompt. */
export function imagesFromCurrentPrompt(messages: readonly any[]): Array<{ data: string; mimeType: string }> {
  let last = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "user") { last = i; break; }
  if (last < 0) return [];
  const images: Array<{ data: string; mimeType: string }> = [];
  for (const m of messages.slice(last)) {
    if (m?.role !== "user" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part?.type === "image" && typeof part.data === "string" && part.data) {
        images.push({ data: part.data, mimeType: String(part.mimeType ?? part.mime ?? "image/png") });
      }
    }
  }
  return images;
}

const emptyUsage = (): AssistantMessage["usage"] => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

/** Hand a fallback turn to the existing headless stream, preserving its events verbatim. */
async function forwardHeadless(
  target: AssistantMessageEventStream,
  model: Model<any>,
  context: TranscriptContext,
  options?: SimpleStreamOptions & { cwd?: string },
): Promise<void> {
  for await (const event of streamAgy(model, context, options)) target.push(event as never);
  target.end();
}

export function streamAgyAcp(
  model: Model<any>,
  context: TranscriptContext,
  options?: SimpleStreamOptions & { sessionKey?: string; cwd?: string; isolated?: boolean },
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output: AssistantMessage = { role: "assistant", content: [], api: model.api, provider: model.provider || "agy", model: model.id, usage: emptyUsage(), stopReason: "pending", timestamp: Date.now() };
  let started = false, textIndex = -1, thinkingIndex = -1;
  const start = () => { if (!started) { started = true; stream.push({ type: "start", partial: output }); } };
  const delta = (kind: "text" | "thinking", value: string) => {
    if (!value) return;
    start();
    let index = kind === "text" ? textIndex : thinkingIndex;
    if (index < 0) {
      output.content.push(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
      index = output.content.length - 1;
      if (kind === "text") textIndex = index; else thinkingIndex = index;
      stream.push({ type: kind === "text" ? "text_start" : "thinking_start", contentIndex: index, partial: output } as never);
    }
    const part = output.content[index] as any;
    if (part?.type !== kind) return;
    if (kind === "text") part.text += value; else part.thinking += value;
    stream.push({ type: kind === "text" ? "text_delta" : "thinking_delta", contentIndex: index, delta: value, partial: output } as never);
  };
  const endBlocks = () => {
    if (thinkingIndex >= 0) stream.push({ type: "thinking_end", contentIndex: thinkingIndex, content: (output.content[thinkingIndex] as any)?.thinking ?? "", partial: output } as never);
    if (textIndex >= 0) stream.push({ type: "text_end", contentIndex: textIndex, content: (output.content[textIndex] as any)?.text ?? "", partial: output } as never);
    thinkingIndex = -1; textIndex = -1;
  };

  void (async () => {
    let turn: AcpTurn | undefined;
    let unsubscribe: (() => void) | undefined;
    let wakeCalls: (() => void) | undefined;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const env = process.env;
      const transport = resolveTransport(env);
      const cwd = options?.cwd || process.cwd();
      const isolated = options?.isolated === true;
      const sessionKey = options?.sessionKey || (typeof options?.sessionId === "string" && options.sessionId ? options.sessionId : undefined);
      if (transport === "headless") {
        if (isolated) {
          throw new AgyError("protocol", "USAP agy workers require ACP (`agy acp --process-per-session`) so Pi's guarded tool boundary (ownedPaths, readPaths, allowBash) stays enforced; headless fallback is refused (unset STEAK_PI_AGY_TRANSPORT=headless or set it to acp/auto)");
        }
        await forwardHeadless(stream, model, context, { ...options, cwd });
        return;
      }
      if (transport === "auto") {
        const probe = await probeAcpSupportDetailed({ bin: agyBin(env), env, cwd, signal: options?.signal });
        if (!probe.supported) {
          if (isolated) {
            if (probe.error && probe.error.kind === "missing") throw probe.error;
            if (probe.error && probe.error.kind === "cancelled") throw probe.error;
            throw new AgyError("protocol", `USAP agy workers require ACP (\`agy acp --process-per-session\`) so Pi's guarded tool boundary stays enforced, and headless fallback is refused: ${probe.reason}`, { cause: probe.error });
          }
          if (probe.error && probe.error.kind === "cancelled") throw probe.error;
          acpLog(`ACP unavailable (${cleanAgyText(probe.reason, 240)}); falling back to headless agy`);
          await forwardHeadless(stream, model, context, { ...options, cwd });
          return;
        }
      }
      const tools = toolsFromContext(context);
      let session: AcpSession;
      try {
        session = await getAcpSession({ bin: agyBin(env), cwd, env, sessionKey, isolated, signal: options?.signal, tools, toolLoop: new AcpToolLoop() });
        const existingTurn = session.toolLoop.turn;
        const canRecycle = !existingTurn || (existingTurn.settled && !existingTurn.hasUnansweredCalls());
        const toolSetChanged = tools.length !== session.advertisedTools.size || tools.some((tool) => !session.advertisedTools.has(tool.name));
        if (session.poisoned || (canRecycle && (session.cwd !== cwd || toolSetChanged))) {
          await closeAcpSession(sessionKey ?? "");
          session = await getAcpSession({ bin: agyBin(env), cwd, env, sessionKey, isolated, signal: options?.signal, tools, toolLoop: new AcpToolLoop() });
        }
      } catch (error) {
        if (transport !== "auto" || isolated) throw error;
        const cause = error instanceof Error ? error.message : String(error);
        acpLog(`ACP initialize failed: ${cleanAgyText(cause, 200)}; falling back to headless agy`);
        await forwardHeadless(stream, model, context, { ...options, cwd });
        return;
      }
      session.toolLoop.setTools(tools);
      const binaryKey = resolveAgyBinary(agyBin(env), env);
      const syncContextWindow = (learned?: number) => {
        const serverWindow = learned && learned > 0 ? learned : session.contextWindow;
        const w = serverWindow && serverWindow > 0 ? serverWindow : contextWindowForModel(model, binaryKey, env);
        if (w && w > 0) {
          learnedContextWindows.set(model.id, w);
          if (serverWindow && serverWindow > 0) {
            recordLearnedContextWindow(binaryKey, model.id, serverWindow, env);
          }
          if (!Object.isFrozen(model) && Object.isExtensible(model)) model.contextWindow = w;
        }
      };
      syncContextWindow();
      const thinkingMap = thinkingLevelMapFromOptions([...session.configOptions]);
      if (Object.values(thinkingMap).some(Boolean)) {
        learnedEfforts.set(model.id, thinkingMap);
        if (!Object.isFrozen(model) && Object.isExtensible(model)) model.thinkingLevelMap = thinkingMap;
      }

      const existing = session.toolLoop.turn;
      // Keep a settled turn until its parked calls have been consumed: their toolResult still belongs to it.
      const freshTurn = !existing || (existing.settled && !existing.hasUnansweredCalls());
      turn = freshTurn ? session.toolLoop.startTurn() : existing;
      turn.step++;
      const step = turn.step;

      // Answer parked calls from the toolResult messages Pi appended after the previous step. A call whose toolCall
      // was emitted by an earlier step but has no result gets an error result, so agy is never left waiting.
      const answers = new Map<string, BridgeToolResult>();
      for (const message of context.messages) if ((message as any)?.role === "toolResult") answers.set(String((message as any).toolCallId), bridgeResultFrom(message));
      for (const call of turn.calls.values()) {
        if (call.answered) continue;
        const answer = answers.get(call.id);
        if (answer) turn.answer(call.id, answer);
        else if (call.step < step) turn.answer(call.id, toolError(`Pi tool result missing for ${call.name} (${call.id})`));
      }

      start();
      const occupancyBefore = session.occupancyTokens;
      const handleUpdate = (update: TurnUpdate) => {
        turn!.consumed++;
        const content = update.content as { type?: string; text?: string } | undefined;
        if (update.sessionUpdate === "agent_message_chunk" && content?.type === "text") delta("text", content.text ?? "");
        else if (update.sessionUpdate === "agent_thought_chunk" && content?.type === "text") delta("thinking", content.text ?? "");
        else if (update.sessionUpdate === "usage_update" && typeof update.size === "number" && update.size > 0) syncContextWindow(update.size);
        // tool_call updates are not Pi tool blocks: the bridge's parked MCP call is the authoritative request.
      };
      unsubscribe = turn.subscribe(handleUpdate, turn.consumed);

      // A dropped MCP call (the client's own deadline expired) can no longer be answered: cancel the ACP prompt
      // that was waiting on it and settle the turn, so the next Pi step opens a fresh session instead of waiting
      // out the ACP idle timeout with a prompt that can never finish.
      turn.setDropHandler(() => {
        if (turn!.hasUnansweredCalls()) return;
        session.poisoned = true;
        session.cancelTurn("MCP client closed the tool call");
        turn!.settle({ stopReason: "cancelled" });
      });

      const callsDetected = new Promise<void>((resolve) => { wakeCalls = resolve; });
      turn.setCallHandler(() => {
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => wakeCalls?.(), PARALLEL_WINDOW_MS);
      });
      const aborted = new Promise<void>((resolve) => {
        if (options?.signal?.aborted) resolve();
        else if (options?.signal) {
          onAbort = () => resolve();
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      });
      const emitParkedCalls = (): number => {
        let emitted = 0;
        for (const call of turn!.calls.values()) {
          if (call.emitted || call.answered) continue;
          const block = { type: "toolCall" as const, id: call.id, name: call.name, arguments: call.arguments as any };
          const index = output.content.push(block) - 1;
          stream.push({ type: "toolcall_start", contentIndex: index, partial: output } as never);
          stream.push({ type: "toolcall_delta", contentIndex: index, delta: JSON.stringify(call.arguments), partial: output } as never);
          stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: output } as never);
          call.emitted = true;
          emitted++;
        }
        return emitted;
      };

      if (freshTurn) {
        const promptText = buildAcpPrompt(context.messages, session.isFresh, tools);
        const promptImages = imagesFromCurrentPrompt(context.messages);
        // One ACP `session/prompt` spans an entire multi-step tool loop (including long test suites), so use an
        // inactivity timeout (reset on every ACP frame and paused while Pi runs a parked MCP tool call) rather than
        // a wall-clock deadline that would kill an actively progressing turn; cancellation still flows via `options.signal`.
        const envIdleTimeout = Number(env.STEAK_PI_AGY_ACP_IDLE_TIMEOUT_MS ?? env.STEAK_PI_AGY_ACP_TURN_TIMEOUT_MS);
        const turnTimeoutMs = Number.isFinite(envIdleTimeout) && envIdleTimeout > 0
          ? envIdleTimeout
          : Math.max(options?.timeoutMs ?? 0, 600_000);
        void session.prompt(promptText, { modelId: model.id, reasoning: options?.reasoning, images: promptImages, signal: options?.signal, timeoutMs: turnTimeoutMs })
          .then((result) => turn!.settle({ stopReason: result.stopReason }), (error) => turn!.settle({ error }));
      }

      const outcome: { kind: "end"; result: { stopReason?: string; error?: unknown } } | { kind: "call" } | { kind: "abort" } = await Promise.race([
        turn.waitForEnd().then((result) => ({ kind: "end" as const, result })),
        callsDetected.then(() => ({ kind: "call" as const })),
        aborted.then(() => ({ kind: "abort" as const })),
      ]);
      if (debounce) clearTimeout(debounce);
      unsubscribe(); unsubscribe = undefined;
      if (onAbort && options?.signal) options.signal.removeEventListener("abort", onAbort);

      if (outcome.kind === "abort") {
        session.poisoned = true;
        session.cancelTurn("ACP turn cancelled");
        emitParkedCalls();
        endBlocks();
        output.stopReason = "aborted";
        output.errorMessage = "ACP turn cancelled";
        stream.push({ type: "error", reason: "aborted", error: output });
        stream.end();
        return;
      }
      if (outcome.kind === "call") {
        if (!emitParkedCalls()) throw new Error("ACP tool call had no parked Pi tool call");
        syncContextWindow();
        const stepUsage = session.takeStepUsage();
        if (stepUsage) output.usage = stepUsage;
        endBlocks();
        output.stopReason = "toolUse";
        output.rawStopReason = "tool_use";
        stream.push({ type: "done", reason: "toolUse", message: output });
        stream.end();
        return;
      }
      const end = outcome.result;
      // agy finished before Pi ran a parked tool: still hand the tool to Pi so the transcript stays consistent.
      turn.failCalls(end.error ? "ACP turn failed" : "ACP turn ended before the tool result arrived");
      if (emitParkedCalls()) {
        syncContextWindow();
        const stepUsage = session.takeStepUsage();
        if (stepUsage) output.usage = stepUsage;
        endBlocks();
        output.stopReason = "toolUse";
        stream.push({ type: "done", reason: "toolUse", message: output });
        stream.end();
        return;
      }
      if (end.error) throw end.error;
      const dropped = [...turn.calls.values()].find((call) => call.dropped);
      if (dropped && end.stopReason === "cancelled" && !options?.signal?.aborted) {
        // Name the real cause: the ACP turn was cancelled because the MCP client closed a parked call.
        endBlocks();
        output.stopReason = "error";
        output.errorMessage = `MCP client closed the tool call (${dropped.name}); the ACP turn was cancelled`;
        stream.push({ type: "error", reason: "error", error: output });
        stream.end();
        return;
      }
      if (options?.signal?.aborted || end.stopReason === "cancelled") {
        endBlocks();
        output.stopReason = "aborted";
        output.errorMessage = "ACP turn cancelled";
        stream.push({ type: "error", reason: "aborted", error: output });
        stream.end();
        return;
      }
      // ACP can announce the real window on first inference (usage_update), after the pre-prompt configuration.
      syncContextWindow();
      const finalUsage = session.takeStepUsage(true);
      if (finalUsage) output.usage = finalUsage;
      endBlocks();
      if (end.stopReason === "max_tokens" || end.stopReason === "max_output_tokens") { output.stopReason = "length"; output.rawStopReason = end.stopReason; }
      else if (end.stopReason === "refusal") throw new AgyError("failed", "agy refused this ACP turn");
      else if (end.stopReason === "end_turn" || end.stopReason === "stop") {
        // A turn that used tokens changes the occupancy; an unchanged total is only the last turn's, reported again.
        const turnTokens = finalUsage && finalUsage.totalTokens !== occupancyBefore ? finalUsage.totalTokens : 0;
        // Thinking alone does not suppress banner detection: thinking can run before a provider 400/429/500
        // banner and must not let the poisoned session survive to fail the next turn with `ACP turn cancelled`.
        // Only an executed tool call (`toolCall` block / parked calls) means the model delivered work.
        const hasToolCalls = turn.calls.size > 0 || output.content.some((part) => part.type === "toolCall");
        const banner = agyErrorBanner(textOf(output.content), turnTokens, hasToolCalls);
        if (banner) {
          // agy's executor is broken: close this session so the next turn starts a fresh one, and report the banner as
          // the error only, so it is not replayed to that session as an earlier reply.
          output.content = [];
          session.poisoned = true;
          await closeAcpSession(sessionKey ?? "").catch(() => {});
          throw errorFromResult(banner, model.id);
        }
        output.stopReason = "stop"; output.rawStopReason = end.stopReason;
      }
      else throw new AgyError("protocol", `ACP ended the turn with an unknown stop reason: ${cleanAgyText(String(end.stopReason))}`);
      stream.push({ type: "done", reason: output.stopReason as "stop", message: output });
      stream.end();
    } catch (error) {
      unsubscribe?.();
      if (debounce) clearTimeout(debounce);
      if (turn) turn.failCalls("ACP turn failed");
      const msg = error instanceof Error ? error.message : String(error);
      if (/timed out|Can't add this prompt|waiting for a permission|code -32603/i.test(msg)) {
        const sessionKey = options?.sessionKey || (typeof options?.sessionId === "string" && options.sessionId ? options.sessionId : undefined);
        await closeAcpSession(sessionKey ?? "").catch(() => {});
      }
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = msg;
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();
  return stream;
}

function contextWindowForModel(model: Model<any>, binaryKey?: string, env: Record<string, string | undefined> = process.env): number | undefined {
  const cached = binaryKey ? readCachedContextWindows(binaryKey, env)[model.id] : undefined;
  return learnedContextWindows.get(model.id) ?? cached ?? (model.contextWindow && model.contextWindow !== ASSUMED_CONTEXT_WINDOW ? model.contextWindow : undefined);
}

export { forwardHeadless };
