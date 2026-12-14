/**
 * USAP-staged changed-code diff for reviewer leaves (J-5461).
 *
 * A reviewer leaf may name the revision under review (`reviewRevision`: one
 * commit `<rev>` or a range `<base>..<head>`). USAP, not the requesting worker,
 * then resolves it to full commit ids at dispatch, produces the diff from git in
 * the run cwd, records it with its size and SHA-256 in the task record (and so in
 * the private checkpoint), and inlines those exact bytes into the reviewer prompt.
 * The requesting worker (the untrusted party in the J-5456 root cause) can no
 * longer stage a partial diff in its place: an unresolvable revision, an empty or
 * an oversized diff refuses the whole wave at dispatch with a named error, before
 * any checkpoint or worker exists.
 *
 * Git runs with a fixed argv (no shell), `--end-of-options`, no pager, no
 * external diff drivers or textconv, and a bounded timeout and output size.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

/** Inline budget for one staged diff (bytes). Larger reviews are split by the parent into narrower ranges. */
export const REVIEW_DIFF_MAX_BYTES = 192 * 1024;
/** Budget for all staged diffs of one wave, so the private checkpoint stays inside its size limit. */
export const REVIEW_DIFF_WAVE_MAX_BYTES = 768 * 1024;
const GIT_TIMEOUT_MS = 20_000;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/~^@{}+-]{0,199}$/;

export interface ReviewRevision {
  /** The revision exactly as the parent named it (validated shape). */
  spec: string;
  /** Full commit id of the reviewed head. */
  head: string;
  /** Full commit id of the range base; absent for a single commit (`git show <head>`). */
  base?: string;
  /** The staged diff text USAP produced at dispatch, with its size and SHA-256. */
  diff: string;
  bytes: number;
  sha256: string;
}

export class ReviewRevisionError extends Error {}

function refuse(message: string): never {
  throw new ReviewRevisionError(message);
}

function git(cwd: string, args: readonly string[], field: string): string {
  try {
    return execFileSync("git", ["-C", cwd, "-c", "core.pager=cat", "-c", "color.ui=false", ...args], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: REVIEW_DIFF_MAX_BYTES * 4,
      env: { ...process.env, GIT_PAGER: "cat", GIT_EXTERNAL_DIFF: "", GIT_CONFIG_NOSYSTEM: "1" },
    });
  } catch (error) {
    const err = error as { code?: string; stderr?: Buffer | string };
    if (err.code === "ENOBUFS") refuse(`${field}: the changed-code diff exceeds ${REVIEW_DIFF_MAX_BYTES} bytes; split the review into narrower ranges`);
    const stderr = typeof err.stderr === "string" ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : "";
    const detail = stderr.replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 200) || (error instanceof Error ? error.message.slice(0, 200) : "git failed");
    refuse(`${field}: git ${args[0]} failed in the run cwd (${detail})`);
  }
}

/** Splits and checks the revision shape; never touches git. */
export function parseReviewRevisionSpec(value: unknown, field: string): { base?: string; head: string } {
  if (typeof value !== "string") refuse(`${field} must be a string naming one commit or <base>..<head>`);
  const spec = value.trim();
  const parts = spec.split("..");
  if (parts.length > 2 || spec.includes("...")) refuse(`${field} must be one commit or exactly <base>..<head>`);
  for (const part of parts) {
    if (!REF.test(part)) refuse(`${field} has an invalid revision ${JSON.stringify(part.slice(0, 80))} (letters, digits and ._/~^@{}+- only, no leading dash)`);
  }
  return parts.length === 2 ? { base: parts[0], head: parts[1] } : { head: parts[0] };
}

function resolveCommit(cwd: string, rev: string, field: string): string {
  const sha = git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`], field).trim();
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) refuse(`${field}: ${JSON.stringify(rev)} is not a commit in the run cwd`);
  return sha;
}

/** The exact staged diff text for pinned commit ids (deterministic for the same ids). */
export function reviewDiffText(cwd: string, pinned: { base?: string; head: string }, field = "reviewRevision"): string {
  const common = ["--no-color", "--no-ext-diff", "--no-textconv", "--patch", "--stat"];
  if (pinned.base === undefined) {
    return git(cwd, ["show", ...common, "--format=fuller", "--end-of-options", pinned.head], field);
  }
  const log = git(cwd, ["log", "--no-color", "--format=commit %H%nAuthor: %an%nDate:   %aI%n%n    %s%n", "--end-of-options", `${pinned.base}..${pinned.head}`], field);
  const diff = git(cwd, ["diff", ...common, "--end-of-options", pinned.base, pinned.head], field);
  return `${log}\n${diff}`;
}

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Dispatch-time pinning: resolve, produce, bound and fingerprint the diff. */
export function pinReviewRevision(value: unknown, field: string, cwd: string): ReviewRevision {
  const parsed = parseReviewRevisionSpec(value, field);
  const head = resolveCommit(cwd, parsed.head, field);
  const base = parsed.base === undefined ? undefined : resolveCommit(cwd, parsed.base, field);
  const text = reviewDiffText(cwd, { base, head }, field);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > REVIEW_DIFF_MAX_BYTES) refuse(`${field}: the changed-code diff is ${bytes} bytes, above the ${REVIEW_DIFF_MAX_BYTES}-byte inline budget; split the review into narrower ranges`);
  if (text.trim().length === 0) refuse(`${field}: ${base ? `${base}..${head}` : head} has no changed code to review`);
  return { spec: (value as string).trim(), head, ...(base ? { base } : {}), diff: text, bytes, sha256: digest(text) };
}

export function pinnedRange(revision: Pick<ReviewRevision, "base" | "head">): string {
  return revision.base ? `${revision.base}..${revision.head}` : revision.head;
}
