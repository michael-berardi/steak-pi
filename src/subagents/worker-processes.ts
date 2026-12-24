/**
 * Worker CLIs run in their own process groups, so nothing stops them for us. This keeps one small record per
 * running worker (beside the machine slot records) so that none outlives its host: the host's `exit` kills them,
 * and a host that was killed outright is cleaned up by the next host that starts.
 *
 * A process is identified by its pid AND start time only. The command name is no part of it: a wrapper script
 * that `exec`s the real program keeps both and changes the name. On Linux the start time is the start ticks and
 * the boot id, because the date `ps` prints there moves when the clock is stepped.
 */
import { execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { defaultSlotDir } from "./machine-slots.ts";

const posix = process.platform !== "win32";
const recordDir = () => `${defaultSlotDir()}-workers`;
const ps = (args: string[]): string => {
  try { return execFileSync("/bin/ps", args, { encoding: "utf8", timeout: 2_000, env: { LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return ""; }
};

const readText = (path: string): string => readFileSync(path, "utf8");
const bootId = (read = readText): string => read("/proc/sys/kernel/random/boot_id").trim();

/** When `pid` started, or "" when there is no such process (or it cannot be read). */
export function processStart(pid: number, platform: NodeJS.Platform = process.platform, read = readText): string {
  if (platform !== "linux") return ps(["-p", String(pid), "-o", "lstart="]);
  try {
    const stat = read(`/proc/${pid}/stat`);
    // Field 22; the command name (field 2) may itself hold spaces and ")".
    const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return ticks ? `${bootId(read)} ${ticks}` : "";
  } catch { return ""; }
}

/** Whether a recorded start belongs to the running boot; group ids from an earlier one mean nothing now. */
const thisBoot = (start: string): boolean => {
  if (process.platform !== "linux") return Date.parse(`${start} UTC`) >= Date.now() - uptime() * 1_000 - 60_000;
  try { return start.startsWith(`${bootId()} `); } catch { return false; }
};

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

/** Exited but not yet reaped by its parent: it still answers signals and `ps`, and runs nothing. */
const zombie = (pid: number): boolean => ps(["-p", String(pid), "-o", "stat="]).startsWith("Z");

/** Every process below `pid`. A CLI's shell tools lead their own groups, which a group signal does not reach. */
function descendants(pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const line of ps(["-axo", "pid=,ppid="]).split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child > 1) children.set(parent!, [...(children.get(parent!) ?? []), child]);
  }
  const found: number[] = [];
  for (const queue = [pid]; queue.length;) for (const child of children.get(queue.pop()!) ?? []) { found.push(child); queue.push(child); }
  return found;
}

const signal = (pid: number, name: NodeJS.Signals): boolean => {
  try { process.kill(pid, name); return true; } catch { return false; }
};

/** Signal the worker's group; SIGKILL also reaches what it started in other groups, which it can no longer stop itself. */
function signalTree(pid: number, name: NodeJS.Signals): boolean {
  const below = name === "SIGKILL" ? descendants(pid) : [];
  const sent = signal(-pid, name);
  for (const child of below) signal(child, name);
  return sent;
}

type Running = { start: string; exited: () => boolean };
// On globalThis: a host may load this module once per extension, and any copy must be able to stop every worker.
const live: Map<number, Running> = ((globalThis as { [key: symbol]: any })[Symbol.for("steak-pi.usap.workers")] ??= new Map());
const forget = (pid: number) => { live.delete(pid); rmSync(join(recordDir(), `${pid}.json`), { force: true }); };
let exitSweepInstalled = false;
let ownStart = "";

/** SIGKILL every recorded worker that is still the process (or the group) that was started. */
export function killRecordedWorkers(): void {
  for (const [pid, { start, exited }] of live) {
    const now = processStart(pid);
    // Unreadable: an unreaped child is still ours, and so is the group of a leader whose pid nobody else has.
    if (now && start ? now === start : !exited() || !alive(pid)) signalTree(pid, "SIGKILL");
    forget(pid);
  }
}

/**
 * Record a detached child until its group is reaped, so that it is stopped when this process exits, or by the next
 * host when this one is killed outright. For a caller that signals the child itself; others use
 * {@link adoptWorkerProcess}.
 */
export function recordWorkerProcess(child: ChildProcess, start?: string): void {
  const pid = child.pid;
  if (!posix || !pid) return;
  start ??= processStart(pid);
  const running: Running = { start, exited: () => child.exitCode !== null || child.signalCode !== null };
  live.set(pid, running);
  if (start) {
    try {
      mkdirSync(recordDir(), { recursive: true, mode: 0o700 });
      writeFileSync(join(recordDir(), `${pid}.json`), JSON.stringify({ pid, start, owner: process.pid, ownerStart: ownStart ||= processStart(process.pid) }), { mode: 0o600 });
    } catch (error) {
      process.stderr.write(`USAP: could not record worker ${pid} (${(error as Error).message}); it is not cleaned up if this process is killed\n`);
    }
  }
  if (!exitSweepInstalled) {
    exitSweepInstalled = true;
    process.on("exit", killRecordedWorkers);
  }
  // Once the leader has exited, give the pipes a moment, then reap its group and forget the pid. A descendant
  // holding stdout open can keep `close` from ever firing.
  let drain: NodeJS.Timeout | undefined;
  const reap = () => {
    clearTimeout(drain);
    if (live.get(pid) !== running) return;
    signal(-pid, "SIGKILL");
    forget(pid);
  };
  child.once("exit", () => { drain = setTimeout(reap, 500); drain.unref?.(); });
  child.once("close", reap);
}

/**
 * Take charge of a detached child: record it, stop it when this process exits, reap what is left of its group
 * once it has exited, and return the one way to signal it. Signals go only to the process that was started.
 */
export function adoptWorkerProcess(child: ChildProcess): (name?: NodeJS.Signals) => boolean {
  const pid = child.pid;
  if (!posix || !pid) return (name = "SIGTERM") => child.kill(name);
  const start = processStart(pid);
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const kill = (name: NodeJS.Signals = "SIGTERM"): boolean => {
    // No identity could be read at launch (ps failed): the child handle is still ours.
    if (!start) return exited() ? false : child.kill(name);
    // While the leader runs, the pid must still be the process we started. After it exits, its group id
    // cannot be reused while a member is alive, so a leftover member is still ours to stop.
    if (!exited() && processStart(pid) !== start) return false;
    return signalTree(pid, name);
  };
  recordWorkerProcess(child, start);
  // A descendant holding stdout open would keep `close` from ever firing: drain briefly, then close.
  child.once("exit", () => {
    const drain = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 500);
    drain.unref?.();
    child.once("close", () => clearTimeout(drain));
  });
  return kill;
}

/**
 * Stop the workers of hosts that are gone. Both the recorded owner and the recorded worker are matched on pid and
 * start time, so no other process is ever signalled. A leader that has already gone, with its pid unused, leaves a
 * group that is still its own (a group id is not reused while members live). Their runs load as interrupted from the
 * session checkpoint. Returns the pids whose worker or group was told to stop.
 */
export function sweepOrphanWorkers(graceMs = 3_000): number[] {
  if (!posix) return [];
  let names: string[];
  try { names = readdirSync(recordDir()).filter((name) => name.endsWith(".json")); } catch { return []; }
  const stopped: Array<{ pid: number; start: string }> = [];
  const groups: number[] = [];
  for (const name of names) {
    const path = join(recordDir(), name);
    let record: { pid: number; start: string; owner: number; ownerStart: string };
    try { record = JSON.parse(readFileSync(path, "utf8")); } catch { continue; }
    if (![record.pid, record.owner].every((value) => Number.isSafeInteger(value) && value > 1) || !record.start || !record.ownerStart) continue;
    const owner = processStart(record.owner);
    // An owner that answers but whose start cannot be read is unknown: leave its workers alone.
    if ((owner === record.ownerStart || (!owner && alive(record.owner))) && !zombie(record.owner)) continue;
    const now = processStart(record.pid);
    if (now === record.start) {
      stopped.push({ pid: record.pid, start: record.start });
      signalTree(record.pid, "SIGTERM");
    } else if (now || !alive(record.pid)) {
      if (!now && thisBoot(record.start) && signal(-record.pid, "SIGKILL")) groups.push(record.pid);
      rmSync(path, { force: true });
    }
  }
  if (stopped.length > 0) {
    setTimeout(() => {
      for (const { pid, start } of stopped) {
        const now = processStart(pid);
        if (now === start) signalTree(pid, "SIGKILL");
        // It was verified above, so members it left behind when it stopped are its own.
        else if (!now && !alive(pid)) signal(-pid, "SIGKILL");
        if (now || !alive(pid)) rmSync(join(recordDir(), `${pid}.json`), { force: true });
      }
    }, graceMs);
  }
  return [...stopped.map((item) => item.pid), ...groups];
}
