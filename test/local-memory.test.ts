// The admission estimate: what a start really holds, component by component, measured against llama-server's own log
// (a 35B hybrid MoE at 262144 tokens on a 36 GiB M5 Max, 2026-12-06), and the refusals it drives.
import { closeSync, openSync, truncateSync, writeSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readGguf } from "../src/local/gguf.ts";
import { availableFromVmStat, kvBytesPerToken } from "../src/local/hardware.ts";
import { computeBytes, describeNeed, draftKvBytes, kvFloorBytes, loadOptions, profileLayout, readModelLayout, recurrentBytesPerSeq, splitWeights, startNeed, type LoadOptions } from "../src/local/memory.ts";
import { check, estimateStart, type Deps } from "../src/local/runtime.ts";
import { writeProfile } from "../src/local/store.ts";
import { fakeMachine, GIB, profileFor, tempDir } from "./helpers/local-fixture.ts";

const MIB = 1024 ** 2;
const dirs: Array<{ cleanup(): void }> = [];
afterEach(() => { while (dirs.length) dirs.pop()!.cleanup(); });
const temp = (): string => { const dir = tempDir("steak-pi-mem-"); dirs.push(dir); return dir.path; };

// ---- a GGUF with a real tensor table; the data section is sparse, so a "25 GiB" file costs nothing on disk -------------

type Meta = [key: string, kind: "str" | "u32" | "u32[]", value: string | number | number[]];
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);

function writeModel(path: string, meta: Meta[], tensors: Array<[name: string, bytes: number]>): string {
  const parts: Buffer[] = [Buffer.from("GGUF"), u32(3), u64(tensors.length), u64(meta.length)];
  for (const [key, kind, value] of meta) {
    parts.push(str(key));
    if (kind === "str") parts.push(u32(8), str(value as string));
    else if (kind === "u32") parts.push(u32(4), u32(value as number));
    else { parts.push(u32(9), u32(4), u64((value as number[]).length)); for (const item of value as number[]) parts.push(u32(item)); }
  }
  let offset = 0;
  for (const [name, bytes] of tensors) {
    parts.push(str(name), u32(1), u64(1), u32(0), u64(offset));
    offset += Math.ceil(bytes / 32) * 32;
  }
  const header = Buffer.concat(parts);
  const dataStart = Math.ceil(header.length / 32) * 32;
  const fd = openSync(path, "w");
  writeSync(fd, header);
  closeSync(fd);
  truncateSync(path, dataStart + offset);
  return path;
}

/** The big-moe layout as llama-server reported it: 41 blocks (the last a multi-token-prediction layer), attention on
 * every 4th, an indexer, Gated DeltaNet state, and a 10986 MiB per-layer n-gram embedding table in the second shard. */
const MOE_META: Meta[] = [
  ["general.architecture", "str", "hmoe"],
  ["hmoe.block_count", "u32", 41],
  ["hmoe.context_length", "u32", 1048576],
  ["hmoe.embedding_length", "u32", 2048],
  ["hmoe.attention.head_count", "u32", 16],
  ["hmoe.attention.head_count_kv", "u32", 2],
  ["hmoe.attention.key_length", "u32", 256],
  ["hmoe.attention.value_length", "u32", 256],
  ["hmoe.full_attention_interval", "u32", 4],
  ["hmoe.expert_count", "u32", 256],
  ["hmoe.expert_used_count", "u32", 8],
  ["hmoe.nextn_predict_layers", "u32", 1],
  ["hmoe.ssm.conv_kernel", "u32", 4],
  ["hmoe.ssm.state_size", "u32", 128],
  ["hmoe.ssm.group_count", "u32", 16],
  ["hmoe.ssm.inner_size", "u32", 4096],
  ["hmoe.attention.recurrent_layers", "u32[]", Array.from({ length: 41 }, (_, layer) => (layer === 40 || (layer + 1) % 4 === 0 ? 0 : 1))],
  ["hmoe.attention.indexer.key_length", "u32", 128],
];
const GPU_MIB = 13634.29; // MTL0_Mapped 13300.85 + 333.44
function moeModel(dir: string): string {
  const first = join(dir, "big-moe-00001-of-00002.gguf");
  // 40 working blocks share the GPU bytes; block 40 (MTP, 464 MiB) is never loaded; token_embd is CPU-mapped (515.31 MiB).
  const perBlock = Math.floor((GPU_MIB - 333.44) * MIB / 40);
  writeModel(first, MOE_META, [
    ...Array.from({ length: 40 }, (_, block): [string, number] => [`blk.${block}.ffn_up_exps.weight`, perBlock]),
    ["blk.40.ffn_up_exps.weight", 464 * MIB],
    ["output.weight", 333.44 * MIB],
    ["token_embd.weight", 515.31 * MIB],
  ]);
  writeModel(join(dir, "big-moe-00002-of-00002.gguf"), [], [["per_layer_token_embd.weight", 10986.57 * MIB]]);
  return first;
}
function draftModel(dir: string): string {
  return writeModel(join(dir, "big-moe-draft.gguf"), [
    ["general.architecture", "str", "dflash"],
    ["dflash.block_count", "u32", 5],
    ["dflash.attention.head_count", "u32", 16],
    ["dflash.attention.head_count_kv", "u32", 2],
    ["dflash.attention.key_length", "u32", 128],
    ["dflash.attention.value_length", "u32", 128],
    ["dflash.attention.sliding_window", "u32", 2048],
    ["dflash.attention.sliding_window_pattern", "u32[]", [1, 1, 1, 1, 1]],
  ], [["fc.weight", 753.91 * MIB]]);
}
const MOE_EXTRA = (draft: string) => [
  "--model-draft", draft, "--spec-type", "draft-dflash2", "--spec-draft-n-max", "6", "-kvu", "--no-warmup", "--cache-ram", "2048",
  "-ot", "per_layer_token_embd=CPU", "--load-mode", "mmap", "--lazy-mode", "on", "-t", "6", "-b", "4096", "-ub", "1024",
];
/** The incident's profile: its modelBytes is the first shard only, its kvBytesPerToken leaves out the indexer cache. */
function moeProfile(dir: string, extra: string[] = [], ctx = 262144) {
  return profileFor({ id: "big-moe", source: { kind: "file", path: moeModel(dir) }, ctx, modelBytes: 15334727744, kvBytesPerToken: 10880, server: { slots: 4 }, extraArgs: [...MOE_EXTRA(draftModel(dir)), ...extra] });
}

function machine(dir: string, available: number): Deps {
  return fakeMachine(dir, { availableBytes: () => available }).deps;
}

// ---- the components -------------------------------------------------------------------------------------------------

describe("the start estimate, component by component", () => {
  it("reads every tensor's bytes from the data offsets, across shards", () => {
    const dir = temp();
    const path = moeModel(dir);
    const head = readGguf(path, { sizes: true });
    expect(head.tensors).toBeUndefined();
    expect(head.tensorBytes?.get("token_embd.weight")).toBe(Math.ceil(515.31 * MIB / 32) * 32);
    expect(head).toMatchObject({ nextnLayers: 1, indexerKeyLength: 128, recurrentLayers: 30, ssm: { innerSize: 4096, stateSize: 128, convKernel: 4, groupCount: 16 } });
    expect(readGguf(path.replace("00001-of", "00002-of"), { sizes: true, shard: true }).tensorBytes?.get("per_layer_token_embd.weight")).toBeGreaterThan(10 * GIB);
  });

  it("matches llama-server's own buffers for big-moe at 262144 tokens", () => {
    const need = estimateStart(moeProfile(temp()));
    expect(need.weights.gpu / MIB).toBeCloseTo(GPU_MIB, -1); // MTL0_Mapped model buffers
    expect(need.weights.cpu / MIB).toBeCloseTo(515.31, -1); // CPU_Mapped token_embd
    expect(need.weights.streamed / MIB).toBeCloseTo(10986.57, -1); // lazy per_layer_token_embd: not resident
    expect(need.weights.unused / MIB).toBeCloseTo(464, -1);
    expect(need.kvCellBytes).toBe(13600); // 10880 (main, q8_0) + 2720 (indexer K, q8_0)
    expect(need.kv / MIB).toBe(3400); // 2720 + 680 MiB
    expect(need.recurrent / MIB).toBeGreaterThan(299.39); // RS buffer
    expect(need.recurrent / MIB).toBeLessThan(310);
    expect(need.draftKv / MIB).toBe(45); // 9216 SWA cells x 5 layers, f16
    expect(need.compute / MIB).toBeGreaterThan(2193.59 + 567.26); // MTL0 + CPU compute buffers
    expect(need.compute / MIB).toBeLessThan(2900);
    expect(need.promptCache).toBe(2048 * MIB);
    expect(need.total / GIB).toBeCloseTo(24.3, 1);
  });

  it("estimates a smaller KV type end to end, and a larger one in full", () => {
    const dir = temp();
    const q4 = estimateStart(moeProfile(dir, ["-ctk", "q4_0", "-ctv", "q4_0"]));
    expect(q4.kvCellBytes).toBe(7200); // 13600 x 18/34: the profile's q8_0 floor does not override it
    expect(q4.kv / MIB).toBe(1800);
    const f16 = estimateStart(moeProfile(dir, ["-ctk", "f16", "-ctv", "f16"]));
    expect(f16.kvCellBytes).toBe(25600);
    expect(f16.kv / MIB).toBe(6400);
    const q8 = estimateStart(moeProfile(dir));
    expect(q8.kvCellBytes).toBe(13600);
    expect(q4.total).toBeLessThan(q8.total);
    expect(f16.total).toBeGreaterThan(q8.total);
  });

  it("counts the KV pool once (ctx cells) whether or not -kvu is set; only recurrent state is per slot", () => {
    const layout = { weights: { gpu: 10 * GIB, cpu: 0, streamed: 0, unused: 0 }, kvCellBytes: 13600, recurrentBytesPerSeq: 79 * MIB, indexer: true, measured: true };
    const base = loadOptions(["-np", "4", "-ub", "1024"], { slots: 1, ubatch: 512 });
    const unified = startNeed({ ctx: 262144, layout, adapters: 0, options: { ...base, unified: true } });
    const split = startNeed({ ctx: 262144, layout, adapters: 0, options: { ...base, unified: false } });
    expect(unified.kv).toBe(262144 * 13600);
    expect(split.kv).toBe(unified.kv);
    const one = startNeed({ ctx: 262144, layout, adapters: 0, options: { ...base, slots: 1 } });
    expect(unified.recurrent).toBe(4 * one.recurrent);
    expect(describeNeed(unified)).toContain("one unified pool");
    expect(describeNeed(split)).toContain("split across slots");
  });

  it("streams a lazy table only when the weights are memory-mapped (the oMLX lesson); copied weights count in full", () => {
    const tensors = new Map([["blk.0.ffn_up_exps.weight", 10 * GIB], ["token_embd.weight", GIB / 2], ["per_layer_token_embd.weight", 11 * GIB]]);
    const info = { blockCount: 1 };
    const opts = (args: string[]): LoadOptions => loadOptions(args, { slots: 1, ubatch: 512 });
    expect(splitWeights(tensors, info, opts(["--load-mode", "mmap", "--lazy-mode", "on"]))).toEqual({ gpu: 10 * GIB, cpu: GIB / 2, streamed: 11 * GIB, unused: 0 });
    expect(splitWeights(tensors, info, opts([])).streamed).toBe(11 * GIB); // defaults: mmap, lazy auto (tables > 4 GiB)
    expect(splitWeights(tensors, info, opts(["--lazy-mode", "off"]))).toMatchObject({ cpu: 11.5 * GIB, streamed: 0 });
    for (const noMmap of [["--no-mmap"], ["--load-mode", "none"], ["--mlock"], ["--lazy-mode", "on", "--load-mode", "mlock"]]) {
      expect(splitWeights(tensors, info, opts(noMmap)), noMmap.join(" ")).toMatchObject({ cpu: 11.5 * GIB, streamed: 0 });
    }
    expect(splitWeights(tensors, info, opts(["--cpu-moe"]))).toMatchObject({ gpu: 0, cpu: 10.5 * GIB });
  });

  it("includes an attention indexer's K cache in the KV figure, and nothing extra without one", () => {
    const hybrid = { kvHeadsPerLayer: [0, 0, 0, 2, 0, 0, 0, 2], keyLength: 256, valueLength: 256 };
    expect(kvBytesPerToken(hybrid).bytesPerToken).toBe(2 * 2 * 512 * 34 / 32);
    expect(kvBytesPerToken({ ...hybrid, indexerKeyLength: 128 }).bytesPerToken).toBe((2 * 2 * 512 + 2 * 2 * 128) * 34 / 32);
  });

  it("sizes the KV cache at the cache type in use, the indexer's K cache included", () => {
    // llama-server's own log at 8192 cells, 10 layers, key_length 128 (2026-12-06): main K/V 85.00 MiB and indexer 21.25 MiB
    // at q8_0, 160.00 and 40.00 MiB at f16, so the indexer follows -ctk (q8_0 2720 B/token, f16 5120).
    const hybrid = { kvHeadsPerLayer: [0, 0, 0, 2, 0, 0, 0, 2], keyLength: 256, valueLength: 256, indexerKeyLength: 128 };
    const q8 = kvBytesPerToken(hybrid).bytesPerToken;
    expect(kvBytesPerToken(hybrid, { k: 2, v: 2 }).bytesPerToken).toBe(5120); // f16 both sides
    expect(kvBytesPerToken(hybrid, { k: 2, v: 2 }).bytesPerToken / q8).toBeCloseTo(2 / (34 / 32), 5);
    expect(kvBytesPerToken(hybrid, { k: 18 / 32, v: 18 / 32 }).bytesPerToken).toBe(1440); // q4_0
    expect(kvBytesPerToken(hybrid, { k: 2, v: 34 / 32 }).bytesPerToken).toBe(1024 * 2 + 1024 * 34 / 32 + 512 * 2); // mixed
  });

  it("reads -ctk/-ctv from the server arguments, the last occurrence winning, f16 when neither is given", () => {
    const opts = (args: string[]): LoadOptions => loadOptions(args, { slots: 1, ubatch: 512 });
    expect(opts([]).kvTypes).toEqual({ k: 2, v: 2 }); // llama-server's default
    expect(opts(["-ctk", "q8_0", "-ctv", "q8_0"]).kvTypes).toEqual({ k: 34 / 32, v: 34 / 32 });
    expect(opts(["-ctk", "q8_0", "--cache-type-k=q4_0"]).kvTypes).toEqual({ k: 18 / 32, v: 2 });
    expect(opts(["-ctk", "q4_0", "-ctv", "q8_0"]).kvTypes).toEqual({ k: 18 / 32, v: 34 / 32 });
    expect(opts(["-ctk", "nonsense"]).kvTypes.k).toBe(2); // an unknown name counts like f16, as on llama.cpp
  });

  it("keeps the profile's q8_0 KV figure as a floor, but not over a smaller KV type the operator asked for", () => {
    expect(kvFloorBytes(10880, { k: 34 / 32, v: 34 / 32 })).toBe(10880);
    expect(kvFloorBytes(10880, { k: 2, v: 2 })).toBe(10880);
    expect(kvFloorBytes(10880, { k: 18 / 32, v: 18 / 32 })).toBe(0);
    expect(kvFloorBytes(10880, { k: 18 / 32, v: 34 / 32 })).toBe(0);
  });

  it("sizes recurrent state, a sliding-window draft cache and the compute buffer from the shape", () => {
    expect(recurrentBytesPerSeq({})).toBe(0);
    expect(recurrentBytesPerSeq({ recurrentLayers: 30, ssm: { innerSize: 4096, stateSize: 128, convKernel: 4, groupCount: 16 } }) / MIB).toBeCloseTo(75.4, 0);
    const draft = { kvHeadsPerLayer: [2, 2, 2, 2, 2], keyLength: 128, valueLength: 128 };
    const options = { slots: 4, ubatch: 1024, draftKvBytesPerElement: 2 };
    expect(draftKvBytes({ ...draft, slidingWindow: 2048 }, 262144, options)).toBe(45 * MIB);
    expect(draftKvBytes(draft, 262144, options)).toBe(262144 * 5 * 2 * 256 * 2); // no window: the whole context
    expect(computeBytes(32768, 512, false)).toBe(GIB); // ordinary models keep the old 1 GiB floor
    expect(computeBytes(262144, 512, true)).toBeLessThan(computeBytes(262144, 1024, true));
  });

  it("budgets the measured compute buffers of an indexed model at 262144 and 131072 cells", () => {
    // Measured with -lv 4 (4 slots, -kvu, q8_0, indexer): 1682 MiB at 262144 x 512, 2761 at 262144 x 1024,
    // 897 at 131072 x 512, 1463 at 131072 x 1024. The budget never falls below a measurement.
    for (const [ctx, ub, measured] of [[262144, 512, 1682], [262144, 1024, 2761], [131072, 512, 897], [131072, 1024, 1463]]) {
      expect(computeBytes(ctx, ub, true) / MIB, `${ctx} x ${ub}`).toBeGreaterThanOrEqual(measured);
      expect(computeBytes(ctx, ub, true) / MIB, `${ctx} x ${ub}`).toBeLessThan(measured * 1.15);
    }
  });

  it("falls back to the profile's figures when the model file cannot be read", () => {
    const dir = temp();
    const options = loadOptions([], { slots: 1, ubatch: 512 });
    expect(readModelLayout(join(dir, "missing.gguf"), options)).toBeUndefined();
    const need = startNeed({ ctx: 32768, layout: profileLayout(12e9, 34816), adapters: 0, options });
    expect(need.weights.gpu).toBe(12e9);
    expect(need.total).toBe(12e9 + 32768 * 34816 + GIB + 2048 * MIB + GIB);
  });
});

// ---- free or reclaimable ------------------------------------------------------------------------------------------------

describe("free or reclaimable memory from vm_stat", () => {
  const vmStat = (pages: Record<string, number>) => ["Mach Virtual Memory Statistics: (page size of 16384 bytes)", ...Object.entries(pages).map(([label, n]) => `${label}:${" ".repeat(20)}${n}.`)].join("\n");
  const page = 16384;
  it("sums disjoint free, file-backed, purgeable, and the compressible share of non-purgeable anonymous pages", () => {
    // The 2026-12-06 snapshot before the probe: free 105717, file 1330968, purgeable 8024, anon 426567.
    const out = vmStat({ "Pages free": 105717, "Pages active": 900000, "Pages inactive": 1170817, "Pages speculative": 3830, "Pages purgeable": 8024, "File-backed pages": 1330968, "Anonymous pages": 426567 });
    const compressible = Math.floor((426567 - 8024) * 0.6);
    expect(availableFromVmStat(out)).toBe((105717 + 1330968 + 8024 + compressible) * page);
  });
  it("admits a 36 GiB Mac with healthy pressure when apps sit uncompressed or model weights are cached", () => {
    // Busy 36 GiB Mac (85% free in memory_pressure, 4.05 GiB wired, 0.95 GiB compressor): free 0.43, file 5.48, purge 0.18, anon 24.50 GiB.
    const busy = vmStat({ "Pages free": 28180, "Pages active": 983040, "Pages inactive": 978452, "Pages speculative": 2621, "Pages wired down": 265420, "Pages purgeable": 11796, "File-backed pages": 359137, "Anonymous pages": 1605632 });
    expect(availableFromVmStat(busy) / GIB).toBeGreaterThan(20);
    // Warm cache after stopping a model (75% free): free 0.96, file 16.57, purge 0.13, anon 9.16 GiB.
    const warm = vmStat({ "Pages free": 63166, "Pages active": 685962, "Pages inactive": 986814, "Pages speculative": 13616, "Pages wired down": 261152, "Pages purgeable": 8507, "File-backed pages": 1086049, "Anonymous pages": 600343 });
    expect(availableFromVmStat(warm) / GIB).toBeGreaterThan(22.5);
  });
  it("still reports low availability when wired + compressor already fill RAM or on a 16 GiB Mac", () => {
    // While a 256K model is already wired (23.5 GiB wired, 7.1 GiB compressor): free 0.21, file 1.68, anon 2.94 GiB.
    const loaded = vmStat({ "Pages free": 13762, "Pages wired down": 1540096, "Pages purgeable": 0, "File-backed pages": 110100, "Anonymous pages": 192675 });
    expect(availableFromVmStat(loaded) / GIB).toBeLessThan(4);
    // 16 GiB Mac (2.5 GiB wired, 0.5 GiB compressor): free 0.5, file 4.0, purge 0.2, anon 8.5 GiB.
    const small = vmStat({ "Pages free": 32768, "Pages wired down": 163840, "Pages purgeable": 13107, "File-backed pages": 262144, "Anonymous pages": 557056 });
    expect(availableFromVmStat(small) / GIB).toBeLessThan(10);
  });
  it("falls back to free + max(inactive + speculative, file + purgeable) when Anonymous pages is absent", () => {
    const out = vmStat({ "Pages free": 267957, "Pages inactive": 836855, "Pages speculative": 74584, "Pages purgeable": 89219, "File-backed pages": 599669 });
    expect(availableFromVmStat(out)).toBe((267957 + 836855 + 74584) * page);
  });
});

// ---- admission ----------------------------------------------------------------------------------------------------------

describe("admission at 262144 tokens on a 36 GiB Mac", () => {
  it("refuses the incident's 17.5 GiB even at the 32768-token floor, and the message names every component", async () => {
    const dir = temp();
    writeProfile(dir, moeProfile(dir));
    await expect(check(machine(dir, 17.5 * GIB), "big-moe")).rejects.toMatchObject({
      code: "insufficient-memory",
      message: expect.stringMatching(/needs about 19\.7 GiB at 32768 tokens \(its context floor; 24\.3 GiB at the asked 262144\) \[weights 13\.8 GiB resident \(13\.3 GiB GPU-wired, 0\.5 GiB CPU-mapped; 10\.7 GiB streamed from disk, not counted\), KV 0\.4 GiB \(32768 cells x 13600 B, one unified pool\), recurrent state 0\.3 GiB \(4 slots\), draft 1\.2 GiB .*compute 1\.0 GiB, prompt cache 2\.0 GiB, margin 1\.0 GiB\] but only 17\.5 GiB is free or reclaimable/),
    });
  });

  it("steps the 262144 profile down instead of refusing: 131072 at 22 GiB, 32768 at 19.9 GiB", async () => {
    const dir = temp();
    writeProfile(dir, moeProfile(dir));
    await expect(check(machine(dir, 25 * GIB), "big-moe")).resolves.toMatchObject({ kind: "fits", ctx: 262144, askedCtx: 262144 });
    await expect(check(machine(dir, 22 * GIB), "big-moe")).resolves.toMatchObject({ kind: "fits", ctx: 131072, askedCtx: 262144 });
    await expect(check(machine(dir, 19.9 * GIB), "big-moe")).resolves.toMatchObject({ kind: "fits", ctx: 32768 });
  });

  it("admits it once enough is free, without counting the 10.7 GiB streamed table", async () => {
    const dir = temp();
    writeProfile(dir, moeProfile(dir));
    const result = await check(machine(dir, 25 * GIB), "big-moe");
    expect(result).toMatchObject({ kind: "fits" });
    // Counting every byte of both shards (the oMLX mistake) would have needed 25.0 GiB of weights alone.
    expect((result as { need: number }).need).toBeLessThan(25 * GIB);
  });

  it("admits the leaner 256K profile (1 slot, -ub 512, --cache-ram 512) in the 21.6 GiB a busy Mac can still give", async () => {
    const dir = temp();
    const profile = moeProfile(dir, ["-np", "1", "-ub", "512", "--cache-ram", "512"]);
    writeProfile(dir, profile);
    const need = estimateStart(profile);
    expect(need.total / GIB).toBeLessThan(21.6);
    await expect(check(machine(dir, 21.6 * GIB), "big-moe")).resolves.toMatchObject({ kind: "fits", ctx: 262144 });
    // A busy Mac with about 19 GiB available: 262144 does not fit (21.3 GiB), 131072 does (19.2 GiB).
    await expect(check(machine(dir, 19.3 * GIB), "big-moe")).resolves.toMatchObject({ kind: "fits", ctx: 131072, askedCtx: 262144 });
    await expect(check(machine(dir, 17.5 * GIB), "big-moe")).rejects.toMatchObject({ code: "insufficient-memory" });
  });

  it("still refuses a genuinely too-small machine (16 GiB Mac, 9 GiB free) even at 32768 tokens", async () => {
    const dir = temp();
    writeProfile(dir, moeProfile(dir, [], 32768));
    await expect(check(machine(dir, 9 * GIB), "big-moe")).rejects.toMatchObject({ code: "insufficient-memory" });
  });
});
