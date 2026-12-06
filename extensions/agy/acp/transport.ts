// Mode selection. ACP is tried when available; headless stays the documented fallback, never a silent one.
import { agyBin, runAgy } from "../process.ts";
import { statSync } from "node:fs";
import { AgyError, cleanAgyText } from "../errors.ts";
import { resolveAgyBinary } from "../probe-cache.ts";

export const TRANSPORT_PI = "STEAK_PI_AGY_TRANSPORT";
export const TRANSPORT_DSH = "STEAK_DSH_AGY_TRANSPORT";
export type AcpTransport = "acp" | "headless" | "auto";

/** DSH names its own override; when both are set DSH's wins so an operator can change one host without the other. */
export function resolveTransport(env: Record<string, string | undefined> = process.env): AcpTransport {
  const raw = env[TRANSPORT_DSH]?.trim() || env[TRANSPORT_PI]?.trim() || "auto";
  if (raw === "acp" || raw === "headless" || raw === "auto") return raw;
  const name = env[TRANSPORT_DSH] ? TRANSPORT_DSH : TRANSPORT_PI;
  throw new AgyError("failed", `${name} must be acp, headless or auto (got "${cleanAgyText(raw, 40)}")`);
}

const logListeners = new Set<(message: string) => void>();
export const acpLogs: string[] = [];
/** Set the single log sink (the Pi extension's `ui.notify`). A fallback always leaves a reason here. */
export function setAcpLog(listener: ((message: string) => void) | undefined): void {
  logListeners.clear();
  if (listener) logListeners.add(listener);
}
export function acpLog(message: string): void {
  acpLogs.push(message);
  if (acpLogs.length > 50) acpLogs.shift();
  for (const listener of logListeners) { try { listener(message); } catch { /* a UI failure must not break transport */ } }
}
export function clearAcpLog(): void { acpLogs.length = 0; }

export type AcpSupportProbe =
  | { supported: true }
  | { supported: false; reason: string; error?: AgyError };

/** Per-binary memo of a confirmed ACP-capable agy. Keyed by the resolved binary path plus its mtime and size, so an agy
 * upgrade or downgrade re-probes, but a busy machine never turns one slow `--help` into a headless turn mid-session. */
const confirmedAcp = new Set<string>();
function binaryIdentity(bin: string, env: Record<string, string | undefined>): string | undefined {
  try {
    const resolved = resolveAgyBinary(bin, env);
    const st = statSync(resolved);
    return `${resolved}\0${st.mtimeMs}\0${st.size}`;
  } catch { return undefined; }
}
/** Tests only: forget confirmed binaries. */
export function forgetAcpProbes(): void { confirmedAcp.clear(); }

/** First attempt budget, then one retry with the longer budget when the machine is too loaded to answer in time. */
export const ACP_PROBE_TIMEOUT_MS = 8_000;
export const ACP_PROBE_RETRY_TIMEOUT_MS = 20_000;

/** Google's docs: run `agy acp --help` to confirm the installed version has ACP. No credentials or config are touched. */
export async function probeAcpSupportDetailed(options: {
  bin?: string; env?: Record<string, string | undefined>; cwd?: string; signal?: AbortSignal; force?: boolean;
  timeoutMs?: number; retryTimeoutMs?: number;
} = {}): Promise<AcpSupportProbe> {
  const firstMs = options.timeoutMs ?? ACP_PROBE_TIMEOUT_MS, retryMs = options.retryTimeoutMs ?? ACP_PROBE_RETRY_TIMEOUT_MS;
  const env = options.env ?? process.env;
  const bin = options.bin ?? agyBin(env);
  const identity = binaryIdentity(bin, env);
  if (!options.force && identity && confirmedAcp.has(identity)) return { supported: true };
  try {
    let result = await runAgy({ bin, args: ["acp", "--help"], cwd: options.cwd ?? process.cwd(), env, signal: options.signal, timeoutMs: firstMs });
    if (result.timedOut && !result.aborted) {
      acpLog(`\`agy acp --help\` timed out after ${firstMs / 1000} s (machine busy?); retrying once with ${retryMs / 1000} s`);
      result = await runAgy({ bin, args: ["acp", "--help"], cwd: options.cwd ?? process.cwd(), env, signal: options.signal, timeoutMs: retryMs });
    }
    if (result.code === 0 && /acp/i.test(`${result.stdout}\n${result.stderr}`)) {
      if (identity) confirmedAcp.add(identity);
      return { supported: true };
    }
    if (result.aborted) {
      return { supported: false, reason: "`agy acp --help` was cancelled", error: new AgyError("cancelled", "`agy acp --help` was cancelled") };
    }
    if (result.timedOut) {
      const reason = `\`agy acp --help\` timed out after ${firstMs / 1000} s and again after ${retryMs / 1000} s`;
      return { supported: false, reason, error: new AgyError("timeout", reason) };
    }
    const detail = cleanAgyText(`${result.stderr}\n${result.stdout}`.split("\n").map((l) => l.trim()).filter(Boolean)[0] ?? "", 200);
    const exitDesc = result.signal ? `signal ${result.signal}` : `exit ${result.code}`;
    const reason = `installed agy (${bin}) does not support ACP (\`agy acp --help\` returned ${exitDesc}${detail ? `: ${detail}` : ""})`;
    return { supported: false, reason, error: new AgyError("protocol", reason) };
  } catch (error) {
    const reason = `agy acp --help failed: ${error instanceof Error ? error.message : String(error)}`;
    return { supported: false, reason, error: error instanceof AgyError ? error : new AgyError("protocol", reason, { cause: error }) };
  }
}

export async function probeAcpSupport(options: {
  bin?: string; env?: Record<string, string | undefined>; cwd?: string; signal?: AbortSignal; force?: boolean;
} = {}): Promise<boolean> {
  return (await probeAcpSupportDetailed(options)).supported;
}
