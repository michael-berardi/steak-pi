// Loopback MCP bridge: advertises Pi's transcript tool declarations to agy and parks every tools/call as a Streamable
// HTTP SSE response until Pi has run that call through its own agent loop. Headers and keepalive comments leave
// immediately; the reference runtime notes a 60 s client timeout when headers never arrive.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface BridgeTool { name: string; description: string; parameters?: Record<string, unknown> }
export interface BridgeContent { type: "text" | "image"; text?: string; data?: string; mimeType?: string }
export interface BridgeToolResult { content: BridgeContent[]; details?: unknown; isError?: boolean }
export interface BridgeCallRequest {
  /** Also the id of the Pi toolCall block that Pi will execute. */
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Aborts when agy closes the parked HTTP request. */
  signal: AbortSignal;
}
export interface BridgeToolSource {
  list(): BridgeTool[] | Promise<BridgeTool[]>;
  call(request: BridgeCallRequest): Promise<BridgeToolResult>;
}
export interface McpBridgeOptions {
  keepAliveMs?: number;
  /** Max UTF-8 bytes of text in a non-error MCP tools/call response (0 disables). */
  maxTextBytes?: number;
  /** Max timeout in seconds for pi_bash calls before agy's 180 s MCP deadline (0 disables). */
  maxBashTimeoutS?: number;
  env?: NodeJS.ProcessEnv;
  onToolsListed?: (tools: readonly BridgeTool[]) => void;
}
export interface McpBridge {
  url: string;
  token: string;
  address(): AddressInfo | string | null;
  close(): Promise<void>;
}

/** The MCP client closed the HTTP request of a parked `tools/call` (e.g. its own call deadline expired). */
export class McpClientClosedError extends Error {
  constructor(message = "MCP client closed the tool call") {
    super(message);
    this.name = "McpClientClosedError";
  }
}

const PREFIX = "pi_";
const MAX_BODY = 1_048_576;
const KEEPALIVE_MS = 15_000;
/** agy's SplitEnabledToolsByEagerLazy demotes MCP tools above ~640 serialized bytes to lazy (inaccessible in ACP). */
export const AGY_EAGER_TOOL_MAX_BYTES = 560;
/** agy spills non-error MCP tools/call text above 10 KiB (10,240 B) to disk, replacing the output with a file path. */
export const AGY_MCP_MAX_TEXT_BYTES = 9_800;
/** Cap single pi_bash calls safely below agy's ~180 s HTTP MCP client timeout so slow commands never poison the ACP session. */
export const AGY_MCP_BASH_MAX_TIMEOUT_S = 165;

function parsePositiveLimit(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return n > 0 ? Math.floor(n) : 0;
}

/** Head slice bounded by UTF-8 bytes without splitting a code point or UTF-16 surrogate pair. */
export function headUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  if (text.length <= maxBytes && Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    bytes += n;
    end += ch.length;
  }
  return text.slice(0, end);
}

/** Tail slice bounded by UTF-8 bytes without splitting a code point or UTF-16 surrogate pair. */
export function tailUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  if (text.length <= maxBytes && Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    let step = 1;
    if (i >= 2) {
      const lo = text.charCodeAt(i - 1);
      const hi = text.charCodeAt(i - 2);
      if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) step = 2;
    }
    const ch = text.slice(i - step, i);
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    bytes += n;
    i -= step;
  }
  return text.slice(i);
}

/** Keep non-error MCP text responses under agy's 10 KiB spill threshold while preserving images and head+tail context. */
export function clampMcpTextContent(content: readonly BridgeContent[], maxBytes = AGY_MCP_MAX_TEXT_BYTES): BridgeContent[] {
  if (!maxBytes || maxBytes <= 0) return [...content];
  let totalTextBytes = 0;
  const textParts: string[] = [];
  const imageParts: BridgeContent[] = [];
  for (const part of content) {
    if (part.type === "image") {
      imageParts.push(part);
    } else {
      const t = part.text ?? "";
      totalTextBytes += Buffer.byteLength(t, "utf8");
      textParts.push(t);
    }
  }
  if (totalTextBytes <= maxBytes) return [...content];
  const combined = textParts.join("\n");
  const combinedBytes = Buffer.byteLength(combined, "utf8");
  const hint = `to stay below agy's 10 KiB MCP limit; pass smaller limit/offset or slice output`;
  const markerMaxBytes = Buffer.byteLength(`\n... [${combined.length} chars (${combinedBytes}B total) omitted ${hint}] ...\n`, "utf8");
  const avail = Math.max(0, maxBytes - markerMaxBytes);
  let clamped: string;
  if (avail > 0) {
    const headBudget = Math.floor(avail * 0.6);
    const tailBudget = Math.max(0, avail - headBudget);
    const head = headUtf8Bytes(combined, headBudget);
    let tail = tailUtf8Bytes(combined, tailBudget);
    if (head.length + tail.length >= combined.length) {
      tail = tailUtf8Bytes(tail, Math.max(0, tailBudget - 16));
    }
    const omitted = Math.max(0, combined.length - head.length - tail.length);
    clamped = `${head}\n... [${omitted} chars (${combinedBytes}B total) omitted ${hint}] ...\n${tail}`;
  } else {
    clamped = headUtf8Bytes(`... [${combined.length} chars (${combinedBytes}B total) omitted ${hint}] ...`, maxBytes);
  }
  return [{ type: "text", text: clamped }, ...imageParts];
}

/** Clamp pi_bash timeouts so slow commands finish cleanly before agy's ~180 s HTTP MCP deadline drops the socket. */
export function clampBashToolArgs(
  toolName: string,
  args: Record<string, unknown>,
  maxTimeoutS = AGY_MCP_BASH_MAX_TIMEOUT_S,
): { args: Record<string, unknown>; clamped: boolean; defaulted: boolean; requestedTimeout?: number } {
  if (toolName !== "bash" || !maxTimeoutS || maxTimeoutS <= 0) {
    return { args, clamped: false, defaulted: false };
  }
  const raw = args.timeout;
  if (raw === undefined || raw === null) {
    return { args: { ...args, timeout: maxTimeoutS }, clamped: false, defaulted: true };
  }
  const n = Number(raw);
  if (Number.isFinite(n) && n > maxTimeoutS) {
    return { args: { ...args, timeout: maxTimeoutS }, clamped: true, defaulted: false, requestedTimeout: n };
  }
  return { args, clamped: false, defaulted: false };
}

export interface CompactedMcpTool {
  entry: { name: string; description: string; inputSchema: Record<string, unknown> };
  compacted: boolean;
}

function firstSentence(text: string, maxChars: number): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const match = /^(.+?[.!?])(?:\s|$)/.exec(clean);
  const chosen = match ? match[1] : clean;
  return chosen.length <= maxChars ? chosen : chosen.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…";
}

/** Collapse TypeBox `Type.Union([Type.Literal(...)])` (`anyOf`/`oneOf` of `const` literals) into `{ type, enum }`. */
function extractLiteralEnum(node: Record<string, unknown>): { type?: string; values: unknown[] } | undefined {
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return { type: typeof node.type === "string" ? node.type : inferLiteralType(node.enum), values: node.enum };
  }
  const branches = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : undefined;
  if (!branches || branches.length === 0) return undefined;
  const values: unknown[] = [];
  for (const branch of branches) {
    if (!branch || typeof branch !== "object") return undefined;
    const rec = branch as Record<string, unknown>;
    if (!("const" in rec)) return undefined;
    const val = rec.const;
    if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") return undefined;
    values.push(val);
  }
  return { type: inferLiteralType(values), values };
}

function inferLiteralType(values: readonly unknown[]): string | undefined {
  if (values.length === 0) return undefined;
  if (values.every((v) => typeof v === "string")) return "string";
  if (values.every((v) => typeof v === "number")) return "number";
  if (values.every((v) => typeof v === "boolean")) return "boolean";
  return undefined;
}

function compactSchemaNode(schema: unknown, depth: number, collapseNestedObjects: boolean): Record<string, unknown> {
  if (!schema || typeof schema !== "object") return { type: "object" };
  const node = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof node.type === "string") out.type = node.type;
  const litEnum = extractLiteralEnum(node);
  if (litEnum && litEnum.values.length > 0 && litEnum.values.length <= 12) {
    if (!out.type && litEnum.type) out.type = litEnum.type;
    if (Buffer.byteLength(JSON.stringify(litEnum.values)) <= 160) out.enum = litEnum.values;
  } else if ("const" in node && (typeof node.const === "string" || typeof node.const === "number" || typeof node.const === "boolean")) {
    if (!out.type) out.type = typeof node.const;
    out.enum = [node.const];
  }
  if (Array.isArray(node.required) && node.required.length > 0) out.required = node.required;
  if (node.properties && typeof node.properties === "object") {
    if (!(collapseNestedObjects && depth >= 1)) {
      const props: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node.properties as Record<string, unknown>)) {
        props[k] = compactSchemaNode(v, depth + 1, collapseNestedObjects);
      }
      out.properties = props;
    }
  }
  if (node.items && typeof node.items === "object") {
    out.items = compactSchemaNode(node.items, depth + 1, collapseNestedObjects);
  }
  if (!out.type && out.properties) out.type = "object";
  return out;
}

/**
 * Compact one Pi tool declaration so agy keeps it in Eager MCP declarations (ACP has no call_mcp_tool for lazy tools).
 * Tools already within maxBytes pass through unchanged.
 */
export function compactBridgeTool(
  tool: BridgeTool,
  maxBytes = AGY_EAGER_TOOL_MAX_BYTES,
  maxBashTimeoutS = AGY_MCP_BASH_MAX_TIMEOUT_S,
): CompactedMcpTool {
  let rawSchema: Record<string, unknown> = (tool.parameters && typeof tool.parameters === "object")
    ? tool.parameters
    : { type: "object" };
  if (tool.name === "bash" && maxBashTimeoutS > 0 && rawSchema.properties && typeof rawSchema.properties === "object") {
    const props = rawSchema.properties as Record<string, unknown>;
    if (props.timeout && typeof props.timeout === "object") {
      rawSchema = {
        ...rawSchema,
        properties: {
          ...props,
          timeout: {
            ...(props.timeout as Record<string, unknown>),
            maximum: maxBashTimeoutS,
            description: `Timeout in seconds (max ${maxBashTimeoutS}; run longer jobs detached)`,
          },
        },
      };
    }
  }
  const rawEntry = { name: `${PREFIX}${tool.name}`, description: tool.description ?? "", inputSchema: rawSchema };
  if (Buffer.byteLength(JSON.stringify(rawEntry)) <= maxBytes) {
    return { entry: rawEntry, compacted: false };
  }

  // Pass 1: concise top-level description + strip verbose nested descriptions/constraints, keep full structure.
  let desc = firstSentence(tool.description ?? "", 120);
  let schema = compactSchemaNode(rawSchema, 0, false);
  let entry = { name: `${PREFIX}${tool.name}`, description: desc, inputSchema: schema };
  if (Buffer.byteLength(JSON.stringify(entry)) <= maxBytes) {
    return { entry, compacted: true };
  }

  // Pass 2: collapse nested object properties (depth >= 1) and shorten description; keep all top-level keys.
  desc = firstSentence(tool.description ?? "", 72);
  schema = compactSchemaNode(rawSchema, 0, true);
  entry = { name: `${PREFIX}${tool.name}`, description: desc, inputSchema: schema };
  if (Buffer.byteLength(JSON.stringify(entry)) <= maxBytes) {
    return { entry, compacted: true };
  }

  // Pass 3: mega-tools with many top-level fields — pack required properties first, then optional ones until maxBytes,
  // with additionalProperties: true so agy forwards documented optional arguments untouched to Pi's validator.
  desc = firstSentence(tool.description ?? "", 48);
  const allProps = (schema.properties && typeof schema.properties === "object")
    ? schema.properties as Record<string, unknown>
    : {};
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  const requiredSet = new Set(required);
  const orderedKeys = [...required.filter((k) => k in allProps), ...Object.keys(allProps).filter((k) => !requiredSet.has(k))];
  const packedProps: Record<string, unknown> = {};
  const buildPacked = (d: string) => ({
    name: `${PREFIX}${tool.name}`,
    description: d,
    inputSchema: {
      type: "object",
      ...(required.length ? { required } : {}),
      properties: packedProps,
      additionalProperties: true,
    },
  });
  for (const key of orderedKeys) {
    const val = allProps[key];
    const simpleVal = (val && typeof val === "object" && "enum" in (val as Record<string, unknown>))
      ? { type: (val as Record<string, unknown>).type ?? "string" }
      : val;
    packedProps[key] = simpleVal;
    if (Buffer.byteLength(JSON.stringify(buildPacked(desc))) > maxBytes) {
      if (!requiredSet.has(key)) {
        delete packedProps[key];
        break;
      }
      // Required field pushed over: shorten description to fit required fields.
      desc = desc.slice(0, 24);
    }
  }
  entry = buildPacked(desc);
  if (Buffer.byteLength(JSON.stringify(entry)) > maxBytes) {
    entry = buildPacked("");
  }
  return { entry, compacted: true };
}

function summarizeType(schema: unknown, depth = 0): string {
  if (!schema || typeof schema !== "object") return "any";
  const node = schema as Record<string, unknown>;
  const litEnum = extractLiteralEnum(node);
  if (litEnum && litEnum.values.length > 0) {
    return litEnum.values.slice(0, 12).map((v) => JSON.stringify(v)).join("|");
  }
  if ("const" in node) return JSON.stringify(node.const);
  if (node.type === "array") {
    return `[${summarizeType(node.items, depth)}]`;
  }
  if (node.type === "object" || node.properties) {
    const props = node.properties && typeof node.properties === "object"
      ? Object.entries(node.properties as Record<string, unknown>)
      : [];
    if (!props.length || depth >= 2) return "object";
    const req = new Set(Array.isArray(node.required) ? node.required.map(String) : []);
    const fields = props.slice(0, 20).map(([k, v]) => `${k}${req.has(k) ? "" : "?"}:${summarizeType(v, depth + 1)}`);
    if (props.length > 20) fields.push(`+${props.length - 20} more`);
    return `{${fields.join(", ")}}`;
  }
  return typeof node.type === "string" ? node.type : "any";
}

/** Concise system-prompt reference for any Pi tools whose MCP schema was compacted for agy's eager tool cap. */
export function formatCompactedToolReference(tools: readonly BridgeTool[], maxBytes = AGY_EAGER_TOOL_MAX_BYTES): string {
  const lines: string[] = [];
  for (const tool of tools) {
    if (!compactBridgeTool(tool, maxBytes).compacted) continue;
    const summary = firstSentence(tool.description ?? "", 160);
    const sig = summarizeType(tool.parameters ?? { type: "object" }, 0);
    lines.push(`- ${PREFIX}${tool.name}: ${summary} Args: ${sig}`);
  }
  if (!lines.length) return "";
  return `[Pi tool schemas]\n${lines.join("\n")}`;
}

/** Fixed-length digests make the comparison independent of token length (no early exit on a mismatch). */
export function constantTimeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
}

function sse(res: ServerResponse, body: unknown): void {
  if (!res.writableEnded && !res.destroyed) res.write(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += (chunk as Buffer).length;
    if (bytes > MAX_BODY) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function startMcpBridge(source: BridgeToolSource, options: McpBridgeOptions = {}): Promise<McpBridge> {
  const token = randomBytes(32).toString("base64url"); // 256 bits, new for every session, never logged
  const keepAliveMs = options.keepAliveMs ?? KEEPALIVE_MS;
  const env = options.env ?? process.env;
  const maxTextBytes = parsePositiveLimit(options.maxTextBytes ?? env.STEAK_PI_AGY_MCP_MAX_TEXT_BYTES, AGY_MCP_MAX_TEXT_BYTES);
  const maxBashTimeoutS = parsePositiveLimit(options.maxBashTimeoutS ?? env.STEAK_PI_AGY_MCP_BASH_MAX_TIMEOUT_S, AGY_MCP_BASH_MAX_TIMEOUT_S);
  const open = new Set<ServerResponse>();
  let lastListedKey = "";
  const toolListKey = (tools: readonly BridgeTool[]) => tools.map((t) => t.name).sort().join(",");
  const server: Server = createServer((req, res) => {
    let requestId: number | string = 0;
    void (async () => {
      try {
        if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
        if ((req.url ?? "").split("?")[0] !== "/mcp") { res.writeHead(404).end(); return; }
        const header = req.headers.authorization ?? "";
        const provided = header.startsWith("Bearer ") ? header.slice(7) : "";
        if (!constantTimeEqual(provided, token)) {
          res.writeHead(401, { "www-authenticate": "Bearer" }).end();
          return;
        }
        let request: any;
        try { request = JSON.parse(await readBody(req)); } catch { json(res, 400, { error: "invalid JSON" }); return; }
        if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") { json(res, 400, { error: "invalid JSON-RPC" }); return; }
        requestId = request.id ?? 0;
        if (request.id === undefined) { res.writeHead(202).end(); return; }
        let result: unknown;
        switch (request.method) {
          case "initialize":
            result = { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "steak-pi-tools", version: "1.0.0" } };
            break;
          case "ping":
            result = {};
            break;
          case "tools/list": {
            const tools = await source.list();
            lastListedKey = toolListKey(tools);
            options.onToolsListed?.(tools);
            result = { tools: tools.map((tool) => compactBridgeTool(tool, AGY_EAGER_TOOL_MAX_BYTES, maxBashTimeoutS).entry) };
            break;
          }
          case "tools/call": {
            const name = String(request.params?.name ?? "");
            if (!name.startsWith(PREFIX)) { json(res, 200, { jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "unknown tool" } }); return; }
            const real = name.slice(PREFIX.length);
            // A client that timed out on a slow call closes the socket while the call is still being prepared or
            // parked. Watch for that from the start: `close` fires once, so a listener attached after it (as when it
            // was attached only once the SSE response existed) would never cancel the call and the tool loop would
            // wait for a result that can no longer be delivered.
            const controller = new AbortController();
            let keepAlive: ReturnType<typeof setInterval> | undefined;
            const onClose = () => {
              if (keepAlive) { clearInterval(keepAlive); keepAlive = undefined; }
              if (res.writableEnded) return;
              if (!controller.signal.aborted) controller.abort(new McpClientClosedError());
            };
            // A write to a socket the client already destroyed reports an error event, not an exception.
            res.on("error", () => { /* the client is gone; there is nobody to report it to */ });
            if (res.destroyed || res.socket?.destroyed) onClose();
            else res.once("close", onClose);
            const allowed = await source.list();
            if (!allowed.some((tool) => tool.name === real)) { json(res, 200, { jsonrpc: "2.0", id: request.id, error: { code: -32602, message: `unknown tool ${name}` } }); return; }
            if (controller.signal.aborted) { res.destroy(); return; }
            const rawArgs = (request.params?.arguments && typeof request.params.arguments === "object" && !Array.isArray(request.params.arguments)) ? request.params.arguments as Record<string, unknown> : {};
            const bashClamp = clampBashToolArgs(real, rawArgs, maxBashTimeoutS);
            const args = bashClamp.args;
            const progressToken = request.params?._meta?.progressToken;
            let parked: Promise<BridgeToolResult>;
            try {
              parked = source.call({ id: randomUUID(), name: real, arguments: args, signal: controller.signal });
            } catch (error) {
              json(res, 200, { jsonrpc: "2.0", id: request.id, error: { code: -32000, message: messageOf(error) } });
              return;
            }
            void parked.then(
              async (outcome) => {
                let mapped: BridgeContent[] = outcome.content.map((part) => part.type === "image"
                  ? { type: "image", data: part.data ?? "", mimeType: part.mimeType ?? "application/octet-stream" }
                  : { type: "text", text: part.text ?? "" });
                if (real === "bash" && maxBashTimeoutS > 0 && outcome.isError && (bashClamp.clamped || bashClamp.defaulted)) {
                  const combined = mapped.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n");
                  if (/timed out/i.test(combined)) {
                    const reqNote = bashClamp.clamped && bashClamp.requestedTimeout ? ` (requested ${bashClamp.requestedTimeout}s)` : "";
                    mapped = [...mapped, {
                      type: "text",
                      text: `[agy MCP deadline: single bash calls are capped at ${maxBashTimeoutS}s${reqNote} to stay below agy's 180s MCP timeout. Run longer builds/tests detached (nohup CMD > LOG 2>&1 &) and poll.]`,
                    }];
                  }
                }
                if (!outcome.isError && maxTextBytes > 0) {
                  mapped = clampMcpTextContent(mapped, maxTextBytes);
                }
                const currentTools = await source.list();
                const nextKey = toolListKey(currentTools);
                if (lastListedKey && nextKey !== lastListedKey) {
                  lastListedKey = nextKey;
                  sse(res, { jsonrpc: "2.0", method: "notifications/tools/list_changed" });
                }
                sse(res, { jsonrpc: "2.0", id: request.id, result: {
                  content: mapped,
                  ...(outcome.isError ? { isError: true } : {}),
                } });
              },
              (error) => sse(res, { jsonrpc: "2.0", id: request.id, error: { code: -32000, message: messageOf(error) } }),
            ).finally(() => {
              if (keepAlive) clearInterval(keepAlive);
              open.delete(res);
              res.off("close", onClose);
              if (!res.writableEnded && !res.destroyed) res.end();
            });
            // The client left while the call was being prepared: the abort already unparked it.
            if (controller.signal.aborted || res.destroyed) { res.destroy(); return; }
            // SSE, not a buffered JSON response: headers now, keepalives while parked, result when Pi is done.
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
            res.flushHeaders();
            open.add(res);
            let ticks = 0;
            keepAlive = setInterval(() => {
              if (res.writableEnded || res.destroyed) { clearInterval(keepAlive); keepAlive = undefined; return; }
              ticks++;
              try {
                res.write(": keepalive\n\n");
                if (typeof progressToken === "string" || typeof progressToken === "number") {
                  sse(res, { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: ticks, message: "Pi is running the tool" } });
                }
              } catch { clearInterval(keepAlive); keepAlive = undefined; }
            }, keepAliveMs);
            keepAlive.unref?.();
            return;
          }
          default:
            json(res, 200, { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `unknown method ${request.method}` } });
            return;
        }
        json(res, 200, { jsonrpc: "2.0", id: request.id, result });
      } catch (error) {
        if (!res.headersSent) json(res, 200, { jsonrpc: "2.0", id: requestId, error: { code: -32000, message: messageOf(error) } });
        else res.end();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    token,
    address: () => server.address(),
    async close() {
      for (const response of open) response.destroy();
      open.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function messageOf(error: unknown): string { return error instanceof Error ? error.message.slice(0, 500) : String(error); }
