/**
 * Defensive suppression of repeated hidden-thinking placeholder lines ("Thinking...")
 * on tool-only assistant turns while compact tool collapsing is active.
 *
 * Pi 1.0.4's AssistantMessageComponent emits `Spacer(1)` + `Text(hiddenThinkingLabel)`
 * for every assistant message containing a thinking block when `hideThinkingBlock` is on,
 * even when that message only invokes tools. Across a 30-step tool loop this adds 60+
 * lines of repeated `Thinking...` rows above/between collapsed tool stacks.
 *
 * This module wraps `AssistantMessageComponent.prototype.render` at most once (guarded by
 * a Symbol) and inspects only the rendered output:
 * - If every rendered line (ANSI-stripped) is empty or equals `hiddenThinkingLabel`, AND
 *   either `hasToolCalls === true` or the component sits immediately after an open burst
 *   as the last chat child (streaming thinking between tools), return `[]`.
 * - Whenever the user toggles thinking visible (`ctrl+t`), clicks an individual thinking
 *   block, switches to `/tools verbose`, or any unexpected shape/error occurs, Pi's own
 *   output is returned untouched.
 */

import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";

const WRAP_SYMBOL = Symbol.for("steak-pi.compact-thinking-wrap.v1");
const STATE_SYMBOL = Symbol.for("steak-pi.compact-thinking-state.v1");

interface AssistantLike extends Component {
  hasToolCalls?: unknown;
  hideThinkingBlock?: unknown;
  hiddenThinkingLabel?: unknown;
  setHideThinkingBlock?: unknown;
  setHiddenThinkingLabel?: unknown;
}

interface ContainerLike {
  children?: unknown[];
  requestRender?: () => void;
}

export interface ThinkingCollapsePredicate {
  isActive(): boolean;
  hasOpenBurst(): boolean;
}

interface SharedThinkingState {
  tui?: ContainerLike;
  predicate?: ThinkingCollapsePredicate;
  patchedProto?: Record<PropertyKey, unknown>;
  originalRender?: (this: AssistantLike, width: number) => string[];
}

const sharedGlobal = globalThis as typeof globalThis & { [STATE_SYMBOL]?: SharedThinkingState };

function getState(): SharedThinkingState {
  sharedGlobal[STATE_SYMBOL] ??= {};
  return sharedGlobal[STATE_SYMBOL]!;
}

function isAssistantMessageComponent(value: unknown): value is AssistantLike {
  if (!value || typeof value !== "object") return false;
  const candidate = value as AssistantLike;
  return (
    typeof candidate.render === "function" &&
    typeof candidate.setHideThinkingBlock === "function" &&
    typeof candidate.setHiddenThinkingLabel === "function" &&
    "hasToolCalls" in candidate
  );
}

/** Locate Pi's chatContainer (depth <= 2 under tui.children) and any AssistantMessageComponent inside it. */
function findChatContext(root: ContainerLike | undefined): {
  chatChildren?: unknown[];
  sample?: AssistantLike;
} {
  if (!root || !Array.isArray(root.children)) return {};
  for (const child of root.children) {
    if (isAssistantMessageComponent(child)) {
      return { chatChildren: root.children, sample: child };
    }
    const container = child as ContainerLike | undefined;
    if (!container || !Array.isArray(container.children)) continue;
    for (const grand of container.children) {
      if (isAssistantMessageComponent(grand)) {
        return { chatChildren: container.children, sample: grand };
      }
      const nested = grand as ContainerLike | undefined;
      if (!nested || !Array.isArray(nested.children)) continue;
      for (const item of nested.children) {
        if (isAssistantMessageComponent(item)) {
          return { chatChildren: nested.children, sample: item };
        }
      }
    }
  }
  return {};
}

/** Pure output classifier: true iff every line is blank or matches the hidden-thinking label. */
export function isHiddenThinkingOnlyLines(lines: readonly string[], label: string): boolean {
  if (lines.length === 0) return false;
  const expected = label.trim();
  if (!expected) return false;
  let sawLabel = false;
  for (const raw of lines) {
    const plain = stripTerminalSequences(raw).trim();
    if (!plain) continue;
    if (plain !== expected) return false;
    sawLabel = true;
  }
  return sawLabel;
}

/** Record the live Pi TUI instance (called by statusline when header/footer mounts). */
export function registerActiveTui(tui: unknown): void {
  const state = getState();
  state.tui = tui && typeof tui === "object" ? (tui as ContainerLike) : undefined;
}

/** Register the active compact-tools predicate. */
export function setThinkingCollapsePredicate(predicate: ThinkingCollapsePredicate | undefined): void {
  getState().predicate = predicate;
}

/**
 * Wrap a specific AssistantMessageComponent prototype once.
 * Exported directly so unit tests can exercise wrapping/unwrapping cleanly without a full Pi runtime.
 */
export function wrapAssistantPrototype(
  proto: Record<PropertyKey, unknown>,
  getChatChildren: () => unknown[] | undefined,
): boolean {
  const state = getState();
  if (proto[WRAP_SYMBOL]) return true;
  const original = proto.render;
  if (typeof original !== "function") return false;

  const wrapped = function (this: AssistantLike, width: number): string[] {
    const lines = (original as (this: AssistantLike, width: number) => string[]).call(this, width);
    try {
      const predicate = state.predicate;
      if (!predicate || !predicate.isActive()) return lines;
      if (this.hideThinkingBlock === false) return lines;
      const label = typeof this.hiddenThinkingLabel === "string"
        ? this.hiddenThinkingLabel
        : "Thinking...";
      if (!isHiddenThinkingOnlyLines(lines, label)) return lines;

      if (this.hasToolCalls === true) return [];

      if (predicate.hasOpenBurst()) {
        const children = getChatChildren();
        if (Array.isArray(children) && children.length > 0 && children[children.length - 1] === this) {
          return [];
        }
      }
      return lines;
    } catch {
      return lines;
    }
  };

  proto[WRAP_SYMBOL] = true;
  proto.render = wrapped;
  state.patchedProto = proto;
  state.originalRender = original as (this: AssistantLike, width: number) => string[];
  return true;
}

/** Directly wrap an imported AssistantMessageComponent prototype (works even without the companion header). */
export function installThinkingCollapseForPrototype(proto: unknown): boolean {
  const state = getState();
  if (state.patchedProto?.[WRAP_SYMBOL]) return true;
  if (!state.predicate?.isActive()) return false;
  if (!proto || typeof proto !== "object") return false;
  return wrapAssistantPrototype(
    proto as Record<PropertyKey, unknown>,
    () => findChatContext(state.tui).chatChildren,
  );
}

/** Lazily discover AssistantMessageComponent from the active TUI and wrap its prototype once. O(1) after wrap. */
export function ensureThinkingCollapseInstalled(): boolean {
  const state = getState();
  if (state.patchedProto?.[WRAP_SYMBOL]) return true;
  if (!state.predicate?.isActive()) return false;
  const { sample } = findChatContext(state.tui);
  if (!sample) return false;
  const proto = Object.getPrototypeOf(sample) as Record<PropertyKey, unknown> | null;
  if (!proto) return false;
  return wrapAssistantPrototype(proto, () => findChatContext(state.tui).chatChildren);
}

/** Restore the original AssistantMessageComponent.prototype.render cleanly. */
export function uninstallThinkingCollapse(): void {
  const state = getState();
  if (state.patchedProto && state.originalRender && state.patchedProto[WRAP_SYMBOL]) {
    state.patchedProto.render = state.originalRender;
    delete state.patchedProto[WRAP_SYMBOL];
  }
  state.patchedProto = undefined;
  state.originalRender = undefined;
}

/** Ask the active TUI to redraw after toggling thinking collapse. */
export function requestActiveTuiRender(): void {
  getState().tui?.requestRender?.();
}
