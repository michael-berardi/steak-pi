import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createEditToolDefinition, initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { stripAnsi } from "../src/tui/format.ts";
import { ToolBurstStore } from "../src/tui/tool-collapse.ts";

const VALID_TOKENS = new Set([
  "accent",
  "text",
  "muted",
  "dim",
  "success",
  "warning",
  "error",
  "toolDiffAdded",
  "toolDiffRemoved",
]);

function makeSpyTheme() {
  const seenTokens = new Set<string>();
  const theme = {
    fg(token: string, text: string) {
      seenTokens.add(token);
      return `\x1b[38;5;7m${text}\x1b[0m`;
    },
    bold(text: string) {
      return `\x1b[1m${text}\x1b[0m`;
    },
  } as unknown as Theme;
  return { theme, seenTokens };
}

describe("tool-collapse", () => {
  it("keeps earlier members completely stable (0 lines, never invalidated) across a 60-tool burst", () => {
    const store = new ToolBurstStore(true);
    const invalidations = new Map<string, number>();

    for (let i = 1; i <= 60; i += 1) {
      const id = `call-${i}`;
      invalidations.set(id, 0);
      store.registerCall(id, i % 5 === 0 ? "edit" : "bash", i % 5 === 0
        ? { path: `/repo/src/file-${i % 3}.ts`, oldText: "a", newText: "b" }
        : { command: `echo step ${i}\nline 2\nline 3` }, "/repo", {
        argsComplete: true,
        executionStarted: true,
        invalidate: () => invalidations.set(id, (invalidations.get(id) ?? 0) + 1),
      });
      store.applyResult(id, i % 5 === 0
        ? { content: [{ type: "text", text: "edited" }], details: { diff: "+10 new\n-2 old" } }
        : { content: [{ type: "text", text: `step ${i}` }] }, {
        isError: false,
        isPartial: false,
      });

      // Every call before the previous anchor must remain untouched once it became non-anchor.
      if (i >= 3) {
        const earlierId = `call-${i - 2}`;
        expect(store.renderForToolCall(earlierId, 100)).toEqual([]);
      }
    }

    // Each non-anchor was invalidated AT MOST once (when its immediate successor took over as anchor).
    for (let i = 1; i <= 59; i += 1) {
      expect(invalidations.get(`call-${i}`)).toBe(1);
      expect(store.renderForToolCall(`call-${i}`, 100)).toEqual([]);
    }

    // Anchor renders the entire 60-tool burst in <= 3 concise lines!
    const anchorLines = store.renderForToolCall("call-60", 100);
    expect(anchorLines.length).toBeGreaterThanOrEqual(1);
    expect(anchorLines.length).toBeLessThanOrEqual(3);
    const joined = anchorLines.map(stripAnsi).join("\n");
    expect(joined).toContain("60 steps");
    expect(joined).toContain("3 files");
    expect(joined).toContain("+4");
    expect(joined).toContain("-4");
  });

  it("collapses a pure exploration burst to one crisp line", () => {
    const store = new ToolBurstStore(true);
    const calls = [
      { id: "r1", name: "read", args: { path: "/repo/src/model.ts" } },
      { id: "r2", name: "read", args: { path: "/repo/src/render.ts" } },
      { id: "g1", name: "grep", args: { pattern: "ToolBurst", path: "/repo/src" } },
      { id: "b1", name: "bash", args: { command: "git status -sb" } },
    ];
    for (const c of calls) {
      store.registerCall(c.id, c.name, c.args, "/repo", { argsComplete: true, executionStarted: true });
      store.applyResult(c.id, { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    }
    const lines = store.renderForToolCall("b1", 100);
    expect(lines).toHaveLength(1);
    const plain = stripAnsi(lines[0]);
    expect(plain).toContain("Explored");
    expect(plain).toContain("2 files");
    expect(plain).toContain("1 search");
    expect(plain).toContain("ctrl+o");
  });

  it("surfaces unresolved failures and marks later-passing retries as recovered", () => {
    const store = new ToolBurstStore(true);
    store.registerCall("t1", "bash", { command: "npm test" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("t1", { content: [{ type: "text", text: "FAIL test/a.test.ts: boom" }] }, { isError: true, isPartial: false });
    store.registerCall("t2", "edit", { path: "/repo/src/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("t2", { content: [{ type: "text", text: "ok" }], details: { diff: "+2 fix\n-1 bug" } }, { isError: false, isPartial: false });

    // Before recovery: unresolved failure is surfaced loudly.
    const failing = store.renderForToolCall("t2", 100).map(stripAnsi).join("\n");
    expect(failing).toContain("1 failed");
    expect(failing).toContain("FAIL test/a.test.ts: boom");

    // After running the same command and passing: failure is recovered!
    store.registerCall("t3", "bash", { command: "npm test" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("t3", { content: [{ type: "text", text: "Tests 42 passed" }] }, { isError: false, isPartial: false });

    const recovered = store.renderForToolCall("t3", 100).map(stripAnsi).join("\n");
    expect(recovered).not.toContain("1 failed");
    expect(recovered).toContain("1 recovered");
    expect(recovered).toContain("42 passed");
  });

  it("keeps anchor on the last parallel tool call in assistant message order", () => {
    const store = new ToolBurstStore(true);
    const inv2 = vi.fn();
    store.registerCall("p1", "bash", { command: "npm run lint" }, "/repo", { argsComplete: true, executionStarted: true });
    store.registerCall("p2", "bash", { command: "npm run typecheck" }, "/repo", {
      argsComplete: true,
      executionStarted: true,
      invalidate: inv2,
    });

    // p2 finishes first, p1 is still running: p2 remains anchor and shows p1 still running!
    store.applyResult("p2", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    expect(store.renderForToolCall("p1", 100)).toEqual([]);
    const whileP1Runs = store.renderForToolCall("p2", 100).map(stripAnsi).join("\n");
    expect(whileP1Runs).toContain("Working");
    expect(whileP1Runs).toContain("npm run lint");

    // Now p1 finishes: p2 (anchor) is invalidated and transitions to settled!
    store.applyResult("p1", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    expect(inv2).toHaveBeenCalled();
    const settled = store.renderForToolCall("p2", 100).map(stripAnsi).join("\n");
    expect(settled).toContain("✓ 2 commands");
    expect(settled).not.toContain("2 steps · 2 commands");
  });

  it("renders Thinking inline on the header without Working + └ Thinking duplication or tautological counts", () => {
    const store = new ToolBurstStore(true);
    store.onAgentStart();
    // 4 mixed steps (2 reads, 1 edit, 1 bash) -> Thinking · 4 steps · 1 file · ... (NO Working, NO └ ◆ Thinking)
    store.registerCall("m1", "read", { path: "/repo/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("m1", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    store.registerCall("m2", "read", { path: "/repo/b.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("m2", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    store.registerCall("m3", "edit", { path: "/repo/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("m3", { content: [{ type: "text", text: "ok" }], details: { diff: "+1 x" } }, { isError: false, isPartial: false });
    store.registerCall("m4", "bash", { command: "npm test" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("m4", { content: [{ type: "text", text: "# pass 4\n# fail 0" }] }, { isError: false, isPartial: false });
    store.onToolExecutionEnd();

    expect(store.isLiveBurstActive()).toBe(true);
    const thinking = store.renderForToolCall("m4", 100).map(stripAnsi).join("\n");
    expect(thinking).toContain("◆ Thinking");
    expect(thinking).toContain("4 steps");
    expect(thinking).not.toContain("Working");
    expect(thinking).not.toContain("└ ◆ Thinking");
    expect(thinking.split("\n")[0]).not.toContain("✓");

    // Once agent ends, transitions cleanly to settled ✓ with TAP pass count surfaced.
    store.onAgentEnd();
    expect(store.isLiveBurstActive()).toBe(false);
    const done = store.renderForToolCall("m4", 100).map(stripAnsi).join("\n");
    expect(done).toContain("✓ 4 steps");
    expect(done).toContain("4 passed");
    expect(done).not.toContain("Thinking");

    // Homogeneous 14 commands while thinking -> ◆ Thinking · 14 commands (no "14 steps · 14 commands").
    store.onAgentStart();
    for (let i = 1; i <= 14; i += 1) {
      store.registerCall(`c${i}`, "bash", { command: `npm run check-${i}` }, "/repo", { argsComplete: true, executionStarted: true });
      store.applyResult(`c${i}`, { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    }
    store.onToolExecutionEnd();
    const allCmds = store.renderForToolCall("c14", 100).map(stripAnsi).join("\n");
    expect(allCmds).toContain("◆ Thinking · 14 commands");
    expect(allCmds).not.toContain("14 steps");
    expect(allCmds).not.toContain("Working");
    expect(allCmds).not.toContain("└ ◆ Thinking");

    // Single completed call while thinking -> single line "◆ Thinking · Read ..." (no premature ✓, no child line).
    store.onAgentEnd();
    store.onAgentStart();
    store.registerCall("s1", "read", { path: "/repo/only.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("s1", { content: [{ type: "text", text: "x" }] }, { isError: false, isPartial: false });
    store.onToolExecutionEnd();
    const singleThink = store.renderForToolCall("s1", 100).map(stripAnsi);
    expect(singleThink).toHaveLength(1);
    expect(singleThink[0]).toContain("◆ Thinking · Read");
    expect(singleThink[0]).not.toContain("✓");
  });

  it("distinguishes single-group click expand from ctrl+o global expand and seals open bursts", () => {
    const store = new ToolBurstStore(true);
    const { theme } = makeSpyTheme();
    const nativeFallback = {
      renderCall: () => new Text("NATIVE CALL DETAIL", 0, 0),
      renderResult: () => new Text("NATIVE RESULT DETAIL", 0, 0),
    };

    store.registerCall("c1", "read", { path: "/repo/a.ts" }, "/repo", {
      argsComplete: true,
      executionStarted: true,
      fallbackRenderers: nativeFallback,
    });
    store.applyResult("c1", { content: [{ type: "text", text: "const a = 1;" }] }, { isError: false, isPartial: false });

    store.registerCall("c2", "edit", { path: "/repo/a.ts" }, "/repo", {
      argsComplete: true,
      executionStarted: true,
      fallbackRenderers: nativeFallback,
    });
    store.applyResult("c2", { content: [{ type: "text", text: "ok" }], details: { diff: "+1 x\n-1 y" } }, { isError: false, isPartial: false });

    // Click on anchor only (c1.expanded stays false, c2.expanded becomes true): 1-line-per-step breakdown!
    store.registerCall("c2", "edit", { path: "/repo/a.ts" }, "/repo", { expanded: true });
    expect(store.renderForToolCall("c1", 100, theme)).toEqual([]);
    const clickView = store.renderForToolCall("c2", 100, theme).map(stripAnsi).join("\n");
    expect(clickView).toContain("click to collapse");
    expect(clickView).toContain("Read a.ts");
    expect(clickView).toContain("Edited a.ts");
    expect(clickView).not.toContain("NATIVE CALL DETAIL");

    // Because expanding sealed the open burst, a new call starts a fresh burst below!
    store.registerCall("c3", "bash", { command: "npm test" }, "/repo", { argsComplete: true, executionStarted: true });
    expect(store.getBursts()).toHaveLength(2);

    // Global ctrl+o: anchor delegates to native detail renderers; new calls do not group!
    store.setGlobalExpanded(true);
    store.registerCall("c1", "read", { path: "/repo/a.ts" }, "/repo", { expanded: true });
    store.registerCall("c2", "edit", { path: "/repo/a.ts" }, "/repo", { expanded: true });
    expect(store.renderForToolCall("c1", 100, theme)).toEqual([]);
    const globalView = store.renderForToolCall("c2", 100, theme).map(stripAnsi).join("\n");
    expect(globalView).toContain("NATIVE CALL DETAIL");
    expect(globalView).toContain("NATIVE RESULT DETAIL");

    // While globalExpanded is true, consecutive new calls get separate 1-call bursts.
    store.registerCall("c4", "read", { path: "/repo/b.ts" }, "/repo", { argsComplete: true });
    store.registerCall("c5", "read", { path: "/repo/c.ts" }, "/repo", { argsComplete: true });
    expect(store.getCall("c4")?.burstId).not.toBe(store.getCall("c5")?.burstId);
  });

  it("isolates tool calls that return inline images so images are never hidden", () => {
    const store = new ToolBurstStore(true);
    store.registerCall("a", "read", { path: "/repo/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("a", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });

    store.registerCall("img", "read", { path: "/repo/shot.png" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("img", { content: [{ type: "image", data: "abc", mimeType: "image/png" }] }, { isError: false, isPartial: false, supportsImages: true });

    store.registerCall("b", "read", { path: "/repo/b.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("b", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });

    // All three are separate anchors so `img` keeps its own header above its rendered image!
    expect(store.renderForToolCall("a", 80).length).toBe(1);
    expect(store.renderForToolCall("img", 80).length).toBe(1);
    expect(store.renderForToolCall("b", 80).length).toBe(1);
  });

  it("coalesces consecutive ultraterm_hub status/wait polls for the same runId", () => {
    const store = new ToolBurstStore(true);
    const inv1 = vi.fn();
    expect(store.registerHubCall("h1", { action: "status", runId: "run-1" }, inv1)).toBe(true);
    expect(store.registerHubCall("h2", { action: "wait", runId: "run-1" })).toBe(true);
    expect(inv1).toHaveBeenCalledTimes(1);
    expect(store.isHubAnchor("h1")).toBe(false);
    expect(store.isHubAnchor("h2")).toBe(true);

    // Different runId starts a new hub group.
    expect(store.registerHubCall("h3", { action: "status", runId: "run-2" })).toBe(true);
    expect(store.isHubAnchor("h2")).toBe(true);
    expect(store.isHubAnchor("h3")).toBe(true);
  });

  it("replays compaction-aware context entries identically to live execution (H2: compaction seals, never drops kept entries)", () => {
    const contextEntries = [
      { type: "compaction", summary: "compacted" },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "kept", name: "read", arguments: { path: "/repo/kept.ts" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "kept", content: [{ type: "text", text: "kept" }], isError: false } },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "fix the bug" }] } },
      { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "toolCall", id: "m1", name: "read", arguments: { path: "/repo/src/a.ts" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "m1", content: [{ type: "text", text: "code" }], isError: false } },
      { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "now edit" }, { type: "toolCall", id: "m2", name: "edit", arguments: { path: "/repo/src/a.ts" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "m2", content: [{ type: "text", text: "ok" }], details: { diff: "+4 ok\n-2 bad" }, isError: false } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Fixed it." }] } },
    ];

    const replayed = new ToolBurstStore(true);
    replayed.indexSessionBranch(contextEntries, "/repo");

    const live = new ToolBurstStore(true);
    live.registerCall("m1", "read", { path: "/repo/src/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    live.applyResult("m1", { content: [{ type: "text", text: "code" }] }, { isError: false, isPartial: false });
    live.registerCall("m2", "edit", { path: "/repo/src/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    live.applyResult("m2", { content: [{ type: "text", text: "ok" }], details: { diff: "+4 ok\n-2 bad" } }, { isError: false, isPartial: false });
    live.sealOpenBurst();

    // Kept entry is indexed in its own sealed burst (not dropped and not merged with post-prompt calls).
    expect(replayed.getCall("kept")).toBeDefined();
    expect(replayed.getCall("kept")?.burstId).not.toBe(replayed.getCall("m1")?.burstId);
    expect(replayed.renderForToolCall("m1", 80)).toEqual([]);
    expect(replayed.renderForToolCall("m2", 80)).toEqual(live.renderForToolCall("m2", 80));
  });

  it("enforces visibleWidth(line) <= width across 20..192 cols and uses only semantic theme tokens", () => {
    const store = new ToolBurstStore(true);
    const { theme, seenTokens } = makeSpyTheme();

    store.registerCall("e1", "edit", { path: "/repo/src/very/deeply/nested/module/long-filename-component.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("e1", { content: [{ type: "text", text: "ok" }], details: { diff: "+24 added\n-7 removed" } }, { isError: false, isPartial: false });
    store.registerCall("w1", "write", { path: "/repo/src/another-super-long-module-name.ts", content: "a\n".repeat(120) }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("w1", { content: [{ type: "text", text: "wrote" }] }, { isError: false, isPartial: false });
    store.registerCall("b1", "bash", { command: "npm run verify:extremely-long-script-name -- --flag-one --flag-two" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("b1", { content: [{ type: "text", text: "FAIL test/width-check.test.ts: rendered line exceeded terminal columns by 14 cells" }] }, { isError: true, isPartial: false });

    const widths = [20, 24, 32, 40, 64, 80, 120, 192];
    for (const width of widths) {
      const lines = store.renderForToolCall("b1", width, theme);
      expect(lines.length).toBeGreaterThanOrEqual(1);
      expect(lines.length).toBeLessThanOrEqual(3);
      for (const line of lines) {
        expect(visibleWidth(line), `overflow at width=${width}: ${stripAnsi(line)}`).toBeLessThanOrEqual(width);
      }
      // Narrow panes drop ctrl+o hint.
      if (width < 68) {
        expect(stripAnsi(lines[0])).not.toContain("ctrl+o");
      }
    }

    for (const token of seenTokens) {
      expect(VALID_TOKENS.has(token), `unexpected theme token: ${token}`).toBe(true);
    }
  });

  it("marks unfinished calls as interrupted on agent_end and hides streaming write bodies", () => {
    const store = new ToolBurstStore(true);
    store.registerCall("w1", "write", { path: "/repo/src/huge.ts", content: "line\n".repeat(500) }, "/repo", {
      argsComplete: false,
      executionStarted: false,
    });
    const streaming = store.renderForToolCall("w1", 80).map(stripAnsi);
    expect(streaming).toHaveLength(1);
    expect(streaming[0]).toContain("Preparing write");
    expect(streaming[0]).not.toContain("line");

    store.onAgentEnd();
    const aborted = store.renderForToolCall("w1", 80).map(stripAnsi);
    expect(aborted).toHaveLength(1);
    expect(aborted[0]).toContain("Interrupted");
  });

  it("preserves write+edit file stats, uses unambiguous overflow suffixes, and invalidates cache on theme swap", () => {
    const store = new ToolBurstStore(true);
    store.registerCall("w1", "write", { path: "/repo/src/a.ts", content: "a\n".repeat(84) }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("w1", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    store.registerCall("e1", "edit", { path: "/repo/src/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("e1", { content: [{ type: "text", text: "ok" }], details: { diff: "+1 a\n+2 b\n+3 c\n-1 old" } }, { isError: false, isPartial: false });
    store.registerCall("e2", "edit", { path: "/repo/src/b.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("e2", { content: [{ type: "text", text: "ok" }], details: { diff: "+2 x\n-1 y" } }, { isError: false, isPartial: false });
    store.registerCall("e3", "edit", { path: "/repo/src/c.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("e3", { content: [{ type: "text", text: "ok" }], details: { diff: "+5 z" } }, { isError: false, isPartial: false });

    const wide = store.renderForToolCall("e3", 120).map(stripAnsi).join("\n");
    expect(wide).toContain("86 lines");
    expect(wide).not.toContain("86L +3");

    const narrow = store.renderForToolCall("e3", 48).map(stripAnsi);
    expect(narrow[1]).toMatch(/… \d+ more/);
    for (const line of narrow) expect(visibleWidth(line)).toBeLessThanOrEqual(48);

    const themeA = { fg: (_t: string, s: string) => `\x1b[32m${s}\x1b[0m`, bold: (s: string) => s } as any;
    const themeB = { fg: (_t: string, s: string) => `\x1b[35m${s}\x1b[0m`, bold: (s: string) => s } as any;
    const renderedA = store.renderForToolCall("e3", 80, themeA).join("\n");
    const renderedB = store.renderForToolCall("e3", 80, themeB).join("\n");
    expect(renderedA).toContain("\x1b[32m");
    expect(renderedB).toContain("\x1b[35m");
    expect(renderedB).not.toContain("\x1b[32m");
  });

  it("covers H1/H3/M2/M3/M4/M6/M7/M9/L5/L8/L10 regressions", () => {
    // H1: registerHubCall clears thinkingAfter and refreshes the sealed burst anchor
    const s1 = new ToolBurstStore(true);
    const invAnchor = vi.fn();
    s1.registerCall("t1", "read", { path: "/repo/a.ts" }, "/repo", { argsComplete: true, executionStarted: true, invalidate: invAnchor });
    s1.applyResult("t1", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    s1.setThinkingAfterOpenBurst(true);
    expect(s1.renderForToolCall("t1", 80).map(stripAnsi).join("\n")).toContain("Thinking");
    invAnchor.mockClear();
    s1.registerHubCall("h1", { action: "status", runId: "r1" });
    expect(invAnchor).toHaveBeenCalledTimes(1);
    expect(s1.renderForToolCall("t1", 80).map(stripAnsi).join("\n")).not.toContain("Thinking");

    // H3: relative and absolute paths for the same file merge into 1 file
    const s2 = new ToolBurstStore(true);
    s2.registerCall("w1", "write", { path: "/repo/src/a.ts", content: "a\nb\nc\n" }, "/repo", { argsComplete: true, executionStarted: true });
    s2.applyResult("w1", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    s2.registerCall("e1", "edit", { path: "src/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    s2.applyResult("e1", { content: [{ type: "text", text: "ok" }], details: { diff: "+2 x\n+3 z\n-1 y" } }, { isError: false, isPartial: false });
    const mergedText = s2.renderForToolCall("e1", 90).map(stripAnsi).join("\n");
    expect(mergedText).toContain("1 file");
    expect(mergedText).toContain("4 lines");

    // M2: streaming update never downgrades argsComplete / executionStarted
    const s3 = new ToolBurstStore(true);
    s3.registerCall("m1", "edit", { path: "/repo/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    s3.registerCall("m1", "edit", { path: "/repo/a.ts" }, "/repo", { argsComplete: false, executionStarted: false });
    expect(s3.getCall("m1")?.argsComplete).toBe(true);
    expect(s3.getCall("m1")?.executionStarted).toBe(true);

    // M3 + M4: ctrl+o shows full native output (>80 lines), routes native invalidate to anchor, and clears fallbackState.interval
    const s4 = new ToolBurstStore(true);
    const anchorInv = vi.fn();
    let capturedNativeInvalidate: (() => void) | undefined;
    let hints: unknown;
    const fakeInterval = setInterval(() => {}, 60_000);
    const nativeRenderers = {
      renderCall: (_args: unknown, _theme: unknown, ctx: any) => {
        capturedNativeInvalidate = ctx.invalidate;
        hints = [ctx.durationMs, ctx.outputPad, ctx.keyText("expand"), ctx.keyHint("expand", "details")];
        ctx.state.interval = fakeInterval;
        return { render: () => Array.from({ length: 120 }, (_, i) => `line-${i + 1}`), invalidate() {} };
      },
    };
    const fakeTheme = { fg: (_t: string, s: string) => s, bold: (s: string) => s } as any;
    s4.registerCall("n1", "bash", { command: "echo big" }, "/repo", {
      argsComplete: true, executionStarted: true, expanded: true, fallbackRenderers: nativeRenderers as any,
      renderContext: { durationMs: 31, outputPad: 2, keyText: () => "ctrl+o", keyHint: (_key: string, text: string) => `ctrl+o ${text}` } as any,
    });
    s4.registerCall("n2", "bash", { command: "echo two" }, "/repo", { argsComplete: true, executionStarted: true, expanded: true, invalidate: anchorInv });
    s4.setGlobalExpanded(true, false);
    const full = s4.renderForToolCall("n2", 80, fakeTheme);
    expect(full.length).toBeGreaterThan(100);
    expect(hints).toEqual([31, 2, "ctrl+o", "ctrl+o details"]);
    capturedNativeInvalidate?.();
    expect(anchorInv).toHaveBeenCalledTimes(1);
    s4.applyResult("n1", { content: [{ type: "text", text: "done" }] }, { isError: false, isPartial: false });
    expect(s4.getCall("n1")?.fallbackState.interval).toBeUndefined();

    // M6: display:false custom_message does not split burst
    const s5 = new ToolBurstStore(true);
    s5.indexSessionBranch([
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "x1", name: "read", arguments: { path: "/repo/a.ts" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "x1", content: [{ type: "text", text: "a" }], isError: false } },
      { type: "custom_message", display: false, content: "hidden nudge" },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "x2", name: "read", arguments: { path: "/repo/b.ts" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "x2", content: [{ type: "text", text: "b" }], isError: false } },
    ], "/repo");
    expect(s5.getCall("x1")?.burstId).toBe(s5.getCall("x2")?.burstId);

    // M7: resumed pending tool without toolResult becomes interrupted and sealed
    const s6 = new ToolBurstStore(true);
    s6.indexSessionBranch([
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "p1", name: "bash", arguments: { command: "sleep 99" } }] } },
    ], "/repo");
    expect(s6.getCall("p1")?.status).toBe("interrupted");
    expect(s6.hasOpenBurst()).toBe(false);
    expect(s6.renderForToolCall("p1", 80).map(stripAnsi).join("\n")).toContain("Interrupted");

    // M9: aborted bash result maps to interrupted (⊘), not red failure
    const s7 = new ToolBurstStore(true);
    s7.registerCall("ab1", "bash", { command: "npm test" }, "/repo", { argsComplete: true, executionStarted: true });
    s7.applyResult("ab1", { content: [{ type: "text", text: "partial\nCommand aborted" }] }, { isError: true, isPartial: false });
    expect(s7.getCall("ab1")?.status).toBe("interrupted");
    expect(s7.renderForToolCall("ab1", 80).map(stripAnsi).join("\n")).toContain("⊘");

    // L5: right-aligned hint leaves the final column blank (visibleWidth <= width - 1)
    const headerLine = stripAnsi(s2.renderForToolCall("e1", 90)[0]);
    expect(headerLine.length).toBeLessThanOrEqual(89);

    // L8: images do NOT split bursts when terminal lacks image support
    const s8 = new ToolBurstStore(true);
    s8.registerCall("i1", "read", { path: "/repo/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    s8.applyResult("i1", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false, supportsImages: false });
    s8.registerCall("i2", "read", { path: "/repo/shot.png" }, "/repo", { argsComplete: true, executionStarted: true });
    s8.applyResult("i2", { content: [{ type: "image", data: "abc", mimeType: "image/png" }] }, { isError: false, isPartial: false, supportsImages: false });
    expect(s8.getCall("i1")?.burstId).toBe(s8.getCall("i2")?.burstId);

    // L10: long click-expanded burst caps rows with `… N more (...)`
    const s9 = new ToolBurstStore(true);
    for (let i = 0; i < 40; i += 1) {
      s9.registerCall(`k${i}`, "read", { path: `/repo/f${i}.ts` }, "/repo", { argsComplete: true, executionStarted: true });
      s9.applyResult(`k${i}`, { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    }
    s9.registerCall("k39", "read", { path: "/repo/f39.ts" }, "/repo", { expanded: true });
    const clickExpanded = s9.renderForToolCall("k39", 90).map(stripAnsi);
    expect(clickExpanded.length).toBeLessThanOrEqual(20);
    expect(clickExpanded.join("\n")).toContain("… 25 more");
  });

  it("renders a finished edit's real diff (not an async stale-file error) in ctrl+o expanded view", async () => {
    const dir = mkdtempSync(join(tmpdir(), "steak-pi-edit-ctrlo-"));
    try {
      const targetFile = join(dir, "README.md");
      // Simulate post-edit state on disk: oldText is already gone!
      writeFileSync(targetFile, "# Steak Pi\n", "utf8");

      initTheme("dark");
      const editDef = createEditToolDefinition(dir);
      const editRenderers = {
        renderShell: editDef.renderShell,
        renderCall: editDef.renderCall,
        renderResult: editDef.renderResult,
      };
      const bgCalls: string[] = [];
      const mockTheme = {
        fg: (_token: string, s: string) => s,
        bg: (token: string, s: string) => {
          bgCalls.push(token);
          return s;
        },
        bold: (s: string) => s,
      } as any;

      let invalidated = 0;
      const store = new ToolBurstStore(true);
      store.registerCall(
        "ed1",
        "edit",
        { path: "README.md", oldText: "# Old title", newText: "# Steak Pi" },
        dir,
        {
          argsComplete: true,
          executionStarted: true,
          invalidate: () => { invalidated += 1; },
          fallbackRenderers: editRenderers as any,
        },
      );
      store.applyResult(
        "ed1",
        {
          content: [{ type: "text", text: "Successfully replaced text in README.md." }],
          details: { diff: "-1 # Old title\n+1 # Steak Pi\n", firstChangedLine: 1 },
        },
        { isError: false, isPartial: false },
      );

      store.setGlobalExpanded(true, false);
      store.registerCall(
        "ed1",
        "edit",
        { path: "README.md", oldText: "# Old title", newText: "# Steak Pi" },
        dir,
        { expanded: true },
      );
      const firstRender = store.renderForToolCall("ed1", 90, mockTheme).map(stripAnsi).join("\n");
      expect(firstRender).toContain("edit");
      expect(firstRender).toContain("Old title");
      expect(firstRender).toContain("Steak Pi");
      expect(firstRender).not.toContain("Could not find");
      expect(bgCalls).toContain("toolSuccessBg");
      expect(bgCalls).not.toContain("toolErrorBg");

      // Wait longer than Pi's async disk preview to ensure no stale computeEditsDiff error replaces the diff.
      await new Promise((r) => setTimeout(r, 150));
      const laterRender = store.renderForToolCall("ed1", 90, mockTheme).map(stripAnsi).join("\n");
      expect(laterRender).toContain("Old title");
      expect(laterRender).toContain("Steak Pi");
      expect(laterRender).not.toContain("Could not find");
      expect(invalidated).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps live Thinking header on a single failed tool while thinkingAfter is active", () => {
    const store = new ToolBurstStore(true);
    const inv = vi.fn();
    store.onAgentStart();
    store.registerCall("f1", "bash", { command: "false" }, "/repo", { argsComplete: true, executionStarted: true, invalidate: inv });
    store.applyResult("f1", { content: [{ type: "text", text: "boom\nCommand exited with code 1" }] }, { isError: true, isPartial: false });
    store.onToolExecutionEnd();
    const thinkingLines = store.renderForToolCall("f1", 100).map(stripAnsi).join("\n");
    expect(thinkingLines).toContain("◆ Thinking");
    expect(thinkingLines).toContain("! Ran");
    expect(thinkingLines).toContain("boom");

    store.sealOpenBurst();
    const settledLines = store.renderForToolCall("f1", 100).map(stripAnsi).join("\n");
    expect(settledLines).not.toContain("◆ Thinking");
    expect(settledLines).toContain("! Ran");
  });

  it("keeps quiet ultraterm_hub bookkeeping calls (routes, record-outcome) hidden in compact mode without sealing the active burst", () => {
    const store = new ToolBurstStore(true);
    const invHub = vi.fn();
    store.registerCall("t1", "read", { path: "/repo/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("t1", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });

    // Streaming empty args then quiet action must not seal the open burst or render a box in compact mode.
    store.registerHubCall("h-routes", {}, invHub);
    expect(store.hasOpenBurst()).toBe(true);
    expect(store.registerHubCall("h-routes", { action: "routes" }, invHub)).toBe(false);
    expect(store.isQuietHubCall("h-routes")).toBe(true);
    expect(store.isHubAnchor("h-routes")).toBe(false);
    expect(store.hasOpenBurst()).toBe(true);

    // Subsequent regular tool call stays in the same burst.
    store.registerCall("t2", "ls", { path: "/repo" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("t2", { content: [{ type: "text", text: "a.ts" }] }, { isError: false, isPartial: false });
    expect(store.renderForToolCall("t1", 80)).toEqual([]);
    const combined = store.renderForToolCall("t2", 80).map(stripAnsi).join("\n");
    expect(combined).toContain("1 file");
    expect(combined).toContain("1 listing");

    // Global expand (Ctrl+O) reveals the quiet hub call and invalidates it.
    invHub.mockClear();
    store.setGlobalExpanded(true);
    expect(store.isHubAnchor("h-routes")).toBe(true);
    expect(invHub).toHaveBeenCalledTimes(1);
  });

  it("treats ultraterm_hub diagnose and list as quiet bookkeeping calls in compact mode", () => {
    const store = new ToolBurstStore(true);
    store.registerCall("t1", "read", { path: "/repo/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("t1", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });

    expect(store.registerHubCall("h-diag", { action: "diagnose", runId: "run-1" })).toBe(false);
    expect(store.isQuietHubCall("h-diag")).toBe(true);
    expect(store.isHubAnchor("h-diag")).toBe(false);
    expect(store.registerHubCall("h-list", { action: "list" })).toBe(false);
    expect(store.isQuietHubCall("h-list")).toBe(true);
    expect(store.hasOpenBurst()).toBe(true);
  });

  it("stacks running subagents and hub polls into collapsed steps without a duplicate inline live card, and preserves Ctrl+O details", () => {
    const store = new ToolBurstStore(true);
    const theme = { fg: (_t: string, s: string) => s, bold: (s: string) => s } as any;
    const subRenderers = {
      renderShell: "self" as const,
      renderCall: () => ({ render: () => ["╭── Subagents · starting ──╮"], invalidate() {} }),
      renderResult: (res: any, opts: { expanded?: boolean }) => ({
        render: () => {
          const run = res?.details?.run;
          return [`╭── Subagents · ${run?.state} · ${run?.elapsedLabel ?? ""} · exp=${Boolean(opts?.expanded)} ──╮`];
        },
        invalidate() {},
      }),
    };

    // 2 initial regular steps
    store.registerCall("r1", "read", { path: "/repo/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("r1", { content: [{ type: "text", text: "a" }] }, { isError: false, isPartial: false });
    store.registerCall("b1", "bash", { command: "npm test" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("b1", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });

    // Background subagent dispatch returns state: running (2s)
    store.registerCall("d1", "ultraterm_subagents", { goal: "audit", background: true, tasks: [{ label: "audit-live-ads" }] }, "/repo", {
      argsComplete: true,
      executionStarted: true,
      fallbackRenderers: subRenderers,
    });
    store.applyResult("d1", {
      content: [{ type: "text", text: "Started" }],
      details: { run: { runId: "run-1", state: "running", elapsedLabel: "2s", tasks: [{ label: "audit-live-ads", state: "running" }] } },
    }, { isError: false, isPartial: false });

    // Interleaved regular tool + status poll at 2m 14s
    store.registerCall("b2", "bash", { command: "ls" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("b2", { content: [{ type: "text", text: "a.ts" }] }, { isError: false, isPartial: false });

    store.registerCall("h1", "ultraterm_hub", { action: "status", runId: "run-1" }, "/repo", {
      argsComplete: true,
      executionStarted: true,
      fallbackRenderers: subRenderers,
    });
    store.applyResult("h1", {
      content: [{ type: "text", text: "Running" }],
      details: { action: "status", run: { runId: "run-1", state: "running", elapsedLabel: "2m 14s", tasks: [{ label: "audit-live-ads", state: "running" }] } },
    }, { isError: false, isPartial: false });

    // Only ONE burst, only anchor h1 renders, and NO duplicate inline bordered subagent card while running
    // (live per-task progress belongs to the pinned `subagents` panel).
    expect(store.getBursts()).toHaveLength(1);
    expect(store.renderForToolCall("d1", 90, theme)).toEqual([]);
    const whileRunning = store.renderForToolCall("h1", 90, theme).map(stripAnsi).join("\n");
    expect(whileRunning).not.toContain("╭── Subagents");
    expect(whileRunning).toContain("4 steps");
    expect(whileRunning).toContain("1 subagent");

    // Wait finishes run-1 with state: done -> still stacked cleanly with no stray poll count.
    store.registerCall("h2", "ultraterm_hub", { action: "wait", runId: "run-1" }, "/repo", {
      argsComplete: true,
      executionStarted: true,
      fallbackRenderers: subRenderers,
    });
    store.applyResult("h2", {
      content: [{ type: "text", text: "Done" }],
      details: { action: "wait", run: { runId: "run-1", state: "done", elapsedLabel: "3m 10s", tasks: [{ label: "audit-live-ads", state: "done" }] } },
    }, { isError: false, isPartial: false });

    const afterDone = store.renderForToolCall("h2", 90, theme).map(stripAnsi).join("\n");
    expect(afterDone).not.toContain("╭── Subagents");
    expect(afterDone).toContain("4 steps");
    expect(afterDone).toContain("1 subagent");

    // Click-expanding the anchor reveals the 1-line-per-step breakdown including the subagent step.
    store.registerCall("h2", "ultraterm_hub", { action: "wait", runId: "run-1" }, "/repo", { expanded: true, fallbackRenderers: subRenderers });
    const clickExpanded = store.renderForToolCall("h2", 90, theme).map(stripAnsi).join("\n");
    expect(clickExpanded).toContain("click to collapse");
    expect(clickExpanded).toContain("Subagent audit-live-ads · done");

    // Ctrl+O global expand reveals the settled run details (3m 10s done, not stale 2s running).
    store.setGlobalExpanded(true);
    const expanded = store.renderForToolCall("h2", 90, theme).map(stripAnsi).join("\n");
    expect(expanded).toContain("Subagents · done · 3m 10s · exp=true");
  });

  it("suppresses stray standalone hub poll entries across turns and updates the original dispatch on completion", () => {
    const store = new ToolBurstStore(true);
    const theme = { fg: (_t: string, s: string) => s, bold: (s: string) => s } as any;
    const subRenderers = {
      renderShell: "self" as const,
      renderResult: (res: any) => ({
        render: () => [`╭── Subagents · ${res?.details?.run?.state} · ${res?.details?.run?.elapsedLabel ?? ""} ──╮`],
        invalidate() {},
      }),
    };

    const inv1 = vi.fn();
    store.registerCall("d1", "ultraterm_subagents", { goal: "audit", background: true, tasks: [{ label: "audit-live-ads" }] }, "/repo", {
      argsComplete: true,
      executionStarted: true,
      invalidate: inv1,
      fallbackRenderers: subRenderers,
    });
    store.applyResult("d1", {
      content: [{ type: "text", text: "Started" }],
      details: { run: { runId: "run-1", state: "running", elapsedLabel: "2s", tasks: [{ label: "audit-live-ads", state: "running" }] } },
    }, { isError: false, isPartial: false });
    store.sealOpenBurst(); // assistant emitted prose between turns

    // Burst 1 shows a compact single line (no duplicate inline bordered box).
    const burst1WhileRunning = store.renderForToolCall("d1", 90, theme).map(stripAnsi).join("\n");
    expect(burst1WhileRunning).not.toContain("╭── Subagents");
    expect(burst1WhileRunning).toContain("Subagent audit-live-ads");

    // Turn 2: standalone status poll in a new burst -> no stray standalone poll entry or bordered card.
    const inv2 = vi.fn();
    store.registerCall("h1", "ultraterm_hub", { action: "status", runId: "run-1" }, "/repo", {
      argsComplete: true,
      executionStarted: true,
      invalidate: inv2,
      fallbackRenderers: subRenderers,
    });
    store.applyResult("h1", {
      content: [{ type: "text", text: "Still running" }],
      details: { action: "status", run: { runId: "run-1", state: "running", elapsedLabel: "2m 14s", tasks: [{ label: "audit-live-ads", state: "running" }] } },
    }, { isError: false, isPartial: false });
    store.sealOpenBurst();

    expect(inv1).toHaveBeenCalled();
    expect(store.renderForToolCall("d1", 90, theme).map(stripAnsi).join("\n")).not.toContain("╭── Subagents");
    expect(store.renderForToolCall("h1", 90, theme)).toEqual([]);

    // Background completion notice settles run-1 -> Burst 2 stays hidden and Burst 1 shows done!
    store.applySubagentCompletionDetails({
      runs: [{ runId: "run-1", state: "done", tasks: [{ label: "audit-live-ads", state: "done" }] }],
    });
    expect(inv2).toHaveBeenCalled();
    expect(store.renderForToolCall("h1", 90, theme)).toEqual([]);
    expect(store.renderForToolCall("d1", 90, theme).map(stripAnsi).join("\n")).toContain("Subagent audit-live-ads · done");
  });

  it("stacks failed and running subagent dispatches cleanly in one collapsed burst with error line and no duplicate inline card", () => {
    const store = new ToolBurstStore(true);
    const theme = { fg: (_t: string, s: string) => s, bold: (s: string) => s } as any;
    const subRenderers = {
      renderShell: "self" as const,
      renderCall: () => ({ render: () => ["╭── Subagents · starting ──╮"], invalidate() {} }),
      renderResult: (res: any, opts: { expanded?: boolean }) => ({
        render: () => {
          const run = res?.details?.run;
          return [
            "╭──────────────────────────────────────────────╮",
            `│ · Subagents · ${run?.state ?? "running"} · exp=${Boolean(opts?.expanded)}`,
            "╰──────────────────────────────────────────────╯",
          ];
        },
        invalidate() {},
      }),
    };

    // Regular exploration + bash steps
    store.registerCall("r1", "read", { path: "/repo/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("r1", { content: [{ type: "text", text: "a" }] }, { isError: false, isPartial: false });
    store.registerCall("b1", "bash", { command: "git status" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("b1", { content: [{ type: "text", text: "clean" }] }, { isError: false, isPartial: false });

    // Failed subagent dispatch (validation error)
    store.registerCall("d-fail", "ultraterm_subagents", { goal: "bad", tasks: [] }, "/repo", {
      argsComplete: true,
      executionStarted: true,
      fallbackRenderers: subRenderers,
    });
    store.applyResult("d-fail", {
      content: [{ type: "text", text: "Dispatch validation failed: tasks must be non-empty" }],
      isError: true,
    }, { isError: true, isPartial: false });

    // Successful background subagent dispatch (2 running workers shown in the pinned subagents pane)
    store.registerCall("d-ok", "ultraterm_subagents", {
      goal: "parallel work",
      background: true,
      tasks: [{ label: "ultraterm-browser-slot" }, { label: "overseer-browser-utp" }],
    }, "/repo", {
      argsComplete: true,
      executionStarted: true,
      fallbackRenderers: subRenderers,
    });
    store.applyResult("d-ok", {
      content: [{ type: "text", text: "Started" }],
      details: {
        run: {
          runId: "run-parallel",
          state: "running",
          tasks: [
            { label: "ultraterm-browser-slot", state: "running" },
            { label: "overseer-browser-utp", state: "running" },
          ],
        },
      },
    }, { isError: false, isPartial: false });

    // Routine status poll for the same run stacks silently without inflating subagent count or adding a card.
    store.registerCall("h-poll", "ultraterm_hub", { action: "status", runId: "run-parallel" }, "/repo", {
      argsComplete: true,
      executionStarted: true,
      fallbackRenderers: subRenderers,
    });
    store.applyResult("h-poll", {
      content: [{ type: "text", text: "Running" }],
      details: {
        action: "status",
        run: {
          runId: "run-parallel",
          state: "running",
          tasks: [
            { label: "ultraterm-browser-slot", state: "running" },
            { label: "overseer-browser-utp", state: "running" },
          ],
        },
      },
    }, { isError: false, isPartial: false });

    const collapsed = store.renderForToolCall("h-poll", 100, theme).map(stripAnsi).join("\n");
    expect(collapsed).toContain("4 steps");
    expect(collapsed).toContain("1 failed");
    expect(collapsed).toContain("2 subagents");
    expect(collapsed).toContain("! ultraterm_subagents: Dispatch validation failed: tasks must be non-empty");
    expect(collapsed).not.toContain("╭");
    expect(collapsed).not.toContain("· Subagents · running");

    // Ctrl+O global expand still renders full subagent details.
    store.setGlobalExpanded(true);
    store.registerCall("h-poll", "ultraterm_hub", { action: "status", runId: "run-parallel" }, "/repo", {
      expanded: true,
      fallbackRenderers: subRenderers,
    });
    const expanded = store.renderForToolCall("h-poll", 100, theme).map(stripAnsi).join("\n");
    expect(expanded).toContain("· Subagents · running · exp=true");
  });

  it("never recurses infinitely when Pi ToolExecutionComponent.invalidate() synchronously re-runs registerCall/applyResult across bursts", () => {
    const store = new ToolBurstStore(true);
    const theme = { fg: (_t: string, s: string) => s, bold: (s: string) => s } as any;
    const d1Args = { goal: "audit", background: true, tasks: [{ label: "worker-1" }] };
    const d1Result = {
      content: [{ type: "text", text: "Started" }],
      details: { run: { runId: "run-loop", state: "running", tasks: [{ label: "worker-1", state: "running" }] } },
    };
    const h1Args = { action: "status", runId: "run-loop" };
    const h1Result = {
      content: [{ type: "text", text: "Done" }],
      details: { action: "status", run: { runId: "run-loop", state: "done", tasks: [{ label: "worker-1", state: "done" }] } },
    };

    let d1Invalidations = 0;
    let h1Invalidations = 0;
    // Simulate Pi's ToolExecutionComponent.invalidate() -> updateDisplay() -> renderCall() + renderResult().
    const d1Invalidate = () => {
      d1Invalidations += 1;
      if (d1Invalidations > 20) throw new Error("infinite invalidation loop on d1");
      store.registerCall("d1", "ultraterm_subagents", d1Args, "/repo", {
        argsComplete: true,
        executionStarted: true,
        invalidate: d1Invalidate,
      });
      store.applyResult("d1", d1Result, { isError: false, isPartial: false });
    };
    const h1Invalidate = () => {
      h1Invalidations += 1;
      if (h1Invalidations > 20) throw new Error("infinite invalidation loop on h1");
      store.registerCall("h1", "ultraterm_hub", h1Args, "/repo", {
        argsComplete: true,
        executionStarted: true,
        invalidate: h1Invalidate,
      });
      store.applyResult("h1", h1Result, { isError: false, isPartial: false });
    };

    // Turn 1: background dispatch returns state=running.
    store.registerCall("d1", "ultraterm_subagents", d1Args, "/repo", {
      argsComplete: true,
      executionStarted: true,
      invalidate: d1Invalidate,
    });
    store.applyResult("d1", d1Result, { isError: false, isPartial: false });
    store.sealOpenBurst();

    // Background completion notice settles run-loop -> triggers d1Invalidate synchronously.
    store.applySubagentCompletionDetails({
      runs: [{ runId: "run-loop", state: "done", tasks: [{ label: "worker-1", state: "done" }] }],
    });

    // Turn 2: hub status arrives with state=done -> triggers d1Invalidate synchronously without ping-ponging back.
    store.registerCall("h1", "ultraterm_hub", h1Args, "/repo", {
      argsComplete: true,
      executionStarted: true,
      invalidate: h1Invalidate,
    });
    store.applyResult("h1", h1Result, { isError: false, isPartial: false });

    // Even a later standalone re-render of d1 (historical state=running) must not regress run-loop back to running.
    d1Invalidate();

    expect(d1Invalidations).toBeLessThanOrEqual(4);
    expect(h1Invalidations).toBeLessThanOrEqual(2);
    expect(store.renderForToolCall("d1", 90, theme).map(stripAnsi).join("\n")).not.toContain("╭");
  });

  it("renders completed bursts and steps in muted gray, coloring only ✓/!/⊘ glyphs", () => {
    const store = new ToolBurstStore(true);
    const taggedTheme = {
      fg: (token: string, text: string) => `<${token}>${text}</${token}>`,
      bold: (text: string) => `<bold>${text}</bold>`,
    } as unknown as Theme;

    // Settled mixed burst with an error + write
    store.registerCall("c1", "write", { path: "/repo/out.py", content: "a\nb\nc\n" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("c1", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    store.registerCall("c2", "read", { path: "/repo/missing.txt" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("c2", { content: [{ type: "text", text: "ENOENT: no such file" }] }, { isError: true, isPartial: false });

    const failedBurst = store.renderForToolCall("c2", 240, taggedTheme).join("\n");
    expect(failedBurst).toContain("<error>!</error> <muted>2 steps</muted>");
    expect(failedBurst).toContain("<muted>1 failed</muted>");
    expect(failedBurst).toContain("<muted>1 file</muted>");
    expect(failedBurst).toContain("<muted>out.py</muted> <muted>3 lines</muted>");
    expect(failedBurst).toContain("<error>!</error> <muted>read: ENOENT: no such file</muted>");
    expect(failedBurst).not.toContain("<bold>");
    expect(failedBurst).not.toContain("<text>");
    expect(failedBurst).not.toContain("<toolDiffAdded>");

    // Settled clean burst
    store.sealOpenBurst();
    store.registerCall("c3", "read", { path: "/repo/a.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("c3", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });
    store.registerCall("c4", "read", { path: "/repo/b.ts" }, "/repo", { argsComplete: true, executionStarted: true });
    store.applyResult("c4", { content: [{ type: "text", text: "ok" }] }, { isError: false, isPartial: false });

    const cleanExplore = store.renderForToolCall("c4", 240, taggedTheme).join("\n");
    expect(cleanExplore).toContain("<success>✓</success> <muted>Explored a.ts, b.ts</muted>");
    expect(cleanExplore).not.toContain("<text>");
  });
});
