// The ACP prompt turn outlives individual Pi provider steps. A parked MCP call is handed to the active step as a
// normal Pi toolCall; the toolResult that Pi appends on the next step is what finally answers that MCP request.
import { McpClientClosedError, type BridgeCallRequest, type BridgeTool, type BridgeToolResult, type BridgeToolSource } from "./mcp-bridge.ts";

export interface TurnUpdate { sessionUpdate: string; [key: string]: unknown }

export interface ParkedCall extends BridgeCallRequest {
  step: number;
  emitted: boolean;
  answered: boolean;
  /** The MCP client closed the request before Pi answered it (its own call deadline expired). */
  dropped: boolean;
  resolve(result: BridgeToolResult): void;
  reject(error: unknown): void;
}

export const toolError = (text: string): BridgeToolResult => ({ content: [{ type: "text", text }], isError: true });

export class AcpTurn {
  readonly updates: TurnUpdate[] = [];
  readonly calls = new Map<string, ParkedCall>();
  /** Number of updates already delivered to the Pi stream (survives step boundaries). */
  consumed = 0;
  step = 0;
  cancelled = false;
  settled = false;
  readonly onCall: (call: ParkedCall) => void = (call) => { this.pendingCalls.push(call); this.callHandler?.(call); };
  private readonly pendingCalls: ParkedCall[] = [];
  private callHandler?: (call: ParkedCall) => void;
  private activityHandler?: () => void;
  private dropHandler?: (call: ParkedCall) => void;
  private readonly listeners = new Set<(update: TurnUpdate) => void>();
  private resolveEnd!: (result: { stopReason?: string; error?: unknown }) => void;
  private readonly end = new Promise<{ stopReason?: string; error?: unknown }>((resolve) => { this.resolveEnd = resolve; });

  subscribe(listener: (update: TurnUpdate) => void, from = this.consumed): () => void {
    for (let i = from; i < this.updates.length; i++) listener(this.updates[i]);
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  setCallHandler(handler: (call: ParkedCall) => void | undefined): void { this.callHandler = handler; }
  setActivityHandler(handler: (() => void) | undefined): void { this.activityHandler = handler; }
  setDropHandler(handler: ((call: ParkedCall) => void) | undefined): void { this.dropHandler = handler; }
  emit(update: TurnUpdate): void {
    this.updates.push(update);
    for (const listener of this.listeners) listener(update);
  }
  takePendingCalls(): ParkedCall[] { return this.pendingCalls.splice(0); }
  settle(result: { stopReason?: string; error?: unknown }): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveEnd(result);
  }
  waitForEnd(): Promise<{ stopReason?: string; error?: unknown }> { return this.end; }
  /** Answer every still-parked MCP request with a tool error, so agy's HTTP client is never left hanging. */
  failCalls(message: string): void {
    for (const call of this.calls.values()) if (!call.answered) call.resolve(toolError(message));
  }
  /** Unpark a call whose MCP client left, and let the turn stop waiting for a result it can no longer deliver. */
  drop(id: string, reason: unknown): void {
    const call = this.calls.get(id);
    if (!call || call.answered) return;
    call.dropped = true;
    call.reject(reason);
    this.dropHandler?.(call);
  }
  hasUnansweredCalls(): boolean { return [...this.calls.values()].some((call) => !call.answered); }
  answer(id: string, result: BridgeToolResult): boolean {
    const call = this.calls.get(id);
    if (!call || call.answered) return false;
    call.resolve(result);
    this.activityHandler?.();
    return true;
  }
}


export class AcpToolLoop {
  tools: BridgeTool[] = [];
  turn?: AcpTurn;
  private cancelTurn?: () => void;
  private activityHook?: () => void;
  private dropHook?: (call: ParkedCall) => void;

  setCanceller(cancel: () => void): void { this.cancelTurn = cancel; }
  setActivityHook(hook: (() => void) | undefined): void {
    this.activityHook = hook;
    this.turn?.setActivityHandler(hook);
  }
  setDropHandler(hook: ((call: ParkedCall) => void) | undefined): void {
    this.dropHook = hook;
    this.turn?.setDropHandler(hook);
  }
  setTools(tools: BridgeTool[]): void { this.tools = tools; }
  source(): BridgeToolSource {
    return { list: () => this.tools, call: (request) => this.park(request) };
  }
  startTurn(): AcpTurn {
    const turn = new AcpTurn();
    turn.setActivityHandler(this.activityHook);
    turn.setDropHandler(this.dropHook);
    this.turn = turn;
    return turn;
  }
  /** Abort/close: cancel ACP and give every parked call an error result. */
  cancel(message: string): void {
    const turn = this.turn;
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    turn.failCalls(message);
    this.cancelTurn?.();
  }
  clear(): void { this.turn?.failCalls("ACP session ended"); this.turn = undefined; }

  private park(request: BridgeCallRequest): Promise<BridgeToolResult> {
    const turn = this.turn;
    if (!turn) return Promise.reject(new Error(`Pi tool ${request.name} is unavailable: no ACP turn is active`));
    this.activityHook?.();
    return new Promise<BridgeToolResult>((resolve, reject) => {
      const call: ParkedCall = {
        ...request,
        step: turn.step,
        emitted: false,
        answered: false,
        dropped: false,
        resolve: (result) => { if (call.answered) return; call.answered = true; resolve(result); },
        reject: (error) => { if (call.answered) return; call.answered = true; reject(error); },
      };
      const onAbort = () => {
        const reason = call.signal.reason;
        // The client gave up on this call: unpark it and let the turn cancel the ACP prompt waiting for its result.
        if (reason instanceof McpClientClosedError) turn.drop(call.id, reason);
        else call.reject(reason ?? new Error("MCP client closed the tool call"));
      };
      turn.calls.set(call.id, call);
      // An abort that already fired never replays its event, so check before listening.
      if (call.signal.aborted) { onAbort(); return; }
      call.signal.addEventListener("abort", onAbort, { once: true });
      turn.onCall(call);
    });
  }
}
