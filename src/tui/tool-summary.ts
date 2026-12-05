/**
 * Contextual, output-focused summarization for Pi tool calls.
 *
 * Pure functions only — no Pi runtime state, no timers, no terminal I/O.
 * Every user- or tool-authored string is stripped of terminal escape sequences
 * and control characters before it can reach the TUI.
 */

import { isAbsolute, relative, basename, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type ToolCategory =
  | "explore"
  | "edit"
  | "write"
  | "command"
  | "todo"
  | "subagent"
  | "mcp"
  | "other";

export interface TodoSnapshot {
  done: number;
  total: number;
  blocked: number;
  current?: string;
}

export interface ToolStepSummary {
  toolName: string;
  category: ToolCategory;
  /** Short verb for single-line rendering ("Read", "Edited", "Ran", "Searched", …). */
  verb: string;
  /** Present-participle verb while running ("Reading", "Editing", "Running", …). */
  activeVerb: string;
  /** Primary target (shortened path, shortened command, query, or tool arg). */
  target: string;
  /** File path normalized for deduplication when this step mutates a file. */
  filePath?: string;
  /** Short display path for the mutated file. */
  fileLabel?: string;
  /** True only when an edit or write succeeded (failed edits never count as file changes). */
  mutatedFile: boolean;
  /** True when the file was created/written via `write`. */
  isNewOrWrite: boolean;
  diffAdded: number;
  diffRemoved: number;
  linesWritten: number;
  /** Concise outcome tag (e.g. "42 passed", "12 matches", "committed a1b2c3", "no matches"). */
  outcome?: string;
  /** Git milestone if detected in bash output ("committed a1b2c3", "pushed main"). */
  gitMilestone?: string;
  /** True when the tool genuinely failed (grep/rg exit-1 no-match is NOT a failure). */
  isFailure: boolean;
  /** Concise first meaningful error line when `isFailure` is true. */
  errorLine?: string;
  /** Normalized command key for detecting when a later run recovered an earlier failure. */
  commandKey?: string;
  /** Parsed todo progress when `toolName === "todo"`. */
  todo?: TodoSnapshot;
}

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/** Strip ANSI/OSC escapes and control characters, collapsing whitespace to single spaces. */
export function sanitizeInline(value: unknown): string {
  if (typeof value !== "string") return "";
  return stripTerminalSequences(value)
    .replace(CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Strip ANSI/OSC escapes while preserving line breaks for error/output extraction. */
export function sanitizeMultiline(value: unknown): string {
  if (typeof value !== "string") return "";
  return stripTerminalSequences(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Extract plain text from a Pi AgentToolResult's content blocks. */
export function extractResultText(result: unknown): string {
  const envelope = asRecord(result);
  if (!Array.isArray(envelope.content)) return "";
  const parts: string[] = [];
  for (const block of envelope.content) {
    const item = asRecord(block);
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

/** True if the tool result includes any inline image blocks. */
export function resultHasImages(result: unknown): boolean {
  const envelope = asRecord(result);
  if (!Array.isArray(envelope.content)) return false;
  return envelope.content.some((block) => asRecord(block).type === "image");
}

/** Format a path relative to cwd (or ~), middle-truncating long directories while keeping the file name. */
export function formatShortPath(rawPath: string | undefined, cwd: string, maxWidth = 44): string {
  const clean = sanitizeInline(rawPath);
  if (!clean) return ".";
  let display = clean;
  const home = homedir();
  if (cwd && isAbsolute(clean)) {
    const rel = relative(cwd, clean);
    if (rel === "") {
      display = ".";
    } else if (!rel.startsWith("..") && !isAbsolute(rel)) {
      display = rel;
    } else if (home && clean === home) {
      display = "~";
    } else if (home && clean.startsWith(`${home}/`)) {
      display = `~/${clean.slice(home.length + 1)}`;
    }
  } else if (home && clean.startsWith(`${home}/`)) {
    display = `~/${clean.slice(home.length + 1)}`;
  }
  return middleTruncatePath(display, maxWidth);
}

/** Middle-elide a long bare filename so its extension / trailing tokens stay recognizable. */
function middleTruncateFileName(file: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(file) <= maxWidth) return file;
  if (maxWidth <= 6) return truncateToWidth(file, maxWidth, "…");
  const dot = file.lastIndexOf(".");
  const ext = dot > 0 && dot < file.length - 1 ? file.slice(dot) : "";
  const tailBudget = ext && visibleWidth(ext) + 3 <= maxWidth
    ? Math.max(visibleWidth(ext) + 3, Math.floor((maxWidth - 1) * 0.45))
    : Math.floor((maxWidth - 1) * 0.4);
  const headBudget = Math.max(2, maxWidth - 1 - tailBudget);
  const chars = [...file];
  let head = "";
  for (const ch of chars) {
    if (visibleWidth(head + ch) > headBudget) break;
    head += ch;
  }
  let tail = "";
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const next = chars[i] + tail;
    if (visibleWidth(next) > tailBudget) break;
    tail = next;
  }
  if (!tail || visibleWidth(head) + 1 + visibleWidth(tail) > maxWidth) {
    return truncateToWidth(file, maxWidth, "…");
  }
  return `${head}…${tail}`;
}

/** Keep the filename intact when truncating a long path from the middle. */
export function middleTruncatePath(display: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(display) <= maxWidth) return display;
  const slash = display.lastIndexOf("/");
  if (slash <= 0) return middleTruncateFileName(display, maxWidth);
  const file = display.slice(slash + 1);
  const fileWidth = visibleWidth(file);
  if (fileWidth + 2 >= maxWidth) {
    return middleTruncateFileName(file, maxWidth);
  }
  const headBudget = maxWidth - fileWidth - 2; // "…/"
  const head = display.slice(0, slash);
  const segments = head.split("/").filter(Boolean);
  const prefix = display.startsWith("~/") ? "~/" : display.startsWith("/") ? "/" : "";
  const first = segments[0] === "~" ? "" : segments[0] ?? "";
  const candidate = prefix + first;
  if (candidate && visibleWidth(candidate) + 1 <= headBudget) {
    return `${candidate}/…/${file}`;
  }
  if (headBudget >= 3) {
    return `${truncateToWidth(head, headBudget, "")}…/${file}`;
  }
  return `…/${file}`;
}

/** Parse Pi edit diff text into added/removed line counts. */
export function parseDiffStats(diff: unknown): { added: number; removed: number } {
  if (typeof diff !== "string" || !diff) return { added: 0, removed: 0 };
  let added = 0;
  let removed = 0;
  for (const rawLine of sanitizeMultiline(diff).split("\n")) {
    // Pi's edit-diff emits lines like `+123 content` or `-123 content` as well as standard unified `+/−`.
    if (rawLine.startsWith("+++") || rawLine.startsWith("---") || rawLine.startsWith("@@")) continue;
    if (/^\+(?!\+)/.test(rawLine)) added += 1;
    else if (/^-(?!-)/.test(rawLine)) removed += 1;
  }
  return { added, removed };
}

/** Boilerplate shell preambles stripped when building a concise command label. */
const SHELL_PREAMBLE_ITEM = "(?:set\\s+-[a-zA-Z]+(?:\\s+(?:-o\\s+)?[a-zA-Z0-9_-]+)*|export\\s+[A-Z0-9_]+=(?:'[^']*'|\"[^\"]*\"|\\S+)|cd\\s+(?:'[^']*'|\"[^\"]*\"|\\S+))";
const SHELL_PREAMBLE_RE = new RegExp(`^${SHELL_PREAMBLE_ITEM}\\s*(?:&&|;)\\s*`);
const SHELL_PREAMBLE_LINE_RE = new RegExp(`^${SHELL_PREAMBLE_ITEM}\\s*;?\\s*$`);

const READ_ONLY_HEADS = new Set([
  "cat", "head", "tail", "sed", "rg", "grep", "egrep", "fgrep",
  "ls", "find", "fd", "wc", "stat", "file", "which", "readlink",
  "realpath", "pwd", "tree", "strings", "xxd", "du", "df",
]);

const READ_ONLY_GIT_SUBS = new Set([
  "status", "diff", "log", "show", "branch", "rev-parse", "ls-files",
  "ls-tree", "describe", "tag", "worktree", "remote", "blame", "grep",
]);

/** Split a shell line on unquoted `&&`, `||`, `;`, `|` operators (preserving quoted regexes like `rg 'a|b'`). */
export function splitShellSegments(line: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | "\"" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      current += ch;
      continue;
    }
    if (quote === "\"") {
      if (ch === "\\" && i + 1 < line.length) {
        current += ch + line[i + 1];
        i += 1;
        continue;
      }
      if (ch === "\"") quote = null;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      current += ch + line[i + 1];
      i += 1;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "|") {
      if (ch === "|" && line[i + 1] === "|") i += 1;
      const trimmed = current.trim();
      if (trimmed) segments.push(trimmed);
      current = "";
      continue;
    }
    if (ch === "&" && line[i + 1] === "&") {
      i += 1;
      const trimmed = current.trim();
      if (trimmed) segments.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) segments.push(tail);
  return segments;
}

/** Strip shell boilerplate and return the first meaningful command line plus extra line count. */
export function unwrapShellCommand(rawCommand: string, cwd = ""): {
  head: string;
  displayHead: string;
  extraLines: number;
  heredocTarget?: string;
} {
  const normalized = sanitizeMultiline(rawCommand).trim();
  if (!normalized) return { head: "", displayHead: "", extraLines: 0 };

  const allLines = normalized.split("\n").map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith("#"));
  if (allLines.length === 0) return { head: "", displayHead: "", extraLines: 0 };

  // Skip leading standalone preamble lines (`set -euo pipefail`, `cd ...`, `export ...`).
  while (allLines.length > 1 && SHELL_PREAMBLE_LINE_RE.test(allLines[0])) {
    allLines.shift();
  }

  let line = allLines[0];
  let extraLines = Math.max(0, allLines.length - 1);

  // Strip up to 4 chained preamble commands on the same line (`set -euo pipefail; cd foo && ...`).
  for (let i = 0; i < 4; i += 1) {
    const stripped = line.replace(SHELL_PREAMBLE_RE, "");
    if (stripped === line) break;
    line = stripped.trim();
    if (!line && extraLines > 0) {
      allLines.shift();
      while (allLines.length > 1 && SHELL_PREAMBLE_LINE_RE.test(allLines[0])) {
        allLines.shift();
      }
      line = allLines[0] ?? "";
      extraLines = Math.max(0, allLines.length - 1);
    }
  }

  // Collapse heredoc file writes (`cat <<'EOF' > path/to/file` or `cat > path/to/file <<'EOF'`).
  const heredocWrite = line.match(/^cat\s+<<-?\s*['"]?[A-Za-z0-9_]+['"]?\s*(>>?)\s*(\S+)/)
    ?? line.match(/^cat\s+(>>?)\s*(\S+)\s+<<-?\s*['"]?[A-Za-z0-9_]+['"]?/);
  if (heredocWrite) {
    const targetPath = heredocWrite[2].replace(/^['"]|['"]$/g, "");
    const shortTarget = cwd ? formatShortPath(targetPath, cwd, 40) : formatShortPath(targetPath, "", 40);
    const label = `${heredocWrite[1] === ">>" ? "append" : "write"} ${shortTarget}`;
    return {
      head: label,
      displayHead: label,
      extraLines,
      heredocTarget: targetPath,
    };
  }

  // Collapse inline python/node scripts (`python3 -c '...'` or `node -e '...'`).
  const inlineScript = line.match(/^(python3?|node|ruby|perl)\s+-(?:c|e)\s+['"]?(.*)/);
  if (inlineScript && (extraLines > 0 || line.length > 72)) {
    const firstStmt = inlineScript[2].replace(/['"]$/, "").trim();
    const hint = firstStmt && firstStmt.length <= 42 ? ` ${firstStmt}` : "";
    const label = `${inlineScript[1]} script${hint}`;
    return { head: label, displayHead: label, extraLines };
  }

  const head = sanitizeInline(line);
  // Strip noisy output-shaping tails (`2>&1`, `2>/dev/null`, `| tail -20`, `| head -n 40`) for cleaner display.
  let displayHead = head;
  for (let i = 0; i < 3; i += 1) {
    const stripped = displayHead
      .replace(/\s*\|\s*(?:tail|head)(?:\s+(?:-[ncqvb]+\s*\d*|-\d+|\d+))*\s*$/i, "")
      .replace(/\s+2>&1\s*$/, "")
      .replace(/\s+2>\s*\/dev\/null\s*$/, "")
      .trim();
    if (!stripped || stripped === displayHead) break;
    displayHead = stripped;
  }
  return { head, displayHead, extraLines };
}

/** True when every top-level command in a shell string is purely read-only inspection. */
export function isReadOnlyBashCommand(rawCommand: string): boolean {
  const clean = sanitizeMultiline(rawCommand).trim();
  if (!clean) return false;
  // Redirections (except `2>&1` or `2>/dev/null` or `>/dev/null`) indicate mutation.
  const withoutQuoted = clean.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "");
  const withoutSafeRedirects = withoutQuoted
    .replace(/\b2>&1\b/g, "")
    .replace(/\b[12]?>\s*\/dev\/null\b/g, "");
  if (/(?:^|[^0-9])>>?(?!&)/.test(withoutSafeRedirects)) return false;

  const { head, extraLines, heredocTarget } = unwrapShellCommand(clean);
  if (heredocTarget || !head) return false;

  // Only pure single-meaningful-line commands (or multi-line preamble + single read-only line) count as explore.
  if (extraLines > 0) return false;
  const segments = splitShellSegments(head);
  if (segments.length === 0) return false;

  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/);
    let idx = 0;
    // Skip env assignments (`FOO=bar cmd`) and `timeout N`.
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1;
    if (tokens[idx] === "timeout" && idx + 1 < tokens.length) idx += 2;
    const cmd = tokens[idx];
    if (!cmd) return false;
    if (cmd === "sed") {
      // `sed -i` mutates files; only `sed -n` / non-`-i` is read-only.
      if (tokens.slice(idx + 1).some((t) => /^-i/.test(t) || t === "--in-place")) return false;
      continue;
    }
    if (cmd === "find") {
      if (tokens.slice(idx + 1).some((t) => /^-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)$/.test(t))) {
        return false;
      }
      continue;
    }
    if (cmd === "git") {
      let subIdx = idx + 1;
      while (subIdx < tokens.length && (tokens[subIdx] === "-C" || tokens[subIdx] === "--git-dir")) subIdx += 2;
      const sub = tokens[subIdx];
      if (!sub || !READ_ONLY_GIT_SUBS.has(sub)) return false;
      if (sub === "branch" && tokens.slice(subIdx + 1).some((t) => /^-([dDmM]|-delete|-move)/.test(t))) return false;
      if (sub === "tag" && tokens.slice(subIdx + 1).some((t) => /^-([aAdDf]|-delete)/.test(t))) return false;
      if (sub === "worktree" && tokens[subIdx + 1] !== "list") return false;
      if (sub === "remote") {
        const remoteArg = tokens[subIdx + 1];
        if (remoteArg && remoteArg !== "-v" && remoteArg !== "--verbose" && remoteArg !== "show" && remoteArg !== "get-url") {
          return false;
        }
      }
      continue;
    }
    if (cmd === "awk") {
      // Reject awk invocations that spawn commands or write files (`system(...)`, `print > "file"`, `print >> "file"`, `print | "cmd"`),
      // while allowing plain numeric/string comparisons like `awk '$1 > 5 { print $2 }'`.
      if (/\bsystem\s*\(|>>|(?:\bprint(?:f)?\b)[^;}\n]*(?:>(?!=)|\|\s*['"])/.test(segment)) return false;
      continue;
    }
    if (cmd === "echo" || cmd === "printf" || cmd === "true" || cmd === "sort" || cmd === "uniq" || cmd === "cut" || cmd === "tr") {
      continue;
    }
    if (!READ_ONLY_HEADS.has(cmd)) return false;
  }
  return true;
}

/** Normalized key for a bash command to match failure -> later passing recovery. */
export function normalizeCommandKey(rawCommand: string): string {
  const { head } = unwrapShellCommand(rawCommand);
  return head.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 120);
}

/** True when a failing grep/rg command simply exited 1 with no matches (not a real error). */
function isGrepNoMatch(rawCommand: string, outputText: string, isError: boolean): boolean {
  if (!isError) return false;
  const { head } = unwrapShellCommand(rawCommand);
  const segments = splitShellSegments(head);
  const hasGrepSegment = segments.some((seg) => {
    const tokens = seg.trim().split(/\s+/);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1;
    if (tokens[idx] === "timeout" && idx + 1 < tokens.length) idx += 2;
    const cmd = tokens[idx] ?? "";
    return /^(?:rg|grep|egrep|fgrep)$/.test(cmd);
  });
  if (!hasGrepSegment) return false;
  const clean = sanitizeMultiline(outputText).trim();
  // Exit code 1 with empty body or only "Command exited with code 1" is normal no-match.
  if (!clean) return true;
  if (/^(?:\(no output\)\s*)?Command exited with code 1\.?$/i.test(clean)) return true;
  return false;
}

/** Extract the first meaningful error line from tool output. */
export function extractErrorLine(outputText: string, maxWidth = 72): string | undefined {
  const lines = sanitizeMultiline(outputText)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\(no output\)$/i.test(line));
  if (lines.length === 0) return undefined;

  const priority = lines.find((line) =>
    /^(?:FAIL\b|Error:|TypeError:|SyntaxError:|ReferenceError:|AssertionError:|error TS\d+|fatal:|ERR!|panic:|Traceback|ENOENT|EACCES|Command failed|npm error)/i.test(line),
  );
  const secondary = lines.find((line) =>
    /\b(?:failed|error|exception|cannot find|not found|denied|refused|timed out)\b/i.test(line)
      && !/^Command exited with code \d+$/i.test(line),
  );
  const nonExitLines = lines.filter((line) => !/^Command exited with code \d+$/i.test(line) && !/^\d+$/.test(line));
  const nonExit = nonExitLines.length > 0 ? nonExitLines[nonExitLines.length - 1] : undefined;
  const exitLine = lines.find((line) => /^Command exited with code \d+$/i.test(line));
  const chosen = priority ?? secondary ?? nonExit ?? exitLine ?? lines[lines.length - 1];
  return truncateToWidth(sanitizeInline(chosen), maxWidth, "…");
}

/** Extract high-signal bash outcomes (test counts, git commit/push, build ok). */
function extractBashOutcome(
  rawCommand: string,
  outputText: string,
  isError: boolean,
): { outcome?: string; gitMilestone?: string; isFailure: boolean; errorLine?: string } {
  if (isGrepNoMatch(rawCommand, outputText, isError)) {
    return { outcome: "no matches", isFailure: false };
  }
  if (isError) {
    return { isFailure: true, errorLine: extractErrorLine(outputText) };
  }

  const clean = sanitizeMultiline(outputText);
  // Git commit: `[branch abc1234] message`
  const commitMatch = clean.match(/\[[^\]]+\s+([0-9a-f]{7,12})\]/i);
  if (commitMatch && /\bgit\b.*\bcommit\b/.test(rawCommand)) {
    return {
      outcome: `committed ${commitMatch[1]}`,
      gitMilestone: `committed ${commitMatch[1]}`,
      isFailure: false,
    };
  }
  // Git push: `abc..def  main -> main` or `* [new branch] feat -> feat`
  if (/\bgit\b.*\bpush\b/.test(rawCommand)) {
    const pushBranch = clean.match(/->\s*([A-Za-z0-9._/-]+)/);
    const milestone = pushBranch ? `pushed ${pushBranch[1]}` : "pushed";
    return { outcome: milestone, gitMilestone: milestone, isFailure: false };
  }
  // Vitest / Jest / Pytest pass counts
  const vitestPass = clean.match(/Tests\s+(\d+)\s+passed/i);
  if (vitestPass) return { outcome: `${vitestPass[1]} passed`, isFailure: false };
  const pytestPass = clean.match(/(\d+)\s+passed(?:\s+in\s+[0-9.]+s)?/i);
  if (pytestPass && /\b(?:pytest|vitest|jest|npm\s+test|cargo\s+test|go\s+test)\b/.test(rawCommand)) {
    return { outcome: `${pytestPass[1]} passed`, isFailure: false };
  }
  const cargoPass = clean.match(/test result:\s*ok\.\s*(\d+)\s+passed/i);
  if (cargoPass) return { outcome: `${cargoPass[1]} passed`, isFailure: false };
  // Node built-in test runner / TAP summary: `# pass 4` with `# fail 0` (or no nonzero fail).
  const tapPass = clean.match(/^#\s+pass\s+(\d+)\b/m);
  const tapFail = clean.match(/^#\s+fail\s+(\d+)\b/m);
  if (tapPass && Number(tapPass[1]) > 0 && (!tapFail || Number(tapFail[1]) === 0)) {
    return { outcome: `${tapPass[1]} passed`, isFailure: false };
  }

  return { isFailure: false };
}

/** Parse Steak Pi's todo tool result/details into a compact snapshot. */
function parseTodoSnapshot(args: Record<string, unknown>, result: unknown): TodoSnapshot | undefined {
  const details = asRecord(asRecord(result).details);
  const state = asRecord(details.state);
  const phases = Array.isArray(state.phases) ? state.phases : undefined;
  if (phases) {
    let done = 0;
    let total = 0;
    let blocked = 0;
    let current: string | undefined;
    for (const rawPhase of phases) {
      const phase = asRecord(rawPhase);
      if (!Array.isArray(phase.items)) continue;
      for (const rawItem of phase.items) {
        const item = asRecord(rawItem);
        const status = asString(item.status);
        const text = sanitizeInline(item.text ?? item.content);
        if (status === "done") done += 1;
        else if (status === "blocked") blocked += 1;
        else if (status === "in_progress" && !current && text) current = text;
        if (status) total += 1;
      }
    }
    if (!current) {
      const argTask = sanitizeInline(args.task);
      if (argTask) current = argTask;
    }
    return { done, total, blocked, current };
  }
  const op = sanitizeInline(args.op);
  const task = sanitizeInline(args.task);
  if (op || task) {
    return { done: 0, total: 0, blocked: 0, current: task || op };
  }
  return undefined;
}

/** Format an MCP or unknown tool name cleanly (`mcp__server__tool` -> `server·tool`). */
function formatCustomToolName(toolName: string): { isMcp: boolean; display: string } {
  const clean = sanitizeInline(toolName);
  // Pi's standard MCP naming: `mcp__<server>__<tool>`
  const piMcpMatch = clean.match(/^mcp__(.+?)__(.+)$/);
  if (piMcpMatch) {
    return { isMcp: true, display: `${piMcpMatch[1]}·${piMcpMatch[2]}` };
  }
  const mcpMatch = clean.match(/^mcp_([^_]+)_(.+)$/);
  if (mcpMatch) {
    return { isMcp: true, display: `${mcpMatch[1]}·${mcpMatch[2]}` };
  }
  const doubleUnder = clean.match(/^([^_]+)__(.+)$/);
  if (doubleUnder) {
    return { isMcp: true, display: `${doubleUnder[1]}·${doubleUnder[2]}` };
  }
  return { isMcp: false, display: clean || "tool" };
}

/** Pick the single most informative argument value for an MCP or custom tool. */
function firstMeaningfulArg(args: Record<string, unknown>): string {
  const preferredKeys = [
    "path", "file_path", "command", "query", "pattern", "url", "action",
    "task", "name", "id", "runId", "toolSummary", "title", "message",
  ];
  for (const key of preferredKeys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) {
      return truncateToWidth(sanitizeInline(value), 42, "…");
    }
  }
  for (const [, value] of Object.entries(args)) {
    if (typeof value === "string" && value.trim()) {
      return truncateToWidth(sanitizeInline(value), 42, "…");
    }
    if (typeof value === "number" || typeof value === "boolean") {
      return String(value);
    }
  }
  return "";
}

/** Count lines in file content without counting a POSIX trailing newline as an extra line. */
export function countContentLines(content: string): number {
  if (content.length === 0) return 0;
  const normalized = content.replace(/\r\n?/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.length === 0 ? 1 : trimmed.split("\n").length;
}

/** Strip Pi trailing truncation/limit notices (`\n\n[... limit reached]`) and count real hits. */
export function countToolResultLines(text: string, kind: "grep" | "find" | "ls"): number {
  let body = sanitizeMultiline(text).trim();
  if (!body) return 0;
  // Strip one or more trailing Pi notice blocks separated by a blank line.
  for (let i = 0; i < 3; i += 1) {
    const next = body.replace(/\n\n\[[^\n\]]+\]\s*$/, "").trim();
    if (next === body) break;
    body = next;
  }
  if (!body) return 0;
  if (kind === "grep" && /^No matches found\.?$/i.test(body)) return 0;
  if (kind === "find" && /^No files found(?: matching pattern)?\.?$/i.test(body)) return 0;
  if (kind === "ls" && /^\(empty directory\)$/i.test(body)) return 0;

  const lines = body.split("\n").filter((l) => l.trim().length > 0);
  if (kind === "grep") {
    const matchLines = lines.filter((l) => /^.+:\d+: /.test(l));
    if (matchLines.length > 0) return matchLines.length;
    // If every line is a bracketed Pi notice or empty message, count 0.
    if (lines.every((l) => /^\[.+\]$/.test(l.trim()))) return 0;
  }
  return lines.length;
}

export interface SummarizeInput {
  toolName: string;
  args: unknown;
  result?: unknown;
  isError: boolean;
  argsComplete: boolean;
  cwd: string;
}

/** Produce a concise contextual summary for any Pi tool call. */
export function summarizeToolStep(input: SummarizeInput): ToolStepSummary {
  const { toolName, isError, argsComplete, cwd } = input;
  const args = asRecord(input.args);
  const resultText = input.result ? extractResultText(input.result) : "";
  const details = asRecord(asRecord(input.result).details);
  const hasResult = input.result !== undefined;

  if (toolName === "read") {
    const rawPath = asString(args.file_path ?? args.path);
    const short = formatShortPath(rawPath, cwd);
    const isSkill = rawPath ? basename(rawPath) === "SKILL.md" : false;
    const target = isSkill && rawPath
      ? `skill ${sanitizeInline(basename(dirname(rawPath)))}`
      : short;
    const offset = typeof args.offset === "number" ? args.offset : undefined;
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    const range = offset !== undefined && limit !== undefined
      ? `:${offset}-${offset + limit - 1}`
      : offset !== undefined
        ? `:${offset}+`
        : "";
    return {
      toolName,
      category: "explore",
      verb: "Read",
      activeVerb: "Reading",
      target: `${target}${range}`,
      mutatedFile: false,
      isNewOrWrite: false,
      diffAdded: 0,
      diffRemoved: 0,
      linesWritten: 0,
      isFailure: hasResult && isError,
      errorLine: hasResult && isError ? extractErrorLine(resultText) : undefined,
    };
  }

  if (toolName === "grep") {
    const pattern = sanitizeInline(args.pattern);
    const pathPart = args.path ? ` in ${formatShortPath(asString(args.path), cwd, 28)}` : "";
    const target = pattern ? `/${truncateToWidth(pattern, 28, "…")}/${pathPart}` : formatShortPath(asString(args.path), cwd);
    const lines = hasResult && !isError ? countToolResultLines(resultText, "grep") : 0;
    const outcome = hasResult && !isError
      ? lines === 0 ? "no matches" : `${lines} ${lines === 1 ? "match" : "matches"}`
      : undefined;
    return {
      toolName,
      category: "explore",
      verb: "Searched",
      activeVerb: "Searching",
      target,
      mutatedFile: false,
      isNewOrWrite: false,
      diffAdded: 0,
      diffRemoved: 0,
      linesWritten: 0,
      outcome,
      isFailure: hasResult && isError,
      errorLine: hasResult && isError ? extractErrorLine(resultText) : undefined,
    };
  }

  if (toolName === "find") {
    const pattern = sanitizeInline(args.pattern);
    const pathPart = args.path ? ` in ${formatShortPath(asString(args.path), cwd, 28)}` : "";
    const target = `${truncateToWidth(pattern || "*", 28, "…")}${pathPart}`;
    const lines = hasResult && !isError ? countToolResultLines(resultText, "find") : 0;
    const outcome = hasResult && !isError
      ? lines === 0 ? "no files" : `${lines} ${lines === 1 ? "file" : "files"}`
      : undefined;
    return {
      toolName,
      category: "explore",
      verb: "Found",
      activeVerb: "Finding",
      target,
      mutatedFile: false,
      isNewOrWrite: false,
      diffAdded: 0,
      diffRemoved: 0,
      linesWritten: 0,
      outcome,
      isFailure: hasResult && isError,
      errorLine: hasResult && isError ? extractErrorLine(resultText) : undefined,
    };
  }

  if (toolName === "ls") {
    const short = formatShortPath(asString(args.path), cwd);
    const lines = hasResult && !isError ? countToolResultLines(resultText, "ls") : 0;
    const outcome = hasResult && !isError
      ? lines === 0 ? "empty" : `${lines} ${lines === 1 ? "entry" : "entries"}`
      : undefined;
    return {
      toolName,
      category: "explore",
      verb: "Listed",
      activeVerb: "Listing",
      target: short,
      mutatedFile: false,
      isNewOrWrite: false,
      diffAdded: 0,
      diffRemoved: 0,
      linesWritten: 0,
      outcome,
      isFailure: hasResult && isError,
      errorLine: hasResult && isError ? extractErrorLine(resultText) : undefined,
    };
  }

  if (toolName === "edit") {
    const rawPath = asString(args.file_path ?? args.path);
    const short = formatShortPath(rawPath, cwd);
    const succeeded = hasResult && !isError;
    const stats = succeeded ? parseDiffStats(details.diff) : { added: 0, removed: 0 };
    const outcome = succeeded && (stats.added > 0 || stats.removed > 0)
      ? `+${stats.added} -${stats.removed}`
      : undefined;
    return {
      toolName,
      category: "edit",
      verb: "Edited",
      activeVerb: argsComplete ? "Editing" : "Preparing edit",
      target: short,
      filePath: rawPath ? resolve(cwd || "/", sanitizeInline(rawPath)) : undefined,
      fileLabel: short,
      mutatedFile: succeeded && Boolean(rawPath),
      isNewOrWrite: false,
      diffAdded: stats.added,
      diffRemoved: stats.removed,
      linesWritten: 0,
      outcome,
      isFailure: hasResult && isError,
      errorLine: hasResult && isError ? extractErrorLine(resultText) : undefined,
    };
  }

  if (toolName === "write") {
    const rawPath = asString(args.file_path ?? args.path);
    const short = formatShortPath(rawPath, cwd);
    const succeeded = hasResult && !isError;
    const content = argsComplete ? asString(args.content) : undefined;
    const linesWritten = succeeded && content !== undefined ? countContentLines(content) : 0;
    return {
      toolName,
      category: "write",
      verb: "Wrote",
      activeVerb: argsComplete ? "Writing" : "Preparing write",
      target: short,
      filePath: rawPath ? resolve(cwd || "/", sanitizeInline(rawPath)) : undefined,
      fileLabel: short,
      mutatedFile: succeeded && Boolean(rawPath),
      isNewOrWrite: true,
      diffAdded: 0,
      diffRemoved: 0,
      linesWritten,
      outcome: succeeded && linesWritten > 0 ? `${linesWritten} ${linesWritten === 1 ? "line" : "lines"}` : undefined,
      isFailure: hasResult && isError,
      errorLine: hasResult && isError ? extractErrorLine(resultText) : undefined,
    };
  }

  if (toolName === "bash" || toolName === "powershell") {
    const rawCommand = asString(args.command) ?? "";
    const { displayHead, extraLines } = unwrapShellCommand(rawCommand, cwd);
    const readOnly = argsComplete && isReadOnlyBashCommand(rawCommand);
    const targetCore = displayHead ? truncateToWidth(displayHead, 56, "…") : "…";
    const target = extraLines > 0 && displayHead && !displayHead.startsWith("write ") && !displayHead.startsWith("append ")
      ? `${targetCore} (${extraLines} more ${extraLines === 1 ? "line" : "lines"})`
      : targetCore;
    const bashOut = hasResult
      ? extractBashOutcome(rawCommand, resultText, isError)
      : { isFailure: false };
    return {
      toolName,
      category: readOnly ? "explore" : "command",
      verb: readOnly ? "Checked" : "Ran",
      activeVerb: argsComplete ? "Running" : "Preparing command",
      target,
      mutatedFile: false,
      isNewOrWrite: false,
      diffAdded: 0,
      diffRemoved: 0,
      linesWritten: 0,
      outcome: bashOut.outcome,
      gitMilestone: bashOut.gitMilestone,
      isFailure: bashOut.isFailure,
      errorLine: bashOut.errorLine,
      commandKey: rawCommand ? normalizeCommandKey(rawCommand) : undefined,
    };
  }

  if (toolName === "todo") {
    const op = sanitizeInline(args.op) || "update";
    const snap = hasResult && !isError ? parseTodoSnapshot(args, input.result) : undefined;
    const target = snap && snap.total > 0
      ? `${snap.done}/${snap.total}${snap.current ? ` · ${truncateToWidth(snap.current, 36, "…")}` : ""}`
      : sanitizeInline(args.task) || op;
    return {
      toolName,
      category: "todo",
      verb: "Todo",
      activeVerb: "Updating todo",
      target,
      mutatedFile: false,
      isNewOrWrite: false,
      diffAdded: 0,
      diffRemoved: 0,
      linesWritten: 0,
      isFailure: hasResult && isError,
      errorLine: hasResult && isError ? extractErrorLine(resultText) : undefined,
      todo: snap,
    };
  }

  if (toolName === "ultracompress_recall") {
    const query = truncateToWidth(sanitizeInline(args.query), 36, "…");
    return {
      toolName,
      category: "explore",
      verb: "Recalled",
      activeVerb: "Recalling",
      target: query ? `"${query}"` : "history",
      mutatedFile: false,
      isNewOrWrite: false,
      diffAdded: 0,
      diffRemoved: 0,
      linesWritten: 0,
      isFailure: hasResult && isError,
      errorLine: hasResult && isError ? extractErrorLine(resultText) : undefined,
    };
  }

  if (toolName === "ultraterm_subagents" || toolName === "ultraterm_hub") {
    const details = asRecord(asRecord(input.result).details);
    const run = asRecord(details.run);
    const runTasks = Array.isArray(run.tasks) ? run.tasks.map(asRecord) : [];
    const argTasks = Array.isArray(args.tasks) ? args.tasks.map(asRecord) : [];
    const tasks = runTasks.length > 0 ? runTasks : argTasks;
    const taskCount = tasks.length;
    const firstLabel = taskCount === 1 ? truncateToWidth(sanitizeInline(tasks[0]?.label), 40, "…") : "";
    const action = sanitizeInline(args.action ?? details.action).toLowerCase();
    const runId = sanitizeInline(args.runId ?? run.runId ?? run.id);
    const runState = sanitizeInline(run.state).toLowerCase();

    let target: string;
    if (firstLabel) target = firstLabel;
    else if (taskCount > 0) target = `${taskCount} ${taskCount === 1 ? "task" : "tasks"}`;
    else if (toolName === "ultraterm_subagents") target = truncateToWidth(sanitizeInline(args.goal), 40, "…") || "subagents";
    else if (action && runId) target = `${action} · ${runId}`;
    else target = action || "subagents";

    let outcome: string | undefined;
    if (hasResult && !isError && runState && runState !== "running") {
      if (runTasks.length > 0) {
        const counts = new Map<string, number>();
        for (const t of runTasks) {
          const st = sanitizeInline(t.state).toLowerCase() || "done";
          counts.set(st, (counts.get(st) ?? 0) + 1);
        }
        const done = counts.get("done") ?? 0;
        const failedCount = counts.get("failed") ?? 0;
        const timedOut = counts.get("timed_out") ?? 0;
        const cancelled = (counts.get("cancelled") ?? 0) + (counts.get("aborted") ?? 0);
        if (done === runTasks.length) {
          outcome = runTasks.length === 1 ? "done" : `${done} done`;
        } else {
          const parts: string[] = [];
          if (done > 0) parts.push(`${done} done`);
          if (failedCount > 0) parts.push(`${failedCount} failed`);
          if (timedOut > 0) parts.push(`${timedOut} timed out`);
          if (cancelled > 0) parts.push(`${cancelled} cancelled`);
          outcome = parts.join(" · ") || runState;
        }
      } else {
        outcome = runState.replace(/_/g, " ");
      }
    }

    // A settled run whose worker failed, timed out or was cancelled is a failure: it shows "!" and the worker's own
    // cause, never a green check that hides it.
    let workerFailed: string | undefined;
    if (hasResult && !isError && runState && runState !== "running") {
      const bad = runTasks.find((t) => ["failed", "timed_out", "aborted", "cancelled", "interrupted"].includes(sanitizeInline(t.state).toLowerCase()));
      if (bad) workerFailed = truncateToWidth(sanitizeInline(bad.error) || `${sanitizeInline(bad.label) || "a worker"} ${sanitizeInline(bad.state).replace(/_/g, " ")}`, 160, "…");
    }
    const noun = taskCount === 1 ? "Subagent" : "Subagents";
    const activeVerb = toolName === "ultraterm_hub" && action === "wait"
      ? (taskCount === 1 ? "Waiting for subagent" : "Waiting for subagents")
      : (taskCount === 1 ? "Running subagent" : "Running subagents");
    return {
      toolName,
      category: "subagent",
      verb: noun,
      activeVerb,
      target,
      mutatedFile: false,
      isNewOrWrite: false,
      diffAdded: 0,
      diffRemoved: 0,
      linesWritten: 0,
      outcome,
      isFailure: (hasResult && isError) || workerFailed !== undefined,
      errorLine: hasResult && isError ? extractErrorLine(resultText) : workerFailed,
    };
  }

  if (toolName === "load_tools") {
    return {
      toolName,
      category: "other",
      verb: "Loaded",
      activeVerb: "Loading",
      target: "tools",
      mutatedFile: false,
      isNewOrWrite: false,
      diffAdded: 0,
      diffRemoved: 0,
      linesWritten: 0,
      isFailure: hasResult && isError,
      errorLine: hasResult && isError ? extractErrorLine(resultText) : undefined,
    };
  }

  const custom = formatCustomToolName(toolName);
  const firstArg = firstMeaningfulArg(args);
  const target = firstArg ? `${custom.display}(${firstArg})` : custom.display;
  const firstResultLine = hasResult && !isError
    ? sanitizeMultiline(resultText).split("\n").map((l) => l.trim()).find(Boolean)
    : undefined;
  return {
    toolName,
    category: custom.isMcp ? "mcp" : "other",
    verb: custom.isMcp ? "Called" : "Ran",
    activeVerb: "Running",
    target,
    mutatedFile: false,
    isNewOrWrite: false,
    diffAdded: 0,
    diffRemoved: 0,
    linesWritten: 0,
    outcome: firstResultLine && firstResultLine.length <= 48 && !firstResultLine.startsWith("{")
      ? sanitizeInline(firstResultLine)
      : undefined,
    isFailure: hasResult && isError,
    errorLine: hasResult && isError ? extractErrorLine(resultText) : undefined,
  };
}
