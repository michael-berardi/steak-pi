// Malformed ultraterm_subagents / ultraterm_hub calls get named errors that say what to send, never a TypeError crash.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createUltratermSubagentsExtension, HUB_ACTIONS, nearestHubAction } from "../extensions/ultraterm-subagents.ts";
import { MAX_TASKS } from "../src/subagents/types.ts";

const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })); });

function harness() {
  const tools = new Map<string, any>();
  let started = 0;
  const pi = {
    appendEntry() {}, registerTool(tool: any) { tools.set(tool.name, tool); }, on() {}, sendMessage() {},
  } as unknown as ExtensionAPI;
  createUltratermSubagentsExtension({
    createRunner: () => async () => { started += 1; return { state: "done", output: "ok" } as never; },
    idFactory: () => "fixed-1", profiles: [], startupWindowMs: 0,
  })(pi);
  const cwd = mkdtempSync(join(tmpdir(), "steak-tool-args-")); dirs.push(cwd);
  const model = { provider: "openai-codex", id: "gpt-6.1-terra", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api", input: ["text"] };
  const ctx = {
    cwd, model, thinkingLevel: "high",
    modelRegistry: { isUsingOAuth: () => true, hasConfiguredAuth: () => true, getAvailable: () => [model], getProvider: () => ({ streamSimple() {} }), find: () => model },
    sessionManager: { getSessionFile: () => undefined, getSessionId: () => cwd, getEntries: () => [] },
    ui: { setStatus() {} },
  } as any;
  const dispatch = (args: unknown) => tools.get("ultraterm_subagents").execute("d", args, undefined, undefined, ctx);
  const hub = (args: unknown) => tools.get("ultraterm_hub").execute("h", args, undefined, undefined, ctx);
  return { dispatch, hub, started: () => started };
}

const VALID = `Valid actions: ${HUB_ACTIONS.join(", ")}.`;

describe("ultraterm_subagents argument errors", () => {
  it("a call without tasks is a named MissingTasks error, not a crash, and starts nothing", async () => {
    const h = harness();
    const failure = await h.dispatch({ goal: "do the thing" }).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(new RegExp(`^MissingTasks: ultraterm_subagents needs \\{ goal, tasks\\[1\\.\\.${MAX_TASKS}\\] \\}, each task \\{ label, task \\}`));
    expect(failure.message).toContain("no run was started");
    expect(failure.message).not.toContain("Cannot read properties");
    expect(failure.name).toBe("MissingTasks");
    expect((await h.hub({ action: "list" })).content[0].text).toMatch(/^No USAP runs in this session/);
    expect(h.started()).toBe(0);
  });

  it.each([
    [{ goal: "g", tasks: "label: do it" }, /^InvalidTasks: .*tasks was string, not an array\./],
    [{ goal: "g", tasks: [] }, /^InvalidTasks: .*tasks had 0 entries\./],
    [{ goal: "g", tasks: Array.from({ length: MAX_TASKS + 1 }, (_, i) => ({ label: `t${i}`, task: "x" })) }, new RegExp(`^InvalidTasks: .*tasks had ${MAX_TASKS + 1} entries\\.`)],
    [{ goal: "g", tasks: [{ label: "a", task: "b" }, null] }, /^InvalidTasks: .*tasks\[1\] is null, not a task object\./],
    [{ goal: "g", tasks: null }, /^MissingTasks: /],
    [undefined, /^InvalidArguments: .*The arguments were undefined\./],
    [[{ label: "a", task: "b" }], /^InvalidArguments: .*The arguments were an array\./],
  ])("names a malformed call: %j", async (args, pattern) => {
    const h = harness();
    await expect(h.dispatch(args)).rejects.toThrow(pattern);
    expect(h.started()).toBe(0);
  });
});

describe("ultraterm_hub argument errors", () => {
  it.each([
    ["abort", "cancel"], ["stop", "cancel"], ["kill", "cancel"],
    ["result", "status"], ["results", "status"], ["output", "status"],
    ["stauts", "status"], ["Wait", "wait"], ["record_outcome", "record-outcome"],
  ])("an unknown action %s lists the valid actions and suggests %s", async (action, nearest) => {
    const h = harness();
    const failure = await h.hub({ action, runId: "fixed-1" }).catch((error: Error) => error);
    expect(failure.message).toBe(`UnknownAction: Unknown ultraterm_hub action "${action}"; did you mean "${nearest}"? ${VALID}`);
    expect(nearestHubAction(action)).toBe(nearest);
  });

  it("an unknown action with nothing close lists the valid actions without a guess, even without a runId", async () => {
    const h = harness();
    await expect(h.hub({ action: "frobnicate" })).rejects.toThrow(`UnknownAction: Unknown ultraterm_hub action "frobnicate". ${VALID}`);
    await expect(h.hub({ action: 7 })).rejects.toThrow(`UnknownAction: Unknown ultraterm_hub action of type number. ${VALID}`);
  });

  it.each([[{}], [{ action: "" }], [{ runId: "fixed-1" }], [undefined]])("a missing action (%j) says `action` is required and lists them", async (args) => {
    const h = harness();
    await expect(h.hub(args)).rejects.toThrow(`MissingAction: ultraterm_hub needs \`action\`. ${VALID}`);
  });

  it.each(["status", "wait", "cancel", "record-outcome"])("a missing runId names the action (%s) and points at list", async (action) => {
    const h = harness();
    await expect(h.hub({ action, outcome: "pass" })).rejects.toThrow(`runId is required for ultraterm_hub action "${action}"; ultraterm_hub action "list" shows this session's run ids.`);
    await expect(h.hub({ action, runId: "   ", outcome: "pass" })).rejects.toThrow(`runId is required for ultraterm_hub action "${action}"`);
  });

  it("valid actions that need no runId still work", async () => {
    const h = harness();
    expect((await h.hub({ action: "list" })).details.action).toBe("list");
    expect((await h.hub({ action: "routes" })).details.action).toBe("routes");
  });
});
