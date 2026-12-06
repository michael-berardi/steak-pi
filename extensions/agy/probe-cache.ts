// The one shared answer to `agy models`. Pi asks every provider whether it is usable on each availability refresh (twice at
// once), and many Pi processes can run side by side; when each of those asked agy itself, Google saw a probe a second and
// throttled the account. Every caller goes through here instead:
//  - one probe in flight per agy binary, shared by concurrent callers in this process;
//  - failures are cached too, with backoff that grows on consecutive failures, and a long floor after throttling;
//  - one small owner-only JSON file shared by every Pi process, written atomically (temp file + rename, 0600 in a 0700 dir);
//  - an O_EXCL claim file so two processes never probe together (a dead or expired claim is taken over);
//  - a hard floor: no path, not even `/agy-status`, runs `agy models` more than once per 30 s per binary.
// The file holds model ids/names and cleaned error text only: no credentials, no URLs, no prompts.
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { AgyError, cleanAgyText, INSTALL_COMMAND, type AgyErrorKind } from "./errors.ts";

/** Relocates the shared cache file (tests, or a machine whose agent dir is read-only). Never transmitted. */
export const MODELS_CACHE_ENV = "STEAK_PI_AGY_MODELS_CACHE";
/** No code path runs `agy models` more often than this per binary, across every Pi process sharing the cache file. */
export const PROBE_FLOOR_MS = 30_000;
/** How long a successful model list is reused before a background caller probes again. */
export const SUCCESS_TTL_MS = 10 * 60_000;
/** Backoff after a failed probe: starts here and doubles per consecutive failure, up to the cap. */
export const FAILURE_BACKOFF_START_MS = 60_000;
export const FAILURE_BACKOFF_CAP_MS = 30 * 60_000;
/** Minimum wait after agy's output shows throttling or quota exhaustion; `/agy-status` respects it too. */
export const THROTTLE_FLOOR_MS = 15 * 60_000;
/** A claim older than this is expired (a probe times out after 20 s, plus up to ~7 s to stop agy). */
export const CLAIM_STALE_MS = 60_000;
const CLAIM_POLL_MS = 100;
const MAX_ENTRIES = 8;
const MAX_MODELS = 200;
const MAX_FILE_BYTES = 256 * 1024;
const TEMP_STALE_MS = 60 * 60_000;

export const THROTTLED = /HARD_THROTTLE|RESOURCE_EXHAUSTED|\b429\b|rate[ _-]?limit|too many requests|quota/i;

export interface ProbeModel { id: string; name: string }
export type ProbeOutcome = { ok: true; models: ProbeModel[] } | { ok: false; error: AgyError; throttled: boolean };

export interface ProbeEntry {
  /** When the probe finished (epoch ms). */
  at: number;
  ok: boolean;
  models?: ProbeModel[];
  /** Real context windows learned from ACP server updates, keyed by model id. */
  contextWindows?: Record<string, number>;
  error?: { kind: AgyErrorKind; message: string };
  /** Consecutive failed probes; 0 after a success. */
  failures: number;
  throttled?: boolean;
  /** Earliest time a background caller may probe again. */
  nextProbeAt: number;
}

export interface ProbeResult {
  models: ProbeModel[];
  /** True when no `agy models` ran for this call. */
  cached: boolean;
  at: number;
  /** For `/agy-status`: why a cached answer was used, or a cache-write problem. */
  note?: string;
}

export const modelsCachePath = (env: Record<string, string | undefined> = process.env): string =>
  env[MODELS_CACHE_ENV]?.trim() || join(env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"), "agy", "models-cache.json");

const resolvedBins = new Map<string, string>();
/** The absolute, symlink-resolved binary path that keys the cache; a name not found on PATH keys as itself. */
export function resolveAgyBinary(bin: string, env: Record<string, string | undefined> = process.env): string {
  const memo = `${bin}\0${env.PATH ?? ""}`;
  const known = resolvedBins.get(memo);
  if (known) return known;
  let found: string | undefined;
  if (bin.includes("/")) {
    const absolute = resolve(bin);
    try { found = realpathSync(absolute); } catch { return absolute; }
  } else {
    for (const dir of (env.PATH ?? "").split(delimiter)) {
      if (!dir) continue;
      const candidate = join(dir, bin);
      try { accessSync(candidate, constants.X_OK); if (statSync(candidate).isFile()) { found = realpathSync(candidate); break; } } catch { /* next */ }
    }
    if (!found) return bin;
  }
  resolvedBins.set(memo, found);
  return found;
}

const backoffFor = (failures: number) => Math.min(FAILURE_BACKOFF_START_MS * 2 ** Math.max(0, Math.min(failures - 1, 20)), FAILURE_BACKOFF_CAP_MS);

/** The entry a finished probe leaves behind. */
export function nextEntry(previous: ProbeEntry | undefined, outcome: ProbeOutcome, now: number): ProbeEntry {
  const contextWindows = previous?.contextWindows;
  if (outcome.ok) {
    const models = outcome.models.slice(0, MAX_MODELS).map((m) => ({ id: m.id.slice(0, 128), name: cleanAgyText(m.name, 200) }));
    return { at: now, ok: true, models, ...(contextWindows ? { contextWindows } : {}), failures: 0, nextProbeAt: now + SUCCESS_TTL_MS };
  }
  const failures = (previous && !previous.ok ? previous.failures : 0) + 1;
  const wait = outcome.throttled ? Math.max(backoffFor(failures), THROTTLE_FLOOR_MS) : backoffFor(failures);
  return {
    at: now, ok: false, ...(contextWindows ? { contextWindows } : {}), failures, throttled: outcome.throttled || undefined, nextProbeAt: now + wait,
    error: { kind: outcome.error.kind, message: cleanAgyText(outcome.error.message, 600) },
  };
}

type Reason = "fresh" | "floor" | "backoff" | "throttle" | "busy" | "probe";
type Decision = { use: ProbeEntry; reason: Reason } | { probe: true };

/** Whether `entry` answers this call. `force` (an explicit `/agy-status`) skips the success TTL and ordinary failure backoff, never the floor or a throttle. */
export function decide(entry: ProbeEntry | undefined, now: number, force = false): Decision {
  if (!entry) return { probe: true };
  if (entry.ok && !force && now < entry.nextProbeAt) return { use: entry, reason: "fresh" };
  if (!entry.ok && entry.throttled && now < entry.nextProbeAt) return { use: entry, reason: "throttle" };
  if (!entry.ok && !force && now < entry.nextProbeAt) return { use: entry, reason: "backoff" };
  // The hard floor holds on every path, whatever nextProbeAt says.
  if (now - entry.at < PROBE_FLOOR_MS) return { use: entry, reason: "floor" };
  return { probe: true };
}

const secs = (ms: number) => Math.max(0, Math.ceil(ms / 1000));

function noteFor(entry: ProbeEntry, reason: Reason, now: number): string | undefined {
  const age = secs(now - entry.at), next = secs(Math.max(entry.nextProbeAt, entry.at + PROBE_FLOOR_MS) - now);
  switch (reason) {
    case "probe": case "fresh": return undefined;
    case "floor": return `\`agy models\` ran ${age} s ago; Steak Pi runs it at most once per ${PROBE_FLOOR_MS / 1000} s per agy binary, so this is that answer (next probe allowed in ${secs(entry.at + PROBE_FLOOR_MS - now)} s)`;
    case "throttle": return `agy reported throttling ${age} s ago; Steak Pi will not run \`agy models\` again for ${next} s, not even for /agy-status`;
    case "backoff": return `cached from a failed \`agy models\` ${age} s ago (${entry.failures} in a row); next probe in ${next} s, or run /agy-status to check now`;
    case "busy": return `another Pi process is running \`agy models\` now; this is the previous answer from ${age} s ago`;
  }
}

function answer(entry: ProbeEntry, reason: Reason, now: number, warning?: string): ProbeResult {
  const note = [noteFor(entry, reason, now), warning].filter(Boolean).join("; ") || undefined;
  if (entry.ok) return { models: entry.models ?? [], cached: reason !== "probe", at: entry.at, note };
  const error = entry.error ?? { kind: "failed" as const, message: "`agy models` failed" };
  // Stored text has its URLs stripped; the official, public install command is put back so a cached "missing" still says it.
  const message = error.message.replace("curl -fsSL <url> | bash", INSTALL_COMMAND);
  throw new AgyError(error.kind, note ? `${message} [${note}]` : message);
}

// ---- the shared file ----

interface CacheFile {
  version: 1;
  entries: Record<string, ProbeEntry>;
  contextWindows?: Record<string, Record<string, number>>;
  lastModels?: Record<string, ProbeModel[]>;
}

const KINDS = new Set<AgyErrorKind>(["missing", "signed-out", "model-unavailable", "timeout", "cancelled", "interrupted", "failed", "protocol", "throttled"]);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const MAX_CONTEXT_WINDOW = 100_000_000;

function validModels(raw: unknown): ProbeModel[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const models = raw.slice(0, MAX_MODELS)
    .filter((m): m is ProbeModel => !!m && typeof (m as ProbeModel).id === "string" && typeof (m as ProbeModel).name === "string" && (m as ProbeModel).id.trim().length > 0)
    .map((m) => ({ id: m.id.slice(0, 128), name: cleanAgyText(m.name, 200) }));
  return models.length ? models : undefined;
}

function validContextWindows(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_MODELS) break;
    if (!k || k.length > 128 || !num(v) || v <= 0 || v > MAX_CONTEXT_WINDOW) continue;
    out[k] = Math.floor(v);
    count++;
  }
  return count > 0 ? out : undefined;
}

/** A valid entry, clamped so a damaged file cannot block probing for longer than the backoff cap; otherwise undefined. */
function validEntry(raw: unknown, now: number): ProbeEntry | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const e = raw as Record<string, unknown>;
  if (!num(e.at) || !num(e.nextProbeAt) || typeof e.ok !== "boolean" || e.at > now + PROBE_FLOOR_MS) return undefined;
  const failures = num(e.failures) ? Math.max(0, Math.min(Math.floor(e.failures), 1000)) : 0;
  const nextProbeAt = Math.min(e.nextProbeAt, e.at + FAILURE_BACKOFF_CAP_MS);
  const contextWindows = validContextWindows(e.contextWindows);
  if (e.ok) {
    if (!Array.isArray(e.models)) return undefined;
    const models = e.models.slice(0, MAX_MODELS).filter((m): m is ProbeModel => !!m && typeof m.id === "string" && typeof m.name === "string")
      .map((m) => ({ id: m.id.slice(0, 128), name: cleanAgyText(m.name, 200) }));
    return models.length ? { at: e.at, ok: true, models, ...(contextWindows ? { contextWindows } : {}), failures: 0, nextProbeAt } : undefined;
  }
  const err = e.error as Record<string, unknown> | undefined;
  if (!err || typeof err.message !== "string" || !KINDS.has(err.kind as AgyErrorKind)) return undefined;
  return { at: e.at, ok: false, ...(contextWindows ? { contextWindows } : {}), failures, throttled: e.throttled === true || undefined, nextProbeAt, error: { kind: err.kind as AgyErrorKind, message: cleanAgyText(err.message, 600) } };
}

/** The parsed file, or an empty one when it is missing, not ours, too big or corrupt. */
function readCacheFile(file: string): CacheFile {
  try {
    const stat = lstatSync(file);
    const uid = process.getuid?.();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES || (uid !== undefined && stat.uid !== uid)) return { version: 1, entries: {} };
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { entries?: unknown; contextWindows?: unknown; lastModels?: unknown };
    const entries = parsed && typeof parsed.entries === "object" && parsed.entries && !Array.isArray(parsed.entries) ? parsed.entries as Record<string, unknown> : {};
    const rawWindows = parsed && typeof parsed.contextWindows === "object" && parsed.contextWindows && !Array.isArray(parsed.contextWindows)
      ? parsed.contextWindows as Record<string, unknown>
      : undefined;
    let contextWindows: Record<string, Record<string, number>> | undefined;
    if (rawWindows) {
      const cleaned: Record<string, Record<string, number>> = {};
      let keyCount = 0;
      for (const [k, v] of Object.entries(rawWindows)) {
        if (keyCount >= MAX_ENTRIES) break;
        const valid = validContextWindows(v);
        if (valid) { cleaned[k] = valid; keyCount++; }
      }
      if (keyCount > 0) contextWindows = cleaned;
    }
    const rawLastModels = parsed && typeof parsed.lastModels === "object" && parsed.lastModels && !Array.isArray(parsed.lastModels)
      ? parsed.lastModels as Record<string, unknown>
      : undefined;
    let lastModels: Record<string, ProbeModel[]> | undefined;
    if (rawLastModels) {
      const cleaned: Record<string, ProbeModel[]> = {};
      let keyCount = 0;
      for (const [k, v] of Object.entries(rawLastModels)) {
        if (keyCount >= MAX_ENTRIES) break;
        const valid = validModels(v);
        if (valid) { cleaned[k] = valid; keyCount++; }
      }
      if (keyCount > 0) lastModels = cleaned;
    }
    return {
      version: 1,
      entries: entries as Record<string, ProbeEntry>,
      ...(contextWindows ? { contextWindows } : {}),
      ...(lastModels ? { lastModels } : {}),
    };
  } catch { return { version: 1, entries: {} }; }
}

const readEntry = (file: string, key: string, now: number) => validEntry(readCacheFile(file).entries[key], now);

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Object.assign(new Error(`${dir} is not a directory`), { code: "ENOTDIR" });
}

/** Remove this cache's own temp files left by a killed process (older than an hour). */
function sweepTemps(file: string, now: number): void {
  const prefix = `${basename(file)}.`;
  try {
    for (const name of readdirSync(dirname(file))) {
      if (!name.startsWith(prefix) || !/^\d+\.[0-9a-f]+\.tmp$/.test(name.slice(prefix.length))) continue;
      const path = join(dirname(file), name);
      try { if (now - lstatSync(path).mtimeMs > TEMP_STALE_MS) unlinkSync(path); } catch { /* another process got it */ }
    }
  } catch { /* hygiene only */ }
}

const openNewFlags = () => constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** Merge one entry into the file atomically (temp file at 0600, then rename). Throws the cause when it cannot. */
function writeEntry(file: string, key: string, entry: ProbeEntry, now: number): void {
  ensureDir(dirname(file));
  sweepTemps(file, now);
  const data = readCacheFile(file);
  const entries: Record<string, ProbeEntry> = {};
  for (const [k, v] of Object.entries(data.entries)) { const valid = validEntry(v, now); if (valid && k !== key) entries[k] = valid; }
  entries[key] = entry;
  const kept = Object.entries(entries).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_ENTRIES);
  const mergedWindows = { ...(data.contextWindows ?? {}) };
  if (entry.contextWindows) mergedWindows[key] = { ...(mergedWindows[key] ?? {}), ...entry.contextWindows };
  const hasWindows = Object.keys(mergedWindows).length > 0;
  const mergedLastModels = { ...(data.lastModels ?? {}) };
  if (entry.ok && entry.models?.length) mergedLastModels[key] = entry.models;
  else if (!mergedLastModels[key]) {
    const prev = validEntry(data.entries[key], now);
    if (prev?.ok && prev.models?.length) mergedLastModels[key] = prev.models;
  }
  const keptLastModels = Object.fromEntries(Object.entries(mergedLastModels).slice(-MAX_ENTRIES));
  const hasLastModels = Object.keys(keptLastModels).length > 0;
  const payload: CacheFile = {
    version: 1,
    entries: Object.fromEntries(kept),
    ...(hasWindows ? { contextWindows: mergedWindows } : {}),
    ...(hasLastModels ? { lastModels: keptLastModels } : {}),
  };
  const text = `${JSON.stringify(payload)}\n`;
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(temp, openNewFlags(), 0o600);
    try { writeSync(fd, text); } finally { closeSync(fd); }
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* never created */ }
    throw error;
  }
}

// ---- the cross-process claim ----

interface Claim { pid: number; at: number; token: string }
export const claimPath = (file: string) => `${file}.lock`;

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

function readClaim(lock: string): { claim?: Claim; mtimeMs: number; ino: number } | undefined {
  try {
    const stat = lstatSync(lock);
    if (!stat.isFile() || stat.size > 512) return { mtimeMs: 0, ino: stat.ino };
    const raw = JSON.parse(readFileSync(lock, "utf8")) as Partial<Claim>;
    const claim = num(raw.pid) && num(raw.at) && typeof raw.token === "string" ? raw as Claim : undefined;
    return { claim, mtimeMs: stat.mtimeMs, ino: stat.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    try { const stat = lstatSync(lock); return { mtimeMs: stat.mtimeMs, ino: stat.ino }; } catch { return undefined; }
  }
}

type ClaimAttempt = { token: string } | { held: Claim | undefined };

/**
 * Take the probe claim with O_EXCL. A claim whose process is gone, or that is older than CLAIM_STALE_MS, is taken over,
 * but never sooner than PROBE_FLOOR_MS after it was made: a process that died mid-probe still counts as a probe.
 * Any error other than "someone else holds it" is thrown: without the claim there is no cross-process floor, so no probe.
 */
function tryClaim(file: string, now: number): ClaimAttempt {
  ensureDir(dirname(file));
  const lock = claimPath(file);
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = randomBytes(8).toString("hex");
    try {
      const fd = openSync(lock, openNewFlags(), 0o600);
      try { writeSync(fd, JSON.stringify({ pid: process.pid, at: now, token })); } finally { closeSync(fd); }
      return { token };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const seen = readClaim(lock);
    if (!seen) continue; // released between our open and our read
    const { claim } = seen;
    // A half-written claim is someone's open-then-write; give it a few seconds before calling it damaged.
    const madeAt = claim ? claim.at : seen.mtimeMs;
    const expired = claim ? (!alive(claim.pid) || now - claim.at > CLAIM_STALE_MS || claim.at > now + CLAIM_STALE_MS) : now - seen.mtimeMs > 5_000;
    if (!expired || (now - madeAt < PROBE_FLOOR_MS && madeAt <= now)) return { held: claim };
    try { if (lstatSync(lock).ino === seen.ino) unlinkSync(lock); } catch { /* someone else took it over */ }
  }
  return { held: readClaim(lock)?.claim };
}

function releaseClaim(file: string, token: string): void {
  const lock = claimPath(file);
  try { if (readClaim(lock)?.claim?.token === token) unlinkSync(lock); } catch { /* already gone */ }
}

// ---- the in-process layer ----

const memory = new Map<string, ProbeEntry>();
const memoryContextWindows = new Map<string, Record<string, number>>();
const inflight = new Map<string, { force: boolean; promise: Promise<ProbeResult> }>();

/** Forget this process's answers only (the shared file stays). Tests use it to stand in for a second Pi process. */
export function forgetInProcessProbes(): void { memory.clear(); memoryContextWindows.clear(); inflight.clear(); resolvedBins.clear(); }

/** Forget everything: this process's answers, and the shared file and claim at the configured path. */
export function clearProbeCache(env: Record<string, string | undefined> = process.env): void {
  forgetInProcessProbes();
  const file = modelsCachePath(env);
  for (const path of [file, claimPath(file)]) { try { unlinkSync(path); } catch { /* not there */ } }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const newest = (a?: ProbeEntry, b?: ProbeEntry) => (!a ? b : !b ? a : b.at > a.at ? b : a);

async function resolveProbe(key: string, file: string, run: () => Promise<ProbeOutcome>, force: boolean): Promise<ProbeResult> {
  const local = memory.get(key);
  const quick = decide(local, Date.now(), force);
  if ("use" in quick) return answer(quick.use, quick.reason, Date.now());
  const giveUpAt = Date.now() + CLAIM_STALE_MS + 5_000;
  for (;;) {
    const now = Date.now();
    const entry = newest(local, readEntry(file, key, now));
    const decision = decide(entry, now, force);
    if ("use" in decision) { memory.set(key, decision.use); return answer(decision.use, decision.reason, now); }
    let claim: ClaimAttempt;
    try { claim = tryClaim(file, now); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
      throw new AgyError("failed", `Steak Pi did not run \`agy models\`: it could not claim the shared probe lock ${claimPath(file)} (${cleanAgyText(String(code), 80)}), and without it many Pi processes could flood agy. Fix that directory's permissions or set ${MODELS_CACHE_ENV} to a writable file.`, { cause: error });
    }
    if ("held" in claim) {
      if (entry) return answer(entry, "busy", now);
      if (Date.now() > giveUpAt) throw new AgyError("timeout", `another Pi process${claim.held ? ` (pid ${claim.held.pid})` : ""} has held the \`agy models\` probe claim ${claimPath(file)} for over ${secs(CLAIM_STALE_MS)} s without an answer`);
      await sleep(CLAIM_POLL_MS);
      continue;
    }
    try {
      // Another process may have finished between our read and our claim.
      const again = newest(memory.get(key), readEntry(file, key, Date.now()));
      const recheck = decide(again, Date.now(), force);
      if ("use" in recheck) { memory.set(key, recheck.use); return answer(recheck.use, recheck.reason, Date.now()); }
      // A probe that throws still counts as a probe: it is recorded as a failure, so the floor and backoff hold.
      let outcome: ProbeOutcome;
      try { outcome = await run(); }
      catch (error) { outcome = { ok: false, throttled: false, error: error instanceof AgyError ? error : new AgyError("failed", `\`agy models\` could not be run: ${cleanAgyText(String((error as Error)?.message ?? error))}`, { cause: error }) }; }
      const finished = Date.now();
      const next = nextEntry(again, outcome, finished);
      memory.set(key, next);
      let warning: string | undefined;
      try { writeEntry(file, key, next, finished); }
      catch (error) { warning = `could not write the shared agy probe cache ${file} (${cleanAgyText(String((error as NodeJS.ErrnoException).code ?? (error as Error).message), 80)}), so other Pi processes cannot reuse this answer`; }
      if (!outcome.ok) throw warning ? new AgyError(outcome.error.kind, `${outcome.error.message} [${warning}]`, { cause: outcome.error }) : outcome.error;
      return answer(next, "probe", finished, warning);
    } finally { releaseClaim(file, claim.token); }
  }
}

/**
 * The model list for `key` (the resolved agy binary), from this process, the shared file, or one new probe via `run`.
 * Concurrent callers share one in-flight call; a caller's abort only stops its own wait. Throws a named AgyError.
 */
export function sharedModelsProbe(key: string, run: () => Promise<ProbeOutcome>, options: { env?: Record<string, string | undefined>; signal?: AbortSignal; force?: boolean } = {}): Promise<ProbeResult> {
  const force = options.force === true;
  const file = modelsCachePath(options.env ?? process.env);
  let flight = inflight.get(key);
  if (!flight || (force && !flight.force)) {
    const before = flight?.promise;
    const promise = (async () => { if (before) await before.catch(() => undefined); return resolveProbe(key, file, run, force); })();
    const current = { force, promise };
    flight = current;
    inflight.set(key, current);
    promise.catch(() => undefined).finally(() => { if (inflight.get(key) === current) inflight.delete(key); });
  }
  const signal = options.signal;
  if (!signal) return flight.promise;
  const cancelled = () => new AgyError("cancelled", "the `agy models` check was cancelled (the shared probe, if one is running, continues for other callers)");
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<ProbeResult>((resolvePromise, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    flight!.promise.then(resolvePromise, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Last known model list cached on disk or in memory for this binary (synchronous, no probe).
 * Survives TTL expiry and transient probe failures/throttles so CLI `--model agy/<id>` resolves at startup. */
export function readCachedModels(key: string, env: Record<string, string | undefined> = process.env): ProbeModel[] {
  const now = Date.now();
  const file = modelsCachePath(env);
  const data = readCacheFile(file);
  const entry = newest(memory.get(key), validEntry(data.entries[key], now));
  if (entry?.ok && entry.models?.length) return entry.models;
  return data.lastModels?.[key] ?? [];
}

/** Context windows previously learned from ACP server updates for this binary (best-effort, no probe). */
export function readCachedContextWindows(key: string, env: Record<string, string | undefined> = process.env): Record<string, number> {
  const now = Date.now();
  const file = modelsCachePath(env);
  const data = readCacheFile(file);
  const entry = newest(memory.get(key), validEntry(data.entries[key], now));
  return {
    ...(data.contextWindows?.[key] ?? {}),
    ...(entry?.contextWindows ?? {}),
    ...(memoryContextWindows.get(key) ?? {}),
  };
}

/** Persist one server-learned context window in the shared probe cache so fresh panes start with the real window,
 * even when no models-probe entry exists yet or the previous probe failed/throttled. */
export function recordLearnedContextWindow(
  key: string,
  modelId: string,
  window: number,
  env: Record<string, string | undefined> = process.env,
): void {
  if (!modelId || modelId.length > 128 || !num(window) || window <= 0 || window > MAX_CONTEXT_WINDOW) return;
  const normalized = Math.floor(window);
  const now = Date.now();
  const file = modelsCachePath(env);
  const prevMem = memoryContextWindows.get(key);
  const data = readCacheFile(file);
  const existing = newest(memory.get(key), validEntry(data.entries[key], now));
  const merged = { ...(data.contextWindows?.[key] ?? {}), ...(existing?.contextWindows ?? {}), ...(prevMem ?? {}) };
  if (merged[modelId] === normalized && data.contextWindows?.[key]?.[modelId] === normalized) {
    memoryContextWindows.set(key, merged);
    return;
  }
  const nextWindows = { ...merged, [modelId]: normalized };
  memoryContextWindows.set(key, nextWindows);
  if (existing) {
    const updated: ProbeEntry = { ...existing, contextWindows: nextWindows };
    memory.set(key, updated);
    try { writeEntry(file, key, updated, now); } catch { /* best-effort cache */ }
    return;
  }
  try {
    ensureDir(dirname(file));
    sweepTemps(file, now);
    const entries: Record<string, ProbeEntry> = {};
    for (const [k, v] of Object.entries(data.entries)) { const valid = validEntry(v, now); if (valid) entries[k] = valid; }
    const allWindows = { ...(data.contextWindows ?? {}), [key]: nextWindows };
    const keptWindows = Object.fromEntries(Object.entries(allWindows).slice(-MAX_ENTRIES));
    const text = `${JSON.stringify({ version: 1, entries, contextWindows: keptWindows, ...(data.lastModels ? { lastModels: data.lastModels } : {}) })}\n`;
    const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const fd = openSync(temp, openNewFlags(), 0o600);
      try { writeSync(fd, text); } finally { closeSync(fd); }
      renameSync(temp, file);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* never created */ }
      throw error;
    }
  } catch { /* best-effort cache */ }
}
