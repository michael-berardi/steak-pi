import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { reconcileProviderCatalog, retiredRoutes, retirementEnabled } from "./model-retirement.ts";
import { routingConfigOrEmpty } from "./routing-config.ts";

type Provider = NonNullable<ReturnType<ExtensionContext["modelRegistry"]["getProvider"]>>;
type Refresh = NonNullable<Provider["refreshModels"]>;

/** Observe only an accepted remote publication. An offline replay, failed refresh,
 * stale generation or credential-specific view cannot withdraw a route. */
export function observeCatalog(provider: Provider): Refresh {
  return async context => {
    const start = Date.now();
    let ids: string[] | undefined;
    await provider.refreshModels!({ ...context, publish: async publication => {
      const accepted = await context.publish(publication);
      const entry = publication.persist;
      if (accepted && context.allowNetwork && entry && (entry.checkedAt ?? 0) >= start &&
          entry.models.every(model => model.provider === provider.id)) {
        ids = entry.models.map(model => model.id);
      }
      return accepted;
    } });
    if (!ids || context.signal.aborted) return;
    // Only a model present in the previous provider publication may disappear.
    const previous = context.stored?.models.filter(model => model.provider === provider.id).map(model => model.id) ?? [];
    const configured = trackedFreeIds(provider.id);
    await reconcileProviderCatalog(provider.id, ids, previous.filter(id => configured.includes(id)), start);
  };
}

// Static SDK catalogs cannot confirm a withdrawal or recovery. For these transports
// use only fixed, public, credential-free listing endpoints. Never fetch a config URL.
const listings = new Map([
  ["openrouter", "https://openrouter.ai/api/v1/models"],
  ["opencode", "https://opencode.ai/zen/v1/models"],
  ["opencode-go", "https://opencode.ai/zen/go/v1/models"],
  ["inco", "https://api.inco.ai/v1/models"],
]);

function trackedFreeIds(provider: string): string[] {
  const prefix = provider + "/";
  return (routingConfigOrEmpty().freeRoutes ?? []).filter(entry => entry.route.startsWith(prefix))
    .map(entry => entry.route.slice(prefix.length));
}

export async function observePublicListing(provider: string, body: unknown, tracked: string[], start: number): Promise<void> {
  if (!body || typeof body !== "object") return;
  const page = body as Record<string, unknown>;
  if (!Array.isArray(page.data) || !page.data.length || page.error || page.errors || page.success === false ||
      page.has_more || page.hasMore || page.next || page.next_page || page.nextPage || page.next_cursor ||
      page.next_page_token || page.nextPageToken || page.cursor || page.pagination || page.links || page.meta ||
      (page.total !== undefined && page.total !== page.data.length)) return;
  if (!page.data.every(row => row && typeof row.id === "string" && (row.object === undefined || row.object === "model"))) return;
  const ids: string[] = page.data.map(row => row.id);
  await reconcileProviderCatalog(provider, ids, tracked, start);
}

export function completeListingResponse(response: Response): boolean {
  return response.status === 200 && !response.headers.has("content-range") &&
    !/rel\s*=\s*"?next/i.test(response.headers.get("link") ?? "");
}

async function readListing(url: string, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher(url, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(8000),
    headers: { Accept: "application/json" } });
  if (!response.body || !completeListingResponse(response)) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) return;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Background only. Never contact an unconfigured provider or start a model call.
 * The caller throttles checks on long-lived sessions. No listing is cached here. */
export async function checkPublicListings(fetcher: typeof fetch = fetch): Promise<void> {
  if (!retirementEnabled() || process.env.PI_OFFLINE !== undefined) return;
  const active = retiredRoutes();
  await Promise.all([...listings].map(async ([provider, url]) => {
    const tracked = trackedFreeIds(provider);
    if (!tracked.length && ![...active].some(route => route.startsWith(provider + "/"))) return;
    const start = Date.now();
    try { await observePublicListing(provider, await readListing(url, fetcher), tracked, start); }
    catch { /* Unavailable, incomplete or malformed catalog: no change. */ }
  }));
}
