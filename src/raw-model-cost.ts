// The operator's own custom-model entry, read raw from Pi's models.json. Pi's model composer fills an all-zero
// price for any custom model defined without one, so the composed registry cost cannot tell an operator-typed zero
// from that default. The raw file can: a cost row must be present with every price a literal zero.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PRICE_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const rawModelsPath = (): string => join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "models.json");

let cached: { path: string; signature: string; config: unknown } | undefined;

function readModelsJson(path: string): unknown {
  const stat = statSync(path);
  const signature = `${stat.mtimeMs}:${stat.size}`;
  if (cached?.path === path && cached.signature === signature) return cached.config;
  const config: unknown = JSON.parse(readFileSync(path, "utf8"));
  cached = { path, signature, config };
  return config;
}

/** The baseUrl Pi resolves for exactly this provider/model from the operator's raw models.json: the model entry's own
 * `baseUrl`, else its provider entry's. Undefined when neither declares one (then there is nothing to bind to) or the
 * file cannot be read. Used to bind a free-price exemption to the endpoint the entry describes, so a listed id cannot
 * point at another (paid) endpoint. */
export function rawModelBaseUrl(provider: string, id: string): string | undefined {
  try {
    const config = readModelsJson(rawModelsPath());
    if (!isRecord(config) || !isRecord(config.providers)) return undefined;
    const entry = config.providers[provider];
    if (!isRecord(entry) || !Array.isArray(entry.models)) return undefined;
    const matches = entry.models.filter((model): model is Record<string, unknown> => isRecord(model) && model.id === id);
    if (matches.length !== 1) return undefined;
    // Pi resolves a model's endpoint as its own baseUrl, else the provider entry's.
    const baseUrl = matches[0]!.baseUrl ?? entry.baseUrl;
    return typeof baseUrl === "string" && baseUrl ? baseUrl : undefined;
  } catch { return undefined; }
}

/** True only when models.json holds a custom entry for exactly this provider/model whose `cost` row is present with
 * input, output, cacheRead and cacheWrite all the number 0. Unreadable, missing, malformed or partial: false (fail closed). */
export function rawModelHasZeroCostRow(provider: string, id: string): boolean {
  try {
    const config = readModelsJson(rawModelsPath());
    if (!isRecord(config) || !isRecord(config.providers)) return false;
    const entry = config.providers[provider];
    if (!isRecord(entry) || !Array.isArray(entry.models)) return false;
    const matches = entry.models.filter((model): model is Record<string, unknown> => isRecord(model) && model.id === id);
    if (matches.length !== 1) return false;
    const cost = matches[0]!.cost;
    return isRecord(cost) && PRICE_KEYS.every((key) => Object.hasOwn(cost, key) && cost[key] === 0);
  } catch { return false; }
}
