import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AVAILABILITY_RULE, splitPerTurnTail, TODO_GUIDANCE } from "../src/prompt-order.ts";

function noticeKind(block: string) {
  if (block === TODO_GUIDANCE) return "todo";
  if (/^USAP route availability(?: \(router unreadable, treat as unknown\))?: [^\r\n]+$/.test(block)
    && block.endsWith(AVAILABILITY_RULE)) return "route";
}

type Placement = { digest: string; index: number };

/**
 * Leave the initial prompt alone. Once a notice changes, put its current text before the latest user message
 * and keep it there until it changes again. Appending it after every tool result would break the cached prefix
 * on every step. Retain only digests and positions for one conversation, never instructions or conversation text.
 */
export default function promptOrder(pi: ExtensionAPI): void {
  let session: string | undefined;
  let placements = new Map<string, Placement>();
  pi.on("before_provider_request", ({ payload }, { model }) => {
    if (model?.provider !== "openai" || model.api !== "openai-responses" || model.baseUrl !== "https://api.openai.com/v1") return;
    if (!payload || typeof payload !== "object") return;
    const body = payload as Record<string, unknown>;
    const input = body.input;
    if (body.model !== model.id || body.store !== false || typeof body.prompt_cache_key !== "string" || !body.prompt_cache_key || !Array.isArray(input)) return;
    if (body.previous_response_id || body.conversation || body.instructions) return;
    const head = input[0];
    if ((head?.role !== "developer" && head?.role !== "system") || typeof head.content !== "string") return;
    const latest = input.findLastIndex(item => item?.role === "user");
    if (latest < 1 || input.some((item, i) => i > 0 && (item?.role === "system" || item?.role === "developer"))) return;

    const key = createHash("sha256").update(JSON.stringify([body.prompt_cache_key, model.id, head.role])).digest("hex");
    const next = new Map<string, Placement>();
    const insertions = new Map<number, string[]>();
    const { stable } = splitPerTurnTail(head.content, block => {
      const kind = noticeKind(block);
      if (!kind) return false;
      const digest = createHash("sha256").update(block).digest("hex");
      const prior = placements.get(kind);
      // A shorter or reshaped transcript may no longer have the same user boundary. Fall back to the head.
      let index = 0;
      if (key === session) {
        if (prior?.digest !== digest) index = latest;
        else if (input[prior.index]?.role === "user") index = prior.index;
      }
      next.set(kind, { digest, index });
      if (!index) return false;
      const group = insertions.get(index) ?? [];
      group.push(block);
      insertions.set(index, group);
      return true;
    });
    session = key;
    placements = next;
    if (!insertions.size || !stable) return;
    const ordered = input.slice();
    ordered[0] = { ...head, content: stable };
    for (const [index, blocks] of [...insertions].sort(([a], [b]) => b - a)) {
      ordered.splice(index, 0, { role: head.role, content: blocks.join("\n\n") });
    }
    return { ...body, input: ordered };
  });
}
