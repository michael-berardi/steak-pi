import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUltratermSubagentsExtension } from "../extensions/ultraterm-subagents.ts";
import { CLAUDE_CODE_ROUTE, createClaudeWorkerRunner, defaultClaudeSpawn } from "../src/subagents/claude-worker.ts";
import { Coordinator } from "../src/subagents/coordinator.ts";
import { defaultDshSpawn } from "../src/subagents/dsh-worker.ts";
import { defaultSlotDir, NoopSlots } from "../src/subagents/machine-slots.ts";
import { watchOutsideChanges } from "../src/subagents/outside-changes.ts";
import { Scheduler } from "../src/subagents/scheduler.ts";
import { adoptWorkerProcess, processStart, recordWorkerProcess, sweepOrphanWorkers } from "../src/subagents/worker-processes.ts";
import { emptyUsage, USAP_VERSION, type RunRecord, type WorkerRunner } from "../src/subagents/types.ts";

const dirs: string[] = [];
const pids: number[] = [];
const temp = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "steak-lifecycle-"))); dirs.push(dir); return dir; };
// Sweeps and records must never touch the real state folder; child processes inherit this.
beforeEach(() => { vi.stubEnv("STEAK_PI_USAP_SLOT_DIR", join(temp(), "slots")); });
afterEach(() => {
  vi.unstubAllEnvs();
  for (const pid of pids.splice(0)) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
const until = async (check: () => boolean, ms = 5_000) => {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((done) => setTimeout(done, 50));
  }
};
const sleeper = () => { const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" }); pids.push(child.pid!); return child; };
const records = () => `${defaultSlotDir()}-workers`;

/** A node process that runs `body` with the worker-process module loaded, and prints one line. */
function host(body: string): Promise<{ line: string; child: ReturnType<typeof spawn> }> {
  const module = fileURLToPath(new URL("../src/subagents/worker-processes.ts", import.meta.url));
  const script = join(temp(), "host.mjs");
  writeFileSync(script, `import { spawn } from "node:child_process";\nconst m = await import(${JSON.stringify(module)});\n${body}\n`);
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { stdio: ["ignore", "pipe", "inherit"], env: process.env });
  pids.push(child.pid!);
  return new Promise((resolve, reject) => {
    child.stdout!.setEncoding("utf8").once("data", (line: string) => resolve({ line: line.trim(), child }));
    child.once("error", reject);
  });
}
const OWNS_SLEEP = `const worker = spawn("sleep", ["30"], { detached: true, stdio: "ignore" }); m.adoptWorkerProcess(worker); console.log(worker.pid);`;

describe.skipIf(process.platform === "win32")("worker processes", () => {
  it.each([["claude-code", defaultClaudeSpawn], ["steak-dsh", defaultDshSpawn]] as const)("%s: cancel stops a wrapper script that execs the real program", async (_name, factory) => {
    const dir = temp();
    writeFileSync(join(dir, "cli"), "#!/bin/sh\nsleep 0.3\nexec sleep 30\n", { mode: 0o755 });
    const handle = factory(join(dir, "cli"))({ command: join(dir, "cli"), args: [], env: process.env, cwd: dir });
    pids.push(handle.pid!);
    const closed = new Promise<string | null>((done) => handle.onExit((_code, signal) => done(signal)));
    await until(() => execFileSync("ps", ["-o", "command=", "-p", String(handle.pid)], { encoding: "utf8" }).startsWith("sleep 30"));
    expect(handle.kill("SIGTERM")).toBe(true);
    await expect(closed).resolves.toBe("SIGTERM");
  });

  it("stops the workers of a host that was killed outright, and only those", async () => {
    const { line, child } = await host(`${OWNS_SLEEP}\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.exit(0), 120000);`);
    const worker = Number(line);
    pids.push(worker);
    expect(sweepOrphanWorkers(100)).not.toContain(worker);
    expect(gone(worker)).toBe(false);
    // A record whose start time does not match names some other process: it is dropped, never signalled.
    const bystander = sleeper();
    mkdirSync(records(), { recursive: true });
    writeFileSync(join(records(), `${bystander.pid}.json`), JSON.stringify({ pid: bystander.pid, start: "Thu Jan  1 00:00:00 1970", owner: 999_999, ownerStart: "x" }));
    child.kill("SIGKILL");
    await until(() => child.signalCode !== null);
    expect(sweepOrphanWorkers(100)).toEqual([worker]);
    await until(() => gone(worker));
    expect(gone(bystander.pid!)).toBe(false);
    await until(() => !readdirSync(records()).includes(`${worker}.json`));
  });

  it("treats a killed host that nobody has reaped as gone", async () => {
    const script = join(temp(), "parent.sh");
    // A shell that execs away never reaps its child, which stays a zombie once killed.
    const module = fileURLToPath(new URL("../src/subagents/worker-processes.ts", import.meta.url));
    writeFileSync(script.replace(".sh", ".mjs"), `import { spawn } from "node:child_process";\nconst m = await import(${JSON.stringify(module)});\nconst worker = spawn("sleep", ["30"], { detached: true, stdio: "ignore" }); m.adoptWorkerProcess(worker); console.log(worker.pid + " " + process.pid); setTimeout(() => process.exit(0), 120000);\n`);
    writeFileSync(script, `"${process.execPath}" --experimental-strip-types --no-warnings "${script.replace(".sh", ".mjs")}" &\nexec sleep 30\n`);
    const shell = spawn("/bin/sh", [script], { detached: true, stdio: ["ignore", "pipe", "inherit"], env: process.env });
    pids.push(shell.pid!);
    const [worker, owner] = await new Promise<number[]>((done) => shell.stdout!.setEncoding("utf8").once("data", (text: string) => done(text.trim().split(" ").map(Number))));
    pids.push(worker!, owner!);
    process.kill(owner!, "SIGKILL");
    await until(() => execFileSync("ps", ["-o", "stat=", "-p", String(owner)], { encoding: "utf8" }).startsWith("Z"));
    expect(sweepOrphanWorkers(100)).toContain(worker);
    await until(() => gone(worker!));
  });

  it("leaves no worker behind when the host exits", async () => {
    const { line } = await host(`${OWNS_SLEEP}\nsetTimeout(() => process.exit(0), 200);`);
    pids.push(Number(line));
    await until(() => gone(Number(line)));
  });

  it("records a running worker and forgets it when it closes", async () => {
    const child = sleeper();
    const kill = adoptWorkerProcess(child);
    const record = join(records(), `${child.pid}.json`);
    expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({ pid: child.pid, start: processStart(child.pid!), owner: process.pid });
    kill("SIGTERM");
    await until(() => !existsSync(record));
  });
});

describe.skipIf(process.platform === "win32")("worker identity and groups", () => {
  const moduleUrl = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)));
  const orphan = (pid: number, start: string) => {
    mkdirSync(records(), { recursive: true });
    writeFileSync(join(records(), `${pid}.json`), JSON.stringify({ pid, start, owner: 999_999, ownerStart: "x" }));
  };
  /** A group leader running `script`, which prints the pid of the member it starts. */
  const group = async (script: string) => {
    const leader = spawn("/bin/sh", ["-c", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    pids.push(leader.pid!);
    const member = await new Promise<number>((done) => leader.stdout!.once("data", (text) => done(Number(String(text).trim()))));
    pids.push(member);
    return { leader, member };
  };
  /** The module with a `ps` that fails while `broken()` says so. */
  const withFailingPs = async (broken: (args: string[]) => boolean) => {
    vi.resetModules();
    vi.doMock("node:child_process", async (original) => {
      const real = await original<typeof import("node:child_process")>();
      return { ...real, execFileSync: (file: string, args: string[], options: object) => {
        if (broken(args)) throw new Error("ps failed");
        return real.execFileSync(file, args, options);
      } };
    });
    try { return await import("../src/subagents/worker-processes.ts"); }
    finally { vi.doUnmock("node:child_process"); vi.resetModules(); }
  };

  it("stops the workers of every module copy before a signal ends the host", async () => {
    const script = join(temp(), "host.mjs");
    writeFileSync(script, `import { spawn } from "node:child_process";\nimport { pathToFileURL } from "node:url";\nawait import(${moduleUrl("../extensions/agy/process.ts")});\nconst m = await import(pathToFileURL(${moduleUrl("../src/subagents/worker-processes.ts")}).href + "?copy");\n${OWNS_SLEEP}\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.exit(0), 120000);\n`);
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { stdio: ["ignore", "pipe", "inherit"] });
    pids.push(child.pid!);
    const worker = await new Promise<number>((done) => child.stdout!.once("data", (text) => done(Number(String(text).trim()))));
    pids.push(worker);
    child.kill("SIGTERM");
    await until(() => child.signalCode === "SIGTERM");
    await until(() => gone(worker));
  });

  it("does not signal a recorded pid that now names another process when the host exits", async () => {
    const bystander = sleeper();
    const { child } = await host(`const { EventEmitter } = await import("node:events");\nm.recordWorkerProcess(Object.assign(new EventEmitter(), { pid: ${bystander.pid}, exitCode: 0, signalCode: null }), "Thu Jan  1 00:00:00 1970");\nconsole.log("up"); setTimeout(() => process.exit(0), 100);`);
    await until(() => child.exitCode !== null);
    await new Promise((done) => setTimeout(done, 200));
    expect(bystander.signalCode).toBeNull();
  });

  it("forgets an exited worker although a descendant still holds its stdout", async () => {
    const holder = `const c = require("child_process").spawn("sleep", ["8"], { detached: true, stdio: ["ignore", "inherit", "ignore"] }); c.unref(); console.log(c.pid);`;
    const child = spawn(process.execPath, ["-e", holder], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    recordWorkerProcess(child);
    child.stdout!.once("data", (text) => pids.push(Number(String(text).trim())));
    const record = join(records(), `${child.pid}.json`);
    expect(existsSync(record)).toBe(true);
    await until(() => !existsSync(record), 3_000);
    child.stdout!.destroy();
  });

  it("identifies a Linux process by boot id and start ticks, not by a date", () => {
    const files: Record<string, string> = {
      "/proc/7/stat": `7 (a) b (c)) S ${Array.from({ length: 18 }, (_, n) => n + 4).join(" ")} 4242 99\n`,
      "/proc/sys/kernel/random/boot_id": "boot-1\n",
    };
    const read = (path: string) => { if (!(path in files)) throw new Error("ENOENT"); return files[path]!; };
    expect(processStart(7, "linux", read)).toBe("boot-1 4242");
    expect(processStart(8, "linux", read)).toBe("");
  });

  it.skipIf(process.platform !== "darwin")("keeps the record of a live worker whose start cannot be read", async () => {
    const bystander = sleeper();
    orphan(bystander.pid!, processStart(bystander.pid!));
    const m = await withFailingPs((args) => args.includes(String(bystander.pid)));
    expect(m.sweepOrphanWorkers(50)).toEqual([]);
    expect(existsSync(join(records(), `${bystander.pid}.json`))).toBe(true);
  });

  it.skipIf(process.platform !== "darwin")("reads its own start again after a failed ps", async () => {
    let failures = 1;
    const m = await withFailingPs((args) => args.includes(String(process.pid)) && failures-- > 0);
    const [first, second] = [sleeper(), sleeper()];
    m.recordWorkerProcess(first);
    m.recordWorkerProcess(second);
    expect(JSON.parse(readFileSync(join(records(), `${second.pid}.json`), "utf8")).ownerStart).toBe(processStart(process.pid));
    first.kill("SIGKILL"); second.kill("SIGKILL");
  });

  it("kills what an already exited orphan left in its group", async () => {
    const { leader, member } = await group("sleep 30 >/dev/null & echo $!");
    await until(() => leader.exitCode !== null);
    orphan(leader.pid!, processStart(process.pid));
    expect(sweepOrphanWorkers(100)).toEqual([leader.pid]);
    await until(() => gone(member));
    expect(readdirSync(records())).toEqual([]);
  });

  it("kills the group members that outlive an orphan stopped by SIGTERM", async () => {
    const { leader, member } = await group("(trap '' TERM; exec sleep 30 >/dev/null) & echo $!; wait");
    await until(() => execFileSync("ps", ["-o", "command=", "-p", String(member)], { encoding: "utf8" }).startsWith("sleep"));
    orphan(leader.pid!, processStart(leader.pid!));
    expect(sweepOrphanWorkers(200)).toEqual([leader.pid]);
    await until(() => leader.signalCode === "SIGTERM");
    await until(() => gone(member));
  });
});

describe.skipIf(process.platform === "win32")("SIGTERM with a second listener", () => {
  it("still ends a process where each listener waits for the others", async () => {
    const module = fileURLToPath(new URL("../extensions/agy/process.ts", import.meta.url));
    const script = join(temp(), "host.mjs");
    writeFileSync(script, `const m = await import(${JSON.stringify(module)});\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.exit(0), 120000);\nconsole.log("up");\n`);
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { stdio: ["ignore", "pipe", "inherit"] });
    pids.push(child.pid!);
    await new Promise((done) => child.stdout!.once("data", done));
    child.kill("SIGTERM");
    await until(() => child.signalCode === "SIGTERM" || child.exitCode !== null, 15_000);
    expect(child.signalCode).toBe("SIGTERM");
  }, 20_000);
});

const record = (over: Partial<RunRecord> = {}): RunRecord => ({
  version: USAP_VERSION, id: "run-life", goal: "g", constraints: [], cwd: temp(), model: "p/m", thinkingLevel: "medium", concurrency: 1,
  timeoutMs: 60_000, maxTurns: 8, background: false, state: "running", createdAt: 0, usage: emptyUsage(),
  tasks: [{ id: "run-life-task-1", label: "a", task: "t", role: "worker", mayEdit: false, ownedPaths: [], allowBash: false, state: "queued",
    output: "", turns: 0, usage: emptyUsage(), relaySent: 0, relayReceived: 0, truncated: false }], ...over,
});
const coordinatorFor = (runner: WorkerRunner) => new Coordinator(runner, { scheduler: new Scheduler(1), machineSlots: new NoopSlots() });

describe.skipIf(process.platform === "win32")("shutdown", () => {
  it("resolves only once a worker that ignores SIGTERM has been killed", async () => {
    const dir = temp();
    writeFileSync(join(dir, "cli"), "#!/bin/sh\ntrap '' TERM\nexec sleep 30\n", { mode: 0o755 });
    let pid = 0;
    const real = defaultClaudeSpawn(join(dir, "cli"));
    const coordinator = coordinatorFor(createClaudeWorkerRunner({ abortGraceMs: 300, spawn: (options) => {
      const handle = real({ ...options, command: join(dir, "cli"), args: [] });
      pids.push(pid = handle.pid!);
      return handle;
    } }));
    const run = record({ cwd: dir, harness: "claude-code", model: CLAUDE_CODE_ROUTE });
    coordinator.start(run);
    await until(() => pid > 0 && execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).startsWith("sleep 30"));
    await coordinator.shutdown();
    expect(gone(pid)).toBe(true);
  });
});

describe("changes outside ownedPaths", () => {
  const repo = () => { const dir = temp(); execFileSync("git", ["init", "-q"], { cwd: dir }); mkdirSync(join(dir, "own")); return dir; };

  it("adds one warning naming up to five new paths to the result", async () => {
    const dir = repo();
    writeFileSync(join(dir, "already"), "x");
    const coordinator = coordinatorFor(async () => {
      writeFileSync(join(dir, "own/in"), "x");
      for (let n = 1; n <= 7; n += 1) writeFileSync(join(dir, `out${n}`), "x");
      return { state: "done", output: "ok", turns: 1, usage: emptyUsage() };
    });
    const run = record({ cwd: dir });
    Object.assign(run.tasks[0]!, { allowBash: true, mayEdit: true, ownedPaths: [join(dir, "own")] });
    coordinator.start(run);
    const task = (await coordinator.wait(run.id, "all")).tasks[0]!;
    expect(task.output).toContain("Warning: changed outside its ownedPaths, or by someone else at the same time: out1, out2, out3, out4, out5 and 2 more");
    expect(task.output).not.toMatch(/own\/in|already/);
  });

  it("does not rewrite the index, so a git command beside it never finds it locked", async () => {
    const dir = repo();
    writeFileSync(join(dir, "f"), "x");
    execFileSync("git", ["add", "f"], { cwd: dir });
    utimesSync(join(dir, "f"), 1e9, 1e9);
    const before = statSync(join(dir, ".git/index")).mtimeMs;
    await watchOutsideChanges(dir, []);
    expect(statSync(join(dir, ".git/index")).mtimeMs).toBe(before);
  });

  it("does not time out a finished task when the closing check is slow", async () => {
    const dir = repo();
    const bin = temp();
    const slow = join(bin, "slow");
    const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\n[ -f "${slow}" ] && exec sleep 10\nexec "${real}" "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const coordinator = coordinatorFor(async () => {
      writeFileSync(slow, "");
      return { state: "done", output: "ok", turns: 1, usage: emptyUsage() };
    });
    const run = record({ cwd: dir, timeoutMs: 2_000 });
    Object.assign(run.tasks[0]!, { allowBash: true, mayEdit: true });
    coordinator.start(run);
    expect((await coordinator.wait(run.id, "all")).tasks[0]!.state).toBe("done");
  });

  it("says nothing outside git", async () => {
    expect(await watchOutsideChanges(temp(), [])).toBeUndefined();
  });
});

describe("dispatch", () => {
  const routes = [{ provider: "opencode-go", id: "deepseek-v4.1-flash", api: "openai-completions", baseUrl: "http://localhost:1/v1", input: ["text"] },
    { provider: "opencode-go", id: "second", api: "openai-completions", baseUrl: "http://localhost:1/v1", input: ["text"] }];
  function harness(runner: WorkerRunner, extra: object = {}) {
    const tools = new Map<string, any>();
    const pi = { registerTool(tool: any) { tools.set(tool.name, tool); }, on() {}, appendEntry() {}, sendMessage() {} } as unknown as ExtensionAPI;
    createUltratermSubagentsExtension({ createRunner: () => runner, profiles: [], accountCommand: async () => { throw new Error("no router"); }, approvePaidRoute: () => true, ...extra })(pi);
    const cwd = temp();
    const ctx = { cwd, sessionManager: { getSessionId: () => cwd }, model: routes[0], thinkingLevel: "medium", modelRegistry: {
      isUsingOAuth: () => true, hasConfiguredAuth: () => true, getAvailable: () => routes, getAll: () => routes, getProvider: () => ({ streamSimple() {} }),
      find: (provider: string, id: string) => routes.find((route) => route.provider === provider && route.id === id),
    }, ui: { setStatus() {} } };
    return (args: object) => tools.get("ultraterm_subagents").execute("c", args, undefined, undefined, ctx);
  }
  const done: WorkerRunner = async () => ({ state: "done", output: "ok", turns: 1, usage: emptyUsage() });

  it.each([
    { model: "claude-code/claude-opus-5-5" },
    { model: "other/claude-opus-5-5", harness: "agy" },
  ])("refuses a retired model as retired before asking for anything else: %j", async (route) => {
    const config = join(temp(), "routing.json");
    writeFileSync(config, JSON.stringify({ retiredModelPatterns: ["claude-opus-5-5"] }));
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", config);
    try {
      await expect(harness(done)({ goal: "g", ...route, tasks: [{ label: "a", task: "t" }] })).rejects.toThrow(/retired/i);
    } finally { vi.unstubAllEnvs(); }
  });

  it("moves an unnamed wave past a route this process cannot sign in to, and says so", async () => {
    const config = join(temp(), "routing.json");
    writeFileSync(config, JSON.stringify({ textWorkerChain: routes.map((route) => `${route.provider}/${route.id}`) }));
    vi.stubEnv("STEAK_PI_ROUTING_CONFIG", config);
    const seen: string[] = [];
    const runner: WorkerRunner = async (context) => {
      seen.push(context.run.model);
      return context.run.model.endsWith("second")
        ? done(context)
        : { state: "failed", output: "", turns: 0, usage: emptyUsage(), error: "No API key found for opencode-go." };
    };
    try {
      const result = await harness(runner)({ goal: "g", tasks: [{ label: "a", task: "t" }] });
      expect(seen).toEqual(["opencode-go/deepseek-v4.1-flash", "opencode-go/second"]);
      expect(result.content[0].text).toContain("has no usable sign-in in this process");
      seen.length = 0;
      await expect(harness(runner)({ goal: "g", model: "opencode-go/deepseek-v4.1-flash", routeReason: "A named route is never moved to another one.", tasks: [{ label: "a", task: "t" }] })).rejects.toThrow(/No API key found/);
      expect(seen).toEqual(["opencode-go/deepseek-v4.1-flash"]);
    } finally { vi.unstubAllEnvs(); }
  });
});
