/**
 * What a local model costs on this machine, and what this machine can spare.
 *
 * The constraints come from running one model server next to a normal working session:
 *  - one model server at a time, one parallel slot, flash attention, a q8_0 KV cache;
 *  - 6 GiB of RAM stay free for the system and the rest of the session, so weights + KV cache must fit
 *    in `total - 6 GiB`;
 *  - the server also needs a compute buffer and a bounded prompt cache (SERVER_OVERHEAD_BYTES);
 *  - the context is capped at 32768 tokens unless the operator asks for more, and rounded down to a power of two;
 *  - nothing starts while the disk is above 90% used.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { freemem, platform, totalmem } from "node:os";
import type { GgufInfo } from "./gguf.ts";

export const GIB = 1024 ** 3;
export const HEADROOM_BYTES = 6 * GIB;
export const DEFAULT_CTX_CAP = 32768;
export const MIN_CTX = 8192;
/** Bytes per KV element for every cache type llama-server accepts, block scales included (q8_0 stores 32 values in 34 bytes). */
export const KV_ELEMENT_BYTES: Record<string, number> = {
  f32: 4, f16: 2, bf16: 2, f8_e4m3: 1, q8_0: 34 / 32, q4_0: 18 / 32, q4_1: 20 / 32, iq4_nl: 18 / 32, q5_0: 22 / 32, q5_1: 24 / 32,
};
/** q8_0 stores 32 values in 34 bytes. */
export const KV_BYTES_PER_ELEMENT = KV_ELEMENT_BYTES.q8_0;
/** llama-server's own default for `-ctk`/`-ctv` when neither is given. */
export const KV_DEFAULT_TYPE = "f16";
/** Bytes one KV element takes for a `-ctk`/`-ctv` type name; an unknown name counts like f16. */
export const kvElementBytes = (type: string | undefined): number => KV_ELEMENT_BYTES[type ?? KV_DEFAULT_TYPE] ?? 2;
/** K and V can be cached at different types (`-ctk`, `-ctv`), so each side carries its own bytes per element. */
export interface KvTypes { k: number; v: number }
export const Q8_0_KV_TYPES: KvTypes = { k: KV_BYTES_PER_ELEMENT, v: KV_BYTES_PER_ELEMENT };
export const CACHE_RAM_MIB = 2048;
/** Compute buffers (about 1 GiB) plus the bounded prompt cache. */
export const SERVER_OVERHEAD_BYTES = GIB + CACHE_RAM_MIB * 1024 * 1024;
/** Used when the file does not describe its attention shape: a deliberately generous 128 KiB per token. */
export const FALLBACK_KV_BYTES_PER_TOKEN = 128 * 1024;
export const DISK_MAX_PERCENT = 90;

export interface KvEstimate { bytesPerToken: number; estimated: boolean }

/**
 * KV-cache bytes per token from the attention shape in the metadata and the cache types in use (q8_0 unless the caller says
 * otherwise). A model with an attention indexer keeps a second, K-only cache of 2 x indexer.key_length per attention layer,
 * and llama.cpp caches it at the K type: measured with `-lv 4` on 2026-12-06 at 8192 cells (10 layers, key_length 128),
 * 21.25 MiB at q8_0 and 40.00 MiB at f16 for the indexer, next to 85.00 and 160.00 MiB for the main cache.
 */
export function kvBytesPerToken(info: Pick<GgufInfo, "kvHeadsPerLayer" | "keyLength" | "valueLength" | "embeddingLength" | "headCount" | "indexerKeyLength">, types: KvTypes = Q8_0_KV_TYPES): KvEstimate {
  const keyLength = info.keyLength ?? (info.embeddingLength && info.headCount ? info.embeddingLength / info.headCount : undefined);
  if (!info.kvHeadsPerLayer?.length || !keyLength) return { bytesPerToken: FALLBACK_KV_BYTES_PER_TOKEN, estimated: true };
  const valueLength = info.valueLength ?? keyLength;
  const heads = info.kvHeadsPerLayer.reduce((sum, count) => sum + count, 0);
  const indexer = info.indexerKeyLength ? info.kvHeadsPerLayer.filter((count) => count > 0).length * 2 * info.indexerKeyLength : 0;
  return { bytesPerToken: Math.ceil(heads * keyLength * types.k + heads * valueLength * types.v + indexer * types.k), estimated: false };
}

export const floorPow2 = (n: number): number => n >= 1 ? 2 ** Math.floor(Math.log2(n)) : 0;

export interface SizeInput {
  totalBytes: number;
  modelBytes: number;
  kvBytesPerToken: number;
  /** The model's native context, when the file says. */
  nativeCtx?: number;
  /** The operator's `--ctx`; a ceiling, not a promise. */
  requestedCtx?: number;
}
export type SizeResult =
  | { ok: true; ctx: number; kvBytes: number; roomBytes: number; fitCtx: number; cap: number; capReason: string; shrunkFrom?: number }
  | { ok: false; cause: "model-too-large" | "context-too-small"; detail: string };

export const gib = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GiB`;

/** The largest power-of-two context whose weights + KV cache fit in `total - headroom`, within the cap. */
export function sizeContext(input: SizeInput): SizeResult {
  const roomBytes = input.totalBytes - HEADROOM_BYTES - input.modelBytes;
  if (roomBytes <= 0) {
    return { ok: false, cause: "model-too-large", detail: `${gib(input.modelBytes)} of weights plus ${gib(HEADROOM_BYTES)} of headroom do not fit in ${gib(input.totalBytes)} of RAM` };
  }
  const fitCtx = Math.floor(roomBytes / input.kvBytesPerToken);
  let cap = input.requestedCtx ?? DEFAULT_CTX_CAP;
  let capReason = input.requestedCtx ? `your --ctx ${input.requestedCtx}` : `the default ${DEFAULT_CTX_CAP} cap`;
  if (input.nativeCtx && input.nativeCtx < cap) { cap = input.nativeCtx; capReason = `the model's native ${input.nativeCtx}`; }
  const ctx = floorPow2(Math.min(fitCtx, cap));
  if (ctx < MIN_CTX) {
    return { ok: false, cause: "context-too-small", detail: `only ${ctx} tokens of context would fit (${gib(roomBytes)} left after weights and headroom; ${MIN_CTX} is the minimum a coding session needs)` };
  }
  const shrunkFrom = input.requestedCtx && ctx < floorPow2(input.requestedCtx) ? input.requestedCtx : undefined;
  return { ok: true, ctx, kvBytes: ctx * input.kvBytesPerToken, roomBytes, fitCtx, cap, capReason, ...(shrunkFrom ? { shrunkFrom } : {}) };
}

/** RAM a start needs: weights + KV cache at the profile's context + the server's own overhead. */
export const startNeedBytes = (modelBytes: number, ctx: number, kvPerToken: number): number => modelBytes + ctx * kvPerToken + SERVER_OVERHEAD_BYTES;

export const totalMemory = (): number => totalmem();

/**
 * Fraction of non-purgeable uncompressed anonymous memory macOS's in-RAM VM compressor can reclaim without swapping
 * (~2.5x compression frees ~60% while leaving 40% for the compressor and active working set; measured 3.5x on a 36 GiB
 * Apple-silicon Mac loading a ~20 GiB Metal model).
 */
export const MACOS_ANON_RECLAIM_FRACTION = 0.6;

/**
 * Memory that can be had without swapping, from macOS `vm_stat`.
 *
 * On XNU, `Pages free`, `File-backed pages`, and `Anonymous pages` (which includes `Pages purgeable`) partition every
 * non-wired, non-compressor page with no overlap:
 *  - free pages are immediately available;
 *  - clean file-backed pages drop on demand (and cached pages of the model file are the very pages a start reads);
 *  - purgeable pages drop on demand;
 *  - uncompressed non-purgeable anonymous pages compress in RAM (MACOS_ANON_RECLAIM_FRACTION freed without swapping).
 *
 * When wired + compressor fill RAM, `free + file + anon` shrinks with them, so overloaded or too-small machines are still
 * refused. Older or synthetic `vm_stat` snapshots without `Anonymous pages` fall back to `free + max(inactive + speculative,
 * file + purgeable)`.
 */
export function availableFromVmStat(out: string): number {
  const page = Number(/page size of (\d+)/.exec(out)?.[1] ?? 16384);
  const pages = (label: string) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(out)?.[1] ?? 0);
  const free = pages("Pages free");
  const file = pages("File-backed pages");
  const purgeable = pages("Pages purgeable");
  const cache = file + purgeable;
  if (!/Anonymous pages:\s+\d+/.test(out)) {
    const queues = pages("Pages inactive") + pages("Pages speculative");
    return (free + Math.max(queues, cache)) * page;
  }
  const anon = pages("Anonymous pages");
  const compressible = Math.floor(Math.max(0, anon - purgeable) * MACOS_ANON_RECLAIM_FRACTION);
  return (free + cache + compressible) * page;
}

/** Memory that can be had without swapping (`availableFromVmStat` on macOS, MemAvailable on Linux). */
export function availableMemory(): number {
  try {
    if (platform() === "darwin") return availableFromVmStat(execFileSync("vm_stat", { encoding: "utf8", timeout: 5000 }));
    if (platform() === "linux") {
      const kb = /MemAvailable:\s+(\d+) kB/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1];
      if (kb) return Number(kb) * 1024;
    }
  } catch { /* fall through to the portable figure */ }
  return freemem();
}

/** Percent of the disk holding `path` that is in use. */
export function diskUsedPercent(path: string): number {
  const stats = statfsSync(path);
  return stats.blocks ? (1 - stats.bavail / stats.blocks) * 100 : 0;
}
