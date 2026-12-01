import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let cachedDistDir: string | undefined;

function isPiAiDistDir(dir: string): boolean {
	return existsSync(join(dir, "compat.js"));
}

function resolveViaRequire(): string | undefined {
	for (const specifier of ["@earendil-works/pi-ai/compat", "@earendil-works/pi-ai/oauth"]) {
		try {
			const req = createRequire(import.meta.url);
			const resolved = req.resolve(specifier);
			const dir = dirname(resolved);
			if (isPiAiDistDir(dir)) return dir;
		} catch {}
	}
	return undefined;
}

function candidateStartDirs(): string[] {
	const dirs: string[] = [];
	if (process.env.NODE_PATH) {
		for (const entry of process.env.NODE_PATH.split(delimiter)) {
			if (entry) dirs.push(resolve(entry));
		}
	}
	try {
		dirs.push(dirname(fileURLToPath(import.meta.url)));
	} catch {}
	if (process.argv[1]) {
		try {
			dirs.push(dirname(realpathSync(process.argv[1])));
		} catch {
			dirs.push(dirname(resolve(process.argv[1])));
		}
	}
	return dirs;
}

function resolvePiAiDistDir(): string {
	if (cachedDistDir) return cachedDistDir;
	const direct = resolveViaRequire();
	if (direct) {
		cachedDistDir = direct;
		return direct;
	}
	for (const start of candidateStartDirs()) {
		let dir = resolve(start);
		for (let depth = 0; depth < 14; depth += 1) {
			for (const candidate of [
				join(dir, "@earendil-works", "pi-ai", "dist"),
				join(dir, "node_modules", "@earendil-works", "pi-ai", "dist"),
			]) {
				if (isPiAiDistDir(candidate)) {
					cachedDistDir = candidate;
					return candidate;
				}
			}
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	}
	throw new Error("Cannot locate @earendil-works/pi-ai/dist for google-ai-plan extension");
}

/**
 * Load an internal `@earendil-works/pi-ai` dist subpath synchronously without tripping Pi's
 * jiti prefix alias (`"@earendil-works/pi-ai" -> ".../pi-ai/dist/compat.js"`), which otherwise
 * rewrites subpath imports like `@earendil-works/pi-ai/utils/oauth-page` into invalid paths.
 */
export function requirePiAiSubpath<T>(distRelativeJsPath: string): T {
	const distDir = resolvePiAiDistDir();
	const req = createRequire(join(distDir, "compat.js"));
	return req(join(distDir, distRelativeJsPath)) as T;
}
