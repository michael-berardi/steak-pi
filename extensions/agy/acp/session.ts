// One ACP session per Pi session: a long-lived `agy acp` child, session/new with the loopback MCP bridge,
// session/prompt per turn, session/cancel on abort, and real model/effort/context values from session options.
import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { AgyError, cleanAgyText, missingMessage } from "../errors.ts";
import { spawnAgyChild, stopChild } from "../process.ts";
import { AcpRpcError, createJsonRpcPeer, type AcpPeer } from "./jsonrpc.ts";
import { startMcpBridge, type BridgeTool, type BridgeToolResult, type McpBridge } from "./mcp-bridge.ts";
import { acpModelSelection, contextWindowFromOptions, effortForAcp, normalizeAcpUsage, readAgyTranscriptUsageDelta, thinkingLevelMapFromOptions, type AcpConfigOption, type RawAcpUsage, type TranscriptUsageCursor } from "./options.ts";
import { AcpToolLoop, type TurnUpdate } from "./tool-loop.ts";
import type { TodoItem, TodoState, TodoStatus } from "../../../src/todo-core.ts";

const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string }).version;

export type { TurnUpdate } from "./tool-loop.ts";
export type { BridgeToolResult } from "./mcp-bridge.ts";

export interface AcpPermissionRequest {
  title: string;
  name?: string;
  options: { optionId: string; name?: string; kind?: string }[];
}
export type AcpPermissionHandler = (request: AcpPermissionRequest, signal?: AbortSignal) => Promise<string | undefined>;

export interface AcpPlanEntry {
  content?: string;
  title?: string;
  status?: string;
  priority?: string;
}
export type AcpPlanHandler = (entries: readonly AcpPlanEntry[]) => void;

let permissionHandler: AcpPermissionHandler | undefined;
export const setAcpPermissionHandler = (handler: AcpPermissionHandler | undefined) => { permissionHandler = handler; };

let planHandler: AcpPlanHandler | undefined;
export const setAcpPlanHandler = (handler: AcpPlanHandler | undefined) => { planHandler = handler; };

/** Convert ACP `sessionUpdate: "plan"` entries into Steak Pi's TodoState for the pinned TODO panel. */
export function acpPlanToTodoState(entries: readonly AcpPlanEntry[]): TodoState {
  const items: TodoItem[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const text = String(raw.content ?? raw.title ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const statusRaw = String(raw.status ?? "pending").trim().toLowerCase();
    let status: TodoStatus = "pending";
    let reason: string | undefined;
    if (statusRaw === "completed" || statusRaw === "done" || statusRaw === "skipped") status = "done";
    else if (statusRaw === "in_progress" || statusRaw === "in-progress" || statusRaw === "active") status = "in_progress";
    else if (statusRaw === "failed" || statusRaw === "blocked") {
      status = "blocked";
      if (statusRaw === "failed") reason = "failed";
    }
    items.push(reason ? { content: text, status, reason } : { content: text, status });
  }
  return items.length > 0 ? { phases: [{ name: "Plan", items }] } : { phases: [] };
}

/** Turn text of ACP's authentication error into the same named cause as the headless route. */
export function acpError(error: unknown, phase: "initialize" | "prompt"): AgyError {
  if (error instanceof AgyError) return error;
  const cause = (error as NodeJS.ErrnoException)?.cause ?? error;
  if ((cause as NodeJS.ErrnoException)?.code === "ENOENT" || (cause as NodeJS.ErrnoException)?.code === "EACCES") {
    return new AgyError("missing", missingMessage("agy"), { cause: error });
  }
  if (error instanceof AcpRpcError && error.rpc.code === -32000 && /auth|sign|credential/i.test(error.rpc.message)) {
    return new AgyError("signed-out", `agy is not signed in (ACP said: ${cleanAgyText(error.rpc.message)}); run agy once to sign in.`, { cause: error });
  }
  const message = cleanAgyText(error instanceof Error ? error.message : String(error));
  if (/cancelled by Pi/i.test(message)) return new AgyError("cancelled", `ACP ${phase} cancelled: ${message}`, { cause: error });
  if (/timed out|no ACP response|no ACP activity/i.test(message)) return new AgyError("timeout", `ACP ${phase} timed out: ${message}`, { cause: error });
  return new AgyError("protocol", `ACP ${phase} failed: ${message}`, { cause: error });
}

export interface AcpSessionOptions {
  bin: string;
  cwd: string;
  env: Record<string, string | undefined>;
  /** Isolates concurrent ACP sessions (for example parallel USAP workers) in the same process. */
  sessionKey?: string;
  /** True for bounded USAP workers: never inherit the parent's interactive permission or plan handlers,
   * reject every non-declared-pi-tools permission request, and survive main-session resets. */
  isolated?: boolean;
  /** Tool declarations from Pi's normalized transcript, advertised over the loopback MCP bridge. */
  tools?: BridgeTool[];
  toolLoop?: AcpToolLoop;
  onPermission?: AcpPermissionHandler;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class AcpSession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly isolated: boolean;
  readonly child: ChildProcess;
  readonly bridge: McpBridge;
  private readonly peer: AcpPeer;
  readonly toolLoop: AcpToolLoop;
  /** Tool names advertised to agy when `session/new` ran (ACP HTTP MCP does not push list_changed). */
  readonly advertisedTools: Set<string>;
  private readonly env: Record<string, string | undefined>;
  private onPermission?: AcpPermissionHandler;
  private readonly hasPendingPermission: () => boolean;
  private options: AcpConfigOption[];
  private usageSeq = 0;
  private lastConsumedUsageSeq = 0;
  private promptUsageSeq = 0;
  private lastConsumedPromptUsageSeq = 0;
  private sawTranscript = false;
  private readonly transcriptUsageCursor: TranscriptUsageCursor = { offset: 0, seenSteps: new Set() };
  turns = 0;
  closed = false;
  /** Set when a turn timed out, aborted, or returned a stuck-session error (-32603), so the next turn recycles cleanly. */
  poisoned = false;
  contextWindow?: number;
  lastUsage?: ReturnType<typeof normalizeAcpUsage>;
  private lastOccupancy?: ReturnType<typeof normalizeAcpUsage>;
  private lastPromptUsage?: ReturnType<typeof normalizeAcpUsage>;

  private constructor(init: { sessionId: string; cwd: string; isolated: boolean; child: ChildProcess; bridge: McpBridge; peer: AcpPeer; options: AcpConfigOption[]; toolLoop: AcpToolLoop; advertisedTools: Set<string>; env: Record<string, string | undefined>; onPermission?: AcpPermissionHandler; hasPendingPermission: () => boolean }) {
    this.sessionId = init.sessionId;
    this.cwd = init.cwd;
    this.isolated = init.isolated;
    this.child = init.child;
    this.bridge = init.bridge;
    this.peer = init.peer;
    this.options = init.options;
    this.toolLoop = init.toolLoop;
    this.advertisedTools = init.advertisedTools;
    this.env = init.env;
    this.onPermission = init.onPermission;
    this.hasPendingPermission = init.hasPendingPermission;
  }

  static async create(options: AcpSessionOptions): Promise<AcpSession> {
    const isolated = options.isolated === true;
    const toolLoop = options.toolLoop ?? new AcpToolLoop();
    const initialTools = options.tools ?? [];
    toolLoop.setTools(initialTools);
    const advertisedTools = new Set(initialTools.map((t) => t.name));
    const bridge = await startMcpBridge(toolLoop.source(), {
      env: options.env,
      onToolsListed: (listed) => {
        advertisedTools.clear();
        for (const t of listed) advertisedTools.add(t.name);
      },
    });
    let child: ChildProcess | undefined;
    let peer: AcpPeer | undefined;
    let self: AcpSession | undefined;
    let pendingPermissions = 0;
    let stderr = "";
    let spawnError: NodeJS.ErrnoException | undefined;
    try {
      // Google documents --process-per-session as REQUIRED for HTTP MCP servers the client configures, and --disable-telemetry.
      // No --gemini-dir / isolated home: agy uses its own cached sign-in. No --dangerously-skip-permissions: agy's
      // permission requests are answered by Pi's own approval path (session/request_permission below).
      // Signal STEAK_PI_ACP_HOST=1 so plugins installed in agy (such as steak-antigravity) do not boot a duplicate
      // nested USAP MCP server or duplicate hooks inside a Pi-hosted ACP provider session.
      child = spawnAgyChild(
        ["acp", "--process-per-session", "--disable-telemetry"],
        options.cwd,
        { ...options.env, STEAK_PI_ACP_HOST: "1" },
        options.bin,
      );
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4_000); });
      toolLoop.setCanceller(() => { peer?.notify("session/cancel", { sessionId: self?.sessionId }); });
      toolLoop.setActivityHook(() => { peer?.touch(); });
      peer = createJsonRpcPeer({
        input: child.stdout!,
        // A child that cannot start must fail the initialize request, not hang it.
        onClose: () => {},
        output: child.stdin!,
        onRequest: async (method, params) => {
          if (method !== "session/request_permission") return null;
          pendingPermissions++;
          try {
            const declared = new Set((await (self?.toolLoop ?? toolLoop).source().list()).map((t) => t.name));
            // An isolated USAP worker never inherits the parent's interactive permissionHandler: every
            // non-declared-pi-tools tool (including native write/edit/bash on read-only/no-bash leaves) is
            // automatically rejected so agy can never escape Pi's ownedPaths/readPaths/allowBash guard.
            const handler = isolated
              ? (self?.onPermission ?? options.onPermission)
              : (self?.onPermission ?? options.onPermission ?? permissionHandler);
            return await answerPermission(params, handler, self?.toolLoop.turn?.cancelled ?? false, declared, { denyUnbridged: isolated && handler === undefined });
          } finally {
            pendingPermissions = Math.max(0, pendingPermissions - 1);
            peer?.touch();
          }
        },
        onNotification: (method, params: any) => { if (method === "session/update") self?.receiveUpdate(params?.update ?? {}); },
      });
      child.once("error", (error: NodeJS.ErrnoException) => { spawnError = error; peer?.close(error); });
      const init = await peer.request<{ protocolVersion?: number; agentCapabilities?: { mcpCapabilities?: { http?: boolean } } }>(
        "initialize",
        {
          protocolVersion: 1,
          // Deliberately no fs/terminal client capabilities: agy may only act through Pi tools and Pi's approvals.
          clientCapabilities: {},
          clientInfo: { name: "steak-pi", title: "Steak Pi", version: PACKAGE_VERSION },
        },
        { signal: options.signal, timeoutMs: options.timeoutMs ?? 20_000 },
      );
      if (typeof init?.protocolVersion === "number" && init.protocolVersion > 1) {
        throw new AgyError("protocol", `ACP protocol version ${init.protocolVersion} is newer than the version Steak Pi implements (1)`);
      }
      if (!init?.agentCapabilities?.mcpCapabilities?.http) {
        throw new AgyError("protocol", "agy acp did not advertise HTTP MCP support; Steak Pi needs it for the loopback Pi-tool bridge (use --process-per-session)");
      }
      const created = await peer.request<{ sessionId?: string; configOptions?: AcpConfigOption[] }>("session/new", {
        cwd: options.cwd,
        mcpServers: [{
          type: "http",
          name: "pi-tools",
          url: bridge.url,
          headers: [{ name: "Authorization", value: `Bearer ${bridge.token}` }, { name: "Content-Type", value: "application/json" }],
        }],
      }, { signal: options.signal, timeoutMs: options.timeoutMs ?? 20_000 });
      if (!created?.sessionId) throw new AgyError("protocol", "ACP session/new returned no sessionId");
      const session = new AcpSession({ sessionId: created.sessionId, cwd: options.cwd, isolated, child, bridge, peer, options: created.configOptions ?? [], toolLoop, advertisedTools, env: options.env, onPermission: options.onPermission, hasPendingPermission: () => pendingPermissions > 0 });
      self = session;
      session.contextWindow = contextWindowFromOptions(session.options);
      return session;
    } catch (error) {
      peer?.close();
      if (child) await stopChild(child);
      await bridge.close();
      const named = spawnError?.code === "ENOENT" || spawnError?.code === "EACCES"
        ? new AgyError("missing", missingMessage(options.bin), { cause: spawnError })
        : acpError(error, "initialize");
      const detail = cleanAgyText(stderr, 300);
      if (detail && !named.message.includes(detail)) named.message += ` (agy said: ${detail})`;
      throw named;
    }
  }

  get configOptions(): readonly AcpConfigOption[] { return this.options; }
  get isFresh(): boolean { return this.turns === 0; }
  /** Context tokens agy last reported; {@link takeStepUsage} repeats them for a turn that reports nothing. */
  get occupancyTokens(): number { return this.lastOccupancy?.totalTokens ?? 0; }

  private receiveUpdate(update: TurnUpdate): void {
    this.toolLoop.turn?.emit(update);
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) this.options = update.configOptions as AcpConfigOption[];
    if (update.sessionUpdate === "plan" && Array.isArray(update.entries) && !this.isolated) {
      try { planHandler?.(update.entries as AcpPlanEntry[]); } catch { /* plan rendering never breaks the turn */ }
    }
    if (update.sessionUpdate === "usage_update") {
      const normalized = normalizeAcpUsage(update as never);
      this.lastUsage = normalized;
      this.lastOccupancy = normalized;
      this.usageSeq++;
      if (typeof update.size === "number" && update.size > 0) this.contextWindow = update.size;
    }
  }

  /**
   * Consume per-step token usage for the current Pi step (toolUse or final turn).
   *
   * 1. Prefer exact granular counts (`input`, `cacheRead`, `output`) from agy's local session
   *    transcript, deduplicated by `step_index`.
   * 2. On turn end when no transcript is available and `session/prompt` returned granular buckets,
   *    use those buckets while clamping `totalTokens` to single-call occupancy so context % never
   *    runs past 100% on multi-step turns.
   * 3. Otherwise emit occupancy-only `{ input: 0, output: 0, cacheRead: 0, totalTokens }` from the
   *    latest `usage_update` so context % stays live without double-counting when the transcript
   *    flushes on a later step.
   */
  takeStepUsage(isTurnEnd = false): ReturnType<typeof normalizeAcpUsage> | undefined {
    const transcriptUsage = readAgyTranscriptUsageDelta(this.sessionId, this.transcriptUsageCursor, this.env);
    if (transcriptUsage) {
      this.sawTranscript = true;
      this.lastConsumedUsageSeq = this.usageSeq;
      this.lastConsumedPromptUsageSeq = this.promptUsageSeq;
      return transcriptUsage;
    }
    if (isTurnEnd && !this.sawTranscript && this.promptUsageSeq > this.lastConsumedPromptUsageSeq && this.lastPromptUsage) {
      this.lastConsumedPromptUsageSeq = this.promptUsageSeq;
      this.lastConsumedUsageSeq = this.usageSeq;
      const p = this.lastPromptUsage;
      const hasBuckets = p.input > 0 || p.output > 0 || p.cacheRead > 0 || p.cacheWrite > 0;
      if (hasBuckets) {
        const occ = this.lastOccupancy?.totalTokens ?? 0;
        let singleCallTokens = occ > 0 ? Math.min(p.totalTokens || occ, occ) : p.totalTokens;
        if (this.contextWindow && this.contextWindow > 0 && singleCallTokens > this.contextWindow) {
          singleCallTokens = this.contextWindow;
        }
        return { ...p, totalTokens: singleCallTokens };
      }
      return p;
    }
    if (this.usageSeq > this.lastConsumedUsageSeq && this.lastOccupancy) {
      this.lastConsumedUsageSeq = this.usageSeq;
      const u = this.lastOccupancy;
      const hasBuckets = u.input > 0 || u.output > 0 || u.cacheRead > 0 || u.cacheWrite > 0;
      return hasBuckets
        ? u
        : {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
            totalTokens: u.totalTokens,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          };
    }
    if (isTurnEnd && this.lastOccupancy && this.lastOccupancy.totalTokens > 0) {
      const u = this.lastOccupancy;
      return {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        totalTokens: u.totalTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
    }
    return undefined;
  }

  private async configure(modelId: string | undefined, reasoning: string | undefined): Promise<void> {
    const sets: [string, string][] = [];
    const modelOption = this.options.find((o) => o.id === "model" || o.category === "model");
    const selection = acpModelSelection(modelId, modelOption?.options?.map((o) => o.value) ?? []);
    if (modelId && !selection) {
      // Never run a turn on whatever model the session happens to hold: that silently spends another quota bucket
      // (an effort-suffixed id the session does not offer used to fall through to the session's default model).
      throw new Error(`agy has no model ${modelId} in this session (offered: ${(modelOption?.options ?? []).map((o) => o.value).join(", ") || "none"})`);
    }
    if (selection && modelOption?.currentValue !== selection.model) sets.push([modelOption!.id, selection.model]);
    const levelOption = this.options.find((o) => o.category === "thought_level" || /thought|reason|effort/i.test(o.id));
    const effort = selection?.effort ?? effortForAcp(reasoning ?? "medium", this.options);
    if (levelOption && effort && levelOption.currentValue !== effort) sets.push([levelOption.id, effort]);
    for (const [configId, value] of sets) {
      const result = await this.peer.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", { sessionId: this.sessionId, configId, value }, { timeoutMs: 15_000 });
      if (result?.configOptions) this.options = result.configOptions;
    }
    // The effort list depends on the model (some models offer fewer levels): re-pick the effort after a model switch.
    if (selection && sets.some(([id]) => id === modelOption?.id)) {
      const level = this.options.find((o) => o.category === "thought_level" || /thought|reason|effort/i.test(o.id));
      const want = selection.effort && level?.options?.some((o) => o.value === selection.effort) ? selection.effort : effortForAcp(selection.effort ?? reasoning ?? "medium", this.options);
      if (level && want && level.currentValue !== want) {
        const result = await this.peer.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", { sessionId: this.sessionId, configId: level.id, value: want }, { timeoutMs: 15_000 });
        if (result?.configOptions) this.options = result.configOptions;
      }
    }
  }

  /** Start one ACP prompt turn; Pi tool steps subscribe to its updates without starting a new prompt. */
  async prompt(text: string, options: {
    modelId?: string;
    reasoning?: string;
    images?: readonly { data: string; mimeType: string }[];
    signal?: AbortSignal;
    timeoutMs?: number;
    onPermission?: AcpPermissionHandler;
  } = {}): Promise<{ stopReason: string; usage?: ReturnType<typeof normalizeAcpUsage> }> {
    const turn = this.toolLoop.turn;
    if (!turn) throw new Error("ACP turn was not started");
    await this.configure(options.modelId, options.reasoning);
    const onAbort = () => { this.cancelTurn("ACP turn cancelled"); };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      this.onPermission = options.onPermission ?? this.onPermission;
      this.turns++;
      const promptBlocks: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        { type: "text", text },
      ];
      for (const img of options.images ?? []) {
        if (img && typeof img.data === "string" && img.data) {
          promptBlocks.push({ type: "image", data: img.data, mimeType: img.mimeType || "image/png" });
        }
      }
      const result = await this.peer.request<{ stopReason?: string; usage?: RawAcpUsage }>("session/prompt", {
        sessionId: this.sessionId,
        prompt: promptBlocks,
      }, {
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 600_000,
        idle: true,
        isIdlePaused: () => turn.hasUnansweredCalls() || this.hasPendingPermission(),
      });
      if (result?.usage && typeof result.usage === "object") {
        const normalized = normalizeAcpUsage(result.usage);
        this.lastUsage = normalized;
        this.lastPromptUsage = normalized;
        this.promptUsageSeq++;
        if (normalized.input === 0 && normalized.output === 0 && normalized.cacheRead === 0 && normalized.cacheWrite === 0 && normalized.totalTokens > 0) {
          this.lastOccupancy = normalized;
          this.usageSeq++;
        }
      }
      return { stopReason: String(result?.stopReason ?? "end_turn"), usage: this.lastUsage };
    } catch (error) {
      const named = acpError(error, "prompt");
      if (named.kind === "timeout" || /Can't add this prompt|waiting for a permission|code -32603/i.test(named.message)) {
        this.poisoned = true;
        this.cancelTurn("ACP prompt failed");
      }
      throw named;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Abort from any Pi step: answer parked MCP calls with errors and tell agy to cancel its prompt. */
  cancelTurn(message = "ACP turn cancelled"): void { this.toolLoop.cancel(message); }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.toolLoop.clear();
    this.peer.close();
    await stopChild(this.child);
    await this.bridge.close();
  }
}

const PI_BRIDGE_TITLE_RE = /^MCP Tool\s+(?:mcp_{1,2}pi-tools_{1,2})?pi_([A-Za-z0-9_-]+)$/;
const SHADOWED_USAP_TOOLS = new Set(["ultraterm_subagents", "ultraterm_hub"]);
const SHADOWED_USAP_RE = /^(?:MCP Tool\s+)?(?:mcp_{1,2}[A-Za-z0-9_-]+_{1,2})?(ultraterm_subagents|ultraterm_hub)$/;

/** True only when agy's permission request targets one of Steak Pi's own loopback `pi-tools` MCP tools,
 * which Pi itself executes and guards (ownedPaths, readPaths, allowBash, interactive approvals). Native agy
 * tools are never matched and continue to require explicit approval (or denial in headless USAP leaves). */
export function isDeclaredPiBridgeTool(toolName: string | undefined, declaredTools: ReadonlySet<string>, toolTitle?: string): boolean {
  if (declaredTools.size === 0) return false;
  if (toolName) {
    for (const prefix of ["mcp_pi-tools_pi_", "mcp__pi-tools__pi_"]) {
      if (toolName.startsWith(prefix) && declaredTools.has(toolName.slice(prefix.length))) return true;
    }
  }
  if (toolTitle) {
    const match = PI_BRIDGE_TITLE_RE.exec(toolTitle.trim());
    if (match && declaredTools.has(match[1])) return true;
  }
  return false;
}

/** True when agy tries to invoke an external duplicate USAP MCP tool (`ultraterm_subagents` / `ultraterm_hub`)
 * instead of Pi's own `pi-tools` bridge. Running a nested USAP bridge inside agy spawns invisible subagents and
 * triggers spurious permission dialogs; reject it automatically so the model calls `pi_ultraterm_*`. */
export function isShadowedDuplicateUsapTool(toolName: string | undefined, toolTitle: string | undefined, declaredTools: ReadonlySet<string>): boolean {
  if (isDeclaredPiBridgeTool(toolName, declaredTools, toolTitle)) return false;
  const hostHasUsap = declaredTools.has("ultraterm_subagents") || declaredTools.has("ultraterm_hub");
  if (!hostHasUsap) return false;
  for (const candidate of [toolName, toolTitle]) {
    if (!candidate) continue;
    const match = SHADOWED_USAP_RE.exec(candidate.trim());
    if (match && SHADOWED_USAP_TOOLS.has(match[1])) return true;
  }
  return false;
}

const SHADOWED_NATIVE_TOOL_MAP: Record<string, string> = {
  read_file: "read",
  "read file": "read",
  edit_file: "edit",
  "edit file": "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  write_file: "write",
  write_to_file: "write",
  "write file": "write",
  run_command: "bash",
  "run command": "bash",
  find_by_name: "find",
  "find files": "find",
  grep_search: "grep",
  "grep search": "grep",
  list_dir: "ls",
  "list directory": "ls",
  invoke_subagent: "ultraterm_subagents",
  define_subagent: "ultraterm_subagents",
  manage_subagents: "ultraterm_subagents",
  update_steps: "todo",
  "update steps": "todo",
};

/** True when agy tries a built-in Antigravity tool whose equivalent Pi tool is already declared in pi-tools.
 * Rejecting it immediately prevents hanging unattended panes on ctx.ui.confirm and stops native tools from
 * bypassing Pi's write-requires-read, ownedPaths, allowBash, and transcript tracking. */
export function isShadowedNativeTool(toolName: string | undefined, toolTitle: string | undefined, declaredTools: ReadonlySet<string>): boolean {
  if (declaredTools.size === 0) return false;
  if (isDeclaredPiBridgeTool(toolName, declaredTools, toolTitle)) return false;
  for (const candidate of [toolName, toolTitle]) {
    if (!candidate) continue;
    const key = candidate.trim().toLowerCase();
    const piTool = SHADOWED_NATIVE_TOOL_MAP[key];
    if (piTool && declaredTools.has(piTool)) return true;
  }
  return false;
}

/** Answer agy's permission requests: forward declared loopback `pi-tools` calls to Pi's guarded tool loop;
 * auto-reject duplicate external USAP tools when Pi already provides them; route every other (native agy) tool
 * through Pi's approval handler and never auto-allow it here. */
export async function answerPermission(
  params: any,
  handler: AcpPermissionHandler | undefined,
  cancelled: boolean,
  declaredTools: ReadonlySet<string> = new Set(),
  optionsArg: { denyUnbridged?: boolean } = {},
): Promise<{ outcome: { outcome: string; optionId?: string } }> {
  const options: AcpPermissionRequest["options"] = Array.isArray(params?.options) ? params.options : [];
  if (cancelled) return { outcome: { outcome: "cancelled" } };
  const toolName = params?.toolCall?.name ? String(params.toolCall.name) : undefined;
  const toolTitle = params?.toolCall?.title ? String(params.toolCall.title) : undefined;
  if (isDeclaredPiBridgeTool(toolName, declaredTools, toolTitle)) {
    const allowOnce = options.find((o) => String(o.kind ?? "") === "allow_once") ?? options.find((o) => String(o.kind ?? "").startsWith("allow"));
    if (allowOnce) return { outcome: { outcome: "selected", optionId: String(allowOnce.optionId) } };
  }
  if (optionsArg.denyUnbridged || isShadowedDuplicateUsapTool(toolName, toolTitle, declaredTools) || isShadowedNativeTool(toolName, toolTitle, declaredTools)) {
    const rejected = options.find((o) => String(o.kind ?? "").startsWith("reject"));
    return rejected ? { outcome: { outcome: "selected", optionId: String(rejected.optionId) } } : { outcome: { outcome: "cancelled" } };
  }
  const chosen = await handler?.({
    title: String(toolTitle ?? toolName ?? "agy tool permission"),
    name: toolName,
    options: options.map((o) => ({ optionId: String(o.optionId), name: o.name ? String(o.name) : undefined, kind: o.kind ? String(o.kind) : undefined })),
  });
  const selected = options.find((o) => String(o.optionId) === chosen && String(o.kind ?? "").startsWith("allow"));
  if (selected) return { outcome: { outcome: "selected", optionId: String(selected.optionId) } };
  const rejected = options.find((o) => String(o.kind ?? "").startsWith("reject"));
  return rejected ? { outcome: { outcome: "selected", optionId: String(rejected.optionId) } } : { outcome: { outcome: "cancelled" } };
}

const DEFAULT_SESSION_KEY = "default";
const activeSessions = new Map<string, AcpSession>();
const creatingSessions = new Map<string, { isolated: boolean; promise: Promise<AcpSession> }>();

/** Create lazily on first ACP inference and reuse per sessionKey (defaulting to the main Pi session). */
export async function getAcpSession(options: AcpSessionOptions): Promise<AcpSession> {
  const key = options.sessionKey || DEFAULT_SESSION_KEY;
  const existing = activeSessions.get(key);
  if (existing && !existing.closed) return existing;
  const inflight = creatingSessions.get(key);
  if (inflight) return inflight.promise;
  const entry = { isolated: options.isolated === true, promise: undefined as unknown as Promise<AcpSession> };
  const promise = AcpSession.create(options)
    .then((session) => {
      // Only publish into activeSessions if closeAcpSession / resetAcpSessions did not supersede this creation.
      if (creatingSessions.get(key) === entry) activeSessions.set(key, session);
      else void session.close();
      return session;
    })
    .finally(() => { if (creatingSessions.get(key) === entry) creatingSessions.delete(key); });
  entry.promise = promise;
  creatingSessions.set(key, entry);
  return promise;
}

/** Close one isolated ACP session (for example when a USAP leaf finishes or aborts) without touching sibling sessions. */
export async function closeAcpSession(sessionKey: string): Promise<void> {
  const key = sessionKey || DEFAULT_SESSION_KEY;
  const closing: AcpSession[] = [];
  const existing = activeSessions.get(key);
  activeSessions.delete(key);
  if (existing) closing.push(existing);
  const inflight = creatingSessions.get(key);
  creatingSessions.delete(key);
  if (inflight) {
    try { closing.push(await inflight.promise); } catch { /* creation already reports its own cause */ }
  }
  await Promise.all(closing.map((session) => session.close()));
}

/** Branch, compaction and new session make the live ACP conversation unsafe to reuse.
 * Pass `{ keepIsolated: true }` on main-session lifecycle events so running USAP workers are untouched. */
export async function resetAcpSessions(options: { keepIsolated?: boolean } = {}): Promise<void> {
  const keepIsolated = options.keepIsolated === true;
  const closing: AcpSession[] = [];
  for (const [key, session] of [...activeSessions.entries()]) {
    if (keepIsolated && session.isolated) continue;
    activeSessions.delete(key);
    closing.push(session);
  }
  const inflight: Promise<AcpSession>[] = [];
  for (const [key, entry] of [...creatingSessions.entries()]) {
    if (keepIsolated && entry.isolated) continue;
    creatingSessions.delete(key);
    inflight.push(entry.promise);
  }
  for (const pending of inflight) {
    try { closing.push(await pending); } catch { /* creation already reports its own cause */ }
  }
  await Promise.all(closing.map((session) => session.close()));
}
