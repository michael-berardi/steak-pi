import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUltratermSubagentsExtension, usapTelemetrySnapshot } from "../extensions/ultraterm-subagents.ts";
import { fileReadPathNotes, resolveModelAlias, type ModelCatalog } from "../src/subagents/dispatch-arguments.ts";
import { normalizeReadPath } from "../src/subagents/read-paths.ts";
import { emptyUsage, type RunRecord } from "../src/subagents/types.ts";

const dirs: string[] = [];
const temp = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "steak-dispatch-repair-"))); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness(registry?: object) {
  const tools = new Map<string, any>();
  const runner = vi.fn(async () => ({ state: "done" as const, output: "ok", turns: 1, usage: emptyUsage() }));
  const pi = { registerTool(tool: any) { tools.set(tool.name, tool); }, on() {}, appendEntry() {}, sendMessage() {} } as unknown as ExtensionAPI;
  createUltratermSubagentsExtension({ createRunner: () => runner, profiles: [{ id: "steak-pi/plain", model: "openai-codex/gpt-test" }], idFactory: () => "repair" })(pi);
  const cwd = temp();
  const model = { provider: "openai-codex", id: "gpt-test", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api", input: ["text", "image"] };
  const ctx = { cwd, sessionManager: { getSessionId: () => cwd }, model, thinkingLevel: "medium", modelRegistry: registry ?? {
    isUsingOAuth: () => true, hasConfiguredAuth: () => true, getAvailable: () => [model],
    getProvider: () => ({ streamSimple() {} }), find: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined,
  }, ui: { setStatus() {} } };
  const tool = () => tools.get("ultraterm_subagents");
  /** What the host does: prepare, validate against the schema, then execute the validated copy. */
  const call = async (raw: unknown) => {
    const prepared = tool().prepareArguments(raw);
    const args = validateToolArguments(tool(), { type: "toolCall", id: "c", name: tool().name, arguments: prepared } as any);
    return tool().execute("c", args, undefined, undefined, ctx);
  };
  return { runner, call };
}

const base = { model: "openai-codex/gpt-test", routeReason: "This wave checks the argument repair on one named route." };
const leaf = (label: string, extra: object = {}) => ({ label, task: "Inspect", ...extra });
const text = (result: any) => result.content[0].text as string;

describe("claudeAccount on a route that is not a Claude subscription", () => {
  it.each([
    { model: "openai-codex/gpt-test" },
    { profile: "steak-pi/plain" },
    { model: "openai-codex/gpt-test", harness: "pi" },
  ])("is ignored and reported: %j", async (route) => {
    const h = harness();
    const result = await h.call({ goal: "g", routeReason: base.routeReason, ...route, claudeAccount: "b", tasks: [leaf("a")] });
    expect(text(result)).toContain("claudeAccount ignored:");
    expect(h.runner).toHaveBeenCalledOnce();
  });

  it.each(["agy", "steak-dsh"])("never refuses a %s wave for the account", async (harnessId) => {
    const h = harness();
    const outcome = await h.call({ goal: "g", ...base, harness: harnessId, claudeAccount: "b", tasks: [leaf("a")] }).then(text, (error: Error) => error.message);
    expect(outcome).not.toMatch(/claudeAccount selects a Claude subscription account/);
  });

  it.each([{}, { model: "anthropic/claude-test" }, { model: "claude-code-api/claude-test" }, { harness: "claude-code", model: "openai-codex/gpt-test" }])(
    "is still refused where the route is or may be Claude: %j", async (route) => {
      const h = harness();
      await expect(h.call({ goal: "g", ...route, claudeAccount: "b", tasks: [leaf("a")] })).rejects.toThrow(/claudeAccount/);
      expect(h.runner).not.toHaveBeenCalled();
    });
});

describe("model and profile naming one route", () => {
  it("keeps the model and reports the redundant profile", async () => {
    const h = harness();
    const result = await h.call({ goal: "g", ...base, profile: "steak-pi/plain", claudeAccount: "b", tasks: [leaf("a")] });
    expect(text(result)).toContain("profile steak-pi/plain names the same route as model");
    expect(h.runner).toHaveBeenCalledOnce();
  });
});

describe("placeholders, unknown fields and misplaced fields", () => {
  it("treats placeholder values of optional fields as not given", async () => {
    const h = harness();
    const result = await h.call({ goal: "g", ...base, claudeAccount: "omit", profile: " ", harness: "auto", contract: "", thinking: null, thinkingReason: "none", timeoutMs: null,
      tasks: [leaf("a", { forkFrom: { runId: "none", taskId: "none" }, dependsOn: ["none"], readPaths: [""], ownedPaths: [""], reviewRevision: "omit", taskClass: "none", role: "" })] });
    expect(result.isError).toBeUndefined();
    expect(text(result)).not.toContain("Arguments adjusted");
    expect(h.runner).toHaveBeenCalledOnce();
  });

  it("ignores harmless unknown fields and names them", async () => {
    const h = harness();
    const result = await h.call({ goal: "g", ...base, timeout: 5, tasks: [leaf("a", { priority: 1 })] });
    expect(text(result)).toContain("ignored unknown field tasks[0].priority");
    expect(text(result)).toContain("ignored unknown field timeout");
    expect(h.runner).toHaveBeenCalledOnce();
  });

  it.each([
    [{ tasks: [leaf("a", { may_edit: true })] }, /did you mean mayEdit/],
    [{ tasks: [leaf("a", { cwd: "/elsewhere" })] }, /workers run in this session's directory/],
    [{ tasks: [leaf("a", { instructions: "x".repeat(201) })] }, /put that text in task/],
    [{ allowBash: true, tasks: [leaf("a")] }, /per-task permission/],
    [{ mayEdit: true, tasks: [leaf("a")] }, /per-task permission/],
  ])("refuses what cannot be dropped safely: %j", async (extra, message) => {
    const h = harness();
    await expect(h.call({ goal: "g", ...base, ...extra })).rejects.toThrow(message);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it.each([
    [{ forbiddenPaths: ["src/db"] }, /tasks\[0\]\.forbiddenPaths is not a field.*restriction in task/],
    [{ instructions: "Never push." }, /tasks\[0\]\.instructions is not a field.*put that text in task/],
    [{ readOnly: true }, /set mayEdit: false/],
    [{ dependencies: ["a"] }, /use dependsOn/],
    [{ after: "a" }, /use dependsOn/],
    [{ repo: "/other/repo" }, /workers run in this session's directory/],
    [{ worktree: "/w" }, /workers run in this session's directory/],
    [{ steps: ["one", "two"] }, /tasks\[0\]\.steps is not a field/],
    [{ description: { never: "push" } }, /tasks\[0\]\.description is not a field/],
  ])("refuses an unknown field that may carry an instruction, restriction, order or place: %j", async (extra, message) => {
    const h = harness();
    await expect(h.call({ goal: "g", ...base, tasks: [leaf("a", extra)] })).rejects.toThrow(message);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it.each([{ model: base.model }, { maxTurns: 1 }, { timeoutMs: 60_000 }, { workspace: "shared" }])(
    "never spreads one task's run setting to tasks that did not name it: %j", async (setting) => {
      const h = harness();
      await expect(h.call({ goal: "g", routeReason: base.routeReason, tasks: [leaf("a", setting), leaf("b")] }))
        .rejects.toThrow(/RunLevelField: \w+ is set once per run.*Make 2 separate calls.*omitted with tasks "b"/);
      expect(h.runner).not.toHaveBeenCalled();
    });

  it("drops a task's copy of a setting the run already has", async () => {
    const h = harness();
    const result = await h.call({ goal: "g", ...base, tasks: [leaf("a", { model: base.model }), leaf("b")] });
    expect(text(result)).toContain("model moved from tasks to the run");
    expect(h.runner).toHaveBeenCalledTimes(2);
  });

  it.each(["mayEdit", "allowBash"])("refuses a run-level %s: false that a task contradicts", async (key) => {
    const h = harness();
    const task = leaf("a", { mayEdit: true, ownedPaths: ["a"], [key]: true });
    await expect(h.call({ goal: "g", ...base, [key]: false, tasks: [task] }))
      .rejects.toThrow(`${key}: false on the run contradicts ${key}: true on tasks "a"`);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it("lifts a per-task run setting that every naming task agrees on", async () => {
    const h = harness();
    const result = await h.call({ goal: "g", routeReason: base.routeReason, tasks: [leaf("a", { model: base.model, thinking: "medium", harness: "pi" }), leaf("b", { model: base.model, thinking: "medium", harness: "pi" })] });
    expect(text(result)).toContain("model moved from tasks to the run");
    expect(h.runner).toHaveBeenCalledTimes(2);
  });

  it("says exactly how to split when tasks disagree", async () => {
    const h = harness();
    await expect(h.call({ goal: "g", tasks: [leaf("a", { model: "x/one" }), leaf("b", { model: "x/two" }), leaf("c", { model: "x/one" })] }))
      .rejects.toThrow('RunLevelField: model is set once per run, not per task, and these differ. Make 2 separate calls (field at the top level, not in tasks; dependsOn cannot cross calls): call 1: model="x/one" with tasks "a", "c"; call 2: model="x/two" with tasks "b". Nothing was launched.');
    expect(h.runner).not.toHaveBeenCalled();
  });

  it("moves a read grant written on the run down to the read-only tasks", async () => {
    const h = harness();
    const result = await h.call({ goal: "g", ...base, readPaths: ["/etc"], tasks: [leaf("a")] });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/tasks\[0\]\.readPaths\[0\] must be below one of/);
    expect(h.runner).not.toHaveBeenCalled();
  });
});

describe("readPaths naming a file", () => {
  it("grants the folder only when that folder is itself allowed", () => {
    const home = temp();
    const folder = join(home, ".cache/agent-scratch/task/shots");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.png"), "x");
    writeFileSync(join(folder, "../notes.md"), "x");
    writeFileSync(join(home, "secret"), "x");
    symlinkSync(join(home, "secret"), join(folder, "link"));
    expect(normalizeReadPath(join(folder, "a.png"), "f", home)).toBe(folder);
    expect(() => normalizeReadPath(join(folder, "../notes.md"), "f", home)).toThrow(/the cache root and a task or job home itself are never granted/);
    expect(() => normalizeReadPath(join(home, "secret"), "f", home)).toThrow(/must be below one of/);
    expect(() => normalizeReadPath(join(folder, "link"), "f", home)).toThrow(/never a symlink/);
    expect(fileReadPathNotes({ tasks: [{ readPaths: ["~/.cache/agent-scratch/task/shots/a.png"] }] }, home)[0]).toContain("its folder ~/.cache/agent-scratch/task/shots is readable");
  });
});

describe("mistyped model ids", () => {
  const catalog = (routes: string[], extra: Partial<ModelCatalog> = {}): ModelCatalog => ({
    routes: () => routes, isExact: (route) => routes.includes(route), unmetered: () => true, withdrawn: () => false, ...extra,
  });
  const routes = ["openai-codex/gpt-test", "claude-code/claude-opus-9", "one/shared", "two/shared"];

  it.each([
    ["gpt-test", "openai-codex/gpt-test"],
    ["openai/gpt-test", "openai-codex/gpt-test"],
    ["claude-opus-9", "claude-code/claude-opus-9"],
    ["claude-code/opus-9", "claude-code/claude-opus-9"],
    ["anthropic/claude-opus-9", "claude-code/claude-opus-9"],
  ])("resolves %s and says so", (named, route) => {
    expect(resolveModelAlias(named, undefined, catalog(routes))).toEqual({ model: route, note: expect.stringContaining(route) });
  });

  it("lists the choices when ambiguous and leaves unknown or exact ids alone", () => {
    expect(() => resolveModelAlias("shared", undefined, catalog(routes))).toThrow("set model to one of: one/shared, two/shared");
    expect(resolveModelAlias("nothing", undefined, catalog(routes))).toEqual({ model: "nothing" });
    expect(resolveModelAlias("one/shared", undefined, catalog(routes))).toEqual({ model: "one/shared" });
  });

  it("never turns a named route into metered spend or a withdrawn model", () => {
    const paid = catalog(["paid/gpt-test"], { unmetered: () => false });
    expect(resolveModelAlias("other/gpt-test", undefined, paid)).toEqual({ model: "other/gpt-test" });
    expect(() => resolveModelAlias("gpt-test", undefined, catalog(routes, { withdrawn: () => true }))).toThrow(/retired model/);
  });
});

describe("a named route the registry knows but cannot sign in to", () => {
  it("is never moved to the same model on another provider", async () => {
    const mk = (provider: string) => ({ provider, id: "same-model", api: "openai-completions", baseUrl: "http://localhost:1/v1", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    const all = [mk("local"), mk("cloud")];
    const h = harness({ isUsingOAuth: () => true, hasConfiguredAuth: (m: any) => m.provider !== "local", getAvailable: () => [all[1]], getProvider: () => ({ streamSimple() {} }),
      find: (provider: string, id: string) => all.find((m) => m.provider === provider && m.id === id) });
    const outcome = await h.call({ goal: "g", model: "local/same-model", routeReason: base.routeReason, tasks: [leaf("a")] }).then(text, (error: Error) => error.message);
    expect(outcome).not.toContain("cloud/same-model");
    expect(outcome).toMatch(/auth|sign/i);
    expect(h.runner).not.toHaveBeenCalled();
  });
});

describe("failed leaf cause", () => {
  it("is kept in the telemetry record, bounded and redacted", () => {
    const fake = "x1".repeat(8); // synthetic, assembled here so no scanner reads it as a credential
    const run = { id: "run-1", state: "failed", tasks: [{ id: "t", label: "a", role: "worker", state: "failed",
      error: `403 see https://example.test/w/abc?key=zzz Authorization: Bearer ${fake} ${["sk", fake].join("-")} ${"y".repeat(500)}` }] } as unknown as RunRecord;
    const error = (usapTelemetrySnapshot(run).tasks[0] as { error: string }).error;
    expect(error).toContain("403 see [url]");
    expect(error).not.toMatch(/example\.test|x1x1|key=zzz/);
    expect(error.length).toBe(300);
  });
});
