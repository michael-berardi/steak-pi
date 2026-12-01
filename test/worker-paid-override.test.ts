// An explicitly named, reviewed and allowlisted paid route in a USAP worker: approved for exactly that route, and
// every denial names its true cause (the allowlist, a plan-only project, or the subscription-first veto).
import type { AgentSessionEvent, CreateAgentSessionOptions, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLaunchedRouteApproval } from "../src/explicit-paid-route.ts";
import { createPiWorkerRunner, workerPaidApproval, type PiWorkerSession } from "../src/subagents/pi-worker.ts";
import { RelayBroker } from "../src/subagents/relay.ts";
import { beginGoAttempt, SUBSCRIPTION_FIRST_ERROR, subscriptionFirstDenial } from "../src/subscription-first-routing.ts";
import { DEFAULT_MAX_TURNS, emptyUsage, USAP_VERSION, type ModelSelection, type RunRecord, type TaskRecord } from "../src/subagents/types.ts";
import { OPENROUTER_BASE_URL, OPENROUTER_DEEPSEEK_ID, PAID_INCO_BASE_URL } from "./helpers/routing-fixture.ts";
import { sdkPiAiUrl } from "./helpers/pi-sdk-dependencies.ts";

const { createAssistantMessageEventStream, normalizeContext } = await import(/* @vite-ignore */ sdkPiAiUrl);

type Model = NonNullable<CreateAgentSessionOptions["model"]>;
// Two metered routes the suite's operator fixture reviews (test/fixtures/paid-routes.json); neither is a subscription route.
const named = { provider: "inco", id: "deepseek-v4.1-flash:fast", name: "Named", api: "openai-completions", baseUrl: PAID_INCO_BASE_URL, input: ["text"] } as unknown as Model;
const sibling = { provider: "openrouter", id: OPENROUTER_DEEPSEEK_ID, name: "Sibling", api: "openai-completions", baseUrl: OPENROUTER_BASE_URL, input: ["text"] } as unknown as Model;
const entry = (model: Model) => ({ provider: model.provider, model: model.id, baseUrl: model.baseUrl });
const reviewed = [entry(named), entry(sibling)];

const dirs: string[] = [];
const saved = { ...process.env };
let paidRoutes = "";
const writePaidRoutes = (allow: unknown[]) => writeFileSync(paidRoutes, JSON.stringify({ version: 2, reviewed, allow }));

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "worker-paid-")); dirs.push(dir);
  paidRoutes = join(dir, "paid-routes.json");
  process.env.STEAK_PI_PAID_ROUTES = paidRoutes;
  process.env.ULTRATERM_COORDINATOR_POLICY = join(dir, "no-policy.json");
  beginGoAttempt(); // no subscription quota evidence: the subscription-first veto is closed
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const ALLOWLIST_DENIAL = expect.stringContaining(SUBSCRIPTION_FIRST_ERROR);
const VETO = /subscription-first: opencode-go is configured \(subscriptionFirstProvider in ~\/\.config\/ultraterm\/routing\.json\) and has not reported quota exhaustion in this process/;

/** A worker model runtime: every provider metered, the subscription-first provider's key configured. */
function fakeRuntime() {
  const native = new Map<string, any>();
  const served: string[] = [];
  const base = (id: string) => {
    const streamSimple = vi.fn((model: Model) => {
      served.push(`${model.provider}/${model.id}`);
      const output = createAssistantMessageEventStream();
      output.push({ type: "done", reason: "stop", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "served" }], provider: model.provider, model: model.id } });
      output.end();
      return output;
    });
    return { id, name: id, getModels: () => [named, sibling].filter((m) => m.provider === id), auth: {}, stream: streamSimple, streamSimple };
  };
  const runtime = {
    getModel: (provider: string, id: string) => [named, sibling].find((m) => m.provider === provider && m.id === id),
    getModels: () => [named, sibling],
    getAvailableSnapshot: () => [named, sibling],
    getProvider: (id: string) => native.get(id) ?? ([named, sibling].some((m) => m.provider === id) ? base(id) : undefined),
    getRegisteredNativeProvider: (id: string) => native.get(id),
    registerNativeProvider: (provider: any) => { native.set(provider.id, provider); },
    isUsingOAuth: () => false,
    hasConfiguredAuth: () => true,
    getAuth: async () => ({ source: "env", auth: { apiKey: "synthetic-subscription-key" } }),
  } as unknown as ModelRuntime;
  return { runtime, served };
}

async function request(runtime: ModelRuntime, model: Model): Promise<{ ok: true } | { ok: false; message: string }> {
  const stream = (runtime.getProvider(model.provider) as any).streamSimple(model, normalizeContext({ messages: [] }));
  for await (const event of stream) {
    if (event.type === "error") return { ok: false, message: event.error.errorMessage };
    if (event.type === "done") return { ok: true };
  }
  return { ok: false, message: "no terminal event" };
}

class FakeSession implements PiWorkerSession {
  isStreaming = false;
  private listeners = new Set<(event: AgentSessionEvent) => void>();
  onPrompt: () => Promise<void> = async () => {};
  subscribe(listener: (event: AgentSessionEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(event: AgentSessionEvent) { for (const listener of this.listeners) listener(event); }
  async prompt() { this.isStreaming = true; await this.onPrompt(); this.isStreaming = false; }
  async steer() {}
  async abort() { this.isStreaming = false; }
  dispose() { this.listeners.clear(); }
}

const say = (text: string, stopReason = "stop") => ({ type: "message_end", message: {
  role: "assistant", content: [{ type: "text", text }], api: "test", provider: "test", model: "test",
  usage: emptyUsage(), stopReason, ...(stopReason === "error" ? { errorMessage: text } : {}), timestamp: Date.now(),
} }) as unknown as AgentSessionEvent;

/**
 * One worker run through the production runner on `launched`, selected by `source`. Its one turn sends a request
 * on each of `requests` through the worker's own guarded model runtime and reports what the gate answered.
 */
async function workerRun(launched: Model, source: ModelSelection["source"], requests: Model[] = [launched], cwd = dirs[0]) {
  const { runtime, served } = fakeRuntime();
  const answers: Array<{ ok: true } | { ok: false; message: string }> = [];
  const record: TaskRecord = { id: "run-paid-task-1", label: "leaf", task: "Do the bounded thing.", role: "worker", mayEdit: false, ownedPaths: [],
    allowBash: false, state: "running", output: "", turns: 0, usage: emptyUsage(), relaySent: 0, relayReceived: 0, truncated: false };
  const run: RunRecord = { version: USAP_VERSION, id: "run-paid", goal: "g", constraints: [], cwd, model: `${launched.provider}/${launched.id}`,
    thinkingLevel: "low", concurrency: 1, timeoutMs: 10_000, maxTurns: DEFAULT_MAX_TURNS, background: false, state: "running", createdAt: 1,
    tasks: [record], usage: emptyUsage(),
    selection: { provider: launched.provider, modelId: launched.id, source, images: false, tools: true } };
  const relay = new RelayBroker(); relay.createRun("run-paid", [record.id]);
  const runner = createPiWorkerRunner({ relay, resolveRuntime: () => ({ model: launched, thinkingLevel: "low" }),
    createModelRuntime: async () => runtime,
    sessionFactory: async (options) => {
      const session = new FakeSession();
      session.onPrompt = async () => {
        for (const model of requests) answers.push(await request(options.modelRuntime!, model));
        const failure = answers.find((a): a is { ok: false; message: string } => !a.ok);
        session.emit(failure ? say(failure.message, "error") : say("done"));
      };
      return { session } as never;
    } });
  const result = await runner({ run, task: record, signal: new AbortController().signal, onProgress: () => {} });
  return { result, answers, served };
}

describe("explicit paid override in a USAP worker", () => {
  it("an allowlisted, explicitly named route is approved for exactly that route", async () => {
    writePaidRoutes([entry(named)]);
    const { result, answers, served } = await workerRun(named, "override");
    expect(answers).toEqual([{ ok: true }]);
    expect(result.state).toBe("done");
    expect(served).toEqual(["inco/deepseek-v4.1-flash:fast"]);
  });

  it("a different model in the same run is denied, even one that is itself allowlisted, and says why", async () => {
    writePaidRoutes([entry(named), entry(sibling)]);
    const { result, answers, served } = await workerRun(named, "override", [named, sibling]);
    expect(answers[0]).toEqual({ ok: true });
    expect(answers[1]).toMatchObject({ ok: false, message: expect.stringContaining(`this run's paid-route approval covers only its explicitly named route inco/deepseek-v4.1-flash:fast, not openrouter/${OPENROUTER_DEEPSEEK_ID}`) });
    expect(!answers[1].ok && answers[1].message).toMatch(VETO);
    expect(!answers[1].ok && answers[1].message).not.toContain("not in the operator's reviewed paid-route table");
    expect(result.state).toBe("failed");
    expect(served).toEqual(["inco/deepseek-v4.1-flash:fast"]);
  });

  it("an unlisted override is denied with the allowlist message", async () => {
    writePaidRoutes([]); // reviewed, never allowed
    const { result, answers, served } = await workerRun(named, "override");
    expect(answers[0]).toMatchObject({ ok: false, message: ALLOWLIST_DENIAL });
    expect(!answers[0].ok && answers[0].message).toMatch(VETO);
    expect(result).toMatchObject({ state: "failed", error: ALLOWLIST_DENIAL });
    expect(served).toEqual([]);
  });

  it("a plan-only project gets no paid approval, and the denial names that policy", async () => {
    writePaidRoutes([entry(named)]);
    const cwd = mkdtempSync(join(tmpdir(), "plan-only-proj-")); dirs.push(cwd);
    writeFileSync(process.env.ULTRATERM_COORDINATOR_POLICY!, JSON.stringify({ planOnlyProjects: [basename(cwd)] }));
    const { result, answers, served } = await workerRun(named, "override", [named], cwd);
    expect(answers[0]).toMatchObject({ ok: false, message: expect.stringContaining(`paid metered routes are not allowed for this project (policy planOnlyProjects: ${basename(cwd).toLowerCase()})`) });
    expect(!answers[0].ok && answers[0].message).not.toContain("not in the operator's reviewed paid-route table");
    expect(result.state).toBe("failed");
    expect(served).toEqual([]);
  });

  it("a run that carries no approval gets the subscription-first veto, naming its config key, never the allowlist", async () => {
    writePaidRoutes([entry(named)]); // allowlisted, but a profile-default run carries no paid approval
    const { answers, served } = await workerRun(named, "profile-default");
    expect(answers[0]).toMatchObject({ ok: false, message: expect.stringMatching(VETO) });
    expect(!answers[0].ok && answers[0].message).toContain("the paid-route allowlist was not consulted");
    expect(!answers[0].ok && answers[0].message).not.toContain("not in the operator's reviewed paid-route table");
    expect(served).toEqual([]);
  });

  it("removing the allowlist entry revokes the approval at once", () => {
    writePaidRoutes([entry(named)]);
    const approve = workerPaidApproval({ source: "override" }, named)!;
    expect(approve(named)).toBe(true);
    writePaidRoutes([]);
    expect(approve(named)).toBe(false);
    expect(approve.denialReason?.(named)).toBeUndefined(); // the allowlist message applies
    writeFileSync(paidRoutes, "not json");
    expect(approve(named)).toBe(false);
  });

  it("only an override run gets the exact-route approval; it never widens to a near-miss identity", () => {
    writePaidRoutes([entry(named), entry(sibling)]);
    for (const source of ["chain", "profile-default", "legacy-default", "automatic-review", "automatic-review-fallback"] as const) {
      expect(workerPaidApproval({ source }, named)).toBeUndefined();
    }
    expect(workerPaidApproval(undefined, named)).toBeUndefined();
    const approve = createLaunchedRouteApproval(named);
    for (const changed of [{ id: "deepseek-v4.1-flash" }, { baseUrl: `${named.baseUrl}/` }, { provider: "openrouter" }]) {
      expect(approve({ ...named, ...changed } as Model)).toBe(false);
    }
    expect(approve(sibling)).toBe(false);
    const planOnly = workerPaidApproval({ source: "override" }, named, { planOnly: "proj" })!;
    expect(planOnly(named)).toBe(false);
  });

  it("subscriptionFirstDenial words each cause distinctly", () => {
    const veto = subscriptionFirstDenial(named, "not-exhausted");
    expect(veto).toMatch(VETO);
    expect(veto).not.toContain(SUBSCRIPTION_FIRST_ERROR);
    expect(subscriptionFirstDenial(named, "not-exhausted", null).startsWith(SUBSCRIPTION_FIRST_ERROR)).toBe(true);
    expect(subscriptionFirstDenial(named, "unreadable")).toContain("its credential could not be read to check for quota exhaustion");
    expect(subscriptionFirstDenial(named, "not-exhausted", "a named reason")).toMatch(/^Paid route denied for inco\/deepseek-v4\.1-flash:fast: a named reason\. It needs a paid-route approval because subscription-first/);
  });
});
