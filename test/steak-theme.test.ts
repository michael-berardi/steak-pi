import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyDefaultTheme, operatorChoseTheme } from "../src/default-theme.ts";

type ThemeDoc = { name: string; appearance?: string; vars: Record<string, string | number>; colors: Record<string, string | number> };
const loadTheme = (file: string): ThemeDoc => JSON.parse(readFileSync(new URL(`../themes/${file}`, import.meta.url), "utf8"));
const resolve = (theme: ThemeDoc, value: string | number): string => {
  if (typeof value !== "string") throw new Error(`numeric xterm index ${value} is not allowed; use explicit hex`);
  if (value === "" || value.startsWith("#")) return value;
  const next = theme.vars[value];
  if (next === undefined) throw new Error(`dangling var ${value}`);
  return resolve(theme, next);
};
const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
};
const ratio = (a: string, b: string) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

const TEXT_TOKENS = [
  "accent", "success", "error", "warning", "muted", "dim", "text", "thinkingText", "toolTitle", "mdHeading", "mdLink",
  "mdLinkUrl", "mdCode", "mdQuote", "mdListBullet", "toolDiffAdded", "toolDiffRemoved", "toolDiffContext",
  "syntaxComment", "syntaxKeyword", "syntaxFunction", "syntaxVariable", "syntaxString", "syntaxNumber", "syntaxType",
  "syntaxOperator", "syntaxPunctuation", "thinkingOff", "thinkingMinimal", "thinkingLow", "thinkingMedium",
  "thinkingHigh", "thinkingXhigh", "bashMode", "customMessageLabel",
];

describe("Steak themes follow calm monochrome-first restraint with sparing semantic accents", () => {
  it.each([
    ["steak.json", ["#101114", "#16181d", "#1d2026"], "dark"],
    ["steak-oled.json", ["#000000", "#0d0f14"], "dark"],
    ["steak-light.json", ["#ffffff", "#f6f6f4", "#ebebe7"], "light"],
  ] as const)("%s keeps explicit hex tokens, neutral structure, clear hierarchy, and >=4.5:1 text contrast", (file, surfaces, appearance) => {
    const theme = loadTheme(file);
    expect(theme.appearance).toBe(appearance);
    expect(Object.keys(theme.colors)).toHaveLength(54);
    for (const value of Object.values(theme.colors)) expect(() => resolve(theme, value)).not.toThrow();

    // Color means state, never structure: headings, links, bullets, tool titles, keywords and operators stay neutral.
    const loud = new Set([
      resolve(theme, theme.colors.accent!),
      resolve(theme, theme.colors.error!),
      resolve(theme, theme.colors.success!),
      resolve(theme, theme.colors.warning!),
    ]);
    for (const structural of ["mdHeading", "mdLink", "mdListBullet", "toolTitle", "mdCode", "syntaxKeyword", "syntaxOperator", "syntaxFunction", "syntaxVariable"]) {
      expect(loud.has(resolve(theme, theme.colors[structural]!)), `${file} ${structural} should not use a loud semantic hue`).toBe(false);
    }

    // Visible neutral hierarchy: heading >= text > muted > dim on dark, inverted luminance on light.
    const l = (token: string) => luminance(resolve(theme, theme.colors[token]!));
    if (appearance === "dark") {
      expect(l("mdHeading")).toBeGreaterThan(l("text"));
      expect(l("text")).toBeGreaterThan(l("muted"));
      expect(l("muted")).toBeGreaterThan(l("dim"));
    } else {
      expect(l("mdHeading")).toBeLessThan(l("text"));
      expect(l("text")).toBeLessThan(l("muted"));
      expect(l("muted")).toBeLessThan(l("dim"));
    }

    // Every text token meets WCAG AA >= 4.5:1 across all authored surfaces.
    for (const token of TEXT_TOKENS) {
      const fg = resolve(theme, theme.colors[token]!);
      for (const bg of surfaces) {
        expect(ratio(fg, bg), `${file} ${token} (${fg}) on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("default theme selection", () => {
  const dirs: string[] = [];
  function setup(settings?: unknown, project?: unknown) {
    const root = mkdtempSync(join(tmpdir(), "steak-theme-")); dirs.push(root);
    const agentDir = join(root, "agent"), cwd = join(root, "project");
    mkdirSync(agentDir); mkdirSync(join(cwd, ".pi"), { recursive: true });
    if (settings !== undefined) writeFileSync(join(agentDir, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
    if (project !== undefined) writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify(project));
    return { agentDir, cwd, argv: ["node", "pi"], env: {} as Record<string, string> };
  }
  const ui = () => ({ getTheme: vi.fn((name: string) => name === "steak" ? { name } : undefined), setTheme: vi.fn(() => ({ success: true })) });

  it("applies the bundled theme when nothing is chosen, without persisting a setting", () => {
    const input = setup({ defaultProvider: "x" }), host = ui();
    expect(applyDefaultTheme(host, input)).toBe(true);
    expect(host.setTheme).toHaveBeenCalledWith({ name: "steak" });
  });
  it.each([
    ["global setting", { theme: "light" }],
    ["light/dark pair", { theme: "light/dark" }],
    ["system", { theme: "system" }],
    ["unreadable settings", "{not json"],
  ])("keeps the operator's %s", (_label, settings) => {
    const host = ui();
    expect(applyDefaultTheme(host, setup(settings))).toBe(false);
    expect(host.setTheme).not.toHaveBeenCalled();
  });
  it("keeps a project theme, --use-theme, --theme and STEAK_PI_THEME=off", () => {
    expect(operatorChoseTheme(setup({}, { theme: "dark" }))).toBe(true);
    expect(operatorChoseTheme({ ...setup(), argv: ["pi", "--use-theme", "light"] })).toBe(true);
    expect(operatorChoseTheme({ ...setup(), argv: ["pi", "--theme=./mine.json"] })).toBe(true);
    expect(operatorChoseTheme({ ...setup(), env: { STEAK_PI_THEME: "off" } })).toBe(true);
    expect(operatorChoseTheme(setup())).toBe(false);
  });
  it("never throws when the host has no theme API", () => {
    expect(applyDefaultTheme({} as never, setup())).toBe(false);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
});
