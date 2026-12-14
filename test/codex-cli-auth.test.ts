import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCodexCliCredential, resolveCodexCliToken, withCodexCliAuthFallback } from "../src/codex-cli-auth.ts";

function makeJwt(payload: Record<string, unknown>): string {
  const b64 = (obj: Record<string, unknown>) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.sig`;
}

describe("codex-cli-auth", () => {
  it("reads $CODEX_HOME/auth.json and rejects api_key mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "steak-pi-codex-auth-"));
    try {
      const token = makeJwt({
        exp: Math.floor(Date.now() / 1000) + 3600,
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" },
      });
      writeFileSync(join(dir, "auth.json"), JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: token, refresh_token: "rt-1", account_id: "acct-1" },
      }), { mode: 0o600 });
      expect(readCodexCliCredential({ CODEX_HOME: dir })).toMatchObject({
        accessToken: token,
        refreshToken: "rt-1",
        accountId: "acct-1",
      });

      writeFileSync(join(dir, "auth.json"), JSON.stringify({
        auth_mode: "api_key",
        OPENAI_API_KEY: "sk-test",
      }), { mode: 0o600 });
      expect(readCodexCliCredential({ CODEX_HOME: dir })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refreshes expired Codex CLI tokens atomically and augments openai-codex provider as OAuth", async () => {
    const dir = mkdtempSync(join(tmpdir(), "steak-pi-codex-refresh-"));
    try {
      const expired = makeJwt({
        exp: Math.floor(Date.now() / 1000) - 60,
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-old" },
      });
      const fresh = makeJwt({
        exp: Math.floor(Date.now() / 1000) + 3600,
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-new" },
      });
      const authPath = join(dir, "auth.json");
      writeFileSync(authPath, JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: expired, refresh_token: "rt-1", account_id: "acct-old" },
      }), { mode: 0o600 });

      const resolved = await resolveCodexCliToken({
        env: { CODEX_HOME: dir },
        fetchImpl: async () => new Response(JSON.stringify({
          access_token: fresh,
          refresh_token: "rt-2",
        }), { status: 200, headers: { "content-type": "application/json" } }),
      });
      expect(resolved).toEqual({ token: fresh, accountId: "acct-new" });
      const saved = JSON.parse(readFileSync(authPath, "utf8"));
      expect(saved.tokens.access_token).toBe(fresh);
      expect(saved.tokens.refresh_token).toBe("rt-2");
      expect(saved.tokens.account_id).toBe("acct-new");

      const fakeProvider = { id: "openai-codex", auth: { oauth: { name: "OAuth", isSubscription: true } } } as never;
      const wrapped = withCodexCliAuthFallback(fakeProvider) as unknown as {
        auth: { apiKey: { check: (p: unknown) => Promise<unknown>; resolve: (p: unknown) => Promise<unknown> } };
      };
      const checked = await wrapped.auth.apiKey.check({ ctx: { env: async () => dir } });
      expect(checked).toEqual({ type: "oauth", source: "OAuth" });
      const auth = await wrapped.auth.apiKey.resolve({ ctx: { env: async () => dir } });
      expect(auth).toEqual({ auth: { apiKey: fresh }, source: "OAuth" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
