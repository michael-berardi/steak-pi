/**
 * A worker with a shell can write anywhere. In a shared git work tree, comparing `git status` before and after it
 * shows the parent what appeared outside the run's ownedPaths. It cannot say who wrote it.
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const GIT_TIMEOUT_MS = 3_000;
// No optional locks: a `status` that refreshes the index would fail a git command running beside it on index.lock.
const git = (cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string | undefined> => new Promise((done) => {
  execFile("git", ["--no-optional-locks", "-C", cwd, ...args], { timeout, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout) => done(error ? undefined : stdout));
});
const status = (cwd: string, timeout?: number) => git(cwd, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"], timeout);
const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };

/** Answered without waiting, so a run outside git launches exactly as soon as before. */
export const inGitWorkTree = (cwd: string): boolean => {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
    if (dir === dirname(dir)) return false;
  }
};

/**
 * Call before the worker starts; call the result after it, with the time it may take. Undefined outside git, or
 * when git is slow or fails.
 */
export async function watchOutsideChanges(cwd: string, owned: readonly string[]): Promise<((budgetMs?: number) => Promise<string | undefined>) | undefined> {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"]))?.trim();
  const before = root ? await status(root) : undefined;
  if (!root || before === undefined) return undefined;
  const known = new Set(before.split("\0"));
  const roots = owned.map((path) => resolve(cwd, path)).flatMap((path) => [path, real(path)]);
  return async (budgetMs = GIT_TIMEOUT_MS) => {
    const timeout = Math.floor(Math.min(budgetMs, GIT_TIMEOUT_MS));
    if (timeout < 1) return undefined; // execFile reads 0 as no limit
    const after = await status(root, timeout);
    const outside = (after?.split("\0") ?? []).filter((entry) => entry && !known.has(entry)).map((entry) => resolve(real(root), entry.slice(3)))
      .filter((path) => !roots.some((own) => { const within = relative(own, path); return within !== ".." && !within.startsWith(`..${sep}`) && !isAbsolute(within); }));
    if (outside.length === 0) return undefined;
    const named = outside.slice(0, 5).map((path) => relative(real(root), path)).join(", ");
    return `Warning: changed outside its ownedPaths, or by someone else at the same time: ${named}${outside.length > 5 ? ` and ${outside.length - 5} more` : ""}`;
  };
}
