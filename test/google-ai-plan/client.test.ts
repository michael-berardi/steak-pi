import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GoogleAiPlanClientError, googleAiPlanClient } from "../../extensions/google-ai-plan/client.ts";
import { createGoogleAiPlanProvider } from "../../extensions/google-ai-plan/provider.ts";

const dirs: string[] = [];
const agentDir = () => { const dir = mkdtempSync(join(tmpdir(), "gap-client-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("Google AI Ultra plan OAuth client", () => {
  it("ships no client: without configuration sign-in fails with a named error", () => {
    expect(() => googleAiPlanClient({ PI_CODING_AGENT_DIR: agentDir() })).toThrow(GoogleAiPlanClientError);
    expect(() => googleAiPlanClient({ PI_CODING_AGENT_DIR: agentDir() })).toThrow(/No Google AI Ultra plan OAuth client is configured/);
  });

  it("reads the operator's client file", () => {
    const dir = agentDir();
    writeFileSync(join(dir, "google-ai-plan-client.json"), JSON.stringify({ clientId: "app-id", clientSecret: "app-secret" }));
    expect(googleAiPlanClient({ PI_CODING_AGENT_DIR: dir })).toEqual({ clientId: "app-id", clientSecret: "app-secret" });
  });

  it("prefers both environment variables and refuses only one", () => {
    expect(googleAiPlanClient({ STEAK_PI_GOOGLE_AI_PLAN_CLIENT_ID: "a", STEAK_PI_GOOGLE_AI_PLAN_CLIENT_SECRET: "b" })).toEqual({ clientId: "a", clientSecret: "b" });
    expect(() => googleAiPlanClient({ STEAK_PI_GOOGLE_AI_PLAN_CLIENT_ID: "a" })).toThrow(/Set both/);
  });

  it("refuses a malformed client file by name", () => {
    const dir = agentDir();
    writeFileSync(join(dir, "google-ai-plan-client.json"), "{nope");
    expect(() => googleAiPlanClient({ PI_CODING_AGENT_DIR: dir })).toThrow(/not valid JSON/);
    writeFileSync(join(dir, "google-ai-plan-client.json"), JSON.stringify({ clientId: "x" }));
    expect(() => googleAiPlanClient({ PI_CODING_AGENT_DIR: dir })).toThrow(/needs non-empty string clientId and clientSecret/);
  });

  it("builds the provider without a client, so Pi starts cleanly", () => {
    const provider = createGoogleAiPlanProvider({ PI_CODING_AGENT_DIR: agentDir() });
    expect(provider.id).toBe("google-ai-plan");
    expect(provider.getModels().map((model) => model.id)).toContain("gemini-4-neon");
  });
});

import googlePlan from "../../extensions/google-ai-plan/index.ts";

describe("official Pi owns Google AI Ultra", () => {
  function status(models: unknown[], entries: unknown[] = [], oauth = true) {
    let command: ((args: string, ctx: unknown) => void) | undefined;
    const messages: string[] = [];
    googlePlan({
      registerProvider() { throw new Error("must not add a port or replace the native provider"); },
      registerCommand(name: string, options: { handler: typeof command }) {
        expect(name).toBe("google-ai-ultra-status");
        command = options.handler;
      },
    } as never);
    expect(command).toBeDefined();
    command!("", {
      modelRegistry: { getAll: () => models, isUsingOAuth: () => oauth },
      sessionManager: { getEntries: () => entries },
      ui: { notify: (s: string) => messages.push(s) },
    });
    return messages.join("\n");
  }
  const direct = { provider: "google-ai-ultra", id: "sample", api: "google-interactions", baseUrl: "https://generativelanguage.googleapis.com/v1beta" };
  it("does not substitute AGY, the legacy port, the API-key provider or a proxy for a native route", () => {
    for (const models of [[], [{ ...direct, provider: "agy" }], [{ ...direct, provider: "google" }],
      [{ ...direct, provider: "google-ai-plan" }], [{ ...direct, api: "other" }], [{ ...direct, baseUrl: "https://example.org" }]]) {
      expect(status(models)).toContain("not available");
    }
    expect(status([direct], [], false)).toContain("OAuth not confirmed");
  });
  it("reports only direct local session usage, never a balance based on AGY or token counts", () => {
    const entry = (provider: string, model: string, api = direct.api) => ({ type: "message", message: {
      role: "assistant", provider, model, api, usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 1 },
    } });
    const result = status([direct, { ...direct, id: "second" }], [entry(direct.provider, "sample"), entry(direct.provider, "sample"),
      entry(direct.provider, "second"), entry("agy", "sample"), entry("google", "sample"), entry("google-ai-plan", "sample"),
      entry(direct.provider, "sample", "other"), entry(direct.provider, "unknown")]);
    expect(result).toContain("sample: 36");
    expect(result).toContain("second: 18");
    expect(result).toContain("remaining: unknown");
    expect(result).not.toContain("%");
  });
});
