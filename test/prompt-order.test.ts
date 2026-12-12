// Per-turn content belongs at the end of a request: a local server reuses its prompt cache only for an identical
// prefix, so a block that changes between turns must not sit in front of the conversation.
import { describe, expect, it } from "vitest";
import register from "../extensions/prompt-order.ts";
import { computeAvailability } from "../src/subagents/route-availability.ts";
import { movePerTurnTail, PER_TURN_MARKERS, splitPerTurnTail, TODO_GUIDANCE } from "../src/prompt-order.ts";

const AVAILABILITY = "USAP route availability: route-a: up; route-b: COOLING until Mon 03:42. Next usable route: route-a. Omit model, profile and harness on ultraterm_subagents and let the router choose.";
const TODO = "## Active todo plan\n\nThis session has an unfinished plan tracked by the `todo` tool; its `view` op is the only checklist.\n- Before starting an item, record it with `op:\"start\"`.";

const system = (content: string) => ({ role: "system", content });
const user = (content: string) => ({ role: "user", content });
const conversation = [user("do the thing"), { role: "assistant", content: "working" }, { role: "toolResult", content: "ok" }];

const payloadFor = (head: string) => ({ model: "any", messages: [system(head), ...conversation], max_tokens: 512 });

describe("a per-turn block is moved behind the conversation", () => {
  it("splits a trailing availability block off the fixed prompt", () => {
    const split = splitPerTurnTail(`stable sections\n\n${AVAILABILITY}`);
    expect(split.stable).toBe("stable sections");
    expect(split.tail).toBe(AVAILABILITY);
  });

  it("splits both blocks, in the order they were appended", () => {
    const split = splitPerTurnTail(`stable sections\n\n${AVAILABILITY}\n\n${TODO}`);
    expect(split.stable).toBe("stable sections");
    expect(split.tail).toBe(`${AVAILABILITY}\n\n${TODO}`);
  });

  it("returns a prompt with no marker untouched, by identity", () => {
    const head = "only stable sections here";
    expect(splitPerTurnTail(head)).toEqual({ stable: head });
    const payload = payloadFor(head);
    const result = movePerTurnTail(payload);
    expect(result.payload).toBe(payload);
    expect(result.moved).toEqual([]);
  });

  it("moves the block into the last user message and keeps every character", () => {
    const head = `preamble\n<rules>\n- be concise\n</rules>\n\n${AVAILABILITY}`;
    const payload = payloadFor(head);
    const result = movePerTurnTail(payload);
    expect(result.payload).not.toBe(payload);
    const messages = result.payload.messages as Array<{ role: string; content: string }>;
    expect(messages).toHaveLength(1 + conversation.length);
    expect(messages[0]).toEqual({ role: "system", content: "preamble\n<rules>\n- be concise\n</rules>" });
    expect(messages.slice(1)).toEqual([user(`do the thing\n\n${AVAILABILITY}`), conversation[1], conversation[2]]);
    // Nothing was added, dropped or reworded: the blank line before the block moves with it.
    const chars = (items: Array<{ content: string }>) => items.reduce((total, item) => total + item.content.length, 0);
    expect(chars(messages)).toBe(chars([system(head), ...conversation]));
    expect(result.moved).toEqual([AVAILABILITY]);
    // The input payload is not mutated.
    expect((payload.messages[0] as { content: string }).content).toBe(head);
    expect((payload.messages[1] as { content: string }).content).toBe("do the thing");
  });

  it("never leaves a system message anywhere but the start (the local chat template rejects one)", () => {
    const payload = payloadFor(`stable\n\n${AVAILABILITY}\n\n${TODO}`);
    const messages = movePerTurnTail(payload).payload.messages as Array<{ role: string }>;
    expect(messages.slice(1).some((message) => message.role === "system")).toBe(false);
  });

  it("uses the most recent user message when there are several turns", () => {
    const turns = [user("first"), { role: "assistant", content: "ok" }, user("second"), { role: "assistant", content: "done" }, { role: "toolResult", content: "t" }];
    const payload = { model: "any", messages: [system(`stable\n\n${AVAILABILITY}`), ...turns] };
    const messages = movePerTurnTail(payload).payload.messages as Array<{ role: string; content: string }>;
    expect(messages[1]).toEqual(turns[0]);
    expect(messages[3]).toEqual({ role: "user", content: `second\n\n${AVAILABILITY}` });
    expect(messages.slice(4)).toEqual(turns.slice(3));
  });

  it("leaves the block in place when the request has no string user message to receive it", () => {
    const head = `stable\n\n${AVAILABILITY}`;
    for (const messages of [
      [system(head), { role: "assistant", content: "only" }],
      [system(head), { role: "user", content: [{ type: "text", text: "array content" }] }],
    ]) {
      const payload = { model: "any", messages };
      const result = movePerTurnTail(payload);
      expect(result.payload).toBe(payload);
      expect(result.moved).toEqual([]);
    }
  });

  it("moves the todo guidance as well, when both are present", () => {
    const payload = payloadFor(`stable\n\n${AVAILABILITY}\n\n${TODO}`);
    const messages = movePerTurnTail(payload).payload.messages as Array<{ role: string; content: string }>;
    expect(messages[0]!.content).toBe("stable");
    expect(messages[1]!.content).toBe(`do the thing\n\n${AVAILABILITY}\n\n${TODO}`);
  });

  it("keeps stable blocks appended after per-turn markers (work rules, file rules, memory) in the cached system prefix", () => {
    const head = `<cwd>\n/work\n</cwd>\n\n${TODO}\n\n${AVAILABILITY}\n\nWork rules:\n- Be economical.\n\nFiles: read before write.\n\n<ultraterm-memory>\nimportant memory\n</ultraterm-memory>`;
    const payload = payloadFor(head);
    const result = movePerTurnTail(payload);
    const messages = result.payload.messages as Array<{ role: string; content: string }>;
    expect(messages[0]!.content).toBe("<cwd>\n/work\n</cwd>\n\nWork rules:\n- Be economical.\n\nFiles: read before write.\n\n<ultraterm-memory>\nimportant memory\n</ultraterm-memory>");
    expect(messages[1]!.content).toBe(`do the thing\n\n${TODO}\n\n${AVAILABILITY}`);
    const chars = (items: Array<{ content: string }>) => items.reduce((total, item) => total + item.content.length, 0);
    expect(chars(messages)).toBe(chars([system(head), ...conversation]));
  });

  it("never guesses: a marker inside the text, twice, or not as a trailing block is left alone", () => {
    // Twice: ambiguous, so nothing moves.
    expect(splitPerTurnTail(`${AVAILABILITY}\n\nmiddle\n\n${AVAILABILITY}`).tail).toBeUndefined();
    // A marker with text after it is not a trailing block.
    expect(splitPerTurnTail(`${AVAILABILITY}\n\nmore stable text after it`).tail).toBeUndefined();
    // The marker as a substring of a longer word is not the marker.
    expect(splitPerTurnTail("USAP route availability table of contents\n\nbody").tail).toBeUndefined();
    expect(PER_TURN_MARKERS).toContain("## Active todo plan");
  });

  it("leaves a payload it cannot read untouched", () => {
    for (const payload of [undefined, null, 42, "text", {}, { messages: [] }, { messages: [{ role: "user", content: "hi" }] },
      { messages: [{ role: "system", content: [{ type: "text", text: "blocks" }] }] }]) {
      const result = movePerTurnTail(payload);
      expect(result.payload).toBe(payload);
      expect(result.moved).toEqual([]);
    }
  });
});

describe("direct Responses prompt order", () => {
  const model = { provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1", id: "sample" };
  const imageUser = { role: "user", content: [{ type: "input_text", text: "work" }, { type: "input_image", image_url: "data:example" }] };
  const toolItems = [
    { type: "reasoning", encrypted_content: "opaque" },
    { type: "function_call", call_id: "call", name: "sample", arguments: "{}" },
    { type: "function_call_output", call_id: "call", output: "result" },
  ];
  const stable = "rules\n\nFiles: read first.";
  const body = (notice: string, role = "developer") => ({
    model: model.id, store: false, prompt_cache_key: "session", tools: [{ name: "sample" }],
    input: [{ role, content: `rules\n\n${notice}\n\nFiles: read first.` }, imageUser],
  });
  function harness() {
    const notice = (known: boolean) => computeAvailability({
      snapshot: { known, providers: {} }, chain: [{ provider: "sample", id: "route" }], policy: {},
    }).line;
    let run!: (payload: any, route?: typeof model) => any;
    register({ on: (event: string, handler: (...args: any[]) => any) => {
      expect(event).toBe("before_provider_request");
      run = (payload, route = model) => handler({ payload }, { model: route }) ?? payload;
    } } as never);
    return { run, notice };
  }

  it("keeps a stable notice exactly in place, including growing tool history", () => {
    const { run, notice } = harness();
    const original = body([TODO_GUIDANCE, notice(true)].join("\n\n"));
    expect(run(original)).toBe(original);
    const next = { ...original, input: [...original.input, ...toolItems, user("continue")] };
    expect(run(next)).toBe(next);
    expect(run(next)).toBe(next);
  });

  it.each(["developer", "system"])("anchors only a changed notice before the current user with role %s", role => {
    const { run, notice } = harness();
    const original = body(notice(true), role);
    expect(run(original)).toBe(original);
    const history = [imageUser, ...toolItems];
    const payload = (line: string, items: unknown[]) => {
      const base = body(line, role);
      return { ...base, input: [base.input[0], ...items] };
    };
    const second = user("second");
    const activated = payload([TODO_GUIDANCE, notice(true)].join("\n\n"), [...history, second]);
    const saved = structuredClone(activated);
    const withPlan = run(activated);
    expect(activated).toEqual(saved);
    expect(withPlan.input).toEqual([original.input[0], ...history, { role, content: TODO_GUIDANCE }, second]);
    expect(withPlan.tools).toBe(activated.tools);
    expect(withPlan.prompt_cache_key).toBe(activated.prompt_cache_key);
    expect(run(withPlan)).toBe(withPlan);
    expect(run(activated)).toEqual(withPlan);
    const third = user("third");
    const grown = { ...activated, input: [...activated.input, ...toolItems, third] };
    expect(run(grown).input).toEqual([...withPlan.input, ...toolItems, third]);

    const updated = payload([TODO_GUIDANCE, notice(false)].join("\n\n"), [...history, second, ...toolItems, third]);
    const moved = run(updated);
    expect(moved.input).toEqual([{ role, content: stable }, ...history, { role, content: TODO_GUIDANCE },
      second, ...toolItems, { role, content: notice(false) }, third]);
    const recovered = payload(notice(true), [...history, second, ...toolItems, third, ...toolItems, user("fourth")]);
    const current = run(recovered);
    expect(current.input).toEqual([{ role, content: stable }, ...history, second, ...toolItems, third,
      ...toolItems, { role, content: notice(true) }, user("fourth")]);
    expect(JSON.stringify(current)).not.toContain("Active todo plan");
    expect(JSON.stringify(current)).not.toContain("router unreadable");
  });

  it("keeps placement local to the current cache key and recovers from shorter or branched history", () => {
    const { run, notice } = harness();
    run(body(notice(true)));
    const fresh = body(notice(false));
    const longer = { ...fresh, input: [...fresh.input, ...toolItems, user("new")] };
    expect(run(longer).input.at(-2).content).toEqual(notice(false));
    const shortened = { ...fresh, input: [...fresh.input, ...toolItems] };
    expect(run(shortened)).toBe(shortened);
    const other = { ...longer, prompt_cache_key: "unrelated" };
    expect(run(other)).toBe(other);
    const absent = { ...other, input: [{ role: "developer", content: stable }, imageUser, ...toolItems] };
    expect(run(absent)).toBe(absent);
    const both = body([TODO_GUIDANCE, notice(true)].join("\n\n"));
    const input = [{ ...both.input[0] }, imageUser, ...toolItems, user("again")];
    expect(run({ ...other, input }).input.at(-2)).toEqual({ role: "developer", content: [TODO_GUIDANCE, notice(true)].join("\n\n") });
  });

  it("leaves unrelated prompts, unsupported formats, other routes and opt-outs alone", () => {
    const { run, notice } = harness();
    // Warm this key first so an accidentally accepted notice would actually move.
    run(body("plain"));
    const event = body(notice(true));
    for (const route of [{ ...model, provider: "other" }, { ...model, api: "openai-completions" },
      { ...model, baseUrl: "https://api.openai.com.other/v1" }, { ...model, id: "different" }]) {
      expect(run(event, route)).toBe(event);
    }
    for (const payload of [null, {}, { ...event, store: true }, { ...event, prompt_cache_key: undefined }, { ...event, prompt_cache_key: 42 },
      { ...event, previous_response_id: "previous" }, { ...event, conversation: "existing" }, { ...event, instructions: "other" },
      { ...event, input: [event.input[0]] }, { ...event, input: [null, imageUser] },
      { ...event, input: [imageUser, ...toolItems] }, { ...event, input: [...event.input, system("later rules")] },
      body("nothing dynamic"), body("## Active todo plan\n\nProject instructions."), body("USAP route availability: my notes"),
      body(notice(true) + "\n\n" + notice(true)), body(notice(true), "user")]) {
      expect(run(payload)).toBe(payload);
    }
  });
});
