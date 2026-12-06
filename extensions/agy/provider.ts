import { createProvider, type Model } from "@earendil-works/pi-ai";
import { streamAgyAcp } from "./acp/stream.ts";
import { AgyError } from "./errors.ts";
import { API_ID, listAgyModels, probeAgyModels, PROVIDER_ID, seedAgyModels, toPiModel } from "./models.ts";
import { streamAgy } from "./stream.ts";

export const MARKER_KEY = "agy-external";

export interface AgyProviderOptions {
  /** Isolates concurrent ACP sessions (for example parallel USAP workers) in the same process. */
  sessionKey?: string;
  /** Enforce bounded USAP worker isolation (mandatory ACP, no headless fallback, no parent UI handlers).
   * Defaults to true whenever `sessionKey` is set. */
  isolated?: boolean;
  /** Working directory for `agy acp` / headless `agy` runs (defaults to process.cwd()). */
  cwd?: string;
  /** Pre-populated models (e.g. a USAP worker's already-resolved model) to avoid redundant `agy models` probes. */
  initialModels?: readonly Model<typeof API_ID>[];
}

/**
 * Status for `agy-status` and for check(): ok with the model count (and why a cached answer was used), or the named cause.
 * check() runs on every Pi availability refresh, so it never forces a probe; `force` is for the explicit `/agy-status`.
 */
export async function agyStatus(signal?: AbortSignal, options: { force?: boolean } = {}): Promise<{ ok: true; models: number; cached: boolean; note?: string } | { ok: false; error: AgyError }> {
  try {
    const result = await probeAgyModels(process.env, { signal, force: options.force });
    return { ok: true, models: result.models.length, cached: result.cached, note: result.note };
  } catch (error) { return { ok: false, error: error instanceof AgyError ? error : new AgyError("failed", String((error as Error)?.message ?? error)) }; }
}

export function createAgyProvider(options: AgyProviderOptions = {}) {
  const { sessionKey, cwd, initialModels } = options;
  const isolated = options.isolated ?? Boolean(sessionKey);
  return createProvider({
    id: PROVIDER_ID,
    name: "Google Antigravity CLI (agy)",
    baseUrl: "process://agy",
    auth: {
      apiKey: {
        name: "agy sign-in",
        // Configured only when agy is installed and signed in, so Pi hides the models otherwise. agy owns its credentials.
        async check({ signal }) {
          const status = await agyStatus(signal);
          return status.ok ? { type: "api_key" as const, source: "Antigravity CLI (agy)" } : undefined;
        },
        async resolve({ signal }) {
          signal.throwIfAborted();
          return { auth: { apiKey: "external-process" }, source: "Antigravity CLI (agy)" };
        },
      },
    },
    models: initialModels ? [...initialModels] : seedAgyModels(),
    async fetchModels({ signal }) {
      return (await listAgyModels(process.env, signal)).map((m) => toPiModel(m));
    },
    // streamSimple honours STEAK_PI_AGY_TRANSPORT / STEAK_DSH_AGY_TRANSPORT (acp | headless | auto).
    // stream (non-simple) keeps the original headless behaviour.
    api: {
      stream: (model, context, streamOptions) => streamAgy(model, context, cwd ? { ...streamOptions, cwd } : streamOptions),
      streamSimple: (model, context, streamOptions) =>
        streamAgyAcp(model, context, (sessionKey || cwd || isolated) ? { ...streamOptions, ...(sessionKey ? { sessionKey } : {}), ...(cwd ? { cwd } : {}), ...(isolated ? { isolated } : {}) } : streamOptions),
    },
  });
}

export { API_ID, PROVIDER_ID };
