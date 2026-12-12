// Values learned from the ACP server instead of guessed by Steak Pi: context size, model ids and effort levels.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ModelThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { agyBin } from "../process.ts";
import { readCachedContextWindows, resolveAgyBinary } from "../probe-cache.ts";

/** Windows and effort levels learned from the server, reused for model listing before the next ACP session exists. */
export const learnedContextWindows = new Map<string, number>();
export const learnedEfforts = new Map<string, ThinkingLevelMap>();

export interface AcpConfigOptionValue { value: string; name?: string; description?: string }
export interface AcpConfigOption {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  type?: string;
  currentValue?: string | boolean;
  options?: AcpConfigOptionValue[];
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

/** Accept both ACP's camelCase usage fields and the snake_case fields agy also emits. */
export interface RawAcpUsage {
  inputTokens?: number; input_tokens?: number;
  cacheReadTokens?: number; cache_read_tokens?: number;
  cacheWriteTokens?: number; cache_write_tokens?: number;
  outputTokens?: number; output_tokens?: number;
  reasoningTokens?: number; thinking_tokens?: number;
  totalTokens?: number; total_tokens?: number;
  used?: number; size?: number;
}

const pick = (raw: RawAcpUsage, camel: keyof RawAcpUsage, snake: keyof RawAcpUsage) => num(raw[camel]) || num(raw[snake]);

/** ACP counts input across every step of a tool-call turn; Pi's overflow check needs single-call occupancy. */
export function normalizeAcpUsage(raw: RawAcpUsage): AssistantMessage["usage"] {
  let input = pick(raw, "inputTokens", "input_tokens");
  let cacheRead = pick(raw, "cacheReadTokens", "cache_read_tokens");
  const output = pick(raw, "outputTokens", "output_tokens");
  const cacheWrite = pick(raw, "cacheWriteTokens", "cache_write_tokens");
  const reasoning = pick(raw, "reasoningTokens", "thinking_tokens");
  const totalTokens = pick(raw, "totalTokens", "total_tokens") || num(raw.used) || input + output;
  const prompt = input + cacheRead;
  if (totalTokens > 0 && prompt > totalTokens) {
    // Keep the cached/non-cached ratio, but make the buckets sum to this call's occupancy.
    cacheRead = Math.floor((cacheRead / prompt) * totalTokens);
    input = totalTokens - cacheRead;
  }
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  return { input, output, cacheRead, cacheWrite, reasoning, totalTokens, cost };
}

const LEVEL_ALIASES: Record<string, string[]> = {
  off: ["low", "minimal", "none", "off"],
  minimal: ["low", "minimal"],
  low: ["low", "minimal"],
  medium: ["medium", "moderate"],
  high: ["high"],
  xhigh: ["extra", "xhigh", "very high", "higher"],
  max: ["max", "maximum", "extra", "high"],
};

export function thoughtOption(options: AcpConfigOption[]): AcpConfigOption | undefined {
  return options.find((o) => o.category === "thought_level" || /thought|reason|effort|thinking/i.test(o.id))
    ?? options.find((o) => o.options?.some((v) => LEVEL_ALIASES.max.includes((v.value || v.name || "").toLowerCase())));
}

/** Map Pi's thinking level to a value the server actually advertised (e.g. Low/Medium/High/Extra/Max). */
export function effortForAcp(level: string | undefined, options: AcpConfigOption[]): string | undefined {
  const option = thoughtOption(options);
  const values = option?.options?.map((optionValue) => optionValue.value ?? optionValue.name ?? "").filter(Boolean) ?? [];
  if (values.length === 0) return undefined;
  // A reasoning level already translated by Pi may itself be a server value.
  const direct = values.find((value) => value.toLowerCase() === String(level ?? "").toLowerCase());
  if (direct) return direct;
  for (const alias of LEVEL_ALIASES[String(level ?? "medium")] ?? LEVEL_ALIASES.medium) {
    const match = values.find((value) => value.toLowerCase() === alias || (option?.options?.find((v) => v.value === value)?.name ?? "").toLowerCase() === alias);
    if (match) return match;
  }
  return values[0];
}

export function thinkingLevelMapFromOptions(options: AcpConfigOption[]): ThinkingLevelMap {
  const levels: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const map: ThinkingLevelMap = {};
  for (const level of levels) map[level] = effortForAcp(level, options) ?? null;
  return map;
}

/** A context window can come from an ACP config option or from a `usage_update.size`. */
export function contextWindowFromOptions(options: AcpConfigOption[]): number | undefined {
  const option = options.find((o) => /context|window/i.test(o.id) || o.category === "model_config");
  const value = String(option?.currentValue ?? "").trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(value);
  if (!match) return undefined;
  const tokens = Number(match[1]) * (match[2] === "k" ? 1_000 : match[2] === "m" ? 1_000_000 : 1);
  return Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSCRIPT_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_TRANSCRIPT_SCAN_BYTES = 64 * 1024 * 1024;

/** Server-learned or cached context window for an agy model (works even when the Model object is frozen). */
export function effectiveAgyContextWindow(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): number | undefined {
  if (!modelId) return undefined;
  const inMemory = learnedContextWindows.get(modelId);
  if (inMemory && inMemory > 0) return inMemory;
  const key = resolveAgyBinary(agyBin(env), env);
  const cached = readCachedContextWindows(key, env)[modelId];
  return cached && cached > 0 ? cached : undefined;
}

export interface TranscriptUsageCursor {
  offset: number;
  seenSteps: Set<number>;
}

/**
 * Incrementally read per-step token counts (`input_tokens`, `cache_read_tokens`, `output_tokens`)
 * from agy's local session transcript for `sessionId`.
 *
 * ACP's `usage_update` only carries aggregate occupancy (`used`/`size`) and typically arrives at
 * turn end rather than on every tool-use step. When agy writes its standard local transcript under
 * `~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl`, reading newly
 * appended `PLANNER_RESPONSE` lines gives exact per-step input, cache-read, and output totals.
 * Returns undefined when unavailable so callers fall back cleanly to ACP `usage_update`.
 */
export function readAgyTranscriptUsageDelta(
  sessionId: string,
  cursor: TranscriptUsageCursor,
  env: Record<string, string | undefined> = process.env,
): AssistantMessage["usage"] | undefined {
  if (!UUID_RE.test(sessionId)) return undefined;
  const home = env.HOME?.trim() || homedir();
  if (!home) return undefined;
  const transcriptPath = join(home, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
  let fd: number | undefined;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    if (size < cursor.offset) {
      cursor.offset = 0;
      cursor.seenSteps.clear();
    }
    if (size - cursor.offset <= 0) return undefined;
    let input = 0;
    let cacheRead = 0;
    let output = 0;
    let lastOccupancy = 0;
    let matched = 0;
    let scanned = 0;
    while (cursor.offset < size && scanned < MAX_TRANSCRIPT_SCAN_BYTES) {
      const remaining = size - cursor.offset;
      const toRead = Math.min(remaining, TRANSCRIPT_CHUNK_BYTES, MAX_TRANSCRIPT_SCAN_BYTES - scanned);
      if (toRead <= 0) break;
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, cursor.offset);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        // Single line exceeds chunk size: skip past it if EOF was not reached, else wait for writer to finish the line.
        if (bytesRead < TRANSCRIPT_CHUNK_BYTES) break;
        cursor.offset += bytesRead;
        scanned += bytesRead;
        continue;
      }
      const advance = lastNewline + 1;
      const chunk = slice.subarray(0, advance).toString("utf8");
      cursor.offset += advance;
      scanned += advance;
      for (const line of chunk.split("\n")) {
        if (!line || !line.includes("PLANNER_RESPONSE")) continue;
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (parsed.type !== "PLANNER_RESPONSE") continue;
        if (typeof parsed.step_index === "number" && Number.isFinite(parsed.step_index)) {
          if (cursor.seenSteps.has(parsed.step_index)) continue;
          cursor.seenSteps.add(parsed.step_index);
        }
        const stepIn = num(parsed.input_tokens);
        const stepCacheRead = num(parsed.cache_read_tokens);
        const stepOut = num(parsed.output_tokens);
        if (stepIn === 0 && stepCacheRead === 0 && stepOut === 0) continue;
        input += stepIn;
        cacheRead += stepCacheRead;
        output += stepOut;
        lastOccupancy = stepIn + stepCacheRead + stepOut;
        matched++;
      }
    }
    if (matched === 0) return undefined;
    return {
      input,
      output,
      cacheRead,
      cacheWrite: 0,
      reasoning: 0,
      // Single-call occupancy for context-window tracking; equals input+cacheRead+output on 1:1 steps.
      totalTokens: lastOccupancy,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

const EFFORT_SUFFIX = /^(.*)-(none|minimal|low|medium|high|xhigh|max)$/i;

/**
 * Map a listed agy model id onto the ACP session's model option. `agy models` lists effort variants
 * (`<base>-high`, `<base>-xhigh`) while the ACP session offers the base model (`<base>`) and a
 * separate thought_level. Returns the exact offered value, or the base plus the effort; undefined when neither is offered.
 */
export function acpModelSelection(modelId: string | undefined, offered: readonly string[]): { model: string; effort?: string } | undefined {
  if (!modelId) return undefined;
  if (offered.includes(modelId)) return { model: modelId };
  const match = EFFORT_SUFFIX.exec(modelId);
  if (match && offered.includes(match[1])) return { model: match[1], effort: match[2].toLowerCase() };
  return undefined;
}
