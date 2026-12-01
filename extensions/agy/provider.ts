import { createProvider } from "@earendil-works/pi-ai";
import { streamAgyAcp } from "./acp/stream.ts";
import { AgyError } from "./errors.ts";
import { API_ID, listAgyModels, probeAgyModels, PROVIDER_ID, toPiModel } from "./models.ts";
import { streamAgy } from "./stream.ts";

export const MARKER_KEY = "agy-external";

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

export function createAgyProvider() {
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
    models: [],
    async fetchModels({ signal }) {
      return (await listAgyModels(process.env, signal)).map(toPiModel);
    },
    // streamSimple honours STEAK_PI_AGY_TRANSPORT / STEAK_DSH_AGY_TRANSPORT (acp | headless | auto).
    // stream (non-simple) keeps the original headless behaviour.
    api: { stream: streamAgy, streamSimple: streamAgyAcp },
  });
}

export { API_ID, PROVIDER_ID };
