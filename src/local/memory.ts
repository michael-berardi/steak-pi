/**
 * What starting a model server really takes, component by component, so the admission check refuses for the right reason.
 *
 * Measured on 2026-12-06 (llama-server 1.1.1-dev b131, 36 GiB Apple-silicon Mac, a 35B hybrid MoE at 262144 tokens, 4 slots, -kvu,
 * --load-mode mmap --lazy-mode on, -ub 1024, a sliding-window draft model), with `-lv 4` and vm_stat before/after the load:
 *  - the weights llama.cpp maps for the GPU (MTL0_Mapped, 13.3 GiB) are wired: vm_stat "wired down" grew by 20.5 GiB at load
 *    (weights, KV, buffers) while the file cache shrank by 17.3 GiB. An mmap'd file is not "reclaimable page cache" once Metal
 *    holds it, so GPU weights count in full whatever the load mode;
 *  - what the server reads lazily (`--lazy-mode`: per_layer_token_embd, 10.7 GiB here) is streamed from disk row by row and is
 *    never resident as a whole: it counts as nothing. This is the oMLX lesson (an SSD-streamed table counted as RAM);
 *  - weights kept on the CPU (token_embd, `-ot ...=CPU`) are mapped file pages and count in full (they are touched every token);
 *  - the KV cache is one pool of `ctx` cells whether or not `-kvu` is set (without it the same cells are split per slot);
 *    hybrid models keep it only on their attention layers, and an attention indexer adds its own K cache
 *    (2 x indexer.key_length per attention layer, at the K type: 680 MiB at 262144 cells at q8_0, 1360 MiB at f16);
 *    the type comes from `-ctk`/`-ctv` (`-ctk q4_0` measured 7200 B/token against 13600 at q8_0 and 25600 at f16);
 *  - recurrent (Gated DeltaNet / Mamba) state is per slot, f32 (299 MiB for 4 slots);
 *  - a draft model costs its weights, its KV cache (a sliding-window draft only keeps window x slots + ubatch cells) and two
 *    small compute buffers;
 *  - the compute buffer grows with ctx x ubatch and with ctx (measured at 262144 and 131072 cells, 4 slots, -kvu, q8_0, with
 *    the indexer: 1682 MiB at 262144 x 512, 2761 at 262144 x 1024, 897 at 131072 x 512, 1463 at 131072 x 1024): about 8 bytes
 *    per ubatch token per cell plus 2 KiB per cell, the f16 mask and the indexer's scores over the cells it keeps.
 */
import { existsSync, statSync } from "node:fs";
import { readGguf, type GgufInfo } from "./gguf.ts";
import { CACHE_RAM_MIB, GIB, gib, KV_BYTES_PER_ELEMENT, kvBytesPerToken, kvElementBytes, Q8_0_KV_TYPES, type KvTypes } from "./hardware.ts";

const MIB = 1024 ** 2;
/** Kept free on top of everything counted: allocator slack, Metal residency rounding, the server's own heap. */
export const SAFETY_MARGIN_BYTES = GIB;
/** The smallest compute buffer budgeted (the old flat figure; ordinary models at ordinary contexts stay under it). */
export const COMPUTE_FLOOR_BYTES = GIB;
const COMPUTE_BASE_BYTES = 256 * MIB;
/** Compute bytes per (ubatch token x context cell): the f16 attention mask. */
const COMPUTE_MASK_BYTES = 2;
/** An indexer's scores over the cells make the per-cell part wider, and add a share that grows with the context alone. */
const COMPUTE_INDEXER_BYTES = 6;
const COMPUTE_INDEXER_BASE_BYTES = 224 * MIB;
const COMPUTE_INDEXER_CELL_BYTES = 2048;
/** A draft model's two compute buffers (measured 2 x 174 MiB). */
export const DRAFT_COMPUTE_BYTES = 384 * MIB;
/** llama.cpp keeps extra recurrent cells for replay (`rs_seq replay`); measured 299 MiB vs 263 MB of bare state. */
const RECURRENT_REPLAY_FACTOR = 1.2;
/** `--lazy-mode auto` only streams tensors larger than this. */
const LAZY_AUTO_MIN_BYTES = 4 * GIB;
/** `--cache-ram -1` sets no limit; budget this much for it. */
const UNLIMITED_CACHE_RAM_BYTES = 8 * GIB;

export interface LoadOptions {
  /** Weights are memory-mapped (llama.cpp's default); required for lazy reads. */
  mmap: boolean;
  lazy: "on" | "auto" | "off";
  /** Tensor-name patterns placed on the CPU (`-ot pattern=CPU`, `--cpu-moe`, `--n-cpu-moe`). */
  cpuPatterns: RegExp[];
  slots: number;
  unified: boolean;
  ubatch: number;
  /** Bytes per element of the K and V caches, from `-ctk`/`-ctv` (llama-server defaults to f16). */
  kvTypes: KvTypes;
  cacheRamBytes: number;
  draftPath?: string;
  draftCtx?: number;
  draftKvBytesPerElement: number;
  specType?: string;
}

/** The value of the last occurrence of any of `flags` (`--flag value` or `--flag=value`). */
function lastValue(args: readonly string[], flags: readonly string[]): string | undefined {
  let value: string | undefined;
  args.forEach((arg, index) => {
    for (const flag of flags) {
      if (arg === flag && index + 1 < args.length) value = args[index + 1];
      else if (arg.startsWith(`${flag}=`)) value = arg.slice(flag.length + 1);
    }
  });
  return value;
}
const hasAny = (args: readonly string[], flags: readonly string[]): boolean => args.some((arg) => flags.includes(arg));
const lastIndex = (args: readonly string[], flags: readonly string[]): number => args.reduce((at, arg, index) => (flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)) ? index : at), -1);

/** How the server will load and run, read from its full argument list (as `serverArgs` builds it). */
export function loadOptions(args: readonly string[], defaults: { slots: number; ubatch: number }): LoadOptions {
  const mode = lastValue(args, ["--load-mode", "-lm"]);
  const noMmapAt = lastIndex(args, ["--no-mmap", "--mlock"]);
  const modeAt = lastIndex(args, ["--load-mode", "-lm"]);
  const mmap = noMmapAt > modeAt ? false : mode === undefined || mode === "auto" || mode === "mmap";
  const lazyValue = lastValue(args, ["--lazy-mode", "-lzm"]);
  const lazy = lazyValue === "on" || lazyValue === "off" ? lazyValue : "auto";
  const cpuPatterns: RegExp[] = [];
  args.forEach((arg, index) => {
    const spec = arg === "-ot" || arg === "--override-tensor" ? args[index + 1] : /^--override-tensor=/.test(arg) ? arg.slice(18) : undefined;
    for (const part of spec?.split(",") ?? []) {
      const [pattern, buffer] = part.split("=");
      if (pattern && buffer && /^cpu/i.test(buffer)) { try { cpuPatterns.push(new RegExp(pattern)); } catch { /* llama-server rejects it too */ } }
    }
  });
  if (hasAny(args, ["--cpu-moe", "-cmoe"])) cpuPatterns.push(/\.ffn_(up|down|gate|gate_up)_exps/);
  const cpuMoeLayers = Number(lastValue(args, ["--n-cpu-moe", "-ncmoe"]));
  if (Number.isInteger(cpuMoeLayers) && cpuMoeLayers > 0) cpuPatterns.push(new RegExp(`^blk\\.(${Array.from({ length: cpuMoeLayers }, (_, i) => i).join("|")})\\.ffn_(up|down|gate|gate_up)_exps`));
  const whole = (flags: string[], fallback: number): number => { const n = Number(lastValue(args, flags)); return Number.isInteger(n) && n > 0 ? n : fallback; };
  const cacheRam = Number(lastValue(args, ["--cache-ram", "-cram"]) ?? CACHE_RAM_MIB);
  const draftType = lastValue(args, ["--cache-type-k-draft", "-ctkd", "--spec-draft-type-k"]) ?? "f16";
  const draftTypeV = lastValue(args, ["--cache-type-v-draft", "-ctvd", "--spec-draft-type-v"]) ?? draftType;
  // The last -ctk/-ctv wins, as on llama-server's own command line; without one, llama.cpp's f16 default applies.
  const kvTypes: KvTypes = { k: kvElementBytes(lastValue(args, ["-ctk", "--cache-type-k"])), v: kvElementBytes(lastValue(args, ["-ctv", "--cache-type-v"])) };
  const draftCtx = Number(lastValue(args, ["--ctx-size-draft", "-cd"]));
  const draftPath = lastValue(args, ["--model-draft", "-md"]);
  const specType = lastValue(args, ["--spec-type"]);
  return {
    mmap, lazy, cpuPatterns,
    slots: whole(["-np", "--parallel"], defaults.slots),
    unified: hasAny(args, ["-kvu", "--kv-unified"]),
    ubatch: whole(["-ub", "--ubatch-size"], defaults.ubatch),
    kvTypes,
    cacheRamBytes: !Number.isFinite(cacheRam) ? CACHE_RAM_MIB * MIB : cacheRam < 0 ? UNLIMITED_CACHE_RAM_BYTES : cacheRam * MIB,
    ...(draftPath ? { draftPath } : {}),
    ...(Number.isInteger(draftCtx) && draftCtx > 0 ? { draftCtx } : {}),
    draftKvBytesPerElement: (kvElementBytes(draftType) + kvElementBytes(draftTypeV)) / 2,
    ...(specType ? { specType } : {}),
  };
}

/** Where the weight bytes go. Only `gpu` and `cpu` are resident; `streamed` is read from disk on demand, `unused` never loaded. */
export interface WeightSplit { gpu: number; cpu: number; streamed: number; unused: number }

/** Embedding lookups are input-layer tensors: llama.cpp keeps them on the CPU. */
const INPUT_EMBEDDING = /^(per_layer_)?token_embd\./;
const LAZY_ELIGIBLE = /per_layer_token_embd/;

/** Split the model's tensors by where llama-server puts them (see the measurements at the top of this file). */
export function splitWeights(tensorBytes: ReadonlyMap<string, number>, info: Pick<GgufInfo, "blockCount" | "nextnLayers">, options: LoadOptions): WeightSplit {
  const split: WeightSplit = { gpu: 0, cpu: 0, streamed: 0, unused: 0 };
  // Multi-token-prediction layers at the end of the stack are loaded only when the server drafts with them.
  const usesNextn = /mtp|nextn/i.test(options.specType ?? "");
  const firstNextn = info.blockCount && info.nextnLayers && !usesNextn ? info.blockCount - info.nextnLayers : Infinity;
  for (const [name, bytes] of tensorBytes) {
    const block = /^blk\.(\d+)\./.exec(name);
    if (block && Number(block[1]) >= firstNextn) { split.unused += bytes; continue; }
    const lazy = options.mmap && LAZY_ELIGIBLE.test(name) && (options.lazy === "on" || (options.lazy === "auto" && bytes > LAZY_AUTO_MIN_BYTES));
    if (lazy) split.streamed += bytes;
    else if (INPUT_EMBEDDING.test(name) || options.cpuPatterns.some((pattern) => pattern.test(name))) split.cpu += bytes;
    else split.gpu += bytes;
  }
  return split;
}

/** KV bytes per context cell at the cache types in use: the attention layers, plus an indexer's own K cache (see `kvBytesPerToken`). */
export const kvCellBytes = (info: Pick<GgufInfo, "kvHeadsPerLayer" | "keyLength" | "valueLength" | "embeddingLength" | "headCount" | "indexerKeyLength">, types: KvTypes = Q8_0_KV_TYPES): number => kvBytesPerToken(info, types).bytesPerToken;

/**
 * The profile's stored KV figure as a floor under the measured one. It was computed at q8_0, so it guards against a GGUF that
 * under-reports, but it must never override a KV type the operator asked for that is smaller than q8_0 (q4_0, iq4_nl).
 */
export const kvFloorBytes = (profileKvBytesPerToken: number, types: KvTypes): number =>
  types.k >= KV_BYTES_PER_ELEMENT && types.v >= KV_BYTES_PER_ELEMENT ? profileKvBytesPerToken : 0;

/** Recurrent (SSM / Gated DeltaNet) state for one sequence, f32: the conv window and the state matrix of every recurrent layer. */
export function recurrentBytesPerSeq(info: Pick<GgufInfo, "ssm" | "recurrentLayers">): number {
  const ssm = info.ssm;
  if (!ssm?.innerSize || !ssm.stateSize || !info.recurrentLayers) return 0;
  const conv = Math.max(0, (ssm.convKernel ?? 4) - 1) * (ssm.innerSize + 2 * (ssm.groupCount ?? 0) * ssm.stateSize);
  return Math.ceil(info.recurrentLayers * 4 * (ssm.innerSize * ssm.stateSize + conv) * RECURRENT_REPLAY_FACTOR);
}

/** KV bytes of a draft model: a sliding-window layer keeps window x slots + ubatch cells, any other layer the whole context. */
export function draftKvBytes(info: Pick<GgufInfo, "kvHeadsPerLayer" | "keyLength" | "valueLength" | "slidingWindow" | "slidingWindowPattern">, ctx: number, options: Pick<LoadOptions, "slots" | "ubatch" | "draftKvBytesPerElement">): number {
  const key = info.keyLength ?? 0;
  const value = info.valueLength ?? key;
  return Math.ceil((info.kvHeadsPerLayer ?? []).reduce((sum, heads, layer) => {
    const swa = info.slidingWindow && (info.slidingWindowPattern ? info.slidingWindowPattern[layer % info.slidingWindowPattern.length] !== 0 : true);
    const cells = swa ? Math.min(ctx, info.slidingWindow! * options.slots + options.ubatch) : ctx;
    return sum + cells * heads * (key + value) * options.draftKvBytesPerElement;
  }, 0));
}

export function computeBytes(ctx: number, ubatch: number, indexer: boolean): number {
  const base = indexer ? COMPUTE_INDEXER_BASE_BYTES : COMPUTE_BASE_BYTES;
  const perCell = indexer ? COMPUTE_INDEXER_CELL_BYTES : 0;
  return Math.max(COMPUTE_FLOOR_BYTES, base + ctx * perCell + ctx * ubatch * (COMPUTE_MASK_BYTES + (indexer ? COMPUTE_INDEXER_BYTES : 0)));
}

export interface ModelLayout {
  weights: WeightSplit;
  kvCellBytes: number;
  recurrentBytesPerSeq: number;
  indexer: boolean;
  /** True when the numbers come from the GGUF itself; false when only the profile's figures were available. */
  measured: boolean;
}
export interface DraftLayout { bytes: number; kvBytes: number }

export interface StartNeed {
  ctx: number;
  slots: number;
  unified: boolean;
  weights: WeightSplit;
  adapters: number;
  kvCellBytes: number;
  kv: number;
  recurrent: number;
  draft: number;
  draftKv: number;
  draftCompute: number;
  compute: number;
  promptCache: number;
  margin: number;
  /** Everything above but the margin and the prompt cache: what a running server gives back when it stops. */
  held: number;
  total: number;
}

/** Add up a start. `kvCellBytes` is per context cell; the KV pool is `ctx` cells, never `ctx` per slot. */
export function startNeed(input: { ctx: number; layout: ModelLayout; draft?: DraftLayout; adapters: number; options: LoadOptions }): StartNeed {
  const { ctx, layout, options } = input;
  const kv = ctx * layout.kvCellBytes;
  const recurrent = layout.recurrentBytesPerSeq * options.slots;
  const draft = input.draft?.bytes ?? 0;
  const draftKv = input.draft?.kvBytes ?? 0;
  const draftCompute = input.draft ? DRAFT_COMPUTE_BYTES : 0;
  const compute = computeBytes(ctx, options.ubatch, layout.indexer);
  const held = layout.weights.gpu + layout.weights.cpu + input.adapters + kv + recurrent + draft + draftKv + draftCompute + compute;
  const total = held + options.cacheRamBytes + SAFETY_MARGIN_BYTES;
  return {
    ctx, slots: options.slots, unified: options.unified, weights: layout.weights, adapters: input.adapters, kvCellBytes: layout.kvCellBytes,
    kv, recurrent, draft, draftKv, draftCompute, compute, promptCache: options.cacheRamBytes, margin: SAFETY_MARGIN_BYTES, held, total,
  };
}

/** The smallest context an adaptive start steps down to when the profile sets no `minCtx`. */
export const DEFAULT_MIN_CTX = 32768;

/**
 * The contexts an adaptive start tries, largest first: the profile's own, then halves of it (ctx/2, ctx/4 ...) down to the
 * floor, and the floor itself when halving steps over it. A profile at or below its floor only ever tries its own context.
 */
export function contextSteps(asked: number, floor: number): number[] {
  const steps = [asked];
  for (let next = Math.floor(asked / 2); next >= floor && next >= 1; next = Math.floor(next / 2)) steps.push(next);
  if (asked > floor && steps[steps.length - 1] > floor) steps.push(floor);
  return steps;
}

export type ContextChoice =
  | { fits: true; ctx: number; asked: number; need: StartNeed }
  | { fits: false; asked: number; floor: number; atAsked: StartNeed; atFloor: StartNeed };

/**
 * The largest step of `contextSteps` whose whole need (same margin, same components) fits in `free`. When none fits, the
 * answer carries the need at the asked context and at the floor, so the refusal can name both.
 */
export function chooseContext(asked: number, floor: number, free: number, needAt: (ctx: number) => StartNeed): ContextChoice {
  const steps = contextSteps(asked, floor);
  let atAsked: StartNeed | undefined;
  let last: StartNeed | undefined;
  for (const ctx of steps) {
    const need = needAt(ctx);
    atAsked ??= need;
    last = need;
    if (need.total <= free) return { fits: true, ctx, asked, need };
  }
  return { fits: false, asked, floor: steps[steps.length - 1], atAsked: atAsked!, atFloor: last! };
}

/** One line naming every component, for the refusal message and `local check`. */
export function describeNeed(need: StartNeed): string {
  const w = need.weights;
  const parts = [
    `weights ${gib(w.gpu + w.cpu + need.adapters)} resident (${gib(w.gpu)} GPU-wired${w.cpu ? `, ${gib(w.cpu)} CPU-mapped` : ""}${need.adapters ? `, ${gib(need.adapters)} adapters` : ""}${w.streamed ? `; ${gib(w.streamed)} streamed from disk, not counted` : ""})`,
    `KV ${gib(need.kv)} (${need.ctx} cells x ${need.kvCellBytes} B, ${need.unified ? "one unified pool" : "split across slots"})`,
    ...(need.recurrent ? [`recurrent state ${gib(need.recurrent)} (${need.slots} slots)`] : []),
    ...(need.draft ? [`draft ${gib(need.draft + need.draftKv + need.draftCompute)} (weights ${gib(need.draft)}, KV ${gib(need.draftKv)}, compute ${gib(need.draftCompute)})`] : []),
    `compute ${gib(need.compute)}`,
    `prompt cache ${gib(need.promptCache)}`,
    `margin ${gib(need.margin)}`,
  ];
  return parts.join(", ");
}

/** Split models are named `<name>-00001-of-0000N.gguf`; every shard is part of the weights. */
export function shardPaths(path: string): string[] {
  const split = /-00001-of-(\d{5})\.gguf$/i.exec(path);
  return split ? Array.from({ length: Number(split[1]) }, (_, index) => path.replace(/-00001-of-(\d{5})\.gguf$/i, `-${String(index + 1).padStart(5, "0")}-of-${split[1]}.gguf`)) : [path];
}

/**
 * The model's layout from its GGUF files (all shards), or undefined when they cannot be read (a Hugging Face source not yet
 * downloaded, a placeholder): the caller then falls back to the profile's own figures.
 */
export function readModelLayout(path: string, options: LoadOptions): ModelLayout | undefined {
  try {
    const parts = shardPaths(path);
    if (!parts.every((part) => existsSync(part))) return undefined;
    const head = readGguf(parts[0], { sizes: true });
    const tensorBytes = new Map(head.tensorBytes);
    for (const part of parts.slice(1)) for (const [name, bytes] of readGguf(part, { sizes: true, shard: true }).tensorBytes ?? []) tensorBytes.set(name, bytes);
    if (!tensorBytes.size) return undefined;
    return {
      weights: splitWeights(tensorBytes, head, options),
      kvCellBytes: kvCellBytes(head, options.kvTypes),
      recurrentBytesPerSeq: recurrentBytesPerSeq(head),
      indexer: !!head.indexerKeyLength,
      measured: true,
    };
  } catch {
    return undefined;
  }
}

/**
 * The fallback: every weight byte resident, the profile's KV figure, no recurrent state known. The profile's figure was computed
 * at q8_0, so it is scaled to the larger of the K and V cache types in use (f16 about doubles it, q4_0 about halves it).
 */
export function profileLayout(modelBytes: number, kvPerToken: number, types: KvTypes = Q8_0_KV_TYPES): ModelLayout {
  const kvCellBytes = Math.ceil(kvPerToken * Math.max(types.k, types.v) / KV_BYTES_PER_ELEMENT);
  return { weights: { gpu: modelBytes, cpu: 0, streamed: 0, unused: 0 }, kvCellBytes, recurrentBytesPerSeq: 0, indexer: false, measured: false };
}

/** The draft model's weights and KV cache; a draft whose header cannot be read counts its file size and no KV. */
export function readDraftLayout(path: string, ctx: number, options: LoadOptions): DraftLayout | undefined {
  if (!existsSync(path)) return undefined;
  const bytes = shardPaths(path).reduce((sum, part) => sum + (existsSync(part) ? statSync(part).size : 0), 0);
  try {
    const info = readGguf(path);
    return { bytes, kvBytes: draftKvBytes(info, options.draftCtx ?? ctx, options) };
  } catch {
    return { bytes, kvBytes: 0 };
  }
}
