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
  const tool = () => tools.get("ultraterm_subagents");
  const dispatch = (args: unknown) => tool().execute("d", args, undefined, undefined, ctx);
  const hub = (args: unknown) => tools.get("ultraterm_hub").execute("h", args, undefined, undefined, ctx);
  return { dispatch, hub, tool, started: () => started };
}

/** The text of a refused call: it must be a normal error result, never a thrown value or a missing result. */
function refusal(result: any): string {
  expect(result).toBeTruthy();
  expect(result.isError).toBe(true);
  const text = result.content?.[0]?.text;
  expect(typeof text).toBe("string");
  return text;
}

const VALID = `Valid actions: ${HUB_ACTIONS.join(", ")}.`;

describe("ultraterm_subagents argument errors", () => {
  it.each([[{}, "goal, tasks"], [{ goal: "do the thing" }, "tasks"], [{ tasks: [{ label: "a", task: "b" }] }, "goal"]])(
    "an empty or partial call (%j) is a named MissingRequiredFields result naming %s, and starts nothing",
    async (args, missing) => {
      const h = harness();
      const text = refusal(await h.dispatch(args));
      expect(text).toMatch(/^MissingRequiredFields: /);
      expect(text).toContain(`Missing required field${missing.includes(",") ? "s" : ""}: ${missing}.`);
      expect(text).toContain("goal, tasks[1.." + MAX_TASKS + "]");
      expect(text).toContain("nothing was launched");
      expect(text).not.toContain("Cannot read properties");
      expect((await h.hub({ action: "list" })).content[0].text).toMatch(/^No USAP runs in this session/);
      expect(h.started()).toBe(0);
    },
  );

  it.each([
    [undefined, /^InvalidArguments: .*Required fields: goal, tasks\. The arguments were undefined\./],
    [null, /^InvalidArguments: .*Required fields: goal, tasks\. The arguments were null\./],
    [[{ label: "a", task: "b" }], /^InvalidArguments: .*Required fields: goal, tasks\. The arguments were an array\./],
    ["not an object", /^InvalidArguments: .*The arguments were a string\./],
    [{ goal: "g", tasks: "label: do it" }, /^InvalidTasks: .*tasks was a string, not an array\./],
    [{ goal: "g", tasks: [] }, /^InvalidTasks: .*tasks had 0 entries\./],
    [{ goal: "g", tasks: Array.from({ length: MAX_TASKS + 1 }, (_, i) => ({ label: `t${i}`, task: "x" })) }, new RegExp(`^InvalidTasks: .*tasks had ${MAX_TASKS + 1} entries\\.`)],
    [{ goal: "g", tasks: [{ label: "a", task: "b" }, null] }, /^InvalidTasks: .*tasks\[1\] is null, not a task object\./],
    [{ goal: "", tasks: [{ label: "a", task: "b" }] }, /^InvalidGoal: .*goal must be a nonempty string\./],
    [{ goal: 7, tasks: [{ label: "a", task: "b" }] }, /^InvalidGoal: .*goal must be a nonempty string\./],
    [{ goal: "g", tasks: [{}] }, /^InvalidTasks: .*tasks\[0\] needs label and task\./],
    [{ goal: "g", tasks: [{ label: "a" }] }, /^InvalidTasks: .*tasks\[0\] needs task\./],
    [{ goal: "g", tasks: [{ task: "b" }] }, /^InvalidTasks: .*tasks\[0\] needs label\./],
  ])("names a malformed call: %j", async (args, pattern) => {
    const h = harness();
    const text = refusal(await h.dispatch(args));
    expect(text).toMatch(pattern);
    expect(text).toContain("nothing was launched");
    expect(h.started()).toBe(0);
  });

  it("prepareArguments refuses an empty call by name before the host schema check", () => {
    const h = harness();
    const prepare = h.tool().prepareArguments;
    expect(typeof prepare).toBe("function");
    expect(() => prepare({})).toThrow(/^MissingRequiredFields: .*goal, tasks\./);
    expect(() => prepare(undefined)).toThrow(/^InvalidArguments: .*Required fields: goal, tasks\./);
    const valid = { goal: "g", tasks: [{ label: "a", task: "b" }] };
    expect(prepare(valid)).toBe(valid);
  });

  it("a valid call still dispatches", async () => {
    const h = harness();
    const result = await h.dispatch({ goal: "g", tasks: [{ label: "a", task: "b" }] });
    expect(result.isError).not.toBe(true);
    expect(h.started()).toBe(1);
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
