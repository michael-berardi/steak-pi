import { afterEach, describe, expect, it } from "vitest";
import {
  isHiddenThinkingOnlyLines,
  setThinkingCollapsePredicate,
  uninstallThinkingCollapse,
  wrapAssistantPrototype,
} from "../src/tui/thinking-collapse.ts";

class FakeAssistantMessage {
  hasToolCalls = false;
  hideThinkingBlock = true;
  hiddenThinkingLabel = "Thinking...";
  lines: string[] = ["", "\x1b[2m\x1b[3m Thinking...\x1b[0m"];
  setHideThinkingBlock(hide: boolean) {
    this.hideThinkingBlock = hide;
  }
  setHiddenThinkingLabel(label: string) {
    this.hiddenThinkingLabel = label;
  }
  invalidate() {}
  render(_width: number): string[] {
    return this.lines;
  }
}

describe("thinking-collapse", () => {
  afterEach(() => {
    uninstallThinkingCollapse();
    setThinkingCollapsePredicate(undefined);
  });

  it("detects hidden-thinking-only lines accurately", () => {
    expect(isHiddenThinkingOnlyLines(["", "\x1b[2m Thinking...\x1b[0m"], "Thinking...")).toBe(true);
    expect(isHiddenThinkingOnlyLines(["", " Thinking...", "Real prose"], "Thinking...")).toBe(false);
    expect(isHiddenThinkingOnlyLines(["", ""], "Thinking...")).toBe(false);
    expect(isHiddenThinkingOnlyLines([], "Thinking...")).toBe(false);
  });

  it("suppresses hidden-thinking-only tool turns while preserving text, ctrl+t, and single-block clicks", () => {
    const chatChildren: unknown[] = [];
    let active = true;
    let openBurst = false;

    setThinkingCollapsePredicate({
      isActive: () => active,
      hasOpenBurst: () => openBurst,
    });
    expect(wrapAssistantPrototype(FakeAssistantMessage.prototype as unknown as Record<PropertyKey, unknown>, () => chatChildren)).toBe(true);
    // Wrapping a second time is idempotent.
    expect(wrapAssistantPrototype(FakeAssistantMessage.prototype as unknown as Record<PropertyKey, unknown>, () => chatChildren)).toBe(true);

    // 1. Tool-only turn with hidden thinking -> suppressed!
    const toolTurn = new FakeAssistantMessage();
    toolTurn.hasToolCalls = true;
    chatChildren.push(toolTurn);
    expect(toolTurn.render(80)).toEqual([]);

    // 2. Streaming thinking right after an open burst (last chat child) -> suppressed!
    const streamingTurn = new FakeAssistantMessage();
    streamingTurn.hasToolCalls = false;
    chatChildren.push(streamingTurn);
    openBurst = true;
    expect(streamingTurn.render(80)).toEqual([]);

    // 3. No open burst + no tool calls -> preserved!
    openBurst = false;
    expect(streamingTurn.render(80)).toEqual(streamingTurn.lines);

    // 4. User toggles ctrl+t (hideThinkingBlock = false) -> preserved!
    toolTurn.setHideThinkingBlock(false);
    expect(toolTurn.render(80)).toEqual(toolTurn.lines);
    toolTurn.setHideThinkingBlock(true);

    // 5. User clicks a single thinking block so real thinking prose renders -> preserved!
    toolTurn.lines = ["", " Examining the renderer carefully..."];
    expect(toolTurn.render(80)).toEqual(toolTurn.lines);
    toolTurn.lines = ["", " Thinking..."];

    // 6. Real assistant prose alongside thinking -> preserved!
    toolTurn.lines = ["", " Thinking...", "Here is the fix."];
    expect(toolTurn.render(80)).toEqual(toolTurn.lines);
    toolTurn.lines = ["", " Thinking..."];

    // 7. `/tools verbose` disables suppression immediately.
    active = false;
    expect(toolTurn.render(80)).toEqual(toolTurn.lines);

    // 8. Uninstall restores the original prototype method cleanly.
    active = true;
    uninstallThinkingCollapse();
    expect(toolTurn.render(80)).toEqual(toolTurn.lines);
  });
});
