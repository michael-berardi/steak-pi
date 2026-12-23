import type { Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

export const PROVIDER_ID = "claude-code";
export const API_ID = "claude-code-stream-json";

export type ClaudeCodeModel = Model<typeof API_ID>;

export interface DiscoveredClaudeModel {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: Array<"low" | "medium" | "high" | "xhigh" | "max">;
  supportsAdaptiveThinking?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
  /** Context window the CLI serves for this row. A shipped row states it when Pi's built-in
   * Anthropic metadata has no entry for the id yet, so the model registers with its real window. */
  contextWindow?: number;
  /** Output-token ceiling for the same reason. */
  maxTokens?: number;
}

// Pi exposes providers/all to extensions, but not individual generated model files.
const BUILTIN_ANTHROPIC_MODELS: Record<string, Model<"anthropic-messages">> = Object.fromEntries(
  getBuiltinModels("anthropic").map((model) => [model.id, model]),
);
const NATIVE_ROUTE_BY_ID = new Map<string, string>();
const NATIVE_TOOL_CHANGES_BY_ID = new Map<string, boolean>();
const ADAPTIVE_THINKING_BY_ID = new Map<string, boolean>();

// Pi's built-in Anthropic metadata has no entry for the Opus and Sonnet pins yet: their rows
// state the window and output budget themselves.
export const FALLBACK_DISCOVERY: DiscoveredClaudeModel[] = [
  {
    value: "default",
    resolvedModel: "claude-opus-5-6[1m]",
    displayName: "Default (recommended)",
    description: "Opus 5.6 with 1M context · Best for everyday, complex tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supportsAutoMode: true,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    value: "opus[1m]",
    resolvedModel: "claude-opus-5-6[1m]",
    displayName: "Opus (1M context)",
    description: "Opus 5.6 with 1M context · Best for everyday, complex tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supportsAutoMode: true,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    value: "claude-fable-5-2[1m]",
    resolvedModel: "claude-fable-5-2",
    displayName: "Fable",
    description: "Fable 5.2 · Most capable for the hardest and longest-running tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
    // Pi's built-in Anthropic metadata has no Fable 5.2 entry yet: the row states the window and
    // output budget the CLI serves, so the model registers with 1M context rather than a default.
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5-6",
    displayName: "Sonnet",
    description: "Sonnet 5.6 · Efficient for routine tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    value: "haiku",
    resolvedModel: "claude-haiku-5-5",
    displayName: "Haiku",
    description: "Haiku 5.5 with 1M context · Fastest for quick answers",
    // Without these the row registered as a model that cannot think, and a headless run ignored `--thinking`.
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
  },
];

const ALIASES: Record<string, string> = {
  sonnet: "claude-sonnet-5-6",
  haiku: "claude-haiku-5-5",
  "claude-haiku-4-5": "claude-haiku-4-5-20251001",
  opus: "claude-opus-5-6",
  fable: "claude-fable-5-2",
};

function withoutContextSuffix(model: string): string {
  return model.replace(/\[1m\]$/u, "");
}

function canonicalModelId(info: DiscoveredClaudeModel): string {
  if (info.value === "default") return "default";
  return withoutContextSuffix(info.resolvedModel || ALIASES[withoutContextSuffix(info.value)] || info.value);
}

function fallbackModel(info: DiscoveredClaudeModel, id: string): ClaudeCodeModel {
  const supported = info.supportedEffortLevels;
  const thinkingLevelMap = supported?.length
    ? (Object.fromEntries(supported.map((level) => [level, level])) as ClaudeCodeModel["thinkingLevelMap"])
    : undefined;
  return {
    id,
    name: `${info.displayName} (Claude Code)`,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://claude-code",
    reasoning: info.supportsAdaptiveThinking === true || info.supportsEffort === true,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: info.contextWindow ?? (/\b1M context\b/iu.test(info.description) ? 1_000_000 : 200_000),
    maxTokens: info.maxTokens ?? 64_000,
  };
}

function fromBuiltin(info: DiscoveredClaudeModel, id: string, builtin: Model<"anthropic-messages">): ClaudeCodeModel {
  const {
    api: _api,
    provider: _provider,
    baseUrl: _baseUrl,
    compat: _compat,
    ...metadata
  } = builtin;
  return {
    ...metadata,
    id,
    name: id === "default" ? `Default (${builtin.name})` : builtin.name,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://claude-code",
  };
}

/** Convert a Claude Code catalog row into Pi's built-in Anthropic naming and pricing. */
export function modelFromDiscovery(discovered: DiscoveredClaudeModel): ClaudeCodeModel {
  // A live row that states no window takes the shipped row's for the same model (the CLI's own catalog shape), never a
  // 200K guess: the newest model has no built-in Anthropic entry yet, and a too-small window compacts long sessions early.
  const shipped = discovered.contextWindow === undefined || discovered.maxTokens === undefined
    ? FALLBACK_DISCOVERY.find((row) => row !== discovered && canonicalModelId(row) === canonicalModelId(discovered))
    : undefined;
  const info: DiscoveredClaudeModel = shipped
    ? { ...discovered, contextWindow: discovered.contextWindow ?? shipped.contextWindow, maxTokens: discovered.maxTokens ?? shipped.maxTokens }
    : discovered;
  const id = canonicalModelId(info);
  const builtinId = id === "default" ? withoutContextSuffix(info.resolvedModel || "") : id;
  const builtin = BUILTIN_ANTHROPIC_MODELS[builtinId];
  NATIVE_ROUTE_BY_ID.set(id, info.value);
  NATIVE_TOOL_CHANGES_BY_ID.set(id, builtin?.compat?.supportsMidConvoToolChanges === true);
  ADAPTIVE_THINKING_BY_ID.set(id, info.supportsAdaptiveThinking === true);
  return builtin ? fromBuiltin(info, id, builtin) : fallbackModel(info, id);
}

export const CLAUDE_CODE_MODELS: ClaudeCodeModel[] = FALLBACK_DISCOVERY.map(modelFromDiscovery);

/** Whether the provider lists this exact model id: a shipped catalog row, or an id the CLI reported
 * live (each discovery registers through {@link modelFromDiscovery}). No alias or fuzzy match. */
export function isClaudeCodeCatalogModel(model: string): boolean {
  const id = withoutContextSuffix(model);
  if (!id || id === "default") return false;
  return CLAUDE_CODE_MODELS.some((known) => known.id === id) || NATIVE_ROUTE_BY_ID.has(id);
}

export function nativeModel(model: string): string {
  const direct = NATIVE_ROUTE_BY_ID.get(model);
  if (direct) return direct;
  if (model === "default") return model;
  const canonical = canonicalRoute(model);
  return model.endsWith("[1m]") ? `${canonical}[1m]` : canonical;
}

function canonicalRoute(model: string): string {
  const withoutSuffix = withoutContextSuffix(model);
  return ALIASES[withoutSuffix] ?? withoutSuffix;
}

/** Whether Claude Code reports adaptive thinking for this model. Unknown models are assumed to support it. */
export function supportsAdaptiveThinking(model: string): boolean {
  const canonical = canonicalRoute(model);
  return ADAPTIVE_THINKING_BY_ID.get(model) ?? ADAPTIVE_THINKING_BY_ID.get(canonical) ?? true;
}

/** Whether Anthropic currently accepts native mid-conversation tool blocks for this route. */
export function supportsNativeToolChanges(model: string): boolean {
  const canonical = canonicalRoute(model);
  return (
    NATIVE_TOOL_CHANGES_BY_ID.get(model) ??
    NATIVE_TOOL_CHANGES_BY_ID.get(canonical) ??
    BUILTIN_ANTHROPIC_MODELS[canonical]?.compat?.supportsMidConvoToolChanges === true
  );
}

export function modelForDiscoveredRoute(route: string, label?: string): ClaudeCodeModel | undefined {
  const canonical = withoutContextSuffix(ALIASES[withoutContextSuffix(route)] ?? route);
  const known = CLAUDE_CODE_MODELS.find((model) => model.id === canonical);
  return known ? { ...known, name: label ? `${label} (Claude Code)` : known.name } : undefined;
}
