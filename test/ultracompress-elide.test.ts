import { describe, expect, it } from "vitest";
import { DEFAULT_ELIDE, elideOldOutputs, elisionPlan, mergeElide, type ElideSettings } from "../extensions/ultracompress/src/elide.ts";
import { mergeSettings } from "../extensions/ultracompress/src/settings.ts";
import type { AgentLikeMessage } from "../extensions/ultracompress/src/transforms.ts";

const S: ElideSettings = { ...DEFAULT_ELIDE, minChars: 1_000, keepChars: 200, afterTurns: 2, batchChars: 0 };
const big = (n: number, mark = "x") => `${"HEAD-".repeat(20)}${mark.repeat(n)}${"-TAIL".repeat(30)}`;
const user = (text: string): AgentLikeMessage => ({ role: "user", content: text });
const call = (id: string, name: string, args: Record<string, unknown> = {}): AgentLikeMessage =>
  ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
const result = (id: string, toolName: string, text: string, extra: Record<string, unknown> = {}): AgentLikeMessage =>
  ({ role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text }], ...extra });
const reply = (text = "ok"): AgentLikeMessage => ({ role: "assistant", content: [{ type: "text", text }] });

function history(turnsAfter: number, output = big(5_000)): AgentLikeMessage[] {
  const out: AgentLikeMessage[] = [user("go"), call("c1", "bash", { command: "npm test" }), result("c1", "bash", output)];
  for (let i = 0; i < turnsAfter; i++) out.push(reply(`step ${i}`));
  return out;
}

describe("old large tool outputs", () => {
  it("are left whole while fresh, and shortened once enough assistant turns followed them", () => {
    expect(elideOldOutputs(history(2), S)).toBeUndefined();
    const later = elideOldOutputs(history(3), S)!;
    const text = (later[2].content as Array<{ text: string }>)[0].text;
    expect(text.length).toBeLessThan(600);
    expect(text.startsWith("HEAD-")).toBe(true);
    expect(text.endsWith("-TAIL")).toBe(true);
    expect(text).toMatch(/\[ultracompress: \d+ characters of this older bash output are left out/);
  });

  it("never touch small outputs, errors, images, edits or subagent reports", () => {
    const h: AgentLikeMessage[] = [
      user("go"),
      call("a", "bash"), result("a", "bash", "short"),
      call("b", "bash"), result("b", "bash", big(5_000), { isError: true }),
      call("c", "read"), { role: "toolResult", toolCallId: "c", toolName: "read", content: [{ type: "text", text: big(5_000) }, { type: "image", data: "x", mimeType: "image/png" }] },
      call("d", "edit"), result("d", "edit", big(5_000)),
      call("e", "ultraterm_hub"), result("e", "ultraterm_hub", big(5_000)),
      call("f", "ultracompress_recall"), result("f", "ultracompress_recall", big(5_000)),
      reply(), reply(), reply(), reply(),
    ];
    expect(elideOldOutputs(h, S)).toBeUndefined();
  });

  it("build byte-identical requests from the same history (prompt cache)", () => {
    const h = history(5);
    expect(JSON.stringify(elideOldOutputs(h, S))).toBe(JSON.stringify(elideOldOutputs(structuredClone(h), S)));
  });

  it("are cut in batches: earlier requests stay byte-identical until the batch threshold is met", () => {
    const batched = { ...S, batchChars: 12_000 };
    const h: AgentLikeMessage[] = [user("go")];
    let previous: string | undefined;
    let rewrites = 0;
    for (let i = 0; i < 12; i++) {
      h.push(call(`c${i}`, "bash"), result(`c${i}`, "bash", big(4_000, String(i % 10))), reply());
      const wire = (elideOldOutputs(h, batched) ?? h).map((m) => JSON.stringify(m));
      if (previous !== undefined) {
        const before = JSON.parse(previous) as string[];
        if (!before.every((frame, index) => frame === wire[index])) rewrites += 1;
      }
      previous = JSON.stringify(wire);
    }
    // 12 outputs of ~5k removable each; a 12k batch means a cut roughly every third output, not every one.
    expect(rewrites).toBeGreaterThan(0);
    expect(rewrites).toBeLessThanOrEqual(4);
  });

  it("say where the full text is: the saved bash log, or the file to read again", () => {
    const withLog = [user("go"), call("c1", "bash"), result("c1", "bash", big(5_000), { details: { fullOutputPath: "/tmp/pi-bash-1.log" } }), reply(), reply(), reply()];
    expect(JSON.stringify(elideOldOutputs(withLog, S))).toContain("the full output is saved at /tmp/pi-bash-1.log");
    const read = [user("go"), call("r1", "read", { path: "src/big.ts" }), result("r1", "read", big(5_000)), reply(), reply(), reply()];
    expect(JSON.stringify(elideOldOutputs(read, S))).toContain("read src/big.ts again if you need it");
  });

  it("is never applied twice to text it already shortened", () => {
    const once = elideOldOutputs(history(3), S)!;
    expect(elisionPlan(once, S).size).toBe(0);
  });

  it("can be turned off and tuned from ultracompress.json, within safe bounds", () => {
    expect(elideOldOutputs(history(10), { ...S, enabled: false })).toBeUndefined();
    expect(mergeSettings({}).elide).toEqual(DEFAULT_ELIDE);
    expect(mergeSettings({ elide: { enabled: false } }).elide.enabled).toBe(false);
    const tuned = mergeElide({ minChars: 10, keepChars: 999_999, afterTurns: 0, tools: ["bash", "ultracompress_recall", 3] });
    expect(tuned.minChars).toBe(4_000);
    expect(tuned.keepChars).toBeLessThan(tuned.minChars);
    expect(tuned.afterTurns).toBe(1);
    expect(tuned.tools).toEqual(["bash"]);
  });
});
