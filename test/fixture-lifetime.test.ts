// A test fixture that loops forever and ignores SIGTERM outlives a failed or interrupted test run (such fixtures ran for
// days on the maintainer's machine, found 2026-12-02). Every forever-loop in test code must also exit on its own.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname);
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : /\.(ts|m?js|cjs)$/.test(name) ? [path] : [];
});
const FOREVER = /setInterval\(\s*\(\)\s*=>\s*\{\s*\}\s*,\s*1000\s*\)/;
const SELF_EXIT = /setTimeout\(\s*\(\)\s*=>\s*process\.exit\(/;

describe("test fixture lifetime", () => {
  it("every forever-loop in a fixture also exits on its own", () => {
    const offenders: string[] = [];
    for (const path of files(root)) {
      if (path === __filename) continue;
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (FOREVER.test(line) && !SELF_EXIT.test(line)) offenders.push(`${path.slice(root.length + 1)}: ${line.trim().slice(0, 120)}`);
      }
    }
    expect(offenders, "add `setTimeout(() => process.exit(0), 120000)` next to each forever-loop").toEqual([]);
  });
});
