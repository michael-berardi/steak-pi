/**
 * Contextual tool-call stacking, collapsing, and rendering for Steak Pi.
 *
 * Architecture:
 * - State is driven by Pi's lifecycle events and session branch history, keyed by
 *   `toolCallId`. Renderers read state rather than deriving topology from render order.
 * - Within each uninterrupted burst `[T1..Tn]`, `T1..T(n-1)` always return `[]`
 *   (zero lines, zero blank spacers via `renderShell: "self"`). Only the anchor
 *   (`Tn`, the last call in assistant message order) renders the collapsed,
 *   click-expanded, or ctrl+o-expanded burst.
 * - When `T(n+1)` joins an open burst, only `Tn` transitions to `[]` and `T(n+1)`
 *   takes over as anchor. Earlier members `T1..T(n-1)` never mutate again, keeping
 *   TuiMainScreen's `firstChanged >= prevViewportTop` invariant intact across
 *   long (100+ tool) bursts with zero full-screen scrollback wipes.
 * - Every line is clamped strictly to `visibleWidth(line) <= width` and uses only
 *   semantic Pi theme tokens (theme-neutral across dark, light, OLED, and all
 *   UltraTerm host themes).
 */

import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
type ToolRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
import { getCapabilities, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import {
  extractResultText,
  formatShortPath,
  resultHasImages,
  sanitizeInline,
  summarizeToolStep,
  type TodoSnapshot,
  type ToolStepSummary,
} from "./tool-summary.ts";

export interface ToolPalette {
  accent(text: string): string;
  text(text: string): string;
  muted(text: string): string;
  dim(text: string): string;
  success(text: string): string;
  warning(text: string): string;
  error(text: string): string;
  bold(text: string): string;
  diffAdded(text: string): string;
  diffRemoved(text: string): string;
}

export const plainToolPalette: ToolPalette = {
  accent: (t) => t,
  text: (t) => t,
  muted: (t) => t,
  dim: (t) => t,
  success: (t) => t,
  warning: (t) => t,
  error: (t) => t,
  bold: (t) => t,
  diffAdded: (t) => t,
  diffRemoved: (t) => t,
};

export function toolPaletteFor(theme: Theme | undefined): ToolPalette {
  if (!theme) return plainToolPalette;
  const fg = (token: string, text: string): string => {
    try {
      return (theme.fg as (color: string, value: string) => string)(token, text);
    } catch {
      return text;
    }
  };
  return {
    accent: (t) => fg("accent", t),
    text: (t) => fg("text", t),
    muted: (t) => fg("muted", t),
    dim: (t) => fg("dim", t),
    success: (t) => fg("success", t),
    warning: (t) => fg("warning", t),
    error: (t) => fg("error", t),
    bold: (t) => (typeof theme.bold === "function" ? theme.bold(t) : t),
    diffAdded: (t) => fg("toolDiffAdded", t),
    diffRemoved: (t) => fg("toolDiffRemoved", t),
  };
}

export type ToolStepStatus = "preparing" | "running" | "done" | "error" | "interrupted";

export interface ToolCallRecord {
  toolCallId: string;
  toolName: string;
  burstId: number;
  args: unknown;
  argsComplete: boolean;
  executionStarted: boolean;
  startedAt?: number;
  endedAt?: number;
  result?: unknown;
  isPartial: boolean;
  isError: boolean;
  hasImages: boolean;
  expanded: boolean;
  showImages: boolean;
  cwd: string;
  status: ToolStepStatus;
  summary: ToolStepSummary;
  invalidate?: () => void;
  fallbackRenderers?: ToolRenderers;
  fallbackState: Record<string, unknown>;
  subagentRunId?: string;
  subagentRole?: "dispatch" | "poll" | "action";
}

export interface ToolBurst {
  id: number;
  version: number;
  callIds: string[];
  sealed: boolean;
  thinkingAfter: boolean;
  cacheKey?: string;
  cachedTheme?: Theme;
  cachedLines?: string[];
}

export type BurstRenderMode = "collapsed" | "click-expanded" | "global-expanded";

export interface RenderBurstOptions {
  mode: BurstRenderMode;
  now?: number;
  theme?: Theme;
  invalidateAnchor?: () => void;
}

const MAX_FALLBACK_EXPANDED_LINES = 80;
const CLICK_EXPAND_MAX_ROWS = 18;
const CLICK_EXPAND_HEAD_ROWS = 2;
const CLICK_EXPAND_TAIL_ROWS = 13;
const HUB_COALESCABLE_ACTIONS = new Set(["status", "wait", "inbox"]);
export const QUIET_HUB_ACTIONS = new Set(["routes", "record-outcome", "diagnose", "list"]);

export function isQuietHubAction(action: unknown): boolean {
  return QUIET_HUB_ACTIONS.has(sanitizeInline(action).toLowerCase());
}

export function isSubagentTool(toolName: string): boolean {
  return toolName === "ultraterm_subagents" || toolName === "ultraterm_hub";
}

function classifySubagentRole(toolName: string, args: unknown): "dispatch" | "poll" | "action" {
  if (toolName === "ultraterm_subagents") return "dispatch";
  const action = sanitizeInline(asRecord(args).action).toLowerCase();
  if (action === "resume") return "dispatch";
  if (action === "status" || action === "wait" || action === "list" || action === "inbox") return "poll";
  return "action";
}

function extractSubagentRunId(args: unknown, result?: unknown): string | undefined {
  const details = asRecord(asRecord(result).details);
  const run = asRecord(details.run);
  const fromResult = sanitizeInline(run.runId ?? run.id);
  if (fromResult) return fromResult;
  const fromArgs = sanitizeInline(asRecord(args).runId);
  return fromArgs || undefined;
}

function extractSubagentRunState(result: unknown): string | undefined {
  const run = asRecord(asRecord(asRecord(result).details).run);
  const state = sanitizeInline(run.state).toLowerCase();
  return state || undefined;
}

function hasSubagentRunView(result: unknown): boolean {
  const run = asRecord(asRecord(asRecord(result).details).run);
  return Array.isArray(run.tasks) && Boolean(run.runId || run.id);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function clampLine(line: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(line) <= width) return line;
  return truncateToWidth(line, width, "…");
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 2) return "";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `${minutes}m${rem > 0 ? ` ${rem}s` : ""}`;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Right-align an optional muted hint (like `ctrl+o`) on a line when there is generous room. */
function withRightHint(left: string, hint: string, width: number, palette: ToolPalette): string {
  if (!hint || width < 68) return clampLine(left, width);
  const styledHint = palette.dim(hint);
  const hintW = visibleWidth(styledHint);
  const leftW = visibleWidth(left);
  const minGap = 2;
  const targetWidth = Math.max(1, width - 1);
  if (leftW + minGap + hintW <= targetWidth) {
    return `${left}${" ".repeat(targetWidth - leftW - hintW)}${styledHint}`;
  }
  return clampLine(left, width);
}

interface AggregatedFile {
  label: string;
  added: number;
  removed: number;
  linesWritten: number;
  isNewOrWrite: boolean;
  editCount: number;
}

interface BurstStats {
  total: number;
  files: AggregatedFile[];
  commands: number;
  reads: number;
  searches: number;
  listings: number;
  explores: number;
  otherTools: number;
  todos: number;
  subagents: number;
  unresolvedFailures: ToolCallRecord[];
  recoveredCount: number;
  interruptedCount: number;
  activeCalls: ToolCallRecord[];
  gitMilestones: string[];
  notableOutcome?: string;
  notableCommand?: { target: string; outcome: string };
  latestTodo?: TodoSnapshot;
  pureExploration: boolean;
  readTargets: string[];
}

/** Compute contextual aggregates for a burst (file dedup, recovery detection, outcomes). */
export function analyzeBurst(calls: readonly ToolCallRecord[]): BurstStats {
  const fileMap = new Map<string, AggregatedFile>();
  const latestPassByKey = new Map<string, number>();

  // First pass: find the last passing index of every normalized bash command for recovery detection.
  calls.forEach((call, index) => {
    if (call.status === "done" && !call.summary.isFailure && call.summary.commandKey) {
      latestPassByKey.set(call.summary.commandKey, index);
    }
  });

  let commands = 0;
  let reads = 0;
  let searches = 0;
  let listings = 0;
  let explores = 0;
  let otherTools = 0;
  let todos = 0;
  let subagents = 0;
  let recoveredCount = 0;
  let interruptedCount = 0;
  const unresolvedFailures: ToolCallRecord[] = [];
  const activeCalls: ToolCallRecord[] = [];
  const gitMilestones: string[] = [];
  const readTargets: string[] = [];
  let notableOutcome: string | undefined;
  let notableCommand: { target: string; outcome: string } | undefined;
  let latestTodo: TodoSnapshot | undefined;

  calls.forEach((call, index) => {
    const s = call.summary;
    if (call.status === "preparing" || call.status === "running") {
      activeCalls.push(call);
    } else if (call.status === "interrupted") {
      interruptedCount += 1;
    } else if (s.isFailure) {
      const recovered = Boolean(s.commandKey && (latestPassByKey.get(s.commandKey) ?? -1) > index);
      if (recovered) recoveredCount += 1;
      else unresolvedFailures.push(call);
    }

    if (s.mutatedFile && s.filePath) {
      const key = s.filePath;
      const existing = fileMap.get(key);
      if (existing) {
        if (s.isNewOrWrite) {
          // A full file write supersedes any earlier diffs in the same burst.
          existing.added = 0;
          existing.removed = 0;
          existing.linesWritten = s.linesWritten;
          existing.isNewOrWrite = true;
        } else {
          existing.added += s.diffAdded;
          existing.removed += s.diffRemoved;
          if (existing.isNewOrWrite && existing.linesWritten > 0) {
            existing.linesWritten = Math.max(0, existing.linesWritten + s.diffAdded - s.diffRemoved);
          }
        }
        existing.editCount += 1;
      } else {
        fileMap.set(key, {
          label: s.fileLabel || formatShortPath(s.filePath, call.cwd, 32),
          added: s.diffAdded,
          removed: s.diffRemoved,
          linesWritten: s.linesWritten,
          isNewOrWrite: s.isNewOrWrite,
          editCount: 1,
        });
      }
    }

    if (s.category === "explore") {
      explores += 1;
      if (s.toolName === "read") {
        reads += 1;
        if (s.target) readTargets.push(s.target);
      } else if (s.toolName === "grep" || s.toolName === "find") {
        searches += 1;
      } else if (s.toolName === "ls") {
        listings += 1;
      }
    } else if (s.category === "command") {
      commands += 1;
    } else if (s.category === "todo") {
      todos += 1;
      if (s.todo) latestTodo = s.todo;
    } else if (s.category === "subagent") {
      subagents += 1;
    } else if (s.category === "mcp" || s.category === "other") {
      otherTools += 1;
    }

    if (s.gitMilestone && !gitMilestones.includes(s.gitMilestone)) {
      gitMilestones.push(s.gitMilestone);
    }
    if (call.status === "done" && !s.isFailure && s.outcome && s.category === "command") {
      if (/\bpassed\b/i.test(s.outcome)) {
        notableCommand = { target: s.target, outcome: s.outcome };
        notableOutcome = `${s.target} · ${s.outcome}`;
      }
    }
  });

  const files = [...fileMap.values()];
  const pureExploration =
    calls.length > 0 &&
    files.length === 0 &&
    commands === 0 &&
    todos === 0 &&
    subagents === 0 &&
    otherTools === 0 &&
    unresolvedFailures.length === 0 &&
    interruptedCount === 0 &&
    gitMilestones.length === 0 &&
    activeCalls.length === 0 &&
    calls.every((c) => c.summary.category === "explore");

  return {
    total: calls.length,
    files,
    commands,
    reads,
    searches,
    listings,
    explores,
    otherTools,
    todos,
    subagents,
    unresolvedFailures,
    recoveredCount,
    interruptedCount,
    activeCalls,
    gitMilestones,
    notableOutcome,
    notableCommand,
    latestTodo,
    pureExploration,
    readTargets,
  };
}

function formatDiffBadge(added: number, removed: number, palette: ToolPalette, muted = false): string {
  const parts: string[] = [];
  if (added > 0) parts.push(muted ? palette.muted(`+${added}`) : palette.diffAdded(`+${added}`));
  if (removed > 0) parts.push(muted ? palette.muted(`-${removed}`) : palette.diffRemoved(`-${removed}`));
  return parts.join(" ");
}

/** Format a single tool call when it is the only call in its burst (collapsed). */
function renderSingleCollapsed(
  call: ToolCallRecord,
  width: number,
  palette: ToolPalette,
  now: number,
  thinkingAfter: boolean,
): string[] {
  const s = call.summary;
  const pad = " ";

  if (call.status === "preparing") {
    const label = s.target && s.target !== "…" && s.target !== "."
      ? `${s.activeVerb} ${s.target}…`
      : `${s.activeVerb}…`;
    return [clampLine(`${pad}${palette.accent("◆")} ${palette.muted(label)}`, width)];
  }

  if (call.status === "running") {
    const elapsed = call.startedAt !== undefined ? formatElapsed(now - call.startedAt) : "";
    const suffix = elapsed ? ` ${palette.dim(elapsed)}` : "";
    const line = `${pad}${palette.accent("◆")} ${palette.text(s.activeVerb)} ${palette.muted(s.target)}${suffix}`;
    return [clampLine(line, width)];
  }

  if (call.status === "interrupted") {
    return [clampLine(`${pad}${palette.warning("⊘")} ${palette.muted(`Interrupted ${s.verb} ${s.target}`)}`, width)];
  }

  if (s.isFailure) {
    const head = thinkingAfter
      ? `${pad}${palette.accent("◆")} ${palette.bold(palette.text("Thinking"))} ${palette.dim("·")} ${palette.error("!")} ${palette.muted(`${s.verb} ${s.target}`)}`
      : `${pad}${palette.error("!")} ${palette.muted(`${s.verb} ${s.target}`)}`;
    const lines = [withRightHint(head, "ctrl+o", width, palette)];
    if (s.errorLine) {
      lines.push(clampLine(`${pad}  ${palette.dim("└")} ${palette.muted(s.errorLine)}`, width));
    }
    return lines;
  }

  // Settled success
  const settled = !thinkingAfter;
  let tail = "";
  if (s.category === "edit" && (s.diffAdded > 0 || s.diffRemoved > 0)) {
    tail = ` ${formatDiffBadge(s.diffAdded, s.diffRemoved, palette, settled)}`;
  } else if (s.category === "write" && s.linesWritten > 0) {
    const written = plural(s.linesWritten, "line");
    tail = ` ${settled ? palette.muted(written) : palette.diffAdded(written)}`;
  } else if (s.outcome) {
    tail = ` ${palette.dim("·")} ${palette.muted(s.outcome)}`;
  }

  if (thinkingAfter) {
    const head = `${pad}${palette.accent("◆")} ${palette.bold(palette.text("Thinking"))} ${palette.dim("·")} ${palette.muted(s.verb)} ${palette.muted(s.target)}${tail}`;
    const showHint = s.category === "command" || s.category === "edit" || s.category === "write" || s.category === "mcp" || s.category === "subagent";
    return [withRightHint(head, showHint ? "ctrl+o" : "", width, palette)];
  }

  const head = `${pad}${palette.success("✓")} ${palette.muted(`${s.verb} ${s.target}`)}${tail}`;
  const showHint = s.category === "command" || s.category === "edit" || s.category === "write" || s.category === "mcp" || s.category === "subagent";
  return [withRightHint(head, showHint ? "ctrl+o" : "", width, palette)];
}

type BurstPhase = "settled" | "running" | "thinking";

/** Detect a homogeneous single-category burst so we never emit tautologies like "14 steps · 14 commands". */
function homogeneousLabel(stats: BurstStats): { kind: "commands" | "explores" | "subagents" | "other"; text: string } | undefined {
  if (stats.files.length > 0 || stats.todos > 0) return undefined;
  if (stats.subagents === stats.total && stats.commands === 0 && stats.explores === 0 && stats.otherTools === 0) {
    return { kind: "subagents", text: plural(stats.subagents, "subagent") };
  }
  if (stats.subagents > 0) return undefined;
  if (stats.commands === stats.total && stats.explores === 0 && stats.otherTools === 0) {
    return { kind: "commands", text: plural(stats.commands, "command") };
  }
  if (stats.explores === stats.total && stats.commands === 0 && stats.otherTools === 0) {
    return { kind: "explores", text: stats.reads === stats.explores ? plural(stats.reads, "read") : `${stats.explores} explored` };
  }
  if (stats.otherTools === stats.total && stats.commands === 0 && stats.explores === 0) {
    return { kind: "other", text: plural(stats.otherTools, "tool") };
  }
  return undefined;
}

/** Build the header tokens for a multi-call burst with priority trimming for narrow panes. */
function buildHeaderParts(stats: BurstStats, palette: ToolPalette, width: number, phase: BurstPhase): string {
  const pad = " ";
  const isActive = phase !== "settled";
  const singleKind = homogeneousLabel(stats);
  const settledLeadText = singleKind ? singleKind.text : plural(stats.total, "step");
  const lead = phase === "thinking"
    ? `${pad}${palette.accent("◆")} ${palette.bold(palette.text("Thinking"))}`
    : phase === "running"
      ? `${pad}${palette.accent("◆")} ${palette.bold(palette.text("Working"))}`
      : stats.unresolvedFailures.length > 0
        ? `${pad}${palette.error("!")} ${palette.muted(settledLeadText)}`
        : stats.interruptedCount > 0
          ? `${pad}${palette.warning("⊘")} ${palette.muted(settledLeadText)}`
          : `${pad}${palette.success("✓")} ${palette.muted(settledLeadText)}`;

  // Priority order (highest stays longest on narrow panes):
  // 1. files changed, 2. git milestones, 3. failures, 4. commands, 5. steps (if active & mixed), 6. exploration/other/recovered.
  const prioritized: Array<{ priority: number; text: string }> = [];
  if (isActive && !singleKind) {
    prioritized.push({ priority: 4, text: palette.muted(plural(stats.total, "step")) });
  }
  if (stats.files.length > 0) {
    const filesText = plural(stats.files.length, "file");
    prioritized.push({ priority: 1, text: isActive ? palette.text(filesText) : palette.muted(filesText) });
  }
  for (const milestone of stats.gitMilestones.slice(0, 2)) {
    prioritized.push({ priority: 1, text: palette.muted(milestone) });
  }
  if (stats.unresolvedFailures.length > 0) {
    const failedText = `${stats.unresolvedFailures.length} failed`;
    prioritized.push({ priority: 2, text: isActive ? palette.error(failedText) : palette.muted(failedText) });
  } else if (stats.recoveredCount > 0) {
    prioritized.push({ priority: 6, text: palette.dim(`${stats.recoveredCount} recovered`) });
  }
  if (stats.subagents > 0 && (isActive || singleKind?.kind !== "subagents")) {
    prioritized.push({ priority: 2, text: palette.muted(plural(stats.subagents, "subagent")) });
  }
  if (stats.commands > 0 && (isActive || singleKind?.kind !== "commands")) {
    prioritized.push({ priority: 3, text: palette.muted(plural(stats.commands, "command")) });
  }
  if (stats.explores > 0 && (isActive || singleKind?.kind !== "explores")) {
    prioritized.push({ priority: 5, text: palette.muted(stats.reads === stats.explores ? plural(stats.reads, "read") : `${stats.explores} explored`) });
  }
  if (stats.otherTools > 0 && (isActive || singleKind?.kind !== "other")) {
    prioritized.push({ priority: 5, text: palette.muted(plural(stats.otherTools, "tool")) });
  }

  // Keep segments in semantic display order, dropping lowest-priority ones first if narrow.
  const sep = ` ${palette.dim("·")} `;
  let active = prioritized.map((item, idx) => ({ ...item, idx }));
  const assemble = (items: typeof active): string => {
    const ordered = [...items].sort((a, b) => a.idx - b.idx);
    return ordered.length > 0 ? `${lead}${sep}${ordered.map((x) => x.text).join(sep)}` : lead;
  };

  let header = assemble(active);
  const budget = Math.max(12, width);
  while (active.length > 1 && visibleWidth(header) > budget) {
    // Drop the item with largest priority number (lowest importance); tie-break from the end.
    let dropPos = 0;
    for (let i = 1; i < active.length; i += 1) {
      if (active[i].priority >= active[dropPos].priority) dropPos = i;
    }
    active = active.filter((_, i) => i !== dropPos);
    header = assemble(active);
  }
  return header;
}

/** Format deduplicated mutated files into one concise detail row. */
function formatMutatedFilesRow(files: readonly AggregatedFile[], budget: number, palette: ToolPalette, settled = false): string {
  const sep = ` ${palette.dim("·")} `;
  const rendered: string[] = [];
  let used = 0;

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const remaining = files.length - i - 1;
    const visibleSlots = Math.min(files.length, 3);
    const perFileBudget = Math.max(16, Math.min(48, Math.floor((budget - visibleSlots * 10) / visibleSlots)));
    const label = formatShortPath(file.label, "", perFileBudget);
    let badge = "";
    if (file.isNewOrWrite && file.linesWritten > 0) {
      const written = plural(file.linesWritten, "line");
      badge = ` ${settled ? palette.muted(written) : palette.diffAdded(written)}`;
    } else if (file.added > 0 || file.removed > 0) {
      badge = ` ${formatDiffBadge(file.added, file.removed, palette, settled)}`;
    } else if (file.editCount > 1) {
      badge = ` ${palette.dim(`×${file.editCount}`)}`;
    }
    const piece = `${settled ? palette.muted(label) : palette.text(label)}${badge}`;
    const pieceW = visibleWidth(piece);
    const sepW = rendered.length > 0 ? 3 : 0;
    const moreText = (count: number) => `… ${count} more`;
    const moreReserve = remaining > 0 ? 3 + visibleWidth(moreText(remaining)) : 0;
    if (rendered.length > 0 && used + sepW + pieceW + moreReserve > budget) {
      rendered.push(palette.dim(moreText(files.length - i)));
      break;
    }
    rendered.push(piece);
    used += sepW + pieceW;
  }

  return rendered.join(sep);
}

/** Render a pure-exploration burst as a single crisp line. */
function renderPureExploration(stats: BurstStats, width: number, palette: ToolPalette): string[] {
  const pad = " ";
  const uniqueReads = [...new Set(stats.readTargets.map((t) => t.split("/").pop() || t))];
  let body: string;
  if (stats.reads === stats.total && uniqueReads.length >= 1 && uniqueReads.length <= 3 && width >= 54) {
    body = palette.muted(`Explored ${uniqueReads.join(", ")}`);
  } else {
    const parts: string[] = [];
    if (stats.reads > 0) parts.push(plural(stats.reads, "file"));
    if (stats.searches > 0) parts.push(plural(stats.searches, "search", "searches"));
    if (stats.listings > 0) parts.push(plural(stats.listings, "listing"));
    const otherExplores = stats.explores - stats.reads - stats.searches - stats.listings;
    if (otherExplores > 0) parts.push(plural(otherExplores, "check"));
    body = palette.muted(`Explored ${parts.join(" · ") || plural(stats.total, "step")}`);
  }
  const line = `${pad}${palette.success("✓")} ${body}`;
  return [withRightHint(line, "ctrl+o", width, palette)];
}

/** Render a collapsed burst (1–3 lines total). */
function renderCollapsedBurst(
  calls: readonly ToolCallRecord[],
  thinkingAfter: boolean,
  width: number,
  palette: ToolPalette,
  now: number,
): string[] {
  if (calls.length === 0) return [];
  if (calls.length === 1) {
    return renderSingleCollapsed(calls[0], width, palette, now, thinkingAfter);
  }

  const stats = analyzeBurst(calls);
  const phase: BurstPhase = stats.activeCalls.length > 0 ? "running" : thinkingAfter ? "thinking" : "settled";

  if (stats.pureExploration && phase === "settled") {
    return renderPureExploration(stats, width, palette);
  }

  const pad = " ";
  const headerRaw = buildHeaderParts(stats, palette, width - (width >= 68 ? 8 : 0), phase);
  const header = withRightHint(headerRaw, "ctrl+o", width, palette);
  const details: string[] = [];
  const detailBudget = Math.max(10, width - 6);

  // Detail slot 1: deduplicated files modified.
  if (stats.files.length > 0) {
    details.push(formatMutatedFilesRow(stats.files, detailBudget, palette, phase === "settled"));
  }

  // Detail slot 2: highest-signal current or final status (at most 2 detail lines total).
  if (stats.activeCalls.length > 0) {
    const primary = stats.activeCalls[stats.activeCalls.length - 1];
    const elapsed = primary.startedAt !== undefined ? formatElapsed(now - primary.startedAt) : "";
    const more = stats.activeCalls.length > 1 ? ` ${palette.dim(`(+${stats.activeCalls.length - 1})`)}` : "";
    const suffix = elapsed ? ` ${palette.dim(elapsed)}` : "";
    const activeTarget = primary.status === "preparing"
      ? `${primary.summary.activeVerb}${primary.summary.target && primary.summary.target !== "…" ? ` ${primary.summary.target}` : ""}…`
      : `${primary.summary.activeVerb} ${primary.summary.target}`;
    details.push(`${palette.muted(activeTarget)}${suffix}${more}`);
  } else if (stats.unresolvedFailures.length > 0) {
    const latestFail = stats.unresolvedFailures[stats.unresolvedFailures.length - 1];
    const label = latestFail.toolName === "bash"
      ? truncateToWidth(latestFail.summary.target, 24, "…")
      : latestFail.toolName;
    if (latestFail.summary.errorLine) {
      details.push(`${palette.error("!")} ${palette.muted(`${label}: ${latestFail.summary.errorLine}`)}`);
    } else if (latestFail.toolName === "bash") {
      details.push(`${palette.error("!")} ${palette.muted(`${label} failed`)}`);
    } else {
      details.push(`${palette.error("!")} ${palette.muted(`${label}: ${latestFail.summary.target}`)}`);
    }
  } else if (stats.notableCommand) {
    const outcomePart = stats.notableCommand.outcome;
    const targetBudget = Math.max(16, detailBudget - visibleWidth(outcomePart) - 6);
    const targetPart = truncateToWidth(stats.notableCommand.target, targetBudget, "…");
    details.push(`${palette.success("✓")} ${palette.muted(`${targetPart} · ${outcomePart}`)}`);
  } else if (stats.notableOutcome) {
    details.push(`${palette.success("✓")} ${palette.muted(stats.notableOutcome)}`);
  } else if (stats.latestTodo && stats.latestTodo.total > 0) {
    const current = stats.latestTodo.current ? ` · ${stats.latestTodo.current}` : "";
    const todoIcon = phase === "settled" ? palette.muted("[>]") : palette.accent("[>]");
    details.push(`${todoIcon} ${palette.muted(`${stats.latestTodo.done}/${stats.latestTodo.total}${current}`)}`);
  }

  const lines = [header];
  const capped = details.slice(0, 2);
  capped.forEach((detail, idx) => {
    const branch = idx === capped.length - 1 ? "└" : "├";
    lines.push(clampLine(`${pad}  ${palette.dim(branch)} ${detail}`, width));
  });
  return lines;
}

/** Format one concise step row for click-expanded bursts. */
function renderStepRow(
  call: ToolCallRecord,
  recovered: boolean,
  branchGlyph: string,
  width: number,
  palette: ToolPalette,
  now: number,
): string {
  const s = call.summary;
  const pad = " ";
  let icon: string;
  if (call.status === "preparing" || call.status === "running") icon = palette.accent("◆");
  else if (call.status === "interrupted") icon = palette.warning("⊘");
  else if (s.isFailure && !recovered) icon = palette.error("!");
  else if (s.isFailure && recovered) icon = palette.dim("·");
  else icon = palette.success("✓");

  const isRunning = call.status === "preparing" || call.status === "running";
  let tail = "";
  if (call.status === "running" && call.startedAt !== undefined) {
    const elapsed = formatElapsed(now - call.startedAt);
    if (elapsed) tail = ` ${palette.dim(elapsed)}`;
  } else if (s.isFailure && recovered) {
    tail = ` ${palette.dim("(recovered)")}`;
  } else if (s.isFailure && s.errorLine) {
    tail = ` ${palette.dim("·")} ${palette.muted(s.errorLine)}`;
  } else if (s.category === "edit" && (s.diffAdded > 0 || s.diffRemoved > 0)) {
    tail = ` ${formatDiffBadge(s.diffAdded, s.diffRemoved, palette, !isRunning)}`;
  } else if (s.category === "write" && s.linesWritten > 0) {
    const written = plural(s.linesWritten, "line");
    tail = ` ${isRunning ? palette.diffAdded(written) : palette.muted(written)}`;
  } else if (s.outcome) {
    tail = ` ${palette.dim("·")} ${palette.muted(s.outcome)}`;
  }

  const verb = isRunning ? s.activeVerb : s.verb;
  const verbStyled = isRunning ? palette.text(verb) : palette.muted(verb);
  return clampLine(`${pad}  ${palette.dim(branchGlyph)} ${icon} ${verbStyled} ${palette.muted(s.target)}${tail}`, width);
}

/** Render click-expanded view: clean 1-line-per-step breakdown inside the anchor. */
function renderClickExpandedBurst(
  calls: readonly ToolCallRecord[],
  thinkingAfter: boolean,
  width: number,
  palette: ToolPalette,
  now: number,
): string[] {
  const stats = analyzeBurst(calls);
  const phase: BurstPhase = stats.activeCalls.length > 0 ? "running" : thinkingAfter ? "thinking" : "settled";
  const headerRaw = buildHeaderParts(stats, palette, width - (width >= 68 ? 19 : 0), phase);
  const header = withRightHint(headerRaw, "click to collapse", width, palette);
  const lines = [header];

  const latestPassByKey = new Map<string, number>();
  calls.forEach((call, idx) => {
    if (call.status === "done" && !call.summary.isFailure && call.summary.commandKey) {
      latestPassByKey.set(call.summary.commandKey, idx);
    }
  });

  const renderIdx = (idx: number, isLastRow: boolean) => {
    const call = calls[idx];
    const recovered = Boolean(
      call.summary.isFailure &&
      call.summary.commandKey &&
      (latestPassByKey.get(call.summary.commandKey) ?? -1) > idx,
    );
    lines.push(renderStepRow(call, recovered, isLastRow ? "└" : "├", width, palette, now));
  };

  if (calls.length > CLICK_EXPAND_MAX_ROWS) {
    const headCount = CLICK_EXPAND_HEAD_ROWS;
    const tailStart = calls.length - CLICK_EXPAND_TAIL_ROWS;
    for (let idx = 0; idx < headCount; idx += 1) {
      renderIdx(idx, false);
    }
    const omitted = calls.slice(headCount, tailStart);
    const omittedStats = analyzeBurst(omitted);
    const omittedParts: string[] = [];
    if (omittedStats.reads > 0) omittedParts.push(plural(omittedStats.reads, "read"));
    if (omittedStats.files.length > 0) omittedParts.push(plural(omittedStats.files.length, "file"));
    if (omittedStats.subagents > 0) omittedParts.push(plural(omittedStats.subagents, "subagent"));
    if (omittedStats.commands > 0) omittedParts.push(plural(omittedStats.commands, "command"));
    const otherExplores = omittedStats.explores - omittedStats.reads;
    if (otherExplores > 0) omittedParts.push(`${otherExplores} explored`);
    if (omittedStats.otherTools + omittedStats.todos > 0) {
      omittedParts.push(plural(omittedStats.otherTools + omittedStats.todos, "tool"));
    }
    const breakdown = omittedParts.length > 0 ? ` (${omittedParts.join(", ")})` : "";
    lines.push(clampLine(`   ${palette.dim("├")} ${palette.dim(`… ${omitted.length} more${breakdown}`)}`, width));
    for (let idx = tailStart; idx < calls.length; idx += 1) {
      renderIdx(idx, idx === calls.length - 1);
    }
  } else {
    calls.forEach((_call, idx) => {
      renderIdx(idx, idx === calls.length - 1);
    });
  }
  return lines;
}

/** Render one call's native `next()` detail renderer safely, clamped to width. */
function renderNativeDetail(
  call: ToolCallRecord,
  width: number,
  theme: Theme | undefined,
  palette: ToolPalette,
  now: number,
  invalidateAnchor?: () => void,
): string[] {
  const renderers = call.fallbackRenderers;
  const lines: string[] = [];
  if (renderers && theme) {
    const hasFinalResult = call.result !== undefined && !call.isPartial;
    // Neutralize any in-flight async edit preview from an earlier partial render so it cannot
    // overwrite the settled diff once the tool has finished on disk.
    if (hasFinalResult) {
      const stale = call.fallbackState.callComponent as { previewPending?: boolean; previewArgsKey?: unknown } | undefined;
      if (stale?.previewPending) {
        stale.previewArgsKey = undefined;
        delete call.fallbackState.callComponent;
      }
    }
    const makeCtx = (lastComponent: Component | undefined): ToolRenderContext => ({
      args: call.args,
      toolCallId: call.toolCallId,
      invalidate: invalidateAnchor ?? call.invalidate ?? (() => {}),
      lastComponent,
      state: call.fallbackState,
      cwd: call.cwd,
      executionStarted: call.executionStarted,
      // Match stock Pi on resumed/finished calls: do not kick off a disk diff preview against an
      // already-mutated file when the final result (with its real diff) is already present.
      argsComplete: hasFinalResult ? false : call.argsComplete,
      isPartial: call.isPartial,
      expanded: true,
      showImages: call.showImages,
      isError: call.isError,
    });
    try {
      // Build both call and result components before rendering either: renderers like Pi's built-in
      // `edit` renderer mutate `state.callComponent` inside `renderResult` to attach the settled diff
      // and success/error background, then return an empty result container.
      const skipCallForSettledSubagent = isSubagentTool(call.toolName) && Boolean(call.result && renderers.renderResult);
      const callComp = !skipCallForSettledSubagent && renderers.renderCall ? renderers.renderCall(call.args, theme, makeCtx(undefined)) : undefined;
      let resultComp: Component | undefined;
      if (call.result && renderers.renderResult) {
        const res = asRecord(call.result);
        resultComp = renderers.renderResult(
          { content: Array.isArray(res.content) ? res.content : [], details: res.details } as any,
          { expanded: true, isPartial: call.isPartial },
          theme,
          makeCtx(undefined),
        );
      }
      const innerWidth = Math.max(1, width - 2);
      if (callComp) {
        for (const row of callComp.render(innerWidth)) {
          lines.push(clampLine(` ${row}`, width));
        }
      }
      if (resultComp) {
        for (const row of resultComp.render(innerWidth)) {
          lines.push(clampLine(` ${row}`, width));
        }
      }
    } catch {
      lines.length = 0;
    }
  }
  if (lines.length === 0) {
    lines.push(renderStepRow(call, false, "└", width, palette, now));
    const res = asRecord(call.result);
    if (Array.isArray(res.content)) {
      const text = res.content
        .map((c) => asRecord(c))
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => String(c.text))
        .join("\n")
        .trim();
      if (text) {
        const allLines = text.split("\n");
        const shown = allLines.slice(0, MAX_FALLBACK_EXPANDED_LINES);
        for (const raw of shown) {
          lines.push(clampLine(`   ${palette.muted(sanitizeInline(raw))}`, width));
        }
        if (allLines.length > MAX_FALLBACK_EXPANDED_LINES) {
          lines.push(clampLine(`   ${palette.dim(`… (${allLines.length - MAX_FALLBACK_EXPANDED_LINES} more lines)`)}`, width));
        }
      }
    }
  }
  return lines;
}

/** Render a single live subagent box while a subagent run is actively running. */
function renderLiveSubagentCard(
  call: ToolCallRecord,
  width: number,
  theme: Theme | undefined,
  palette: ToolPalette,
  now: number,
  invalidateAnchor?: () => void,
): string[] {
  const renderers = call.fallbackRenderers;
  if (renderers && theme) {
    const makeCtx = (): ToolRenderContext => ({
      args: call.args,
      toolCallId: call.toolCallId,
      invalidate: invalidateAnchor ?? call.invalidate ?? (() => {}),
      lastComponent: undefined,
      state: call.fallbackState,
      cwd: call.cwd,
      executionStarted: call.executionStarted,
      argsComplete: call.argsComplete,
      isPartial: call.isPartial,
      expanded: false,
      showImages: call.showImages,
      isError: call.isError,
    });
    try {
      let comp: Component | undefined;
      if (call.result && renderers.renderResult) {
        const res = asRecord(call.result);
        comp = renderers.renderResult(
          { content: Array.isArray(res.content) ? res.content : [], details: res.details } as any,
          { expanded: false, isPartial: call.isPartial },
          theme,
          makeCtx(),
        );
      } else if (renderers.renderCall) {
        comp = renderers.renderCall(call.args, theme, makeCtx());
      }
      if (comp) {
        const rendered = comp.render(width);
        if (rendered.length > 0) return rendered.map((row) => clampLine(row, width));
      }
    } catch {
      // Fall through to compact single-line rendering.
    }
  }
  return renderSingleCollapsed(call, width, palette, now, false);
}

/** Render ctrl+o global-expanded view: rich detail for every step inside the anchor. */
function renderGlobalExpandedBurst(
  calls: readonly ToolCallRecord[],
  width: number,
  theme: Theme | undefined,
  palette: ToolPalette,
  now: number,
  invalidateAnchor?: () => void,
): string[] {
  if (calls.length === 1) {
    return renderNativeDetail(calls[0], width, theme, palette, now, invalidateAnchor);
  }
  const stats = analyzeBurst(calls);
  const headerRaw = buildHeaderParts(stats, palette, width - (width >= 68 ? 20 : 0), stats.activeCalls.length > 0 ? "running" : "settled");
  const lines: string[] = [withRightHint(headerRaw, "ctrl+o to collapse", width, palette)];
  calls.forEach((call, idx) => {
    if (idx > 0) lines.push(clampLine(` ${palette.dim("─".repeat(Math.max(4, Math.min(36, width - 2))))}`, width));
    lines.push(...renderNativeDetail(call, width, theme, palette, now, invalidateAnchor));
  });
  return lines;
}

/** Pure burst rendering entry point (easy to snapshot-test directly). */
export function renderBurst(
  calls: readonly ToolCallRecord[],
  thinkingAfter: boolean,
  width: number,
  options: RenderBurstOptions,
): string[] {
  if (calls.length === 0 || width <= 0) return [];
  const palette = toolPaletteFor(options.theme);
  const now = options.now ?? Date.now();
  if (options.mode === "click-expanded") {
    return renderClickExpandedBurst(calls, thinkingAfter, width, palette, now);
  }
  if (options.mode === "global-expanded") {
    return renderGlobalExpandedBurst(calls, width, options.theme, palette, now, options.invalidateAnchor);
  }
  return renderCollapsedBurst(calls, thinkingAfter, width, palette, now);
}

/**
 * Authoritative burst tracker for one Pi session.
 *
 * Driven by lifecycle events and session branch pre-indexing; renderer components
 * read from it without mutating topology.
 */
const COMPACT_TOOLS_ACTIVE_KEY = Symbol.for("steak-pi.compact-tools.enabled.v1");

export function setCompactToolsActive(active: boolean): void {
  (globalThis as unknown as Record<symbol, boolean | undefined>)[COMPACT_TOOLS_ACTIVE_KEY] = active;
}

export function isCompactToolsActive(): boolean {
  const val = (globalThis as unknown as Record<symbol, boolean | undefined>)[COMPACT_TOOLS_ACTIVE_KEY];
  if (typeof val === "boolean") return val;
  const raw = (process.env.STEAK_PI_COMPACT_TOOLS ?? "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no" && raw !== "verbose";
}

const ACTIVE_BURST_PROBES = Symbol.for("steak-pi.compact-tools.active-state.v1");

function activeBurstProbes(): Map<object, () => boolean> {
  const holder = globalThis as unknown as Record<symbol, Map<object, () => boolean> | undefined>;
  if (!holder[ACTIVE_BURST_PROBES]) holder[ACTIVE_BURST_PROBES] = new Map();
  return holder[ACTIVE_BURST_PROBES]!;
}

/** Register a session's active compact-burst probe so the companion statusline avoids duplicating live status. */
export function registerCompactBurstProbe(sessionKey: object | undefined, probe: (() => boolean) | undefined): void {
  if (!sessionKey) return;
  const map = activeBurstProbes();
  if (probe) map.set(sessionKey, probe);
  else map.delete(sessionKey);
}

/** True when compact tools is currently displaying a live Thinking/Working burst directly above the composer. */
export function isCompactBurstActive(sessionKey: object | undefined): boolean {
  if (!sessionKey) return false;
  try {
    return activeBurstProbes().get(sessionKey)?.() === true;
  } catch {
    return false;
  }
}

export class ToolBurstStore {
  private compactEnabled = true;
  private globalExpanded = false;
  private agentActive = false;
  private nextBurstId = 1;
  private bursts = new Map<number, ToolBurst>();
  private calls = new Map<string, ToolCallRecord>();
  private openBurstId?: number;
  // Separate tracker for consecutive `ultraterm_hub` polls of the same runId.
  private hubGroups = new Map<number, { id: number; runKey: string; callIds: string[] }>();
  private hubCallToGroup = new Map<string, { groupId: number; invalidate?: () => void }>();
  private quietHubCalls = new Map<string, { invalidate?: () => void }>();
  private openHubGroupId?: number;
  private subagentRuns = new Map<string, {
    runId: string;
    state: string;
    latestCallId: string;
    latestViewCallId?: string;
    callIds: string[];
  }>();
  private invalidatingCallIds = new Set<string>();
  private invalidatingDepth = 0;

  constructor(compactEnabled = true) {
    this.compactEnabled = compactEnabled;
  }

  isCompactEnabled(): boolean {
    return this.compactEnabled;
  }

  setCompactEnabled(enabled: boolean): void {
    if (this.compactEnabled === enabled) return;
    this.compactEnabled = enabled;
    this.invalidateAll();
  }

  setGlobalExpanded(expanded: boolean, notify = true): void {
    if (this.globalExpanded === expanded) return;
    this.globalExpanded = expanded;
    if (expanded) {
      this.sealOpenBurst();
    } else {
      for (const call of this.calls.values()) {
        this.clearFallbackTimers(call);
      }
    }
    for (const burst of this.bursts.values()) {
      burst.version += 1;
      burst.cacheKey = undefined;
    }
    if (notify) this.invalidateAll();
  }

  isGlobalExpanded(): boolean {
    return this.globalExpanded;
  }

  hasOpenBurst(): boolean {
    if (this.openBurstId === undefined) return false;
    const burst = this.bursts.get(this.openBurstId);
    return Boolean(burst && !burst.sealed && burst.callIds.length > 0);
  }

  hasRunningTools(): boolean {
    for (const call of this.calls.values()) {
      if (call.status === "running") return true;
    }
    return false;
  }

  /** True when compact mode is active and an open burst is currently showing live Working/Thinking status. */
  isLiveBurstActive(): boolean {
    if (!this.compactEnabled || this.globalExpanded) return false;
    if (this.openBurstId === undefined) return false;
    const burst = this.bursts.get(this.openBurstId);
    if (!burst || burst.sealed || burst.callIds.length === 0) return false;
    if (burst.thinkingAfter) return true;
    for (const id of burst.callIds) {
      const rec = this.calls.get(id);
      if (rec && (rec.status === "preparing" || rec.status === "running")) return true;
    }
    return false;
  }

  onAgentStart(): void {
    this.agentActive = true;
  }

  /** Keep an open burst in Thinking state between tool calls while the agent turn is still running (no premature ✓). */
  onToolExecutionEnd(): void {
    if (!this.agentActive || this.hasRunningTools()) return;
    if (this.hasOpenBurst()) {
      this.setThinkingAfterOpenBurst(true);
    }
  }

  reset(): void {
    for (const call of this.calls.values()) {
      this.clearFallbackTimers(call);
    }
    this.agentActive = false;
    this.bursts.clear();
    this.calls.clear();
    this.openBurstId = undefined;
    this.hubGroups.clear();
    this.hubCallToGroup.clear();
    this.quietHubCalls.clear();
    this.openHubGroupId = undefined;
    this.subagentRuns.clear();
  }

  private clearFallbackTimers(call: ToolCallRecord): void {
    const interval = call.fallbackState?.interval;
    if (interval !== undefined) {
      clearInterval(interval as ReturnType<typeof setInterval>);
      delete call.fallbackState.interval;
    }
  }

  private sealRegularBurst(): void {
    if (this.openBurstId === undefined) return;
    const burst = this.bursts.get(this.openBurstId);
    if (burst) {
      burst.sealed = true;
      if (burst.thinkingAfter) {
        burst.thinkingAfter = false;
        this.bumpAndInvalidateAnchor(burst);
      }
    }
    this.openBurstId = undefined;
  }

  /** Seal the current open burst and hub poll group (called on user message, assistant prose, subagent card, compaction, etc.). */
  sealOpenBurst(): void {
    this.sealRegularBurst();
    this.openHubGroupId = undefined;
  }

  /** Mark that the assistant started thinking right after an open burst. */
  setThinkingAfterOpenBurst(thinking: boolean): void {
    if (this.openBurstId === undefined) return;
    const burst = this.bursts.get(this.openBurstId);
    if (!burst || burst.sealed || burst.thinkingAfter === thinking) return;
    burst.thinkingAfter = thinking;
    this.bumpAndInvalidateAnchor(burst);
  }

  /** Pre-index historical bursts from `ctx.sessionManager.buildContextEntries()` (or `getBranch()`) before `renderInitialMessages()`. */
  indexSessionBranch(entries: readonly unknown[], cwd: string): void {
    this.reset();
    const pendingById = new Map<string, ToolCallRecord>();

    for (let i = 0; i < entries.length; i += 1) {
      const entry = asRecord(entries[i]);
      if (entry.type === "branch_summary" || entry.type === "compaction") {
        this.sealOpenBurst();
        continue;
      }
      if (entry.type === "custom_message") {
        if (entry.customType === "ultraterm-subagents-complete") {
          this.applySubagentCompletionDetails(entry.details);
        }
        if (entry.display !== false) {
          this.sealOpenBurst();
        }
        continue;
      }
      if (entry.type !== "message") continue;
      const message = asRecord(entry.message);
      const role = message.role;

      if (role === "user") {
        this.sealOpenBurst();
        continue;
      }
      if (role === "assistant") {
        const content = Array.isArray(message.content) ? message.content : [];
        const hasVisibleText = content.some((block) => {
          const b = asRecord(block);
          return b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0;
        });
        if (hasVisibleText) {
          this.sealOpenBurst();
        }
        const stopReason = message.stopReason;
        const abortedOrError = stopReason === "aborted" || stopReason === "error";
        const errMsg = typeof message.errorMessage === "string" ? message.errorMessage : (stopReason === "aborted" ? "Operation aborted" : "Error");

        for (const rawBlock of content) {
          const block = asRecord(rawBlock);
          if (block.type !== "toolCall") continue;
          const id = typeof block.id === "string" ? block.id : "";
          const name = typeof block.name === "string" ? block.name : "";
          if (!id || !name) continue;

          if (name === "ultraterm_hub") {
            const action = sanitizeInline(asRecord(block.arguments).action).toLowerCase();
            if (!action || isQuietHubAction(action)) {
              this.registerHubCall(id, block.arguments);
              continue;
            }
          }

          const record = this.registerCall(id, name, block.arguments, cwd, { argsComplete: true, executionStarted: true });
          if (abortedOrError) {
            this.applyResult(id, { content: [{ type: "text", text: errMsg }], isError: true }, {
              isError: true,
              isPartial: false,
              interrupted: stopReason === "aborted",
            });
          } else {
            pendingById.set(id, record);
          }
        }
        continue;
      }
      if (role === "toolResult") {
        const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : "";
        if (!toolCallId) continue;
        const record = pendingById.get(toolCallId);
        if (!record) continue;
        pendingById.delete(toolCallId);
        this.applyResult(toolCallId, message, {
          isError: message.isError === true,
          isPartial: false,
        });
      }
    }

    // Any tool call left without a toolResult in a resumed session came from a dead turn: mark interrupted.
    for (const [id] of pendingById) {
      this.applyResult(id, { content: [{ type: "text", text: "Operation aborted" }], isError: true }, {
        isError: true,
        isPartial: false,
        interrupted: true,
      });
    }
    this.sealOpenBurst();
  }

  /** Track consecutive `ultraterm_hub` read-only polls of the same runId. */
  registerHubCall(toolCallId: string, args: unknown, invalidate?: () => void): boolean {
    const params = asRecord(args);
    const action = sanitizeInline(params.action).toLowerCase();

    // Internal routing-evidence lookups/verdicts (`routes`, `record-outcome`) stay quiet in
    // compact mode instead of breaking the active burst or printing a raw diagnostic box.
    if (QUIET_HUB_ACTIONS.has(action)) {
      const prev = this.quietHubCalls.get(toolCallId);
      this.quietHubCalls.set(toolCallId, { invalidate: invalidate ?? prev?.invalidate });
      const prevGroupEntry = this.hubCallToGroup.get(toolCallId);
      if (prevGroupEntry) {
        this.hubCallToGroup.delete(toolCallId);
        const prevGroup = this.hubGroups.get(prevGroupEntry.groupId);
        if (prevGroup) {
          prevGroup.callIds = prevGroup.callIds.filter((id) => id !== toolCallId);
        }
      }
      return this.globalExpanded;
    }

    const existingQuiet = this.quietHubCalls.get(toolCallId);
    if (existingQuiet) {
      if (invalidate) existingQuiet.invalidate = invalidate;
      return this.globalExpanded;
    }

    const existing = this.hubCallToGroup.get(toolCallId);
    if (existing) {
      if (invalidate) existing.invalidate = invalidate;
      const group = this.hubGroups.get(existing.groupId);
      return Boolean(group && group.callIds[group.callIds.length - 1] === toolCallId);
    }

    // Do not seal the active burst while tool arguments are still streaming without an action.
    if (!action) {
      return !this.compactEnabled || this.globalExpanded;
    }

    // A hub call ends any preceding regular tool burst (clearing thinkingAfter & refreshing anchor).
    this.sealRegularBurst();

    const runId = sanitizeInline(params.runId);
    const coalescable = HUB_COALESCABLE_ACTIONS.has(action) && !this.globalExpanded;
    const runKey = coalescable ? `${action === "list" ? "list" : runId || action}` : "";

    let group = this.openHubGroupId !== undefined ? this.hubGroups.get(this.openHubGroupId) : undefined;
    if (!coalescable || !group || group.runKey !== runKey) {
      const id = this.nextBurstId++;
      group = { id, runKey, callIds: [toolCallId] };
      this.hubGroups.set(id, group);
      this.openHubGroupId = coalescable ? id : undefined;
    } else {
      const prevAnchorId = group.callIds[group.callIds.length - 1];
      group.callIds.push(toolCallId);
      this.invokeInvalidate(prevAnchorId, this.hubCallToGroup.get(prevAnchorId)?.invalidate);
    }
    this.hubCallToGroup.set(toolCallId, { groupId: group.id, invalidate });
    return group.callIds[group.callIds.length - 1] === toolCallId;
  }

  isQuietHubCall(toolCallId: string): boolean {
    return this.quietHubCalls.has(toolCallId);
  }

  isHubAnchor(toolCallId: string): boolean {
    if (this.quietHubCalls.has(toolCallId)) return this.globalExpanded;
    const entry = this.hubCallToGroup.get(toolCallId);
    if (!entry) return true;
    const group = this.hubGroups.get(entry.groupId);
    return !group || group.callIds[group.callIds.length - 1] === toolCallId;
  }

  /** Register a tool call into the current open burst (or start a new burst). */
  registerCall(
    toolCallId: string,
    toolName: string,
    args: unknown,
    cwd: string,
    opts: {
      argsComplete?: boolean;
      executionStarted?: boolean;
      expanded?: boolean;
      invalidate?: () => void;
      fallbackRenderers?: ToolRenderers;
    } = {},
  ): ToolCallRecord {
    this.openHubGroupId = undefined;
    const existing = this.calls.get(toolCallId);
    if (existing) {
      existing.args = args;
      if (cwd) existing.cwd = cwd;
      if (opts.argsComplete) existing.argsComplete = true;
      if (opts.executionStarted) existing.executionStarted = true;
      if (opts.invalidate) existing.invalidate = opts.invalidate;
      if (opts.fallbackRenderers) existing.fallbackRenderers = opts.fallbackRenderers;
      if (opts.expanded !== undefined && opts.expanded !== existing.expanded) {
        existing.expanded = opts.expanded;
        this.handleExpansionChange(existing);
      }
      if (existing.executionStarted && existing.status === "preparing") {
        existing.status = "running";
        existing.startedAt ??= Date.now();
      }
      existing.summary = summarizeToolStep({
        toolName: existing.toolName,
        args: existing.args,
        result: existing.result,
        isError: existing.isError,
        argsComplete: existing.argsComplete,
        cwd: existing.cwd,
      });
      this.syncSubagentRun(existing);
      const burst = this.bursts.get(existing.burstId);
      if (burst) {
        burst.version += 1;
        burst.cacheKey = undefined;
        // If this is a non-anchor member updating, notify the anchor so counts/labels refresh.
        if (burst.callIds[burst.callIds.length - 1] !== toolCallId) {
          this.invalidateAnchor(burst);
        }
      }
      return existing;
    }

    // While global ctrl+o is on, never group new calls so earlier blocks never mutate.
    let burst = !this.globalExpanded && this.openBurstId !== undefined
      ? this.bursts.get(this.openBurstId)
      : undefined;

    let previousAnchorId: string | undefined;
    if (!burst || burst.sealed) {
      const id = this.nextBurstId++;
      burst = { id, version: 1, callIds: [toolCallId], sealed: this.globalExpanded, thinkingAfter: false };
      this.bursts.set(id, burst);
      this.openBurstId = this.globalExpanded ? undefined : id;
    } else {
      previousAnchorId = burst.callIds[burst.callIds.length - 1];
      burst.callIds.push(toolCallId);
      burst.thinkingAfter = false;
      burst.version += 1;
      burst.cacheKey = undefined;
    }

    const argsComplete = opts.argsComplete ?? false;
    const executionStarted = opts.executionStarted ?? false;
    const record: ToolCallRecord = {
      toolCallId,
      toolName,
      burstId: burst.id,
      args,
      argsComplete,
      executionStarted,
      startedAt: executionStarted ? Date.now() : undefined,
      isPartial: true,
      isError: false,
      hasImages: false,
      expanded: opts.expanded ?? this.globalExpanded,
      showImages: true,
      cwd,
      status: executionStarted ? "running" : "preparing",
      summary: summarizeToolStep({
        toolName,
        args,
        isError: false,
        argsComplete,
        cwd,
      }),
      invalidate: opts.invalidate,
      fallbackRenderers: opts.fallbackRenderers,
      fallbackState: {},
    };
    this.calls.set(toolCallId, record);
    this.syncSubagentRun(record);

    // Only the previous anchor transitions to `[]`; earlier members are untouched.
    if (previousAnchorId) {
      this.invokeInvalidate(previousAnchorId, this.calls.get(previousAnchorId)?.invalidate);
    }
    return record;
  }

  markExecutionStarted(toolCallId: string, toolName: string, args: unknown, cwd: string): void {
    const record = this.registerCall(toolCallId, toolName, args, cwd, {
      argsComplete: true,
      executionStarted: true,
    });
    if (record.status === "preparing") {
      record.status = "running";
      record.startedAt ??= Date.now();
    }
    const burst = this.bursts.get(record.burstId);
    if (burst) this.bumpAndInvalidateAnchor(burst);
  }

  /** Apply a partial or final tool result. */
  applyResult(
    toolCallId: string,
    result: unknown,
    opts: {
      isError: boolean;
      isPartial: boolean;
      expanded?: boolean;
      showImages?: boolean;
      supportsImages?: boolean;
      interrupted?: boolean;
    },
  ): void {
    const record = this.calls.get(toolCallId);
    if (!record) return;

    const hadImages = record.hasImages;
    const hasImages = resultHasImages(result);
    record.result = result;
    record.isError = opts.isError;
    record.isPartial = opts.isPartial;
    record.argsComplete = true;
    record.executionStarted = true;
    if (opts.showImages !== undefined) record.showImages = opts.showImages;
    record.hasImages = hasImages;

    if (!opts.isPartial) {
      this.clearFallbackTimers(record);
      record.endedAt ??= Date.now();
      let interrupted = Boolean(opts.interrupted);
      if (!interrupted && opts.isError) {
        const lastNonEmpty = extractResultText(result)
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .pop();
        if (lastNonEmpty && /^(?:Command|Operation|Request was) aborted\b/i.test(lastNonEmpty)) {
          interrupted = true;
        }
      }
      record.status = interrupted
        ? "interrupted"
        : opts.isError
          ? "error"
          : "done";
    } else if (record.status === "preparing") {
      record.status = "running";
      record.startedAt ??= Date.now();
    }

    record.summary = summarizeToolStep({
      toolName: record.toolName,
      args: record.args,
      result: record.result,
      isError: record.isError,
      argsComplete: record.argsComplete,
      cwd: record.cwd,
    });

    this.syncSubagentRun(record);

    if (opts.expanded !== undefined && opts.expanded !== record.expanded) {
      record.expanded = opts.expanded;
      this.handleExpansionChange(record);
    }

    // Isolate inline images only when Pi will actually render them (showImages && terminal supports images).
    const terminalSupportsImages = opts.supportsImages ?? Boolean(getCapabilities()?.images);
    if (hasImages && !hadImages && record.showImages && terminalSupportsImages) {
      this.isolateImageCall(record);
      return;
    }

    const burst = this.bursts.get(record.burstId);
    if (burst) {
      burst.version += 1;
      burst.cacheKey = undefined;
      if (burst.callIds[burst.callIds.length - 1] !== toolCallId) {
        this.invalidateAnchor(burst);
      }
    }
  }

  /** On agent_end, mark any still-pending calls without results as interrupted and seal open burst. */
  onAgentEnd(): void {
    this.agentActive = false;
    for (const call of this.calls.values()) {
      this.clearFallbackTimers(call);
      if (call.status === "preparing" || call.status === "running") {
        call.status = "interrupted";
        call.isPartial = false;
        call.endedAt ??= Date.now();
        const burst = this.bursts.get(call.burstId);
        if (burst) this.bumpAndInvalidateAnchor(burst);
      }
    }
    this.sealOpenBurst();
  }

  /** Invalidate only the currently active running burst's anchor (for live elapsed updates). */
  tickRunningBurst(): boolean {
    if (this.openBurstId === undefined) return false;
    const burst = this.bursts.get(this.openBurstId);
    if (!burst) return false;
    const hasRunning = burst.callIds.some((id) => this.calls.get(id)?.status === "running");
    if (!hasRunning) return false;
    burst.cacheKey = undefined;
    this.invalidateAnchor(burst);
    return true;
  }

  /** Determine whether a toolCallId is the anchor of its burst. */
  isAnchor(toolCallId: string): boolean {
    const record = this.calls.get(toolCallId);
    if (!record) return true;
    const burst = this.bursts.get(record.burstId);
    if (!burst || burst.callIds.length === 0) return true;
    return burst.callIds[burst.callIds.length - 1] === toolCallId;
  }

  /** Track subagent dispatch + hub polls by runId so only one live box ever renders per run and it collapses once settled. */
  private syncSubagentRun(record: ToolCallRecord): void {
    if (!isSubagentTool(record.toolName)) return;
    record.subagentRole = classifySubagentRole(record.toolName, record.args);
    const runId = extractSubagentRunId(record.args, record.result);
    const runState = extractSubagentRunState(record.result);
    if (runId) record.subagentRunId = runId;
    if (!record.subagentRunId) return;

    const isSettledState = (state: string | undefined): boolean =>
      Boolean(state && state !== "running" && state !== "starting" && state !== "queued");

    const existing = this.subagentRuns.get(record.subagentRunId);
    const prevLatestCallId = existing?.latestCallId;
    const prevState = existing?.state;
    const tracker = existing ?? {
      runId: record.subagentRunId,
      state: runState || (record.status === "error" ? "failed" : "running"),
      latestCallId: record.toolCallId,
      callIds: [],
    };
    if (!existing) this.subagentRuns.set(record.subagentRunId, tracker);

    if (!tracker.callIds.includes(record.toolCallId)) {
      tracker.callIds.push(record.toolCallId);
      tracker.latestCallId = record.toolCallId;
    }
    const existingViewState = tracker.latestViewCallId
      ? extractSubagentRunState(this.calls.get(tracker.latestViewCallId)?.result)
      : undefined;
    if (
      hasSubagentRunView(record.result) &&
      (
        record.toolCallId === tracker.latestCallId ||
        !tracker.latestViewCallId ||
        (isSettledState(runState) && !isSettledState(existingViewState))
      )
    ) {
      tracker.latestViewCallId = record.toolCallId;
    }
    // State transitions are monotonic once a run settles: re-rendering an earlier background
    // dispatch (whose historical result still says "running") must never regress a settled run
    // back to "running" or trigger a cross-burst invalidate() ping-pong loop.
    if (runState) {
      if (isSettledState(runState) || (!isSettledState(tracker.state) && (record.toolCallId === tracker.latestCallId || !tracker.state))) {
        tracker.state = runState;
      }
    } else if (record.status === "preparing" || record.status === "running" || record.isPartial) {
      if (!tracker.state) tracker.state = "running";
    } else if (record.status === "error" && !tracker.state) {
      tracker.state = "failed";
    }

    // Propagate a settled outcome back to the dispatch call so collapsed single-run bursts show "done"/"failed".
    if (isSettledState(runState) && record.summary.outcome) {
      for (const cid of tracker.callIds) {
        const peer = this.calls.get(cid);
        if (peer && peer.subagentRole === "dispatch" && !peer.summary.outcome) {
          peer.summary = { ...peer.summary, outcome: record.summary.outcome };
        }
      }
    }

    if (
      this.invalidatingDepth === 0 &&
      ((prevLatestCallId && prevLatestCallId !== tracker.latestCallId) || (prevState !== undefined && prevState !== tracker.state))
    ) {
      this.invalidateRunBursts(tracker.callIds, record.burstId);
    }
  }

  /** Mark a background subagent run settled (e.g. from ultraterm-subagents-complete) so any live box collapses into steps. */
  markSubagentRunSettled(runId: string, state = "done", outcome?: string): void {
    const cleanId = sanitizeInline(runId);
    if (!cleanId) return;
    const tracker = this.subagentRuns.get(cleanId);
    if (!tracker) return;
    const nextState = sanitizeInline(state).toLowerCase() || "done";
    const settledState = nextState === "running" ? "done" : nextState;
    if (tracker.state === settledState) return;
    tracker.state = settledState;
    const resolvedOutcome = outcome || settledState.replace(/_/g, " ");
    for (const cid of tracker.callIds) {
      const peer = this.calls.get(cid);
      if (peer && peer.subagentRole === "dispatch" && !peer.summary.outcome) {
        peer.summary = { ...peer.summary, outcome: resolvedOutcome };
      }
    }
    this.invalidateRunBursts(tracker.callIds);
  }

  /** Extract settled runs from an ultraterm-subagents-complete custom message details payload. */
  applySubagentCompletionDetails(details: unknown): void {
    const rec = asRecord(details);
    const list: Record<string, unknown>[] = [];
    if (Array.isArray(rec.runs)) {
      for (const item of rec.runs) list.push(asRecord(item));
    }
    if (rec.run && typeof rec.run === "object") {
      list.push(asRecord(rec.run));
    }
    for (const run of list) {
      const id = sanitizeInline(run.runId ?? run.id);
      if (!id) continue;
      const state = sanitizeInline(run.state).toLowerCase() || "done";
      if (state === "running") continue;
      const tasks = Array.isArray(run.tasks) ? run.tasks.map(asRecord) : [];
      let outcome: string | undefined;
      if (tasks.length > 0) {
        const doneCount = tasks.filter((t) => sanitizeInline(t.state).toLowerCase() === "done").length;
        const failedCount = tasks.filter((t) => sanitizeInline(t.state).toLowerCase() === "failed").length;
        if (doneCount === tasks.length) outcome = tasks.length === 1 ? "done" : `${doneCount} done`;
        else if (failedCount > 0) outcome = doneCount > 0 ? `${doneCount} done · ${failedCount} failed` : `${failedCount} failed`;
      }
      this.markSubagentRunSettled(id, state, outcome);
    }
  }

  private invalidateRunBursts(callIds: readonly string[], skipBurstId?: number): void {
    const touched = new Set<number>();
    for (const cid of callIds) {
      const call = this.calls.get(cid);
      if (!call || call.burstId === skipBurstId || touched.has(call.burstId)) continue;
      touched.add(call.burstId);
      const burst = this.bursts.get(call.burstId);
      if (burst) this.bumpAndInvalidateAnchor(burst);
    }
  }

  /** Deduplicate read-only hub polls and identify any currently-live subagent boxes owned by this burst. */
  private partitionSubagentMembers(members: readonly ToolCallRecord[]): {
    stepMembers: ToolCallRecord[];
    liveCalls: ToolCallRecord[];
    liveRunKeys: Set<string>;
  } {
    const liveCalls: ToolCallRecord[] = [];
    const liveRunKeys = new Set<string>();
    const dispatchedRunIds = new Set<string>();
    for (const m of members) {
      if (m.subagentRole === "dispatch" && m.subagentRunId) {
        dispatchedRunIds.add(m.subagentRunId);
      }
    }

    for (const m of members) {
      if (!isSubagentTool(m.toolName) || m.isError) continue;
      if (m.subagentRunId) {
        const tracker = this.subagentRuns.get(m.subagentRunId);
        if (tracker && tracker.state === "running" && m.toolCallId === tracker.latestCallId && !liveRunKeys.has(m.subagentRunId)) {
          liveRunKeys.add(m.subagentRunId);
          const viewCall = (tracker.latestViewCallId ? this.calls.get(tracker.latestViewCallId) : undefined) ?? m;
          liveCalls.push(viewCall);
        }
      } else if ((m.status === "preparing" || m.status === "running") && !liveRunKeys.has(m.toolCallId)) {
        liveRunKeys.add(m.toolCallId);
        liveCalls.push(m);
      }
    }

    const latestPollByRunInBurst = new Map<string, string>();
    for (const m of members) {
      if (m.subagentRole === "poll" && m.subagentRunId) {
        latestPollByRunInBurst.set(m.subagentRunId, m.toolCallId);
      }
    }

    const stepMembers: ToolCallRecord[] = [];
    for (const m of members) {
      if (!isSubagentTool(m.toolName) || m.isError || m.subagentRole === "dispatch" || m.subagentRole === "action") {
        stepMembers.push(m);
        continue;
      }
      // Read-only poll (status / wait / inbox): skip if a dispatch for the same runId is already in this burst.
      if (m.subagentRunId && dispatchedRunIds.has(m.subagentRunId)) continue;
      // Keep only the latest poll per runId inside this burst, and drop superseded running-only polls.
      if (m.subagentRunId) {
        if (latestPollByRunInBurst.get(m.subagentRunId) !== m.toolCallId) continue;
        const tracker = this.subagentRuns.get(m.subagentRunId);
        const resultState = extractSubagentRunState(m.result);
        const isSupersededRunningPoll = Boolean(
          tracker &&
          tracker.latestCallId !== m.toolCallId &&
          (resultState === "running" || resultState === undefined),
        );
        if (isSupersededRunningPoll) continue;
        // Also skip a running poll when the run was settled externally (e.g. ultraterm-subagents-complete)
        // and this burst only polled while running without settling it.
        if (tracker && tracker.state !== "running" && resultState === "running") continue;
      }
      stepMembers.push(m);
    }

    return { stepMembers, liveCalls, liveRunKeys };
  }

  /** Render lines for `toolCallId` at `width`. Non-anchors always return `[]`. */
  renderForToolCall(toolCallId: string, width: number, theme?: Theme, now = Date.now()): string[] {
    const record = this.calls.get(toolCallId);
    if (!record) return [];
    const burst = this.bursts.get(record.burstId);
    if (!burst || burst.callIds.length === 0) return [];

    // Non-anchors ALWAYS return [] (collapsed, click-expanded, and ctrl+o-expanded).
    const anchorId = burst.callIds[burst.callIds.length - 1];
    if (anchorId !== toolCallId) return [];

    const members = burst.callIds
      .map((id) => this.calls.get(id))
      .filter((c): c is ToolCallRecord => Boolean(c));
    if (members.length === 0) return [];

    const mode = this.resolveBurstMode(burst, members, record);
    const { stepMembers, liveCalls, liveRunKeys } = this.partitionSubagentMembers(members);
    const hasRunning = members.some((m) => m.status === "running");
    const elapsedBucket = hasRunning ? Math.floor(now / 1000) : 0;
    const liveSig = liveCalls.map((c) => `${c.toolCallId}:${c.status}:${c.subagentRunId ?? ""}`).join(",");
    const stepSig = stepMembers.map((c) => `${c.toolCallId}:${c.summary.outcome ?? ""}`).join(",");
    const cacheKey = `${burst.version}|${width}|${mode}|${elapsedBucket}|${liveSig}|${stepSig}`;
    if (burst.cacheKey === cacheKey && burst.cachedTheme === theme && burst.cachedLines) {
      return burst.cachedLines;
    }

    const invalidateAnchor = () => {
      burst.cacheKey = undefined;
      this.invokeInvalidate(record.toolCallId, record.invalidate);
    };
    const palette = toolPaletteFor(theme);

    let lines: string[];
    if (mode === "collapsed") {
      if (liveCalls.length > 0) {
        const nonLiveSteps = stepMembers.filter((m) => {
          if (!isSubagentTool(m.toolName)) return true;
          const key = m.subagentRunId ?? m.toolCallId;
          return !liveRunKeys.has(key);
        });
        lines = [];
        if (nonLiveSteps.length > 0) {
          lines.push(...renderCollapsedBurst(nonLiveSteps, false, width, palette, now));
        }
        for (const liveCall of liveCalls) {
          lines.push(...renderLiveSubagentCard(liveCall, width, theme, palette, now, invalidateAnchor));
        }
      } else if (stepMembers.length === 0) {
        lines = [];
      } else {
        lines = renderCollapsedBurst(stepMembers, burst.thinkingAfter, width, palette, now);
      }
    } else {
      const rawExpanded = stepMembers.length > 0 ? stepMembers : members;
      const expandedMembers = mode === "global-expanded"
        ? rawExpanded.map((m) => {
            if (m.subagentRole === "dispatch" && m.subagentRunId) {
              const tracker = this.subagentRuns.get(m.subagentRunId);
              const latestView = tracker?.latestViewCallId ? this.calls.get(tracker.latestViewCallId) : undefined;
              if (latestView && latestView.result) return latestView;
            }
            return m;
          })
        : rawExpanded;
      lines = renderBurst(expandedMembers, burst.thinkingAfter, width, {
        mode,
        now,
        theme,
        invalidateAnchor,
      });
    }

    burst.cacheKey = cacheKey;
    burst.cachedTheme = theme;
    burst.cachedLines = lines;
    return lines;
  }

  /** Inspect internal bursts (for unit tests and diagnostics). */
  getBursts(): readonly ToolBurst[] {
    return [...this.bursts.values()];
  }

  getCall(toolCallId: string): ToolCallRecord | undefined {
    return this.calls.get(toolCallId);
  }

  private resolveBurstMode(burst: ToolBurst, members: readonly ToolCallRecord[], anchor: ToolCallRecord): BurstRenderMode {
    if (!anchor.expanded) return "collapsed";
    if (members.length === 1) return "global-expanded";
    const first = members[0];
    // If only the anchor is expanded while T1 stayed collapsed, the user clicked this burst.
    // If T1 is also expanded (or globalExpanded is set), ctrl+o expanded everything.
    if (!this.globalExpanded && first && !first.expanded) {
      return "click-expanded";
    }
    return "global-expanded";
  }

  private handleExpansionChange(record: ToolCallRecord): void {
    const burst = this.bursts.get(record.burstId);
    if (!burst) return;
    burst.version += 1;
    burst.cacheKey = undefined;
    // Expanding an open burst seals it at its current members so later calls start a fresh burst below.
    if (record.expanded && !burst.sealed && this.openBurstId === burst.id) {
      burst.sealed = true;
      burst.thinkingAfter = false;
      this.openBurstId = undefined;
    }
    // If a non-anchor member's expanded flag flipped (ctrl+o), refresh the anchor so mode updates.
    if (burst.callIds[burst.callIds.length - 1] !== record.toolCallId) {
      this.invalidateAnchor(burst);
    }
  }

  private isolateImageCall(record: ToolCallRecord): void {
    const burst = this.bursts.get(record.burstId);
    if (!burst || burst.callIds.length <= 1) {
      if (burst) {
        burst.sealed = true;
        if (this.openBurstId === burst.id) this.openBurstId = undefined;
        this.bumpAndInvalidateAnchor(burst);
      }
      return;
    }
    const idx = burst.callIds.indexOf(record.toolCallId);
    if (idx === -1) return;

    const beforeIds = burst.callIds.slice(0, idx);
    const afterIds = burst.callIds.slice(idx + 1);
    const wasOpen = this.openBurstId === burst.id;

    // Earlier calls remain in `burst` (now sealed with a new anchor if non-empty).
    if (beforeIds.length > 0) {
      burst.callIds = beforeIds;
      burst.sealed = true;
      burst.thinkingAfter = false;
      this.bumpAndInvalidateAnchor(burst);
    } else {
      this.bursts.delete(burst.id);
    }

    // The image call gets its own sealed 1-call burst.
    const imageBurstId = this.nextBurstId++;
    const imageBurst: ToolBurst = { id: imageBurstId, version: 1, callIds: [record.toolCallId], sealed: true, thinkingAfter: false };
    this.bursts.set(imageBurstId, imageBurst);
    record.burstId = imageBurstId;
    this.invokeInvalidate(record.toolCallId, record.invalidate);

    // Any calls that followed get a fresh burst.
    if (afterIds.length > 0) {
      const afterBurstId = this.nextBurstId++;
      const afterBurst: ToolBurst = { id: afterBurstId, version: 1, callIds: afterIds, sealed: !wasOpen, thinkingAfter: false };
      this.bursts.set(afterBurstId, afterBurst);
      for (const id of afterIds) {
        const c = this.calls.get(id);
        if (c) c.burstId = afterBurstId;
      }
      if (wasOpen) this.openBurstId = afterBurstId;
      this.invalidateAnchor(afterBurst);
    } else if (wasOpen) {
      this.openBurstId = undefined;
    }
  }

  private bumpAndInvalidateAnchor(burst: ToolBurst): void {
    burst.version += 1;
    burst.cacheKey = undefined;
    this.invalidateAnchor(burst);
  }

  /**
   * Guard every `invalidate()` callback against synchronous re-entrancy.
   * Pi's `ToolExecutionComponent.invalidate()` synchronously invokes `updateDisplay()`,
   * which calls `renderCall`/`renderResult` -> `registerCall`/`applyResult`. Without
   * re-entrancy protection, two components invalidating each other recurse until stack
   * overflow inside Pi's try/catch, locking the event loop at 100% CPU.
   */
  private invokeInvalidate(callId: string, fn: (() => void) | undefined): void {
    if (!fn) return;
    if (this.invalidatingCallIds.has(callId) || this.invalidatingDepth > 0) return;
    this.invalidatingCallIds.add(callId);
    this.invalidatingDepth += 1;
    try {
      fn();
    } finally {
      this.invalidatingDepth -= 1;
      this.invalidatingCallIds.delete(callId);
    }
  }

  private invalidateAnchor(burst: ToolBurst): void {
    const anchorId = burst.callIds[burst.callIds.length - 1];
    if (anchorId) this.invokeInvalidate(anchorId, this.calls.get(anchorId)?.invalidate);
  }

  private invalidateAll(): void {
    for (const burst of this.bursts.values()) {
      burst.version += 1;
      burst.cacheKey = undefined;
    }
    for (const [id, call] of this.calls.entries()) {
      this.invokeInvalidate(id, call.invalidate);
    }
    for (const [id, entry] of this.hubCallToGroup.entries()) {
      this.invokeInvalidate(id, entry.invalidate);
    }
    for (const [id, entry] of this.quietHubCalls.entries()) {
      this.invokeInvalidate(id, entry.invalidate);
    }
  }
}
