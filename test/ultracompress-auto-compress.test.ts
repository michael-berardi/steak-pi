import { describe, it, expect, vi, afterEach } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs";
import {
  AUTO_COMPRESS_EVENT,
  VIRTUAL_COMPACT_HEADER,
  applyVirtualCompaction,
} from "../extensions/ultracompress/src/auto-compress.ts";
import { mergeSettings } from "../extensions/ultracompress/src/settings.ts";

const RELEASE_BIN = path.resolve(process.env.HOME || "", "dev/ultracompress/target/release/ultracompress");

function makeSampleBranch() {
  const body =
    "export async function refreshOAuthToken(userId: string, jwtSecret: string) { /* src/auth/oauth.ts redis token rotation */ }\n".repeat(
      80,
    );
  return [
    {
      type: "message",
      id: "u1",
      message: {
        role: "user",
        content: [{ type: "text", text: "Fix the OAuth2 refresh token expiry bug in src/auth/oauth.ts" }],
      },
    },
    {
      type: "message",
      id: "a1",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Reading src/auth/oauth.ts." },
          { type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/auth/oauth.ts" } },
        ],
      },
    },
    {
      type: "message",
      id: "t1",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "read",
        content: [{ type: "text", text: body }],
      },
    },
    {
      type: "message",
      id: "a2",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Updated refreshOAuthToken expiry handling." }],
      },
    },
  ];
}

describe("steak-pi ultracompress auto-compress", () => {
  afterEach(() => {
    delete process.env.ULTRACOMPRESS_BIN;
    delete process.env.ULTRACOMPRESS_AUTO_COMPRESS;
  });

  it("merges autoCompress settings cleanly", () => {
    const cfg = mergeSettings({ autoCompress: { minPriorTokens: 2200, threshold: 0.7 } });
    expect(cfg.autoCompress.enabled).toBe(true);
    expect(cfg.autoCompress.minPriorTokens).toBe(2200);
    expect(cfg.autoCompress.threshold).toBe(0.7);
  });

  it("folds pre-shift messages cleanly during virtual compaction", () => {
    const folded = applyVirtualCompaction(
      [
        { role: "system", content: "sys" },
        { role: "user", content: "old auth task" },
        { role: "assistant", content: "old reply" },
        { role: "user", content: "new python csv task" },
      ],
      {
        summary: "[Session Goal]\n- old auth task",
        priorNonSystemCount: 2,
        priorBranchEntryCount: 2,
        tokensBefore: 2400,
        tokensAfter: 200,
        savingsPct: 91.6,
        reason: "unrelated_task",
        createdAt: 1,
      },
    );
    expect(folded).not.toBeNull();
    expect(folded!.length).toBe(3);
    expect(JSON.stringify(folded![1])).toContain(VIRTUAL_COMPACT_HEADER);
    expect(JSON.stringify(folded![2])).toContain("new python csv task");
  });

  it.skipIf(!fs.existsSync(RELEASE_BIN))(
    "auto-compresses unrelated tasks and preserves related follow-ups",
    async () => {
      process.env.ULTRACOMPRESS_BIN = RELEASE_BIN;
      const { default: ultraCompressExtension } = await import("../extensions/ultracompress/index.ts");

      const handlers = new Map<string, Array<(...args: any[]) => any>>();
      const emitted: Array<{ event: string; data: unknown }> = [];
      const activeTools = new Set<string>();
      const pi = {
        on(event: string, handler: (...args: any[]) => any) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
        registerCommand: vi.fn(),
        registerTool: vi.fn(),
        getActiveTools: () => [...activeTools],
        setActiveTools: (tools: string[]) => {
          activeTools.clear();
          for (const t of tools) activeTools.add(t);
        },
        events: {
          emit(event: string, data: unknown) {
            emitted.push({ event, data });
          },
        },
      };

      ultraCompressExtension(pi as any);

      const branch = makeSampleBranch();
      const notifications: string[] = [];
      const ctx = {
        mode: "print",
        sessionManager: { getBranch: () => branch, getEntries: () => branch },
        getContextUsage: () => ({ tokens: 2600 }),
        compact: ({ onError }: { onError?: (err: Error) => void }) => {
          onError?.(new Error("Nothing to compact (session too small)"));
        },
        ui: { notify: (msg: string) => notifications.push(msg) },
      };

      const beforeStart = handlers.get("before_agent_start")![0];
      // Related follow-up does not compress
      await beforeStart({ prompt: "Also add unit tests for refreshOAuthToken" }, ctx);
      expect(emitted.length).toBe(0);

      // Unrelated task triggers auto-compress
      await beforeStart(
        { prompt: "Write a Python script to parse monthly sales CSV files and plot a Matplotlib histogram" },
        ctx,
      );
      expect(emitted.length).toBe(1);
      expect(emitted[0].event).toBe(AUTO_COMPRESS_EVENT);
      expect(notifications.some((n) => n.includes("auto-compressed prior context"))).toBe(true);
    },
  );
});
