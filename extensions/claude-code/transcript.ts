import { createHash } from "node:crypto";
import {
  getDeclaredTools,
  getInitialSystemMessage,
  hasToolRedefinitions,
  renderSystemMessageUpdate,
  type AssistantMessage,
  type ImageContent,
  type Message,
  type SimpleStreamOptions,
  type SystemMessage,
  type TextContent,
  type Tool,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { supportsAdaptiveThinking } from "./model-catalog.ts";
import type { NativeContentBlock, NativeFrame, NativeMessage } from "./native-types.ts";

export const TOOL_PREFIX = "mcp__pi__";

/**
 * The API caps tool names at 64 characters and TOOL_PREFIX takes 9, so a Pi tool name can use 50.
 * Longer or non-ASCII names (Pi registers MCP tools as mcp__<server>__<tool>, for example the 52-character
 * mcp__overseer__overseer_coordinator_note_disposition) get a stable alias: a readable head plus the first
 * 8 hex digits of the full name's SHA-256. Short ASCII names are sent unchanged.
 */
export const MAX_CLAUDE_TOOL_NAME = 50;
const CLAUDE_TOOL_NAME = /^[A-Za-z0-9_-]{1,50}$/u;

export function claudeToolName(name: string): string {
  if (CLAUDE_TOOL_NAME.test(name)) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
  const head = name.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, MAX_CLAUDE_TOOL_NAME - hash.length - 1) || "tool";
  return `${head}_${hash}`;
}

/**
 * The tools offered on one request: a map of wire (alias) name -> Pi tool name, or, for callers whose tool
 * names all fit unchanged, the plain set of names (each is its own wire name).
 */
export type ClaudeToolNames = ReadonlyMap<string, string> | ReadonlySet<string>;

/**
 * Pi tool name for a tool_use the model emitted. Models sometimes drop the MCP prefix and
 * call a Pi tool by its bare name ("bash" for "mcp__pi__bash"); that is the same call, so
 * accept it when the bare name is one of Pi's current tools. Any other name is not Pi's.
 * An aliased long name maps back to the Pi tool it stands for.
 */
export function piToolName(emitted: string, toolNames: ClaudeToolNames): string {
  const wire = emitted.startsWith(TOOL_PREFIX) ? emitted.slice(TOOL_PREFIX.length) : emitted;
  const name = toolNames instanceof Map ? toolNames.get(wire) : (toolNames as ReadonlySet<string>).has(wire) ? wire : undefined;
  if (name === undefined) {
    throw new Error(
      emitted.startsWith(TOOL_PREFIX)
        ? `Claude Code returned unavailable tool ${wire}`
        : `Claude Code returned unexpected tool ${emitted}`,
    );
  }
  return name;
}
export const NATIVE_REPLAY_DIAGNOSTIC = "claude-code.native-assistant.v1";
export const NATIVE_TOOL_CHANGES_BETA = "mid-conversation-tool-changes-2026-07-01";

const DEFERRED_TOOL_PLACEHOLDER = {
  name: "__pi_deferred_placeholder__",
  description: "Reserved placeholder. Never available. Never call this.",
  input_schema: { type: "object", properties: {}, required: [] },
  defer_loading: true,
};

export interface NativeSystemInjection {
  /** Insert immediately before this zero-based assistant message, or at the request tail. */
  beforeAssistant: number | null;
  content: Array<Record<string, unknown>>;
}

export interface NativeTranscriptPlan {
  requestTools: Array<Record<string, unknown>>;
  systemInjections: NativeSystemInjection[];
}

interface ReplayCarrier {
  version: 1;
  message: NativeMessage;
  projection: AssistantProjection;
  initialUserPrefix?: unknown[];
  initialSystemMessages?: unknown[];
}

interface AssistantProjection {
  text: string;
  toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>;
}

function sanitizeSurrogates(text: string): string {
  return text.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function assistantProjection(message: AssistantMessage): AssistantProjection {
  const text = message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  const toolCalls = message.content
    .filter((block) => block.type === "toolCall")
    .map((block) => ({ id: block.id, name: block.name, input: clone(block.arguments) as Record<string, unknown> }));
  return { text, toolCalls };
}

function isReplayCarrier(value: unknown): value is ReplayCarrier {
  if (!value || typeof value !== "object") return false;
  const carrier = value as Partial<ReplayCarrier>;
  return carrier.version === 1 && !!carrier.message && !!carrier.projection;
}

function replayCarrier(message: AssistantMessage): ReplayCarrier | undefined {
  const diagnostic = message.diagnostics?.find((item) => item.type === NATIVE_REPLAY_DIAGNOSTIC);
  const candidate = diagnostic?.details?.carrier;
  return isReplayCarrier(candidate) ? candidate : undefined;
}

function replayMetadata(messages: Message[], key: "initialUserPrefix" | "initialSystemMessages"): unknown[] | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const value = replayCarrier(message)?.[key];
    if (value) return clone(value);
  }
  return undefined;
}

export function getInitialUserPrefix(messages: Message[]): unknown[] | undefined {
  return replayMetadata(messages, "initialUserPrefix");
}

export function getInitialSystemMessages(messages: Message[]): unknown[] | undefined {
  return replayMetadata(messages, "initialSystemMessages");
}

function projectionsEqual(left: AssistantProjection, right: AssistantProjection): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Images whose base64 is below this many characters are always sent: they are cheap and keep the prefix stable. */
export const IMAGE_BOUND_MIN_CHARS = 64 * 1024;
/** At least this many of the newest large images are always sent whole. */
export const IMAGE_BOUND_KEEP = 4;
/**
 * The window of replaced images moves in steps of this many, so the request prefix stays byte-identical between steps (prompt cache).
 * Every step rewrites an early frame, so the whole conversation after it is written to the cache again. With a step of 4 that rewrite
 * followed a quarter of all image reads: 127 rewrites and ~44M cache-write tokens a week on the operator machine (2026-12-03). A step of
 * 12 replays the same history with 34 rewrites (~13M) while a request still carries at most the newest 4 + 11 large images.
 */
export const IMAGE_BOUND_STEP = 12;

const PATH_ARGUMENTS = ["path", "file_path", "filePath", "file", "filename", "url"];

function toolCallSources(messages: Message[]): Map<string, string> {
  const sources = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      const args = block.arguments as Record<string, unknown> | undefined;
      const named = PATH_ARGUMENTS.map((key) => args?.[key]).find((value): value is string => typeof value === "string" && value.length > 0);
      sources.set(block.id, named ? `${block.name} ${named}` : block.name);
    }
  }
  return sources;
}

function omittedImage(block: ImageContent, source: string | undefined): TextContent {
  const kb = Math.round((block.data.length * 3) / 4 / 1024);
  const where = source ? `from ${source}` : "sent earlier in this conversation";
  return { type: "text", text: `[image omitted to keep the request small: ${block.mimeType}, ${kb} KB, ${where}; open the file again if it is needed]` };
}

/**
 * Every turn re-sends the whole history, base64 images included, and a slow uplink cannot finish that upload. Large images
 * older than the newest few are replaced with a short text that names where they came from (the tool and its path), so the
 * model can read the file again. The rule depends only on the history itself (never on time or on how many turns ran), and
 * the boundary moves in whole steps of IMAGE_BOUND_STEP images, so two builds of the same history are byte-identical and
 * the bytes before the boundary stay the same on most turns.
 */
export function boundImages(messages: Message[]): Message[] {
  const large = (block: { type: string }): block is ImageContent => block.type === "image" && (block as ImageContent).data.length >= IMAGE_BOUND_MIN_CHARS;
  let total = 0;
  for (const message of messages) {
    if ((message.role === "user" || message.role === "toolResult") && Array.isArray(message.content)) total += (message.content as Array<{ type: string }>).filter(large).length;
  }
  const replaced = Math.floor(Math.max(0, total - IMAGE_BOUND_KEEP) / IMAGE_BOUND_STEP) * IMAGE_BOUND_STEP;
  if (replaced === 0) return messages;
  const sources = toolCallSources(messages);
  let ordinal = 0;
  return messages.map((message) => {
    if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) return message;
    if (!(message.content as Array<{ type: string }>).some(large)) return message;
    const source = message.role === "toolResult" ? sources.get(message.toolCallId) : undefined;
    const content = (message.content as Array<TextContent | ImageContent>).map((block) =>
      large(block) && ordinal++ < replaced ? omittedImage(block, source) : block,
    );
    return { ...message, content } as Message;
  });
}

function imageBlock(block: ImageContent): Record<string, unknown> {
  return {
    type: "image",
    source: { type: "base64", media_type: block.mimeType, data: block.data },
  };
}

function userContent(content: string | (TextContent | ImageContent)[]): unknown[] {
  if (typeof content === "string") return content ? [{ type: "text", text: sanitizeSurrogates(content) }] : [];
  return content.map((block) =>
    block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
  );
}

function toolResultContent(message: ToolResultMessage): string | unknown[] {
  const hasImages = message.content.some((block) => block.type === "image");
  if (!hasImages) {
    return sanitizeSurrogates(
      message.content
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n"),
    );
  }
  return message.content.map((block) =>
    block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
  );
}

function canonicalAssistantContent(message: AssistantMessage): NativeContentBlock[] {
  const blocks: NativeContentBlock[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text.trim()) {
      blocks.push({ type: "text", text: sanitizeSurrogates(block.text) });
    } else if (block.type === "thinking" && block.thinking.trim() && block.thinkingSignature) {
      if (block.redacted) {
        blocks.push({ type: "redacted_thinking", data: block.thinkingSignature });
      } else {
        blocks.push({
          type: "thinking",
          thinking: sanitizeSurrogates(block.thinking),
          signature: block.thinkingSignature,
        });
      }
    } else if (block.type === "toolCall") {
      blocks.push({
        type: "tool_use",
        id: block.id,
        name: `${TOOL_PREFIX}${claudeToolName(block.name)}`,
        input: clone(block.arguments) as Record<string, unknown>,
      });
    }
  }
  return blocks;
}

function assistantContent(message: AssistantMessage): NativeContentBlock[] {
  const carrier = replayCarrier(message);
  if (carrier && projectionsEqual(assistantProjection(message), carrier.projection)) {
    return clone(carrier.message.content);
  }

  // A changed projection must not restore stale signed thinking. For messages
  // produced by this provider without a carrier (for example an old session),
  // canonical signed blocks are still the best available replay.
  if (carrier) {
    return canonicalAssistantContent({
      ...message,
      content: message.content.filter((block) => block.type !== "thinking"),
    });
  }
  return canonicalAssistantContent(message);
}

export function prepareFrames(history: Message[]): NativeFrame[] {
  const messages = boundImages(history);
  const frames: NativeFrame[] = [];

  for (const message of messages) {
    if (message.role === "system") continue;

    let role: "user" | "assistant";
    let blocks: unknown[];

    if (message.role === "user") {
      role = "user";
      blocks = userContent(message.content);
    } else if (message.role === "assistant") {
      role = "assistant";
      blocks = assistantContent(message);
    } else {
      role = "user";
      blocks = [
        {
          type: "tool_result",
          tool_use_id: message.toolCallId,
          content: toolResultContent(message),
          is_error: message.isError,
        },
      ];
    }

    if (blocks.length === 0) continue;
    const previous = frames.at(-1);
    if (role === "user" && previous?.type === "user") {
      previous.message.content.push(...blocks);
    } else {
      frames.push({ type: role, message: { role, content: blocks } });
    }
  }

  const final = frames.at(-1);
  if (!final || final.type !== "user" || final.message.content.length === 0) {
    throw new Error("Claude Code history must end in a non-empty user or tool-result message");
  }

  for (let index = 0; index < frames.length - 1; index++) {
    if (frames[index]?.type === "user") frames[index]!.shouldQuery = false;
  }
  return frames;
}

function withoutNullVariant(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutNullVariant);
  if (!schema || typeof schema !== "object") return schema;

  const input = schema as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) output[key] = withoutNullVariant(value);

  if (Array.isArray(output.type) && output.type.includes("null")) {
    const remaining = output.type.filter((value) => value !== "null");
    output.type = remaining.length === 1 ? remaining[0] : remaining;
  }

  if (Array.isArray(output.anyOf)) {
    const nonNull = output.anyOf.filter(
      (branch) => !(branch && typeof branch === "object" && (branch as Record<string, unknown>).type === "null"),
    );
    if (nonNull.length === 1 && nonNull.length !== output.anyOf.length) {
      const replacement = nonNull[0];
      delete output.anyOf;
      if (replacement && typeof replacement === "object") Object.assign(output, replacement);
    }
  }
  return output;
}

export function normalizeInputSchema(schema: unknown): Record<string, unknown> {
  const normalized = withoutNullVariant(schema) as Record<string, unknown>;
  for (const key of ["oneOf", "allOf", "anyOf"]) delete normalized[key];
  if (!normalized.type) normalized.type = "object";
  if (normalized.type === "object" && (!normalized.properties || typeof normalized.properties !== "object")) {
    normalized.properties = {};
  }
  return normalized;
}

export interface ToolManifestEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function prepareTools(tools: Tool[]): {
  manifest: ToolManifestEntry[];
  nativeTools: Array<Record<string, unknown>>;
  /** Wire (alias) name -> Pi tool name. */
  names: Map<string, string>;
} {
  const names = new Map<string, string>();
  const real = new Set<string>();
  const manifest: ToolManifestEntry[] = [];
  const nativeTools: Array<Record<string, unknown>> = [];

  for (const tool of tools) {
    if (!tool.name || real.has(tool.name)) {
      throw new Error(`Claude Code tool names must be unique and non-empty; "${tool.name}" is offered twice or empty`);
    }
    const wire = claudeToolName(tool.name);
    const clash = names.get(wire);
    if (clash !== undefined) {
      throw new Error(`Pi tools "${clash}" and "${tool.name}" map to the same Claude tool name "${wire}"; rename one of them`);
    }
    real.add(tool.name);
    names.set(wire, tool.name);
    const schema = normalizeInputSchema(tool.parameters);
    manifest.push({ name: wire, description: tool.description, inputSchema: schema });
    nativeTools.push({
      name: `${TOOL_PREFIX}${wire}`,
      description: tool.description,
      input_schema: schema,
    });
  }
  return { manifest, nativeTools, names };
}

function nativeSystemBlocks(message: SystemMessage): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  const text = renderSystemMessageUpdate(message);
  if (text) blocks.push({ type: "text", text: sanitizeSurrogates(text) });
  for (const tool of message.toolsRemoved ?? []) {
    blocks.push({
      type: "tool_removal",
      tool: { type: "tool_reference", name: `${TOOL_PREFIX}${claudeToolName(tool.name)}` },
    });
  }
  for (const tool of message.toolsAdded ?? []) {
    blocks.push({
      type: "tool_addition",
      tool: { type: "tool_reference", name: `${TOOL_PREFIX}${claudeToolName(tool.name)}` },
    });
  }
  return blocks;
}

/**
 * Build Anthropic's cache-preserving native representation of transcript tool changes.
 * The placeholder keeps deferred-tool prompt scaffolding stable from the first request.
 */
export function prepareNativeTranscript(
  messages: Message[],
  supported: boolean,
): NativeTranscriptPlan | undefined {
  const initial = getInitialSystemMessage(messages);
  const initialTools = initial?.toolsAdded ?? [];
  if (!supported || initialTools.length === 0 || hasToolRedefinitions(messages)) return undefined;

  const declared = getDeclaredTools(messages);
  const prepared = prepareTools(declared);
  const nativeByName = new Map(
    prepared.nativeTools.map((tool) => [prepared.names.get(String(tool.name).slice(TOOL_PREFIX.length))!, tool]),
  );
  const initialNames = new Set(initialTools.map((tool) => tool.name));
  const initialNative = initialTools.map((tool) => structuredClone(nativeByName.get(tool.name)!));
  initialNative.at(-1)!.cache_control = { type: "ephemeral", ttl: "1h" };
  const laterNative = declared
    .filter((tool) => !initialNames.has(tool.name))
    .map((tool) => ({ ...structuredClone(nativeByName.get(tool.name)!), defer_loading: true }));

  const systemInjections: NativeSystemInjection[] = [];
  let pending: Array<Array<Record<string, unknown>>> = [];
  let assistantOrdinal = 0;
  const flush = (beforeAssistant: number | null) => {
    for (const content of pending) systemInjections.push({ beforeAssistant, content });
    pending = [];
  };

  for (let index = 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "system") {
      const blocks = nativeSystemBlocks(message);
      if (blocks.length) pending.push(blocks);
    } else if (message.role === "assistant" && assistantContent(message).length > 0) {
      flush(assistantOrdinal);
      assistantOrdinal += 1;
    }
  }
  flush(null);

  return {
    requestTools: [...initialNative, structuredClone(DEFERRED_TOOL_PLACEHOLDER), ...laterNative],
    systemInjections,
  };
}

export function buildExtraBody(
  modelId: string,
  nativeTools: Array<Record<string, unknown>>,
  options?: SimpleStreamOptions,
): Record<string, unknown> {
  const body: Record<string, unknown> = { tools: nativeTools };
  if (options?.maxTokens !== undefined) body.max_tokens = options.maxTokens;

  if (options?.reasoning) {
    if (supportsAdaptiveThinking(modelId)) body.thinking = { type: "adaptive" };
    body.output_config = {
      effort: options.reasoning === "minimal" ? "low" : options.reasoning,
    };
  } else {
    body.thinking = { type: "disabled" };
    // Native clear-thinking edits are invalid when thinking is disabled.
    body.context_management = { edits: [] };
  }
  return body;
}

export function makeReplayDiagnostic(
  message: NativeMessage,
  output: AssistantMessage,
  initialUserPrefix?: unknown[],
  initialSystemMessages?: unknown[],
) {
  return {
    type: NATIVE_REPLAY_DIAGNOSTIC,
    timestamp: Date.now(),
    details: {
      carrier: {
        version: 1,
        message: clone(message),
        projection: assistantProjection(output),
        ...(initialUserPrefix ? { initialUserPrefix: clone(initialUserPrefix) } : {}),
        ...(initialSystemMessages ? { initialSystemMessages: clone(initialSystemMessages) } : {}),
      },
    },
  };
}
