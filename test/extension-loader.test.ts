import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Pi extension resource loader integration", () => {
  it("loads every Steak Pi extension declared in package.json with zero errors", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "steak-pi-loader-"));
    tempDirs.push(agentDir);

    const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as {
      pi?: { extensions?: string[] };
    };
    expect(Array.isArray(manifest.pi?.extensions)).toBe(true);
    expect(manifest.pi!.extensions!.length).toBeGreaterThan(0);

    const loader = new DefaultResourceLoader({
      cwd: PACKAGE_ROOT,
      agentDir,
      additionalExtensionPaths: [PACKAGE_ROOT],
    });
    await loader.reload();

    const loaded = loader.getExtensions();
    expect(loaded.errors).toEqual([]);
    expect(loaded.extensions.length).toBeGreaterThanOrEqual(20);
    // Regression check: google-ai-plan must load cleanly without tripping Pi's jiti pi-ai compat alias.
    expect(
      loaded.extensions.some((ext) => ext.path.endsWith("/extensions/google-ai-plan/index.ts")),
    ).toBe(true);
  }, 30_000);
});
