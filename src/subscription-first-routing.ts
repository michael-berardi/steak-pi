import { createHash } from "node:crypto";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ROUTING_CONFIG_LABEL, routingConfigOrEmpty, type SubscriptionRouteCheck } from "./routing-config.ts";

type Model = NonNullable<ExtensionContext["model"]>;
type NativeProvider = NonNullable<ReturnType<ExtensionContext["modelRegistry"]["getProvider"]>>;
type NativeStream = ReturnType<NativeProvider["streamSimple"]>;
let streamFactory: (() => NativeStream) | undefined;
function createNativeStream(): NativeStream {
  if (!streamFactory) {
    // Resolve Pi's already-installed dependency, including nested npm layouts.
    // No extra package, substitute stream implementation, or provider call.
    const sdk = findPackageJSON(import.meta.resolve("@earendil-works/pi-coding-agent"));
    if (!sdk) throw new Error("Native Pi SDK is unavailable.");
    const ai = findPackageJSON("@earendil-works/pi-ai", pathToFileURL(sdk));
    if (!ai) throw new Error("Native Pi event stream is unavailable.");
    const module = createRequire(sdk)(join(dirname(ai), "dist/utils/event-stream.js"));
    if (typeof module.createAssistantMessageEventStream !== "function") throw new Error("Native Pi event stream is incompatible.");
    streamFactory = module.createAssistantMessageEventStream;
  }
  return streamFactory!();
}
/** The denial when a paid-route approval WAS consulted and the exact route is not in both its reviewed table and
 * allowlist. Every other cause has its own wording (see {@link subscriptionFirstDenial}): this one is never used
 * for a request that carried no approval, because then the allowlist was not consulted. */
export const SUBSCRIPTION_FIRST_ERROR = "Paid route denied: this exact metered route is not in the operator's reviewed paid-route table and allowlist (~/.pi/agent/paid-routes.json). Review and allow it there, or select an approved or subscription route.";
/** The routing.json key that turns the subscription-first veto on. */
export const SUBSCRIPTION_FIRST_KEY = "subscriptionFirstProvider";
/** Why a request is held at the subscription-first gate. */
export type SubscriptionFirstState = "not-exhausted" | "unreadable";

/**
 * The denial a metered request gets from the subscription-first gate, naming its true cause:
 * - no paid-route approval applied (`approvalRefusal` undefined): the veto itself, and that the allowlist was not consulted;
 * - an approval refused because the route is not reviewed and allowlisted (`null`): {@link SUBSCRIPTION_FIRST_ERROR}, plus the veto;
 * - an approval refused for another reason (a string, for example a plan-only project): that reason, plus the veto.
 */
export function subscriptionFirstDenial(model: { provider: string; id?: string }, state: SubscriptionFirstState, approvalRefusal?: string | null): string {
  const route = model.id ? `${model.provider}/${model.id}` : model.provider;
  const first = routingConfigOrEmpty().subscriptionFirstProvider;
  const gate = first === undefined
    ? "the subscription-first check could not read provider authentication, so metered routes fail closed"
    : state === "not-exhausted"
      ? `subscription-first: ${first} is configured (${SUBSCRIPTION_FIRST_KEY} in ${ROUTING_CONFIG_LABEL}) and has not reported quota exhaustion in this process`
      : `subscription-first: ${first} is configured (${SUBSCRIPTION_FIRST_KEY} in ${ROUTING_CONFIG_LABEL}) and its credential could not be read to check for quota exhaustion, so metered routes fail closed`;
  if (approvalRefusal === undefined) {
    return `Paid route denied for ${route}: ${gate}. This request carried no paid-route approval, so the paid-route allowlist was not consulted; an automatic chain step, or a worker route named explicitly that is in both "reviewed" and "allow" of ~/.pi/agent/paid-routes.json, carries one.`;
  }
  if (approvalRefusal === null) return `${SUBSCRIPTION_FIRST_ERROR} Route: ${route}. It needs that approval because ${gate}.`;
  return `Paid route denied for ${route}: ${approvalRefusal}. It needs a paid-route approval because ${gate}.`;
}
const MAX_GRANT_MS = 5 * 60_000;
const STATE = Symbol.for("steak-pi.subscription-first.v1");
const GENERATION = Symbol.for("steak-pi.subscription-first.generation.v1");
const globalState = globalThis as unknown as Record<symbol, unknown>;
const exhausted = (globalState[STATE] ??= new Map<string, number>()) as Map<string, number>;
// One monotonic token per fresh Go attempt. Evidence (error OR success) that is
// labelled with a superseded generation is ignored, so a slower concurrent Go
// response can neither re-open nor close a newer attempt's grant.
const generation = (globalState[GENERATION] ??= { current: 0 }) as { current: number };
const fingerprint = (key: string) => createHash("sha256").update(key).digest("hex");

/** The operator's subscription endpoints (`subscriptionRouteChecks` in routing.json). */
export const subscriptionRouteChecks = (): readonly SubscriptionRouteCheck[] => routingConfigOrEmpty().subscriptionRouteChecks ?? [];

/** One exact endpoint match: https, no port or credentials, exact host, configured path. */
export function matchesSubscriptionCheck(check: SubscriptionRouteCheck, model: Pick<Model, "provider" | "baseUrl">): boolean {
  let url: URL;
  try { url = new URL(model.baseUrl); } catch { return false; }
  if (model.provider !== check.provider || url.protocol !== "https:" || url.port || url.username || url.password) return false;
  if (url.hostname !== check.host) return false;
  if (check.pathPattern && !check.pathPattern.test(url.pathname)) return false;
  return !check.exact || (!url.search && !url.hash);
}

type BillingRoute = Pick<Model, "provider" | "baseUrl"> & Partial<Pick<Model, "api" | "headers">>;

/** This native API uses only the eligible app allowance. Never treat a proxy, an API-key
 * transport or an explicit model credential as the official subscription. */
export function isGoogleUltraRoute(model: BillingRoute): boolean {
  return model.provider === "google-ai-ultra" && model.api === "google-interactions"
    && model.baseUrl === "https://generativelanguage.googleapis.com/v1beta"
    && authHeadersMatch(undefined, model.headers);
}

/** Route identity matters: provider names alone do not authorize billing exceptions. */
export function isSubscriptionOrLocalRoute(model: BillingRoute, oauth: boolean): boolean {
  if (model.provider === "google-ai-ultra") return oauth === true && isGoogleUltraRoute(model);
  let url: URL;
  try { url = new URL(model.baseUrl); } catch { return false; }
  if (url.username || url.password) return false;
  if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && ["http:", "https:"].includes(url.protocol)) return true;
  // Claude Code spends the operator's own Claude subscription through the installed
  // CLI; the built-in adapter refuses API keys, proxies and usage-credit overage itself.
  if (model.provider === "claude-code") return model.baseUrl === "process://claude-code";
  // Antigravity CLI (agy) spends the operator's own Google Antigravity plan through the
  // installed official CLI rather than a metered API key.
  if (model.provider === "agy") return model.baseUrl === "process://agy";
  return subscriptionRouteChecks().some((check) => (!check.oauth || oauth) && matchesSubscriptionCheck(check, model));
}

/** Flat-plan route for the footer: a configured subscription endpoint that spends plan quota
 * rather than per-token dollars. Checks marked `oauth: true` match only when the caller proves
 * the session uses OAuth (`oauth = true`); unproven routes default to `false` and keep the
 * metered `$` label. Local endpoints are free but are not plan quota, so they are excluded. */
export function isFlatPlanRoute(model: BillingRoute, oauth = false): boolean {
  if (model.provider === "google-ai-ultra") return oauth === true && isGoogleUltraRoute(model);
  // Built-in CLI adapters spend the operator's own subscription plan by construction
  // (never per-token API keys), matching isSubscriptionOrLocalRoute above.
  if (model.provider === "claude-code" && model.baseUrl === "process://claude-code") return true;
  if (model.provider === "agy" && model.baseUrl === "process://agy") return true;
  return subscriptionRouteChecks().some((check) => (!check.oauth || oauth) && matchesSubscriptionCheck(check, model));
}

/** Explicit auth headers must not silently substitute a different billing identity. */
export function authHeadersMatch(key: string | undefined, ...sets: Array<Record<string, string | null> | undefined>): boolean {
  return sets.every(headers => Object.entries(headers ?? {}).every(([name, value]) => {
    const lower = name.toLowerCase();
    if (!/^(authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|cookie)$/.test(lower)) return true;
    if (!key || typeof value !== "string") return false;
    return lower === "authorization" ? /^Bearer /i.test(value) && value.slice(7) === key
      : ["x-api-key", "api-key", "x-goog-api-key"].includes(lower) && value === key;
  }));
}

/** Pi's Google Interactions adapter receives OAuth in headers, not an API key.
 * Match one exact authorization value from Pi's own resolution; reject other billing headers. */
type RequestHeaders = Record<string, string | null> | undefined;
export function googleUltraHeadersMatch(resolved: RequestHeaders, request: RequestHeaders): boolean {
  const authorization = (headers: RequestHeaders) => {
    const found = Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() === "authorization");
    if (found.length !== 1) return;
    const [name, value] = found[0]!;
    if (typeof value !== "string" || !/^Bearer \S+$/i.test(value)) return;
    const { [name]: _authorization, ...other } = headers!;
    return authHeadersMatch(undefined, other) ? value : undefined;
  };
  const expected = authorization(resolved);
  return expected !== undefined && authorization(request) === expected;
}

/** A fresh Go attempt revokes every outstanding grant, including credentials this
 * attempt does not carry, and bumps the generation so an older concurrent response
 * cannot re-grant paid access afterwards. Go has no documented quota API, so an
 * unproven attempt deliberately fails closed rather than trusting stale evidence.
 */
export function beginGoAttempt(): number {
  exhausted.clear();
  return ++generation.current;
}

/** Only explicit machine-readable subscription exhaustion is evidence. No regex guesses.
 * Go has no documented quota API. Unrecognized responses intentionally leave paid routes
 * blocked. This is NOT an automatic provider fallback and never infers exhaustion from 429.
 */
export function observeGoQuota(key: string | undefined, outcome: "success" | "error", message = "", now = Date.now(), attempt = generation.current): void {
  if (!key) return;
  // Evidence from a superseded attempt must not mutate current grants.
  if (attempt !== generation.current) return;
  const id = fingerprint(key);
  // Any newer observation invalidates stale permission; successful Go always closes it.
  exhausted.delete(id);
  for (const [k, until] of exhausted) if (until <= now) exhausted.delete(k);
  if (outcome === "success" || message.length > 8192) return;
  let value: unknown;
  try { value = JSON.parse(message); } catch { return; }
  const outer = value as { error?: unknown } | null;
  const error = (outer && typeof outer === "object" && outer.error ? outer.error : value) as Record<string, unknown> | null;
  if (!error || typeof error !== "object" || error.status !== 429 || error.code !== "subscription_quota_exceeded" || error.scope !== "subscription" || error.remaining !== 0) return;
  // This deliberately strict evidence contract must not be weakened to vague error text.
  const resetAt = typeof error.reset_at === "string" ? Date.parse(error.reset_at) : NaN;
  if (!Number.isFinite(resetAt) || resetAt <= now) return;
  if (exhausted.size >= 32) exhausted.delete(exhausted.keys().next().value!);
  exhausted.set(id, Math.min(resetAt, now + MAX_GRANT_MS));
}

export function hasConfirmedGoExhaustion(key: string, now = Date.now()): boolean {
  const id = fingerprint(key), until = exhausted.get(id);
  if (until === undefined) return false;
  if (until <= now || until - now > MAX_GRANT_MS) { exhausted.delete(id); return false; }
  return true;
}

/** Credential lookup must not swallow errors: uncertain configuration fails closed. `approvalRefusal` is why the
 * request's paid-route approval refused it (see {@link subscriptionFirstDenial}); the denial names that cause. */
export async function assertSubscriptionFirst(
  model: BillingRoute & { id?: string },
  oauth: boolean,
  getGoKey: () => Promise<string | undefined>,
  approvalRefusal?: string | null,
): Promise<void> {
  if (isSubscriptionOrLocalRoute(model, oauth)) return;
  let key: string | undefined;
  try { key = await getGoKey(); } catch { throw new Error(subscriptionFirstDenial(model, "unreadable", approvalRefusal)); }
  if (key && !hasConfirmedGoExhaustion(key)) throw new Error(subscriptionFirstDenial(model, "not-exhausted", approvalRefusal));
}

/** Await the billing gate BEFORE invoking a metered adapter (not an event hook). `approvalRefusal`, asked only when
 * `explicitlyApproved()` is false, says why: undefined when no approval applies to this request, null when the
 * approval's reviewed table/allowlist refused it, or the approval's own reason. */
export function gatedMeteredStream(model: Model, oauth: boolean | (() => Promise<boolean>),
  getGoKey: () => Promise<string | undefined>, invoke: () => NativeStream,
  signal?: AbortSignal, explicitlyApproved: () => boolean = () => false,
  approvalRefusal: () => string | null | undefined = () => undefined): NativeStream {
  const output = createNativeStream();
  void (async () => {
    let terminal = false;
    try {
      if (signal?.aborted) throw new Error("Request cancelled before billing authorization.");
      const effectiveOAuth = typeof oauth === "function" ? await oauth() : oauth;
      let evidenceKey: string | undefined;
      let refusal: string | null | undefined;
      if (!isSubscriptionOrLocalRoute(model, effectiveOAuth) && !explicitlyApproved()) {
        refusal = approvalRefusal();
        await assertSubscriptionFirst(model, effectiveOAuth, async () => {
          evidenceKey = await getGoKey();
          return evidenceKey;
        }, refusal);
      }
      // Authorization awaits yield to other Go work. Recheck revocation in the
      // same synchronous turn as adapter invocation, with no intervening await.
      if (evidenceKey && !hasConfirmedGoExhaustion(evidenceKey)) throw new Error(subscriptionFirstDenial(model, "not-exhausted", refusal));
      if (signal?.aborted) throw new Error("Request cancelled before billing authorization.");
      for await (const event of invoke()) {
        output.push(event);
        if (event.type === "done" || event.type === "error") terminal = true;
      }
      if (!terminal) throw new Error("Provider stream ended without a terminal event.");
    } catch (error) {
      if (!terminal) {
        const reason = signal?.aborted ? "aborted" as const : "error" as const;
        output.push({ type: "error", reason, error: {
          role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: reason, errorMessage: error instanceof Error ? error.message : "Billing authorization failed.", timestamp: Date.now(),
        } });
      }
    } finally { output.end(); }
  })();
  return output;
}
