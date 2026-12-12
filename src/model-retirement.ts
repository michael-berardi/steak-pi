/**
 * A provider withdrawal is an exact, reversible exclusion. Never edit routing.json,
 * the profile manifests or their manual hide lists. UltraTerm's ProfileVisibility
 * and the coordinator consume this same private file after the catalog merge.
 */
import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { withLock, writeAtomic } from "./local/store.ts";
import { routingConfigPath } from "./routing-config.ts";

export const retirementStatePath = (): string =>
  process.env.STEAK_PI_MODEL_RETIREMENT || join(homedir(), ".pi", "agent", "usap", "model-retirement.json");

// A fixture, preview or alternate routing file must never retire a live operator route.
export const retirementEnabled = () => !!process.env.STEAK_PI_MODEL_RETIREMENT ||
  routingConfigPath() === join(homedir(), ".config", "ultraterm", "routing.json");

const causes = ["model-not-found", "model-deprecated", "model-removed", "no-endpoints", "free-tier-ended", "missing-from-catalog"] as const;
type Cause = typeof causes[number];
interface RecordEntry {
  cause: Cause;
  at: number;
  status: "active" | "restored";
  restoredAt?: number;
  absentAt?: number;
}
interface State { v: 1; routes: Record<string, RecordEntry> }

const subscription = /^(?:claude-code(?:-api)?|claude-subscription|anthropic|openai-codex|codex|agy|google-ai-plan|google-ai-ultra)$/i;
const validRoute = (route: string) => /^[\w.-]+\/[\w.~/+:@-]+$/.test(route) && route.length <= 256;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function httpStatusOf(message: string): number | undefined {
  const status = /(?:^\s*|\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:[ _]?code)?|code|error)\b["':=\s-]{0,6})([45]\d\d)\b/i.exec(message);
  return status ? Number(status[1]) : undefined;
}

/** Accept only the provider's terminal error, never assistant text, tool output or task summaries.
 * Fail closed on mixed signals. An exhausted free allowance is not an ended promotion. */
export function removalCause(provider: string, message: string, id?: string): Cause | undefined {
  if (!message || message.length > 8192) return;
  const status = httpStatusOf(message);
  if (status !== undefined && ![400, 404, 410, 429].includes(status)) return;
  const text = message.replace(/[_-]+/g, " ");
  if (/quota|usage (?:limit|cap)|limit reached|rate limit|too many requests|your free trial|retry|try again|resets?\b|temporar|overload|outage|capacity|until\b|\b(?:today|daily|weekly|monthly)\b|credit|billing|balance|insufficient|allowance|\bplan\b|subscription|access|permission|authentic|unauthori|forbidden|region|country|policy|privacy|guardrail|moderation|matching|from (?:the |your )?request|support(?:ing|s)\b|tool use|context (?:length|window)|\b(?:401|403|5\d\d)\b/i.test(text)) return;
  const promo = /\bfree[ _-](?:tier|period|promo(?:tion)?|trial|route)\b(?: for (?:this |the )?model(?: ([\w./~:@+-]+))??)? (?:has |is )?(?:ended|expired|over|discontinued)\b/i.exec(message);
  const freeEnded = promo && (!promo[1] || !id || promo[1] === id || promo[1] === `${provider}/${id}`);
  if (status === 429 || /\b429\b/.test(message)) return !subscription.test(provider) && freeEnded ? "free-tier-ended" : undefined;
  if (freeEnded) return "free-tier-ended";

  // Match a single model token. Prose about model metadata, a future change or a
  // different route in an upstream diagnostic is not a withdrawal of this model.
  const matches = (named?: string) => !named || (!/^(?:metadata|name|parameter|alias|version|endpoint|list|deployment|configuration|file|will|not)$/i.test(named)
    && (!id || named === id || named === `${provider}/${id}`));
  const model = /\bmodel(?: ['"\x60]?([\w./~:@+-]+)['"\x60]?)?? ((?:has been |was |is )?(?:deprecated|removed|retired|discontinued|decommissioned)|(?:is )?no longer (?:available|supported|free)|(?:was |is )?not found|does not exist)\b/i.exec(message);
  if (model && !matches(model[1])) return;
  const wording = model?.[2] ?? "";
  if (/\bModelDeprecated\b|\bmodel_deprecated\b/i.test(message) || /deprecated/i.test(wording)) return "model-deprecated";
  if (/no longer free/i.test(wording)) return "free-tier-ended";
  if (/no longer|removed|retired|discontinued|decommissioned/i.test(wording)) return "model-removed";
  if (status === 404 || status === 410) {
    const unknown = /\b(?:unknown model|no such model)(?:[: ]+['"\x60]?([\w./~:@+-]+?)['"\x60]?)?\s*(?:[.!]?["'}\]]|[.!]?$)/i.exec(message.trim());
    if (unknown && !matches(unknown[1])) return;
    if (unknown || /not found|does not exist/i.test(wording) || /\bmodel_not_found\b/i.test(message)) return "model-not-found";
  }
  const endpoints = /\bno endpoints? found(?: for ([\w./~:@+-]+?))?\s*(?:[.!]?["'}\]]|[.!]?$)/i.exec(message.trim());
  if ((status === undefined || status === 404 || status === 410) && endpoints && matches(endpoints[1])) return "no-endpoints";
  return;
}

// Keep this window in sync with UltraTerm's coordinator and native picker. An
// expired observation permits a retry subject to the normal approval checks.
const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const active = (row: RecordEntry, now: number) => row.status === "active" &&
  now - Math.max(row.at, row.absentAt ?? 0) < RETRY_AFTER_MS;
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const MAX_BYTES = 1024 * 1024;
function loadState(path: string): State {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { v: 1, routes: {} };
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("unsafe retirement file");
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)));
  if (!object(value) || value.v !== 1 || !object(value.routes)) throw new Error("unknown retirement file");
  const routes: State["routes"] = {};
  for (const [route, row] of Object.entries(value.routes)) {
    if (!validRoute(route) || !object(row) || !causes.includes(row.cause as Cause) || !timestamp(row.at) ||
        (row.absentAt !== undefined && !timestamp(row.absentAt)) || (row.restoredAt !== undefined && !timestamp(row.restoredAt)) ||
        (row.status !== "active" && row.status !== "restored")) throw new Error("invalid retirement record");
    routes[route] = { cause: row.cause as Cause, at: row.at, status: row.status,
      ...(typeof row.absentAt === "number" ? { absentAt: row.absentAt } : {}),
      ...(typeof row.restoredAt === "number" ? { restoredAt: row.restoredAt } : {}) };
  }
  return { v: 1, routes };
}

export function retiredRoutes(): Set<string> {
  try {
    const now = Date.now();
    if (retirementEnabled()) return new Set(Object.entries(loadState(retirementStatePath()).routes)
      .filter(([, row]) => active(row, now)).map(([route]) => route));
  } catch { /* A corrupt file never hides a working model or authorizes an overwrite. */ }
  return new Set();
}

export const isProviderRetired = (model: { provider: string; id: string }) =>
  retiredRoutes().has(`${model.provider}/${model.id}`);

function refreshPicker(): void {
  if (process.env.STEAK_PI_MODEL_RETIREMENT || !process.env.ULTRATERM_HARNESS_ID && !process.env.ULTRATERM_HARNESS) return;
  // Read-only refresh uses the app's existing visibility path. Never issue a manual hide/show.
  execFile(process.env.ULTRATERM_UTP || "utp", ["profiles", "refresh"], { timeout: 3000 }, error => {
    if (error) console.warn("Model availability saved. UltraTerm will pick it up on the next catalog refresh.");
  });
}

async function update(edit: (routes: State["routes"]) => void): Promise<void> {
  if (!retirementEnabled()) return;
  const path = retirementStatePath();
  try {
    const changed = await withLock(path + ".writer", () => {
      const state = loadState(path);
      const before = JSON.stringify(state);
      edit(state.routes);
      if (before === JSON.stringify(state)) return false;
      // Bound history only. An active exclusion must never disappear to make room.
      const history = Object.entries(state.routes).filter(([, row]) => row.status === "restored")
        .sort((a, b) => (b[1].restoredAt ?? 0) - (a[1].restoredAt ?? 0));
      for (const [route] of history.slice(256)) delete state.routes[route];
      const output = JSON.stringify(state) + "\n";
      if (Buffer.byteLength(output) > MAX_BYTES) throw new Error("retirement file full");
      writeAtomic(path, output);
      return true;
    });
    if (changed) refreshPicker();
  } catch { console.warn("Could not update model retirement state. Check the private retirement file and its permissions."); }
}

export function recordProviderError(provider: string, id: string, message: string): Promise<void> | undefined {
  const route = `${provider}/${id}`;
  const cause = removalCause(provider, message, id);
  if (!cause || !validRoute(route) || provider.includes("/") || provider === "local" || provider === "steak-pi") return;
  const at = Date.now();
  return update(routes => {
    const old = routes[route];
    if ((old && active(old, at)) || (old?.restoredAt ?? 0) > at) return;
    // Persist only a closed cause code. Provider bodies can contain credentials or private prompts.
    routes[route] = { cause, at, status: "active" };
  });
}

/** Only a successful, provider-scoped, complete live listing is evidence. A static SDK table,
 * a credential-filtered picker and a mixed registry snapshot are never passed here. */
export async function reconcileProviderCatalog(provider: string, ids: readonly string[], tracked: readonly string[], startedAt: number): Promise<void> {
  if (!retirementEnabled() || !ids.length || provider.includes("/") || !ids.every(id => typeof id === "string" && validRoute(`${provider}/${id}`))) return;
  const listed = new Set(ids);
  if (listed.size !== ids.length) return;
  const prefix = provider + "/";
  const missing = subscription.test(provider) ? [] : tracked.filter(id => validRoute(prefix + id) && !listed.has(id));
  if (!missing.length && ![...retiredRoutes()].some(route => route.startsWith(prefix))) return;
  await update(routes => {
    for (const id of missing) {
      const old = routes[prefix + id];
      if ((old && active(old, startedAt)) || (old?.restoredAt ?? 0) > startedAt) continue;
      routes[prefix + id] = { cause: "missing-from-catalog", at: startedAt, absentAt: startedAt, status: "active" };
    }
    for (const [route, row] of Object.entries(routes)) {
      if (!route.startsWith(prefix) || row.status !== "active" || row.at > startedAt || (row.absentAt ?? 0) > startedAt) continue;
      if (!listed.has(route.slice(prefix.length))) {
        // Only a fresh, complete absence can extend the retry window.
        if (!subscription.test(provider)) row.absentAt = startedAt;
      } else {
        // A failed endpoint can remain advertised. Presence alone cannot undo
        // a provider error. Catalog withdrawals already record their absence.
        if (row.absentAt === undefined) continue;
        row.status = "restored";
        row.restoredAt = startedAt;
      }
    }
  });
}
