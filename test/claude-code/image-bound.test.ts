import assert from "node:assert/strict";
import { test } from "vitest";
import type { Message } from "@earendil-works/pi-ai";
import { IMAGE_BOUND_KEEP, IMAGE_BOUND_STEP, prepareFrames } from "../../extensions/claude-code/transcript.ts";

const shot = (seed: number, kb = 400) => Buffer.alloc(kb * 1024, seed).toString("base64");
const at = (ordinal: number): Record<string, number> => ({ timestamp: ordinal });

function history(images: number, options: { path?: boolean } = {}): Message[] {
  const messages: Message[] = [{ role: "user", content: "start", ...at(0) } as never];
  for (let i = 0; i < images; i++) {
    messages.push({
      role: "assistant",
      content: [{ type: "toolCall", id: `call_${i}`, name: "read", arguments: options.path === false ? {} : { path: `/tmp/shot-${i}.png` } }],
      ...at(1),
    } as never);
    messages.push({
      role: "toolResult",
      toolCallId: `call_${i}`,
      toolName: "read",
      content: [{ type: "text", text: `Read image file [image/png]` }, { type: "image", data: shot(i + 1), mimeType: "image/png" }],
      isError: false,
      ...at(2),
    } as never);
  }
  return messages;
}

const wire = (messages: Message[]) => JSON.stringify(prepareFrames(messages));
const imageCount = (json: string) => (json.match(/"type":"image"/gu) ?? []).length;

test("old large images are replaced by a short text naming the file, recent ones are kept", () => {
  const json = wire(history(20));
  assert.ok(imageCount(json) <= IMAGE_BOUND_KEEP + IMAGE_BOUND_STEP - 1 && imageCount(json) >= IMAGE_BOUND_KEEP, `kept ${imageCount(json)}`);
  assert.match(json, /image omitted[^"]*\/tmp\/shot-0\.png/);
  assert.ok(json.includes(shot(20)), "the newest image is sent whole");
  assert.ok(!json.includes(shot(1)), "the oldest image bytes are not re-sent");
  // At most KEEP + STEP - 1 large images ride along (400 KB each here, base64 ~545 KB).
  assert.ok(Buffer.byteLength(json) < (IMAGE_BOUND_KEEP + IMAGE_BOUND_STEP) * 560 * 1024, `body ${Buffer.byteLength(json)} bytes`);
});

test("small images are never replaced", () => {
  const messages = history(20);
  for (const m of messages) if (m.role === "toolResult") (m.content[1] as { data: string }).data = shot(3, 8);
  assert.equal(imageCount(wire(messages)), 20);
});

test("a tool result without a path still gets a placeholder naming the tool", () => {
  const json = wire(history(20, { path: false }));
  assert.match(json, /image omitted[^"]*read/);
});

test("the same history builds byte-identical requests", () => {
  const base = history(12);
  assert.equal(wire(base), wire(structuredClone(base)));
  assert.equal(wire(base), wire(base));
});

test("appending an image leaves every earlier frame byte-identical on most turns (prompt cache prefix)", () => {
  let unchanged = 0;
  let previous = prepareFrames(history(8)).map((frame) => JSON.stringify(frame));
  for (let n = 9; n <= 24; n++) {
    const current = prepareFrames(history(n)).map((frame) => JSON.stringify(frame));
    if (previous.every((frame, index) => frame === current[index] || index === previous.length - 1)) unchanged += 1;
    previous = current;
  }
  assert.ok(unchanged >= 12, `prefix kept on ${unchanged} of 16 turns`);
});

test("user-message images are bounded the same way", () => {
  const messages: Message[] = [];
  for (let i = 0; i < 20; i++) {
    messages.push({ role: "user", content: [{ type: "text", text: `t${i}` }, { type: "image", data: shot(i + 1), mimeType: "image/png" }], ...at(i) } as never);
    messages.push({ role: "assistant", content: [{ type: "text", text: "ok" }], ...at(i) } as never);
  }
  messages.push({ role: "user", content: "last", ...at(99) } as never);
  const json = wire(messages);
  assert.ok(imageCount(json) < 20);
  assert.match(json, /image omitted/);
});

test("reading screenshots one after another rewrites the cached prefix rarely (cache-write tokens)", () => {
  // Every move of the replaced-image window changes an early frame, so the provider writes the whole rest of the
  // conversation to its cache again. 2026-12-03: a step of 4 did that after a quarter of all image reads (~44M
  // cache-write tokens a week); the window now moves at most once per IMAGE_BOUND_STEP images.
  let rewrites = 0;
  let previous = prepareFrames(history(1)).map((frame) => JSON.stringify(frame));
  for (let n = 2; n <= 40; n++) {
    const current = prepareFrames(history(n)).map((frame) => JSON.stringify(frame));
    if (!previous.every((frame, index) => frame === current[index] || index === previous.length - 1)) rewrites += 1;
    previous = current;
  }
  assert.ok(rewrites <= 3, `prefix rewritten on ${rewrites} of 39 image reads`);
  assert.ok(IMAGE_BOUND_STEP >= 12);
});
