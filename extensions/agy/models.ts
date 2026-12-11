// The model list is whatever `agy models` prints for the signed-in account; no model id lives in this source.
import { homedir } from "node:os";
import type { Model } from "@earendil-works/pi-ai";
import { learnedContextWindows, learnedEfforts } from "./acp/options.ts";
import { AgyError, cleanAgyText, errorFromResult, SIGNED_OUT } from "./errors.ts";
import { agyBin, runAgy } from "./process.ts";
import { clearProbeCache, readCachedContextWindows, readCachedModels, resolveAgyBinary, sharedModelsProbe, THROTTLE_FLOOR_MS, THROTTLED, type ProbeOutcome, type ProbeResult } from "./probe-cache.ts";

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
  // Sign-in text wins over a timeout or an empty list, so a signed-out agy still hides the provider.
  if ((result.timedOut || result.code !== 0 || parseModels(result.stdout).length === 0) && SIGNED_OUT.test(text) && !THROTTLED.test(text)) {
    return { ok: false, throttled: false, error: new AgyError("signed-out", `agy is not signed in (agy said: ${firstLine()}); run agy once to sign in.`) };
  }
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

const THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh)$/i;
const VALID_MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

/**
 * Extract explicit `agy/<id>` (or `--provider agy --model <id>`) model IDs from CLI argv.
 * Keeps Steak Pi provider-neutral (zero built-in model IDs) while preventing fresh-startup
 * `Model "agy/..." not found` exits before the background `agy models` refresh runs.
 */
export function requestedAgyModelIds(argv: readonly string[] = process.argv.slice(2)): string[] {
  let explicitProvider: string | undefined;
  const rawModels: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--provider" && i + 1 < argv.length) {
      explicitProvider = argv[++i];
    } else if (arg.startsWith("--provider=")) {
      explicitProvider = arg.slice("--provider=".length);
    } else if ((arg === "--model" || arg === "-m") && i + 1 < argv.length) {
      rawModels.push(argv[++i]);
    } else if (arg.startsWith("--model=")) {
      rawModels.push(arg.slice("--model=".length));
    }
  }
  const out: string[] = [];
  const providerIsAgy = explicitProvider?.trim().toLowerCase() === PROVIDER_ID;
  for (const raw of rawModels) {
    const trimmed = raw.trim();
    let id: string | undefined;
    if (trimmed.toLowerCase().startsWith(`${PROVIDER_ID}/`)) {
      id = trimmed.slice(PROVIDER_ID.length + 1);
    } else if (providerIsAgy && !trimmed.includes("/")) {
      id = trimmed;
    }
    if (!id) continue;
    id = id.replace(THINKING_SUFFIX, "").trim();
    if (VALID_MODEL_ID.test(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Synchronous startup models for the `agy` provider: uses the shared probe cache first, and
 * includes any explicitly requested CLI `agy/<id>` so startup never crashes before `fetchModels` runs.
 */
export function seedAgyModels(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv.slice(2),
): Model<typeof API_ID>[] {
  const key = resolveAgyBinary(agyBin(env), env);
  const models: AgyModel[] = [...readCachedModels(key, env)];
  for (const id of requestedAgyModelIds(argv)) {
    if (!models.some((m) => m.id.toLowerCase() === id.toLowerCase())) {
      models.push({ id, name: id });
    }
  }
  return models.map((m) => toPiModel(m, env));
}

export function toPiModel(m: AgyModel, env: Record<string, string | undefined> = process.env): Model<typeof API_ID> {
  const cachedWindow = readCachedContextWindows(resolveAgyBinary(agyBin(env), env), env)[m.id];
  return {
    id: m.id,
    name: m.name,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://agy",
    input: ["text", "image"],
    reasoning: true,
    // Used through the signed-in account's plan, not billed per token by Steak Pi.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Real values learned from the ACP server replace the pre-first-turn guess.
    contextWindow: learnedContextWindows.get(m.id) ?? cachedWindow ?? ASSUMED_CONTEXT_WINDOW,
    thinkingLevelMap: learnedEfforts.get(m.id),
    maxTokens: ASSUMED_MAX_OUTPUT,
  };
}
