import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";

type Provider = NonNullable<ReturnType<ExtensionContext["modelRegistry"]["getProvider"]>>;

/**
 * Fallback Codex CLI OAuth reader (`$CODEX_HOME/auth.json`, default `~/.codex/auth.json`) for the native
 * `openai-codex` provider. Pi's own `auth.json` OAuth grant still takes precedence whenever present; when
 * absent, this falls back to the user's Codex CLI ChatGPT login (plan allowance + ChatGPT credits) and
 * reports `{ type: "oauth" }` so subscription route policy and accounting treat it identically.
 */

export const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const ACCOUNT_CLAIM = "https://api.openai.com/auth";
const EXPIRY_MARGIN_MS = 60_000;
const REFRESH_TIMEOUT_MS = 30_000;
const CODEX_CLI_AUTH_MARK = Symbol.for("steak-pi.codex-cli-auth.v1");

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.CODEX_HOME ?? "").trim();
  return configured || join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".codex");
}

export function codexAuthFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(codexHome(env), "auth.json");
}

function decodeJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const raw = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function extractAccountId(accessToken: string, fallback?: unknown): string {
  const claims = decodeJwtClaims(accessToken);
  const auth = claims?.[ACCOUNT_CLAIM];
  if (auth && typeof auth === "object" && !Array.isArray(auth)) {
    const id = (auth as Record<string, unknown>).chatgpt_account_id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return typeof fallback === "string" && fallback.trim() ? fallback.trim() : "";
}

function tokenExpiresAtMs(accessToken: string): number | null {
  const exp = decodeJwtClaims(accessToken)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
}

function readAuthObject(file: string): Record<string, unknown> | null {
  try {
    const st = lstatSync(file);
    if (!st.isFile()) return null;
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function writeAuthAtomic(file: string, data: Record<string, unknown>): void {
  const tmp = `${file}.steak-pi-${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(data, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

export interface CodexCliCredential {
  accessToken: string;
  refreshToken: string;
  accountId: string;
  expiresAt: number | null;
}

export function readCodexCliCredential(env: NodeJS.ProcessEnv = process.env): CodexCliCredential | null {
  const data = readAuthObject(codexAuthFile(env));
  if (!data) return null;
  const mode = String(data.auth_mode ?? "").toLowerCase();
  if (mode === "apikey" || mode === "api_key") return null;
  const tokens = data.tokens;
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return null;
  const record = tokens as Record<string, unknown>;
  const accessToken = typeof record.access_token === "string" ? record.access_token.trim() : "";
  if (!accessToken) return null;
  const refreshToken = typeof record.refresh_token === "string" ? record.refresh_token.trim() : "";
  const accountId = extractAccountId(accessToken, record.account_id);
  if (!accountId) return null;
  return { accessToken, refreshToken, accountId, expiresAt: tokenExpiresAtMs(accessToken) };
}

export async function resolveCodexCliToken(opts: {
  env?: NodeJS.ProcessEnv;
  tokenUrl?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  now?: () => number;
} = {}): Promise<{ token: string; accountId: string } | undefined> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => Date.now());
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const file = codexAuthFile(env);
  const data = readAuthObject(file);
  if (!data) return undefined;
  const mode = String(data.auth_mode ?? "").toLowerCase();
  if (mode === "apikey" || mode === "api_key") return undefined;
  const rawTokens = data.tokens;
  if (!rawTokens || typeof rawTokens !== "object" || Array.isArray(rawTokens)) return undefined;
  const tokens = rawTokens as Record<string, unknown>;
  const accessToken = typeof tokens.access_token === "string" ? tokens.access_token.trim() : "";
  const refreshToken = typeof tokens.refresh_token === "string" ? tokens.refresh_token.trim() : "";
  if (!accessToken) return undefined;
  const accountId = extractAccountId(accessToken, tokens.account_id);
  if (!accountId) return undefined;

  const expiresAt = tokenExpiresAtMs(accessToken);
  if (expiresAt === null || expiresAt - now() > EXPIRY_MARGIN_MS) {
    return { token: accessToken, accountId };
  }
  if (!refreshToken) return undefined;

  const timeout = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const response = await fetchImpl(opts.tokenUrl ?? CODEX_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_id: CODEX_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
    signal,
  });
  if (!response.ok) return undefined;
  const refreshed = (await response.json()) as Record<string, unknown>;
  const nextAccess = typeof refreshed?.access_token === "string" ? refreshed.access_token.trim() : "";
  if (!nextAccess) return undefined;
  const nextRefresh = typeof refreshed?.refresh_token === "string" && refreshed.refresh_token.trim()
    ? refreshed.refresh_token.trim()
    : refreshToken;
  const nextAccountId = extractAccountId(nextAccess, tokens.account_id) || accountId;
  writeAuthAtomic(file, {
    ...data,
    tokens: {
      ...tokens,
      access_token: nextAccess,
      refresh_token: nextRefresh,
      ...(typeof refreshed?.id_token === "string" && refreshed.id_token ? { id_token: refreshed.id_token } : {}),
      account_id: nextAccountId,
    },
    last_refresh: new Date(now()).toISOString(),
  });
  return { token: nextAccess, accountId: nextAccountId };
}

/**
 * Augment the native `openai-codex` provider with a Codex CLI auth fallback when Pi's own `auth.json`
 * has no `openai-codex` OAuth grant. Existing `auth.oauth` remains primary whenever present.
 */
async function codexEnvFromCtx(ctx: { env(name: string): Promise<string | undefined> | string | undefined }): Promise<NodeJS.ProcessEnv> {
  const [codexHomeVal, homeVal] = await Promise.all([ctx.env("CODEX_HOME"), ctx.env("HOME")]);
  return {
    ...process.env,
    ...(codexHomeVal !== undefined ? { CODEX_HOME: codexHomeVal } : {}),
    ...(homeVal !== undefined ? { HOME: homeVal } : {}),
  };
}

export function withCodexCliAuthFallback(provider: Provider): Provider {
  if (provider.id !== "openai-codex") return provider;
  if ((provider as unknown as Record<symbol, unknown>)[CODEX_CLI_AUTH_MARK]) return provider;
  const existingApiKey = provider.auth?.apiKey;
  const augmented: Provider = {
    ...provider,
    auth: {
      ...provider.auth,
      apiKey: {
        name: existingApiKey?.name ?? "Codex CLI login",
        async check(params) {
          // Preserve an explicit stored api_key so route policy sees it honestly as non-OAuth.
          if (params.credential?.type === "api_key") {
            return existingApiKey?.check ? existingApiKey.check(params) : { type: "api_key", source: "API key" };
          }
          const env = await codexEnvFromCtx(params.ctx);
          if (readCodexCliCredential(env)) {
            return { type: "oauth", source: "OAuth" };
          }
          return existingApiKey?.check ? existingApiKey.check(params) : undefined;
        },
        async resolve(params) {
          if (params.credential?.type === "api_key") {
            return existingApiKey
              ? existingApiKey.resolve(params)
              : { auth: { apiKey: params.credential.key }, source: "API key" };
          }
          const env = await codexEnvFromCtx(params.ctx);
          const resolved = await resolveCodexCliToken({ env, signal: params.signal });
          if (resolved) {
            return { auth: { apiKey: resolved.token }, source: "OAuth" };
          }
          return existingApiKey ? existingApiKey.resolve(params) : undefined;
        },
      },
    },
  };
  Object.defineProperty(augmented, CODEX_CLI_AUTH_MARK, { value: true, enumerable: true });
  return augmented;
}

/** Apply the Codex CLI auth fallback to an existing runtime's `openai-codex` provider (including child runtimes). */
export function registerCodexCliAuth(runtime: ModelRuntime): void {
  const provider = runtime.getRegisteredNativeProvider?.("openai-codex") ?? runtime.getProvider("openai-codex");
  if (!provider) return;
  const augmented = withCodexCliAuthFallback(provider);
  if (augmented !== provider) runtime.registerNativeProvider(augmented);
}
