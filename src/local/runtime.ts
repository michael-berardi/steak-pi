/**
 * The on-demand local model server.
 *
 * `ensure` takes a lease for a holder (a Pi session, a worker's host process, or "manual") and starts the
 * server when none is running; `release` lets go. Leases are refcounted per holder. A small supervisor process
 * (this module's `supervise`, run as `steak-pi local _supervise <id>`) owns the llama-server child: when the last
 * lease has been gone for the grace period it stops the server it started and confirms the port is free.
 * Nothing is installed as a service; everything lives under `~/.pi/agent/local/`.
 *
 * Starts are refused, with a named cause, when a hold is in force (see hold.ts), llama-server is missing, the model file is gone, the disk is above 90%,
 * another model server is running, the port is taken, or free + reclaimable memory cannot hold the model even at its context
 * floor. When the profile's context does not fit but a smaller one does, the start steps down by halves (ctx/2, ctx/4 ...)
 * to the floor (`minCtx`, default 32768) and runs at the largest that fits; the chosen context is recorded in server.json,
 * logged by the supervisor and named by `status`, `ensure` and `start`.
 * A server whose GPU backend is poisoned (a failed Metal command buffer, after which every request is a 500 "Compute error"
 * while /health stays green) is restarted in place by its supervisor, at most RESTART_LIMIT times per RESTART_WINDOW_MS;
 * past that it is stopped and the cause recorded in restarts.json, which `status` names.
 * Everything that touches the machine goes through `Deps`, so the rules are testable with a fake clock and server.
 */
import { execFileSync, spawn } from "node:child_process";
import { accessSync, appendFileSync, closeSync, constants, existsSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { availableMemory, diskUsedPercent, DISK_MAX_PERCENT, gib } from "./hardware.ts";
import { chooseContext, DEFAULT_MIN_CTX, describeNeed, kvFloorBytes, loadOptions, profileLayout, readDraftLayout, readModelLayout, startNeed, type StartNeed } from "./memory.ts";
import { listProfiles, LocalError, readJson, readProfile, tryLockSync, withLock, writeAtomic } from "./store.ts";
import { resolveServer, serverArgs, type LaunchProfile } from "./profile.ts";
import { resolveLimits } from "./limits.ts";
import { activeHold, type HoldProbe } from "./hold.ts";
import { stableNodePath } from "../../extensions/claude-code/stable-node-path.ts";

export const DEFAULT_GRACE_MS = 2 * 60_000; // 2 minutes: an idle model gives its memory back quickly
export const DEFAULT_HEALTH_TIMEOUT_MS = 180_000;
export const HEALTH_POLL_MS = 150;
export const MANUAL_HOLDER = "manual";
const POLL_MS = 2000;
// How often a running server re-reads the hold rules (a process list and a few file times, so not on every poll).
const HOLD_POLL_MS = 30_000;
const INSTALL_HINT = "install llama.cpp (macOS: brew install llama.cpp; other systems: https://github.com/ggml-org/llama.cpp/releases) or set STEAK_PI_LLAMA_SERVER to the llama-server path";
// Local model servers that must not run next to this one (matched on the executable's name only).
const OTHER_SERVERS = /^(?:llama-server|llama-cli|llama-run|ollama|ollama_llama_server|vllm|sglang|lms)$/;

export interface Holder { count: number; pid?: number; pidStart?: string }
export interface LeaseFile { holders: Record<string, Holder>; idleSince?: number }
export interface ServerRecord {
  /** `ctx` is what the server really runs at; `askedCtx` the profile's context when the start had to step down from it. */
  id: string; port: number; ctx: number; askedCtx?: number; availableBytes?: number; supervisorPid: number; supervisorStart?: string;
  serverPid?: number; serverStart?: string; startedAt: number; log: string;
  /** Set when the supervisor restarted the server after a backend error: when, why, and how many times so far. */
  restartedAt?: number; restartCause?: string; restarts?: number;
}

/** The context a start chose: the server's `-c`, the profile's own context, and the memory the choice was made against. */
export interface Launch { ctx: number; askedCtx: number; availableBytes: number }

/** `ctx 131072 (asked 262144; memory: 18.9 GiB available)` for a reduced start, `ctx 262144` otherwise. */
export function ctxText(launch: { ctx: number; askedCtx?: number; availableBytes?: number }): string {
  const reduced = launch.askedCtx !== undefined && launch.askedCtx > launch.ctx;
  if (!reduced) return `ctx ${launch.ctx}`;
  return `ctx ${launch.ctx} (asked ${launch.askedCtx}${launch.availableBytes !== undefined ? `; memory: ${gib(launch.availableBytes)} available` : ""})`;
}

export interface Deps {
  dir: string;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Is the process alive (and, when `start` is given, still the same process)? */
  alive(pid: number, start?: string): boolean;
  procStart(pid: number): string | undefined;
  signal(pid: number, signal: NodeJS.Signals, group?: boolean): void;
  health(port: number): Promise<boolean>;
  portFree(port: number): Promise<boolean>;
  availableBytes(): number;
  diskPercent(path: string): number;
  /** Other model servers on this machine, by executable name (never their command lines). */
  otherServers(exclude: number[]): Array<{ pid: number; name: string }>;
  findServerBinary(): string | undefined;
  /**
   * Start a detached supervisor; with `adopt` it takes over an already-running server instead of starting one, otherwise it
   * starts llama-server at `launch.ctx` (the profile's own context when no launch is given).
   */
  spawnSupervisor(id: string, adopt?: { pid: number; start?: string }, launch?: Launch): number;
  spawnServer(binary: string, args: string[], log: string): { pid: number; exited: Promise<number | null> };
  graceMs: number;
  healthTimeoutMs: number;
  /** What the hold rules look at (running programs, repository file times). Defaults to the real machine. */
  holdProbe?: HoldProbe;
}

export class Refused extends LocalError {}
const refuse = (code: string, detail: string): never => { throw new Refused(code, detail); };

// ---- leases ---------------------------------------------------------------------------------------------------------

const leasePath = (deps: Deps): string => join(deps.dir, "leases.json");
const serverPath = (deps: Deps): string => join(deps.dir, "server.json");
export const logPath = (deps: Deps): string => join(deps.dir, "server.log");

/** server.log is rotated to server.log.1 once it passes this size, so the local server log stays bounded (two files). */
export const SERVER_LOG_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Keep the server log bounded: past the cap it becomes `<log>.1` (replacing the previous one) before a new supervisor
 * starts. A rename is safe while an older supervisor or server still appends: its descriptor follows the renamed file.
 */
export function rotateServerLog(log: string, maxBytes = SERVER_LOG_MAX_BYTES): boolean {
  try {
    if (statSync(log).size <= maxBytes) return false;
    renameSync(log, `${log}.1`);
    return true;
  } catch {
    return false; // missing log or a failed rename: the supervisor still starts and appends as before
  }
}

function readLeases(deps: Deps): LeaseFile {
  const file = readJson<LeaseFile>(leasePath(deps));
  return file && typeof file.holders === "object" && file.holders ? file : { holders: {} };
}
function saveLeases(deps: Deps, file: LeaseFile): void { writeAtomic(leasePath(deps), `${JSON.stringify(file)}\n`); }

/** Drop holders whose process is gone (same PID and start time); start the idle clock when none remain. */
function prune(deps: Deps, file: LeaseFile): LeaseFile {
  for (const [name, holder] of Object.entries(file.holders)) {
    const dead = holder.pid !== undefined && !deps.alive(holder.pid, holder.pidStart);
    if (dead || holder.count <= 0) delete file.holders[name];
  }
  if (!Object.keys(file.holders).length) file.idleSince ??= deps.now();
  else delete file.idleSince;
  return file;
}

export interface HolderRef { name: string; pid?: number }
/** A holder for a long-lived process: it is dropped when that process exits. */
export const pidHolder = (pid: number): HolderRef => ({ name: `pid:${pid}`, pid });
export const manualHolder = (): HolderRef => ({ name: MANUAL_HOLDER });

/** Take one reference for the holder. Call under the lock. */
function acquireLease(deps: Deps, holder: HolderRef): void {
  const file = prune(deps, readLeases(deps));
  const previous = file.holders[holder.name];
  file.holders[holder.name] = {
    count: holder.name === MANUAL_HOLDER ? 1 : (previous?.count ?? 0) + 1,
    ...(holder.pid !== undefined ? { pid: holder.pid, pidStart: deps.procStart(holder.pid) } : {}),
  };
  delete file.idleSince;
  saveLeases(deps, file);
}
/** Let go of one reference. The last one out starts the idle clock. Call under the lock. */
function releaseLease(deps: Deps, holder: HolderRef): { remaining: number } {
  const file = readLeases(deps);
  const current = file.holders[holder.name];
  if (current) { current.count -= 1; if (current.count <= 0) delete file.holders[holder.name]; }
  prune(deps, file);
  saveLeases(deps, file);
  return { remaining: countOf(file) };
}
const countOf = (file: LeaseFile): number => Object.values(file.holders).reduce((sum, entry) => sum + entry.count, 0);
/** References currently held, and when the server became idle (a read-only view: it never writes, so it needs no lock). */
function peekLeases(deps: Deps): { holders: number; idleSince?: number } {
  const file = readLeases(deps);
  const persisted = file.idleSince;
  prune(deps, file);
  const holders = countOf(file);
  return { holders, ...(holders === 0 && persisted !== undefined ? { idleSince: persisted } : {}) };
}
/** Like `peekLeases`, but also saves the pruned file. Call under the lock. */
function leaseState(deps: Deps): { holders: number; idleMs?: number } {
  const file = prune(deps, readLeases(deps));
  saveLeases(deps, file);
  const holders = countOf(file);
  return { holders, ...(holders === 0 && file.idleSince !== undefined ? { idleMs: deps.now() - file.idleSince } : {}) };
}

// ---- the running server -----------------------------------------------------------------------------------------------

/** The server record when its supervisor (or the server it started) is really still running; stale records are removed. */
function runningServer(deps: Deps): ServerRecord | undefined {
  const record = readJson<ServerRecord>(serverPath(deps));
  if (!record) return undefined;
  const supervisor = deps.alive(record.supervisorPid, record.supervisorStart);
  const server = record.serverPid !== undefined && deps.alive(record.serverPid, record.serverStart);
  if (supervisor || server) return record;
  rmSync(serverPath(deps), { force: true });
  return undefined;
}

export interface Orphan { id: string; port: number; pid: number; action: "stopped" | "adopted"; portReleased?: boolean }

/** The recorded server that is still running (same PID and start time) although its supervisor is gone. Nothing else is ever matched. */
function orphanOf(deps: Deps): ServerRecord | undefined {
  const record = readJson<ServerRecord>(serverPath(deps));
  if (!record || record.serverPid === undefined || record.serverStart === undefined) return undefined;
  if (deps.alive(record.supervisorPid, record.supervisorStart)) return undefined;
  return deps.alive(record.serverPid, record.serverStart) ? record : undefined;
}

/**
 * Self-heal an orphan (call under the lock): with live holders, or idle for less than the grace, a new supervisor adopts the
 * server and takes over idle-stopping; idle past the grace, it is stopped, its port confirmed free and server.json cleared.
 */
async function reconcileLocked(deps: Deps): Promise<Orphan | undefined> {
  const record = orphanOf(deps);
  if (!record || record.serverPid === undefined) return undefined;
  const state = leaseState(deps);
  const base = { id: record.id, port: record.port, pid: record.serverPid };
  if (state.holders === 0 && (state.idleMs ?? 0) >= deps.graceMs) {
    const { portReleased } = await stopRecord(deps, record);
    return { ...base, action: "stopped", portReleased };
  }
  const supervisorPid = deps.spawnSupervisor(record.id, { pid: record.serverPid, start: record.serverStart });
  writeAtomic(serverPath(deps), `${JSON.stringify({ ...record, supervisorPid, supervisorStart: deps.procStart(supervisorPid) })}\n`);
  return { ...base, action: "adopted" };
}

/** Every entry point that is not already under the lock runs this first. Never throws: healing must not break the command. */
export async function reconcile(deps: Deps): Promise<Orphan | undefined> {
  if (!orphanOf(deps)) return undefined;
  try { return await withLock(deps.dir, () => reconcileLocked(deps)); } catch { return undefined; }
}

/** Adapter weights are loaded next to the model's, so they count toward what a start needs. */
const adapterBytes = (profile: LaunchProfile): number => (profile.adapters ?? []).reduce((sum, adapter) => sum + (adapter.bytes || 0), 0);

/**
 * What starting this profile takes, component by component (see memory.ts). The model's own GGUF files are read when they are
 * on disk, so a stale profile figure (one shard's size, a KV figure without the indexer cache) cannot mislead the check; a
 * model that cannot be read is sized from the profile, every weight byte counted as resident.
 */
export function estimateStart(profile: LaunchProfile, ctx = profile.ctx): StartNeed {
  const server = resolveServer(profile);
  const options = loadOptions(serverArgs(profile, ctx), { slots: server.slots, ubatch: server.ubatchSize });
  const measured = profile.source.kind === "file" ? readModelLayout(profile.source.path, options) : undefined;
  const layout = measured
    ? { ...measured, kvCellBytes: Math.max(measured.kvCellBytes, kvFloorBytes(profile.kvBytesPerToken, options.kvTypes)) }
    : profileLayout(profile.modelBytes, profile.kvBytesPerToken, options.kvTypes);
  const draft = options.draftPath ? readDraftLayout(options.draftPath, ctx, options) : undefined;
  return startNeed({ ctx, layout, ...(draft ? { draft } : {}), adapters: adapterBytes(profile), options });
}

/** The context floor of an adaptive start: the profile's `minCtx` (default 32768), never above the profile's own context. */
export function minCtxOf(profile: LaunchProfile): number {
  const floor = profile.minCtx;
  if (floor !== undefined && !(typeof floor === "number" && Number.isInteger(floor) && floor >= 1024 && floor <= 4_194_304)) {
    throw new LocalError("bad-profile", `minCtx must be a whole number of tokens from 1024 to 4194304 (got ${JSON.stringify(floor)})`);
  }
  return Math.min(floor ?? DEFAULT_MIN_CTX, profile.ctx);
}

interface Admission { need: number; free: number; ctx: number; askedCtx: number }

async function preflight(deps: Deps, profile: LaunchProfile, running: ServerRecord | undefined): Promise<Admission> {
  // A profile whose limits or server settings do not validate is refused here, by name, before anything is started.
  resolveLimits(profile);
  resolveServer(profile);
  const floor = minCtxOf(profile);
  if (!deps.findServerBinary()) refuse("llama-server-missing", `llama-server was not found on PATH; ${INSTALL_HINT}`);
  if (profile.source.kind === "file" && !existsSync(profile.source.path)) refuse("model-missing", `the model file is gone: ${profile.source.path}`);
  for (const adapter of profile.adapters ?? []) if (!existsSync(adapter.path)) refuse("adapter-missing", `the adapter file is gone: ${adapter.path}; add it again with: steak-pi local add <model> --lora <adapter>`);
  const used = deps.diskPercent(profile.source.kind === "file" ? profile.source.path : deps.dir);
  if (used > DISK_MAX_PERCENT) refuse("disk-full", `the disk is ${used.toFixed(0)}% used (limit ${DISK_MAX_PERCENT}%); free space before starting a ${gib(profile.modelBytes)} model`);
  const own = [running?.serverPid, running?.supervisorPid].filter((pid): pid is number => pid !== undefined);
  const other = deps.otherServers(own)[0];
  if (other) refuse("other-server", `PID ${other.pid} (${other.name}) is already running a local model; one model server at a time`);
  // The server being replaced holds its own port (every profile defaults to the same one): it is stopped before the start,
  // so its port is not a conflict, and its weights and KV cache are memory the start gets back.
  const replacedProfile = running ? readProfile(deps.dir, running.id) : undefined;
  // Only what it holds comes back (weights, KV, buffers); its prompt cache may never have filled, and the margin was never memory.
  // At the context it really runs at, which may be below its profile's.
  const replacedBytes = replacedProfile && running ? estimateStart(replacedProfile, running.ctx).held : 0;
  if (!(running && running.port === profile.port) && !(await deps.portFree(profile.port))) refuse("port-busy", `127.0.0.1:${profile.port} is held by a process Steak Pi did not start`);
  const free = deps.availableBytes() + replacedBytes;
  // The largest context that fits, stepping down by halves to the floor; the margin and every component stay the same.
  const choice = chooseContext(profile.ctx, floor, free, (ctx) => estimateStart(profile, ctx));
  if (!choice.fits) {
    const stepped = choice.floor < profile.ctx;
    return refuse("insufficient-memory", `starting ${profile.id} needs about ${gib(choice.atFloor.total)} at ${choice.floor} tokens${stepped ? ` (its context floor; ${gib(choice.atAsked.total)} at the asked ${profile.ctx})` : ""} [${describeNeed(choice.atFloor)}] but only ${gib(free)} is free or reclaimable${replacedBytes ? ` (including ${gib(replacedBytes)} from stopping ${replacedProfile?.id})` : ""}; close something heavy, or lower the context${stepped ? " floor (minCtx)" : ""}, slots, --ubatch-size or --cache-ram`);
  }
  return { need: choice.need.total, free, ctx: choice.ctx, askedCtx: profile.ctx };
}

// ---- tuning ---------------------------------------------------------------------------------------------------------

/** The exclusive "tuning" state: one marker file, owned by the process doing the tuning (first this CLI, then the tuner it started). */
export interface TuningRecord { id: string; pid: number; pidStart?: string; since: number }
const tuningPath = (deps: Deps): string => join(deps.dir, "tuning.json");

/** The tuning in progress, or undefined. A marker whose process is gone (a crash) is not tuning: it is removed here. */
export function readTuning(deps: Deps): TuningRecord | undefined {
  const record = readJson<TuningRecord>(tuningPath(deps));
  if (!record) return undefined;
  if (Number.isInteger(record.pid) && deps.alive(record.pid, record.pidStart)) return record;
  rmSync(tuningPath(deps), { force: true });
  return undefined;
}

/** Re-point the marker at another process (the tuner, once it is running). */
export function retargetTuning(deps: Deps, pid: number): void {
  const record = readJson<TuningRecord>(tuningPath(deps));
  if (record) writeAtomic(tuningPath(deps), `${JSON.stringify({ ...record, pid, pidStart: deps.procStart(pid) })}\n`);
}

export function endTuning(deps: Deps): void { rmSync(tuningPath(deps), { force: true }); }

const clockText = (ms: number): string => new Date(ms).toISOString().replace("T", " ").replace(/\..*$/, "") + " UTC";

/** What keeps the model off right now: a hold or the quiet-day rule, or a tuning run. The one rule `ensure`, `check` and `tune` share. */
export function startRefusal(deps: Deps, lockHeld = false): { code: string; detail: string } | undefined {
  const held = activeHold(deps.dir, deps.now(), deps.holdProbe, lockHeld);
  if (held) return held;
  const tuning = readTuning(deps);
  if (tuning) return { code: "tuning", detail: `tuning in progress (since ${clockText(tuning.since)}) for ${tuning.id}; it ends by itself, or when its process (pid ${tuning.pid}) is gone` };
  return undefined;
}

/**
 * Take the exclusive tuning state for `owner` (a live PID): refuse by name when a hold or the quiet-day rule is on, when
 * another tuning runs, or when any user holds the server; otherwise stop the idle server Steak Pi started and write the marker.
 */
export async function beginTuning(deps: Deps, id: string, owner: number): Promise<{ stopped?: string }> {
  return withLock(deps.dir, async () => {
    const refusal = startRefusal(deps, true);
    if (refusal) refuse(refusal.code, refusal.detail);
    const record = runningServer(deps);
    let stoppedId: string | undefined;
    if (record) {
      const { holders } = peekLeases(deps);
      if (holders > 0) refuse("in-use", `local/${record.id} is in use by ${holders} user(s); tuning needs the machine to itself (end them, or stop with: steak-pi local stop)`);
      const { portReleased } = await stopRecord(deps, record);
      if (!portReleased) refuse("port-held", `port ${record.port} is still held after stopping local/${record.id}; check the process list`);
      stoppedId = record.id;
    }
    const tuning: TuningRecord = { id, pid: owner, pidStart: deps.procStart(owner), since: deps.now() };
    writeAtomic(tuningPath(deps), `${JSON.stringify(tuning)}\n`);
    return { ...(stoppedId ? { stopped: stoppedId } : {}) };
  });
}

export type StartPlan =
  | { kind: "attach"; running: ServerRecord }
  | ({ kind: "start"; stop?: ServerRecord } & Admission);

/**
 * Leases on the running server that are not the requester's own manual one. A server that started at a reduced context is
 * only restarted at a larger one when this is zero: never under a user (a Pi session, a worker, another job).
 */
function leasesBesides(deps: Deps, holder: HolderRef): number {
  const file = prune(deps, readLeases(deps));
  return Object.entries(file.holders).reduce((sum, [name, entry]) => sum + (name === holder.name && name === MANUAL_HOLDER ? 0 : entry.count), 0);
}

/**
 * The one decision `ensure` and `check` both make, without changing anything: attach to the server already running for this
 * model, or start it (first stopping an orphan or an idle server of another model). Throws `Refused` with the named cause
 * when a start would not be allowed. Because `ensure` acts on this exact answer, `check` can never disagree with it.
 */
export async function planStart(deps: Deps, profile: LaunchProfile, lockHeld = false, holder?: HolderRef): Promise<StartPlan> {
  // A hold comes before everything, an attach included: a server still stopping must not be joined while the model is off.
  const held = startRefusal(deps, lockHeld);
  if (held) refuse(held.code, held.detail);
  const record = readJson<ServerRecord>(serverPath(deps));
  const supervisorUp = !!record && deps.alive(record.supervisorPid, record.supervisorStart);
  const serverUp = !!record && record.serverPid !== undefined && deps.alive(record.serverPid, record.serverStart);
  let stop: ServerRecord | undefined;
  if (record && (supervisorUp || serverUp)) {
    // A server without its supervisor is an orphan nothing would ever stop: replace it.
    if (supervisorUp && record.id === profile.id) {
      // Started at a reduced context: with nobody else on it and the memory now there, restart it larger; otherwise keep it.
      if (holder && record.ctx < profile.ctx && leasesBesides(deps, holder) === 0) {
        try {
          const grown = await preflight(deps, profile, record);
          if (grown.ctx > record.ctx) return { kind: "start", stop: record, ...grown };
        } catch (error) { if (!(error instanceof Refused)) throw error; }
      }
      return { kind: "attach", running: record };
    }
    if (supervisorUp) {
      const { holders } = peekLeases(deps);
      if (holders > 0) refuse("other-model-running", `${record.id} is running with ${holders} user(s) attached; one model server at a time (stop it with: steak-pi local stop)`);
    }
    stop = record;
  }
  const admitted = await preflight(deps, profile, stop);
  return { kind: "start", ...(stop ? { stop } : {}), ...admitted };
}

/** Read-only: would `ensure` for this model attach, start, or be refused? Takes no lease and starts nothing. */
export async function check(deps: Deps, id: string): Promise<{ kind: "running"; healthy: boolean; ctx: number; askedCtx?: number; availableBytes?: number } | ({ kind: "fits" } & Admission)> {
  const profile = requireProfile(deps, id);
  await reconcile(deps);
  const plan = await planStart(deps, profile);
  if (plan.kind === "attach") return { kind: "running", healthy: await deps.health(profile.port), ctx: plan.running.ctx, ...(plan.running.askedCtx !== undefined ? { askedCtx: plan.running.askedCtx } : {}), ...(plan.running.availableBytes !== undefined ? { availableBytes: plan.running.availableBytes } : {}) };
  return { kind: "fits", need: plan.need, free: plan.free, ctx: plan.ctx, askedCtx: plan.askedCtx };
}

function requireProfile(deps: Deps, id: string): LaunchProfile {
  const profile = readProfile(deps.dir, id);
  if (profile) return profile;
  const known = listProfiles(deps.dir).map((entry) => entry.id);
  throw new LocalError("unknown-model", `no local model "${id}" (${known.length ? `known: ${known.join(", ")}` : "none added yet"}); add one with: steak-pi local add <gguf path or owner/repo:quant>`);
}

const logTail = (path: string): string => {
  try { return readFileSync(path, "utf8").slice(-400).replace(/\s+/g, " ").trim(); } catch { return ""; }
};

/** `ctx` is the context the server runs at; below `askedCtx` (the profile's) when the start had to step down for memory. */
export interface EnsureResult { started: boolean; baseUrl: string; ctx: number; askedCtx: number; availableBytes?: number }

/**
 * Take a lease for `id` and make sure its server is up and healthy. Throws `Refused` (or `LocalError`) with a named cause.
 *
 * The supervisor decides an idle stop without the lock (a `stop` holds the lock while it waits for the supervisor), so a
 * lease can land on a server that is already on its way down. A start of our own that dies is a real failure; an attach
 * whose server goes away is that race, and is tried again from the top, where it starts a fresh server.
 */
export async function ensure(deps: Deps, id: string, holder: HolderRef): Promise<EnsureResult> {
  for (let attempt = 1; ; attempt++) {
    try { return await ensureOnce(deps, id, holder); }
    catch (error) {
      if (!(error instanceof AttachLost) || attempt >= 3) throw error instanceof AttachLost ? error.refused : error;
      // Wait for the outgoing supervisor to finish (it removes the record once the port is free): its stop takes at most
      // 15 s (SIGTERM) + 5 s (SIGKILL) + 10 s (port release). An explicit `local stop` racing this attach also ends here,
      // and the next attempt starts a fresh server for the lease that is still asking for one.
      for (const deadline = deps.now() + 30_000; deps.now() < deadline;) {
        const record = readJson<ServerRecord>(serverPath(deps));
        if (!record || !deps.alive(record.supervisorPid, record.supervisorStart)) break;
        await deps.sleep(500);
      }
    }
  }
}

/** An attach whose server stopped while this lease was waiting for it: retried by `ensure`. */
class AttachLost extends Error {
  readonly refused: Refused;
  constructor(refused: Refused) { super(refused.message); this.refused = refused; }
}

async function ensureOnce(deps: Deps, id: string, holder: HolderRef): Promise<EnsureResult> {
  const profile = requireProfile(deps, id);
  let started = false;
  let running: { ctx: number; askedCtx?: number; availableBytes?: number } = { ctx: profile.ctx };
  await withLock(deps.dir, async () => {
    runningServer(deps); // drop a stale record before deciding
    await reconcileLocked(deps); // an orphan is stopped (idle past the grace) or adopted by a new supervisor
    const plan = await planStart(deps, profile, true, holder);
    let launch: Launch | undefined;
    if (plan.kind === "start") {
      let admitted: Admission = plan;
      if (plan.stop) {
        await stopRecord(deps, plan.stop);
        // What the stop freed is now real: the port and memory must hold without the allowance, and the context is chosen again.
        admitted = await preflight(deps, profile, undefined);
      }
      launch = { ctx: admitted.ctx, askedCtx: admitted.askedCtx, availableBytes: admitted.free };
      running = launch;
      started = true;
    } else running = plan.running;
    acquireLease(deps, holder);
    if (launch) {
      try {
        const supervisorPid = deps.spawnSupervisor(profile.id, undefined, launch);
        const record: ServerRecord = { id: profile.id, port: profile.port, ctx: launch.ctx, askedCtx: launch.askedCtx, availableBytes: launch.availableBytes, supervisorPid, supervisorStart: deps.procStart(supervisorPid), startedAt: deps.now(), log: logPath(deps) };
        writeAtomic(serverPath(deps), `${JSON.stringify(record)}\n`);
      } catch (error) { releaseLease(deps, holder); throw error; }
    }
  });
  const baseUrl = `http://127.0.0.1:${profile.port}/v1`;
  const deadline = deps.now() + deps.healthTimeoutMs;
  let failure: Refused | undefined;
  while (!failure) {
    if (await deps.health(profile.port)) return { started, baseUrl, ctx: running.ctx, askedCtx: running.askedCtx ?? profile.ctx, ...(running.availableBytes !== undefined ? { availableBytes: running.availableBytes } : {}) };
    const record = readJson<ServerRecord>(serverPath(deps));
    if (!record || !deps.alive(record.supervisorPid, record.supervisorStart)) failure = new Refused("server-exited", `llama-server stopped while loading ${profile.id}${logTail(logPath(deps)) ? `; log tail: ${logTail(logPath(deps))}` : ""} (full log: ${logPath(deps)})`);
    else if (deps.now() >= deadline) failure = new Refused("health-timeout", `${profile.id} did not report healthy on port ${profile.port} within ${Math.round(deps.healthTimeoutMs / 1000)}s (the model may still be loading or downloading; see ${logPath(deps)})`);
    else await deps.sleep(HEALTH_POLL_MS);
  }
  // A start that did not come up must not keep a lease, nor a server nobody uses.
  await withLock(deps.dir, async () => {
    releaseLease(deps, holder);
    const running = runningServer(deps);
    if (started && running && leaseState(deps).holders === 0) await stopRecord(deps, running);
  });
  if (!started && failure.code === "server-exited") throw new AttachLost(failure);
  throw failure;
}

/** Let go of one reference. The server stops by itself after the grace period once the last one is gone. */
export async function release(deps: Deps, holder: HolderRef): Promise<{ remaining: number }> {
  await reconcile(deps);
  return withLock(deps.dir, () => releaseLease(deps, holder));
}

async function waitPortFree(deps: Deps, port: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = deps.now() + timeoutMs;
  for (;;) {
    if (await deps.portFree(port)) return true;
    if (deps.now() >= deadline) return false;
    await deps.sleep(250);
  }
}

/** Stop what Steak Pi started: the supervisor stops its server in order; if the supervisor is gone, the server it
 * recorded (same PID, same start time) is stopped directly. Resolves once the port is released. */
async function stopRecord(deps: Deps, record: ServerRecord): Promise<{ portReleased: boolean }> {
  // The server gets exactly one SIGTERM, then SIGKILL: a second SIGTERM makes llama.cpp abort mid-shutdown (a Metal
  // assertion, 2026-11-02). A live supervisor sends that SIGTERM itself when asked to stop; only without one does stop send it.
  const supervisor = deps.alive(record.supervisorPid, record.supervisorStart);
  if (supervisor) deps.signal(record.supervisorPid, "SIGTERM");
  const deadline = deps.now() + 30_000;
  while (deps.alive(record.supervisorPid, record.supervisorStart) && deps.now() < deadline) await deps.sleep(250);
  if (record.serverPid !== undefined && deps.alive(record.serverPid, record.serverStart)) {
    if (!supervisor) deps.signal(record.serverPid, "SIGTERM", true);
    const until = deps.now() + 15_000;
    while (deps.alive(record.serverPid, record.serverStart) && deps.now() < until) await deps.sleep(250);
    if (deps.alive(record.serverPid, record.serverStart)) deps.signal(record.serverPid, "SIGKILL", true);
  }
  const portReleased = await waitPortFree(deps, record.port);
  rmSync(serverPath(deps), { force: true });
  return { portReleased };
}

export interface StopResult { stopped: boolean; id?: string; port?: number; portReleased?: boolean; detached: number }
/** `local stop`: stop the server Steak Pi started (even if sessions still hold leases) and clear the leases. */
export async function stop(deps: Deps): Promise<StopResult> {
  return withLock(deps.dir, async () => {
    const record = runningServer(deps);
    const detached = leaseState(deps).holders;
    if (!record) return { stopped: false, detached };
    const { portReleased } = await stopRecord(deps, record);
    saveLeases(deps, { holders: {}, idleSince: deps.now() });
    return { stopped: true, id: record.id, port: record.port, portReleased, detached };
  });
}

/** Backend-error restarts: how many in the current window, the last one, and the last time the supervisor gave up. */
export interface RestartStatus { recent: number; last?: RestartEntry; gaveUp?: RestartFile["gaveUp"] }
export interface Status { orphan?: Orphan; supervisorGone?: boolean; running?: ServerRecord; healthy: boolean; holders: number; idleMs?: number; graceMs: number; restarts?: RestartStatus }
export async function status(deps: Deps): Promise<Status> {
  const orphan = await reconcile(deps);
  const running = runningServer(deps);
  const { holders, idleSince } = peekLeases(deps);
  const file = readRestarts(deps);
  const last = file.history.at(-1);
  const restarts: RestartStatus | undefined = last || file.gaveUp
    ? { recent: file.history.filter((entry) => deps.now() - entry.at < RESTART_WINDOW_MS).length, ...(last ? { last } : {}), ...(file.gaveUp ? { gaveUp: file.gaveUp } : {}) }
    : undefined;
  return { ...(restarts ? { restarts } : {}), ...(orphan ? { orphan } : {}), ...(running && !deps.alive(running.supervisorPid, running.supervisorStart) ? { supervisorGone: true } : {}), ...(running ? { running } : {}), healthy: running ? await deps.health(running.port) : false, holders, ...(idleSince !== undefined ? { idleMs: deps.now() - idleSince } : {}), graceMs: deps.graceMs };
}

// ---- backend errors ---------------------------------------------------------------------------------------------------

/** At most this many in-place restarts after a backend error within RESTART_WINDOW_MS; one more and the server is stopped. */
export const RESTART_LIMIT = 3;
export const RESTART_WINDOW_MS = 30 * 60_000;
/** `decode() failed: Compute error` this many times within DECODE_WINDOW_MS counts as a poisoned backend on its own. */
export const DECODE_FAILURE_LIMIT = 3;
export const DECODE_WINDOW_MS = 5 * 60_000;
/**
 * How long a restart waits for the directory lock before it gives up (lock-busy), and how often it tries. Well past the two
 * minutes after which a lock counts as abandoned, so only a lock that keeps being taken by live commands can exhaust it.
 */
export const RESTART_LOCK_WAIT_MS = 5 * 60_000;
const RESTART_LOCK_POLL_MS = 100;
/** The most of a log the watch reads in one poll (a runaway log must not stall the supervisor). */
const WATCH_READ_MAX = 1024 * 1024;

export interface RestartEntry { at: number; cause: string; ctx?: number; askedCtx?: number }
/** restarts.json: the recent backend-error restarts, and the last time the supervisor gave up (stopped instead of restarting). */
export interface RestartFile { history: RestartEntry[]; gaveUp?: { at: number; cause: string; detail: string } }
const restartPath = (deps: Deps): string => join(deps.dir, "restarts.json");

export function readRestarts(deps: Deps): RestartFile {
  const file = readJson<RestartFile>(restartPath(deps));
  return file && Array.isArray(file.history) ? file : { history: [] };
}
function saveRestarts(deps: Deps, file: RestartFile): void {
  writeAtomic(restartPath(deps), `${JSON.stringify({ ...file, history: file.history.slice(-20) })}\n`);
}

/**
 * A llama-server log line that shows a poisoned GPU backend: "kIOGPUCommandBufferCallbackError..." (a failed Metal command
 * buffer) or "backend is in error state" (llama.cpp refusing every graph after one) are fatal at once; `decode() failed:
 * Compute error` only counts when it repeats. Lines the supervisor itself wrote are never matched.
 *
 * Only llama.cpp's own diagnostic line shapes count, matched from the start of the message (after an optional
 * `10.52.188.338 ` timestamp and/or optional single-letter level; with a level, only `E`): a request or prompt dump that merely
 * contains one of these strings (a user pasting a log, say) never restarts the server.
 */
export function backendErrorOf(line: string): { cause: string; fatal: boolean } | undefined {
  if (line.startsWith("supervisor:")) return undefined;
  const prefixed = /^(?:\d+\.\d+\.\d+\.\d+ )?(?:([A-Z]) )?(.*)$/.exec(line)!;
  if (prefixed[1] && prefixed[1] !== "E") return undefined;
  const message = prefixed[2].trimEnd();
  const buffer = /^(?:error|ggml_metal_\w+: error): [^{}"]*\((?:[0-9A-Fa-f]+:)?(kIOGPUCommandBufferCallbackError\w*)\)$/.exec(message);
  if (buffer) return { cause: `Metal command buffer failed: ${buffer[1]}`, fatal: true };
  if (/^ggml_metal_\w+: backend is in error state\b[^{}"]*$/.test(message)) return { cause: "Metal backend in error state", fatal: true };
  if (/^(?:srv|slot)\s+\w+: (?:id\s+\d+\s*\|\s*task\s+-?\d+\s*\|\s*)?decode\(\) failed: Compute error\.?$/.test(message)) return { cause: "repeated decode() failed: Compute error", fatal: false };
  return undefined;
}

/** Follows server.log from where it stood when the server started, and names the first sign of a poisoned backend. */
export class BackendWatch {
  private offset = 0;
  private partial = "";
  private decodeFailures: number[] = [];
  private readonly path: string;
  private readonly now: () => number;
  constructor(path: string, now: () => number) { this.path = path; this.now = now; this.reset(); }

  /** Forget everything before now (a fresh server). */
  reset(): void {
    this.offset = sizeOf(this.path);
    this.partial = "";
    this.decodeFailures = [];
  }

  /** The cause, once the log shows the backend is poisoned; undefined while it looks fine. */
  poll(): string | undefined {
    const size = sizeOf(this.path);
    if (size < this.offset) { this.offset = 0; this.partial = ""; } // rotated or truncated: read the new file from the top
    if (size === this.offset) return undefined;
    const from = Math.max(this.offset, size - WATCH_READ_MAX);
    let text = "";
    try {
      const fd = openSync(this.path, "r");
      try {
        const buffer = Buffer.alloc(size - from);
        const read = readSync(fd, buffer, 0, buffer.length, from);
        text = buffer.subarray(0, read).toString("utf8");
        this.offset = from + read;
      } finally { closeSync(fd); }
    } catch { return undefined; }
    const lines = (this.partial + text).split("\n");
    this.partial = lines.pop() ?? "";
    if (this.partial.length > 64 * 1024) this.partial = this.partial.slice(-64 * 1024);
    for (const line of lines) {
      const found = backendErrorOf(line);
      if (!found) continue;
      if (found.fatal) return found.cause;
      const now = this.now();
      this.decodeFailures = [...this.decodeFailures.filter((at) => now - at < DECODE_WINDOW_MS), now];
      if (this.decodeFailures.length >= DECODE_FAILURE_LIMIT) return found.cause;
    }
    return undefined;
  }
}

function sizeOf(path: string): number {
  try { return statSync(path).size; } catch { return 0; }
}

/** A named line in server.log (the supervisor's own stderr goes there too; written directly so it is there in every mode). */
function note(deps: Deps, line: string): void {
  try { appendFileSync(logPath(deps), `${line}\n`, { mode: 0o600 }); } catch { /* the log is advisory */ }
}

// ---- the supervisor ---------------------------------------------------------------------------------------------------

export interface SuperviseResult { reason: "idle" | "server-exited" | "signal" | "hold" | "backend-error"; portReleased: boolean; cause?: string }

/** An already-running server (recorded PID and start time) as a supervised child: it "exits" when that process is gone. */
function adoptServer(deps: Deps, adopt: { pid: number; start?: string }): { pid: number; exited: Promise<number | null> } {
  const exited = (async () => { while (deps.alive(adopt.pid, adopt.start)) await deps.sleep(500); return null; })();
  return { pid: adopt.pid, exited };
}

interface Child { pid: number; exited: Promise<number | null>; done: boolean }
function track(child: { pid: number; exited: Promise<number | null> }): Child {
  const tracked: Child = { ...child, done: false };
  void child.exited.then(() => { tracked.done = true; });
  return tracked;
}

/** One SIGTERM to the server's group, SIGKILL if it is still there after 15 s. */
async function stopChild(deps: Deps, child: Child): Promise<void> {
  if (child.done) return;
  deps.signal(child.pid, "SIGTERM", true);
  await Promise.race([child.exited, deps.sleep(15_000)]);
  if (!child.done) { deps.signal(child.pid, "SIGKILL", true); await Promise.race([child.exited, deps.sleep(5_000)]); }
}

type Restart = { child: Child } | { stop: SuperviseResult["reason"]; cause?: string };

/**
 * Replace a server whose backend is poisoned: stop it, wait for its port, run the memory admission again (it may step the
 * context down; it never grows past what the server ran at), start a new one with the same arguments and update the record.
 * Leases are untouched. Past the restart limit, or when the new start is refused, it stops instead and records why.
 */
async function restartServer(deps: Deps, profile: LaunchProfile, binary: string, child: Child, cause: string, asked: () => boolean): Promise<Restart> {
  const now = deps.now();
  const file = readRestarts(deps);
  const recent = file.history.filter((entry) => now - entry.at < RESTART_WINDOW_MS);
  const ownsRecord = (): ServerRecord | undefined => {
    const record = readJson<ServerRecord>(serverPath(deps));
    return record?.id === profile.id && record.serverPid === child.pid ? record : undefined;
  };
  const displaced = (): Restart => {
    note(deps, `supervisor: backend error (${cause}); not restarting: server.json no longer names this server`);
    return { stop: "signal", cause: `${cause}; not restarted: server.json no longer names this server` };
  };
  const giveUp = (detail: string): Restart => {
    if (asked()) return { stop: "signal" };
    if (!ownsRecord()) return displaced();
    saveRestarts(deps, { ...file, gaveUp: { at: deps.now(), cause, detail } });
    note(deps, `supervisor: backend error (${cause}); not restarting: ${detail}`);
    return { stop: "backend-error", cause: `${cause}; ${detail}` };
  };
  if (recent.length >= RESTART_LIMIT) {
    await stopChild(deps, child);
    if (asked()) return { stop: "signal" };
    return giveUp(`restart limit reached (${recent.length} in the last ${Math.round(RESTART_WINDOW_MS / 60_000)} min)`);
  }
  note(deps, `supervisor: backend error (${cause}); restarting`);
  await stopChild(deps, child);
  if (asked()) return { stop: "signal" };
  if (!ownsRecord()) return displaced();
  if (!(await waitPortFree(deps, profile.port))) return giveUp(`port ${profile.port} still held after stopping the server`);
  if (asked()) return { stop: "signal" };
  // The lock is polled without blocking, so a stop asked for meanwhile ends the restart at once: `stop` holds the lock while
  // it waits (up to 30 s) for this supervisor, and a blocking wait here would deadlock with it until one side gave up.
  let unlock: (() => void) | undefined;
  for (const deadline = deps.now() + RESTART_LOCK_WAIT_MS; ;) {
    if (asked()) return { stop: "signal" };
    unlock = tryLockSync(deps.dir);
    if (unlock) break;
    if (deps.now() >= deadline) return giveUp(`restart refused (lock-busy): another steak-pi local command held the lock for ${Math.round(RESTART_LOCK_WAIT_MS / 1000)}s`);
    await deps.sleep(RESTART_LOCK_POLL_MS);
  }
  try {
    if (asked()) return { stop: "signal" };
    // The record must still name this server: a stop or another start that ran while this one waited owns the slot now.
    const record = ownsRecord();
    if (!record) return displaced();
    const ranAt = record.ctx ?? profile.ctx;
    const askedCtx = record.askedCtx ?? profile.ctx;
    const admitted = await preflight(deps, { ...profile, ctx: Math.min(ranAt, profile.ctx) }, undefined);
    if (asked()) return { stop: "signal" };
    if (!ownsRecord()) return displaced();
    const next = track(deps.spawnServer(binary, serverArgs(profile, admitted.ctx), logPath(deps)));
    const restarts = recent.length + 1;
    saveRestarts(deps, { ...file, history: [...file.history, { at: deps.now(), cause, ctx: admitted.ctx, askedCtx }] });
    writeAtomic(serverPath(deps), `${JSON.stringify({
      ...record, serverPid: next.pid, serverStart: deps.procStart(next.pid), ctx: admitted.ctx, askedCtx, availableBytes: admitted.free,
      restartedAt: deps.now(), restartCause: cause, restarts: (record.restarts ?? 0) + 1,
    })}\n`);
    note(deps, `supervisor: local/${profile.id} restarted llama-server at ${ctxText({ ctx: admitted.ctx, askedCtx, availableBytes: admitted.free })} (restart ${restarts} of ${RESTART_LIMIT} in ${Math.round(RESTART_WINDOW_MS / 60_000)} min)`);
    return { child: next };
  } catch (error) {
    if (asked()) return { stop: "signal" };
    if (!(error instanceof LocalError)) throw error;
    return giveUp(`restart refused (${error.code}): ${error.message}`);
  } finally {
    unlock?.();
  }
}

/** Own the llama-server child of `id`: keep it while leases exist, stop it once idle for the grace period (or on SIGTERM),
 * confirm the port is released and remove the record. `stopRequested` resolves when the supervisor is told to stop.
 * A poisoned backend (see BackendWatch) is restarted in place, within the restart limit. */
export async function supervise(deps: Deps, id: string, stopRequested: Promise<void> = new Promise(() => {}), adopt?: { pid: number; start?: string }, launch?: Pick<Launch, "ctx">): Promise<SuperviseResult> {
  const profile = readProfile(deps.dir, id);
  const binary = deps.findServerBinary();
  if (!profile || !binary) throw new LocalError(profile ? "llama-server-missing" : "unknown-model", profile ? `llama-server was not found on PATH; ${INSTALL_HINT}` : `no local model "${id}"`);
  const watch = new BackendWatch(logPath(deps), deps.now);
  let child = track(adopt ? adoptServer(deps, adopt) : deps.spawnServer(binary, serverArgs(profile, launch?.ctx ?? profile.ctx), logPath(deps)));
  let asked = false;
  void stopRequested.then(() => { asked = true; });
  const record = readJson<ServerRecord>(serverPath(deps));
  if (record && !adopt) writeAtomic(serverPath(deps), `${JSON.stringify({ ...record, serverPid: child.pid, serverStart: deps.procStart(child.pid) })}\n`);
  // The loop only reads the leases (no lock): a stop in progress holds the lock while it waits for this process.
  let idleSince: number | undefined;
  let reason: SuperviseResult["reason"] = "idle";
  let cause: string | undefined;
  let holdCheckedAt = -Infinity;
  for (;;) {
    if (child.done) { reason = "server-exited"; break; }
    if (asked) { reason = "signal"; break; }
    // A hold that begins while the server runs (a timed hold set, or the quiet rule firing) stops it, leases or not.
    if (deps.now() - holdCheckedAt >= HOLD_POLL_MS) {
      holdCheckedAt = deps.now();
      if (activeHold(deps.dir, deps.now(), deps.holdProbe)) { reason = "hold"; break; }
    }
    const poisoned = watch.poll();
    if (poisoned) {
      const outcome = await restartServer(deps, profile, binary, child, poisoned, () => asked);
      if ("stop" in outcome) { reason = outcome.stop; cause = outcome.cause; break; }
      child = outcome.child;
      watch.reset();
      continue;
    }
    const state = peekLeases(deps);
    idleSince = state.holders > 0 ? undefined : state.idleSince ?? idleSince ?? deps.now();
    if (idleSince !== undefined && deps.now() - idleSince >= deps.graceMs) break;
    await Promise.race([deps.sleep(POLL_MS), stopRequested]);
  }
  await stopChild(deps, child);
  const portReleased = await waitPortFree(deps, profile.port);
  // Only this supervisor's own record goes: one that names another server (a newer start) is not ours to remove.
  const last = readJson<ServerRecord>(serverPath(deps));
  if (last && last.id === profile.id && last.serverPid === child.pid) rmSync(serverPath(deps), { force: true });
  return { reason, portReleased, ...(cause ? { cause } : {}) };
}

// ---- the real machine -------------------------------------------------------------------------------------------------

/** How `spawnSupervisor` hands the supervisor what to do: adopt a running server, or start one at a chosen context. */
export const ADOPT_PID_ENV = "STEAK_PI_ADOPT_PID";
export const ADOPT_START_ENV = "STEAK_PI_ADOPT_START";
export const LAUNCH_ENV = { ctx: "STEAK_PI_LOCAL_CTX", askedCtx: "STEAK_PI_LOCAL_ASKED_CTX", availableBytes: "STEAK_PI_LOCAL_AVAILABLE_BYTES" } as const;

/** The launch a supervisor was started with, read back from its environment; undefined when none (or a malformed one). */
export function launchFromEnv(env: NodeJS.ProcessEnv): Launch | undefined {
  const ctx = Number(env[LAUNCH_ENV.ctx]);
  if (!Number.isInteger(ctx) || ctx <= 0) return undefined;
  const asked = Number(env[LAUNCH_ENV.askedCtx]);
  const available = Number(env[LAUNCH_ENV.availableBytes]);
  return { ctx, askedCtx: Number.isInteger(asked) && asked > 0 ? asked : ctx, availableBytes: Number.isFinite(available) && available >= 0 ? available : 0 };
}

// A referenced timer: the CLI must stay alive while it waits for /health or a stop (an unref'd timer let Node exit mid-await
// with code 0, so `local ensure` reported success before the server was up and `local stop` left its lock behind).
const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

function procStart(pid: number): string | undefined {
  try { return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 }).trim() || undefined; } catch { return undefined; }
}

export function findOnPath(name: string, path = process.env.PATH ?? ""): string | undefined {
  for (const folder of path.split(delimiter)) {
    if (!folder) continue;
    const candidate = join(folder, name);
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* next */ }
  }
  return undefined;
}

/**
 * The server must never outlive its supervisor. macOS has no PR_SET_PDEATHSIG, and a SIGKILLed supervisor runs no handler,
 * so llama-server runs under this tiny sh watchdog (a separate process in the server's own group): every 2 s it checks that
 * its parent is still the supervisor that started it (`ps` ppid; a dead parent re-parents it to launchd, ppid 1, which also
 * defeats PID reuse) and, when not, sends the server exactly one SIGTERM (a second one aborts llama.cpp mid-shutdown), then
 * SIGKILL after 15 s. A group SIGTERM from the supervisor reaches the server directly; the watchdog ignores it and just waits.
 * The watchdog's PID is the recorded serverPid (its start time identifies it); it lives exactly as long as the server.
 */
export const WATCHDOG = [
  'sup=$1; shift',
  '"$@" & s=$!',
  'trap : TERM INT',
  'while kill -0 $s 2>/dev/null; do',
  '  p=$(ps -o ppid= -p $$ 2>/dev/null | tr -d " ")',
  '  if [ "$p" != "$sup" ]; then',
  '    kill $s 2>/dev/null; n=0',
  '    while kill -0 $s 2>/dev/null && [ $n -lt 30 ]; do sleep 0.5; n=$((n+1)); done',
  '    kill -9 $s 2>/dev/null; break',
  '  fi',
  '  sleep 2',
  'done',
  'wait $s; code=$?',
  'while kill -0 $s 2>/dev/null; do wait $s 2>/dev/null; sleep 0.2; done',
  'exit $code',
].join("\n");

const envSeconds = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value * 1000 : fallback;
};

/** An unknown start time (recorded or current) cannot prove the PID was reused, so a live PID then counts as alive. */
export function sameProcess(recorded: string | undefined, current: string | undefined): boolean {
  return recorded === undefined || current === undefined || recorded === current;
}

export function systemDeps(dir: string): Deps {
  return {
    dir,
    now: () => Date.now(),
    sleep: sleepFor,
    procStart,
    alive: (pid, start) => {
      try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") return false; }
      return sameProcess(start, procStart(pid));
    },
    signal: (pid, signal, group) => { try { process.kill(group ? -pid : pid, signal); } catch { /* already gone */ } },
    health: async (port) => {
      try { return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; }
    },
    portFree: (port) => new Promise((resolve) => {
      const probe = createServer();
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
    }),
    availableBytes: availableMemory,
    diskPercent: diskUsedPercent,
    otherServers: (exclude) => {
      try {
        const listing = execFileSync("ps", ["-axo", "pid=,comm="], { encoding: "utf8", timeout: 5000 });
        return listing.split("\n").flatMap((line) => {
          const match = /^\s*(\d+)\s+(.*)$/.exec(line);
          const name = match?.[2].split("/").pop() ?? "";
          return match && OTHER_SERVERS.test(name) && !exclude.includes(Number(match[1])) ? [{ pid: Number(match[1]), name }] : [];
        });
      } catch { return []; }
    },
    findServerBinary: () => {
      const override = process.env.STEAK_PI_LLAMA_SERVER;
      if (override) { try { accessSync(override, constants.X_OK); return override; } catch { return undefined; } }
      return findOnPath("llama-server");
    },
    spawnSupervisor: (id, adopt, launch) => {
      // Double fork: a short-lived shell starts the supervisor in the background and exits, so the supervisor belongs to
      // launchd/init, not to the Pi session that asked for it. Closing that session (UltraTerm stops a slot's whole process
      // tree) then leaves the server to its idle grace instead of stopping it on the spot (2026-11-02).
      const log = join(dir, "server.log");
      rotateServerLog(log);
      const main = fileURLToPath(new URL("./main.ts", import.meta.url));
      let node: string;
      try { node = stableNodePath(); } catch (error) { throw new LocalError("supervisor-spawn", error instanceof Error ? error.message : String(error)); }
      // Only what this spawn sets reaches the supervisor: a value inherited from the caller's environment is dropped.
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of [ADOPT_PID_ENV, ADOPT_START_ENV, ...Object.values(LAUNCH_ENV)]) delete env[key];
      if (adopt) Object.assign(env, { [ADOPT_PID_ENV]: String(adopt.pid), [ADOPT_START_ENV]: adopt.start ?? "" });
      if (launch && !adopt) Object.assign(env, { [LAUNCH_ENV.ctx]: String(launch.ctx), [LAUNCH_ENV.askedCtx]: String(launch.askedCtx), [LAUNCH_ENV.availableBytes]: String(Math.round(launch.availableBytes)) });
      const out = execFileSync("/bin/sh", ["-c", 'umask 077; "$0" --no-warnings "$1" _supervise "$2" </dev/null >>"$3" 2>&1 & echo $!', node, main, id, log],
        { encoding: "utf8", env, cwd: dir, timeout: 10_000 });
      const pid = Number(out.trim());
      if (!Number.isInteger(pid) || pid <= 0) throw new LocalError("supervisor-spawn", `could not start the local server supervisor (got ${JSON.stringify(out.trim().slice(0, 40))})`);
      return pid;
    },
    spawnServer: (binary, args, logFile) => {
      const log = openSync(logFile, "a", 0o600);
      try {
        const child = spawn("/bin/sh", ["-c", WATCHDOG, "steak-pi-server", String(process.pid), binary, ...args], { detached: true, stdio: ["ignore", log, log], env: process.env, cwd: dir });
        const exited = new Promise<number | null>((resolve) => { child.once("exit", (code) => resolve(code)); child.once("error", () => resolve(null)); });
        return { pid: child.pid ?? 0, exited };
      } finally { closeSync(log); }
    },
    graceMs: envSeconds("STEAK_PI_LOCAL_GRACE_S", DEFAULT_GRACE_MS),
    healthTimeoutMs: envSeconds("STEAK_PI_LOCAL_HEALTH_TIMEOUT_S", DEFAULT_HEALTH_TIMEOUT_MS),
  };
}
