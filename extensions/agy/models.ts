// The model list is whatever `agy models` prints for the signed-in account; no model id lives in this source.
import { homedir } from "node:os";
import type { Model } from "@earendil-works/pi-ai";
import { learnedContextWindows, learnedEfforts } from "./acp/options.ts";
import { AgyError, cleanAgyText, errorFromResult } from "./errors.ts";
import { agyBin, runAgy } from "./process.ts";
import { clearProbeCache, readCachedContextWindows, resolveAgyBinary, sharedModelsProbe, THROTTLE_FLOOR_MS, THROTTLED, type ProbeOutcome, type ProbeResult } from "./probe-cache.ts";

export const PROVIDER_ID = "agy";
export const API_ID = "agy-stream-json";
export const ASSUMED_CONTEXT_WINDOW = 200_000;
export const ASSUMED_MAX_OUTPUT = 64_000;

export interface AgyModel { id: string; name: string }

/** Parse `agy models` output: one `<slug>  <display name>` per line. Header/footer lines are skipped. */
export function parseModels(stdout: string): AgyModel[] {
  const out: AgyModel[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^([a-z0-9][a-z0-9._-]*)\s+(\S.*)$/.exec(line.trim());
    if (match && !out.some((m) => m.id === match[1])) out.push({ id: match[1], name: match[2].trim() });
  }
  return out;
}

/** Clears this process's answers and the shared probe cache file at the configured path (tests). */
export const clearModelCache = (env: Record<string, string | undefined> = process.env) => clearProbeCache(env);

/** Run `agy models` once, from the home directory (never the session's cwd), and name the outcome. */
async function probeModels(env: Record<string, string | undefined>): Promise<ProbeOutcome> {
  let result;
  try { result = await runAgy({ args: ["models"], cwd: homedir(), env, timeoutMs: 20_000 }); }
  catch (error) { return { ok: false, error: error instanceof AgyError ? error : new AgyError("failed", cleanAgyText(String((error as Error)?.message ?? error))), throttled: false }; }
  const text = `${result.stdout}\n${result.stderr}`;
  const firstLine = () => cleanAgyText(text.split("\n").map((l) => l.trim()).find((l) => THROTTLED.test(l)) ?? text.split("\n").filter((l) => l.trim() && !/^fetching/i.test(l.trim()))[0] ?? "no output");
  if (result.timedOut) return { ok: false, error: new AgyError("timeout", "`agy models` did not answer within 20 s"), throttled: false };
  const models = result.code === 0 ? parseModels(result.stdout) : [];
  if (models.length > 0) return { ok: true, models };
  if (THROTTLED.test(text)) {
    return { ok: false, throttled: true, error: new AgyError("throttled", `\`agy models\` was throttled by the service (agy said: ${firstLine()}). Steak Pi waits at least ${THROTTLE_FLOOR_MS / 60_000} min before asking again.`) };
  }
  if (result.code === 0) return { ok: false, throttled: false, error: new AgyError("model-unavailable", "`agy models` listed no models for this account's plan.") };
  const error = errorFromResult(text, "");
  const exitDesc = result.signal ? `signal ${result.signal}` : `exit ${result.code}`;
  return { ok: false, throttled: false, error: error.kind === "failed" ? new AgyError("failed", `\`agy models\` failed (${exitDesc}): ${firstLine()}`) : error };
}

/**
 * The signed-in account's models, with why a cached answer was used. Throws a named error: agy missing, not signed in,
 * throttled, or an empty list. Shared across callers and Pi processes (see probe-cache.ts); `force` is for an explicit
 * user check and still respects the 30 s floor and any throttle.
 */
export async function probeAgyModels(env: Record<string, string | undefined> = process.env, options: { signal?: AbortSignal; force?: boolean } = {}): Promise<ProbeResult> {
  const key = resolveAgyBinary(agyBin(env), env);
  return sharedModelsProbe(key, () => probeModels(env), { env, signal: options.signal, force: options.force });
}

/** The signed-in account's models. Throws a named error: agy missing, not signed in, throttled, or an empty list. */
export async function listAgyModels(env: Record<string, string | undefined> = process.env, signal?: AbortSignal): Promise<AgyModel[]> {
  return (await probeAgyModels(env, { signal })).models;
}

export function toPiModel(m: AgyModel): Model<typeof API_ID> {
  const cachedWindow = readCachedContextWindows(resolveAgyBinary(agyBin(process.env), process.env), process.env)[m.id];
  return {
    id: m.id,
    name: m.name,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://agy",
    input: ["text"],
    reasoning: true,
    // Used through the signed-in account's plan, not billed per token by Steak Pi.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Real values learned from the ACP server replace the pre-first-turn guess.
    contextWindow: learnedContextWindows.get(m.id) ?? cachedWindow ?? ASSUMED_CONTEXT_WINDOW,
    thinkingLevelMap: learnedEfforts.get(m.id),
    maxTokens: ASSUMED_MAX_OUTPUT,
  };
}
