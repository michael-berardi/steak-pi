import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assertActiveModelIdentity, assertActiveModelSelector, isRetiredRoute, RetiredModelSelectionError, retiredRouteError } from "../retired-model-selection.ts";
import type { TaskClassRanking } from "../model-route-policy.ts";
import { NoChainRouteError, assertModelRoute, assertSubscriptionRequest, selectChainedWorkerStep, selectWorkerModel, selectWorkerThinking,
  workerChainFor, type ChainOptions, type WorkerRouteStep } from "../model-route-policy.ts";
import { routingConfig, routingConfigOrEmpty, routingConfigPath, routeKey } from "../routing-config.ts";
import { harnessOf, type DispatchInput, type HarnessId, type ModelSelection, type SubagentTaskInput } from "./types.ts";
import { activeTemporaryWorkerRoute, assertTemporaryFreeRequest, isTemporaryFreeModel, PREFERRED_FREE_PROFILE } from "../temporary-free-route.ts";
import { hasExplicitZeroPrice, isProvenFreeRoute } from "./provider-quota.ts";
import { isDshRoute } from "./dsh-routes.ts";
import { CLAUDE_CODE_ROUTES, admitClaudeCodeRoute, claudeCodeModelName, claudeCodeRouteModel, claudeCodeRouteOfProfile, claudeCodeServableModel } from "./claude-code-models.ts";
export { retiredRouteError } from "../retired-model-selection.ts";

type Model = NonNullable<ExtensionContext["model"]>;
type Registry = ExtensionContext["modelRegistry"];
type Thinking = NonNullable<ExtensionContext["thinkingLevel"]>;
export interface WorkerSelector { model?: string; profile?: string }
export interface WorkerProfile {
  id: string;
  model: string;
  thinking?: Thinking;
  workerDefault?: WorkerSelector;
  reviewerDefault?: WorkerSelector;
  /** Resolve the final automatic worker chain instead of this profile's head model.
   * Only operator-configured profiles declare it; explicit selectors never chain. */
  autoChain?: boolean;
  /** Legacy native-Pi reviewer-chain label: reviewer-role automatic defaults
   * resolve the same routine subscription chain as workers instead of freezing
   * on this profile's head expert model. It is a routing flag, NOT expert
   * sign-off; reviews still need the explicit expert or override route. */
  autoReviewChain?: boolean;
}
/** The only built-in profile is the neutral virtual temporary-free route; it names no model.
 * Every other worker profile is operator configuration (`workerProfiles` in routing.json)
 * or a harness manifest. Explicit model identities are unchanged. */
export const BUILTIN_WORKER_PROFILES: readonly WorkerProfile[] = [
  { id: PREFERRED_FREE_PROFILE, model: PREFERRED_FREE_PROFILE, thinking: "high" },
];
/** The operator's configured profiles (`workerProfiles`), after the built-in virtual route. */
export function configuredWorkerProfiles(): WorkerProfile[] {
  const profiles = new Map(BUILTIN_WORKER_PROFILES.map((profile) => [profile.id, { ...profile }]));
  for (const profile of routingConfig().workerProfiles ?? []) profiles.set(profile.id, { ...profile });
  return [...profiles.values()];
}
/** The configured profile whose head resolves the default text chain when an exhausted provider is left (`defaultChainProfile`). */
const defaultChainProfile = (): string | undefined => routingConfig().defaultChainProfile;
const PI_FAMILY_HARNESSES = new Set(["pi", "steak-pi"]);
const thinkingLevels = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

/** @deprecated Retired routes are operator configuration (`retiredModelPatterns`); use `isRetiredRoute`. */
export const RETIRED_ROUTE = { test: (route: string): boolean => isRetiredRoute(route) };

function selector(value: WorkerSelector, label: string): WorkerSelector {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    assertActiveModelSelector(value.model);
    assertActiveModelSelector(value.profile);
    for (const route of [value.model, value.profile]) {
      if (typeof route === "string" && isRetiredRoute(route)) throw new Error(`${label}: ${retiredRouteError(route)}`);
    }
  }
  return selectorShape(value, label);
}

function selectorShape(value: WorkerSelector, label: string): WorkerSelector {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be a model/profile selector.`);
  if (value.model !== undefined && value.profile !== undefined) throw new Error(`${label}: model and profile conflict; specify exactly one.`);
  for (const [key, field] of Object.entries(value)) {
    if (!["model", "profile"].includes(key) || typeof field !== "string" || !field.trim() || field !== field.trim() || field.length > 256) {
      throw new Error(`${label}: use one nonempty model or profile string (maximum 256 characters).`);
    }
  }
  if (!value.model && !value.profile) throw new Error(`${label} requires model or profile.`);
  return value;
}

export interface RoleDefaults { workerDefault?: WorkerSelector; reviewerDefault?: WorkerSelector }
/** Role metadata only; no launch args, credentials, or paid-route grants. */
export function loadRoleDefaults(path = routingConfigPath()): RoleDefaults {
  let config: any;
  try { config = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw new Error("USAP routing.json cannot be read or parsed"); }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("USAP routing.json requires an object");
  return Object.fromEntries(["workerDefault", "reviewerDefault"].filter(key => config[key] !== undefined)
    .map(key => [key, selector(config[key], `USAP routing.json ${key}`)]));
}

/** Read route metadata only. Never execute profile args, commands, or credentials.
 * A profile the operator retired or paused is left out, never an error: a manifest may keep one that is to come back,
 * and it must not stop a dispatch that names another route. Selecting it is still refused ({@link retiredWorkerProfile}). */
export function loadWorkerProfiles(directory = join(homedir(), ".config", "ultraterm", "harnesses"), onRetired?: (id: string, error: RetiredModelSelectionError) => void): WorkerProfile[] {
  const profiles = new Map(configuredWorkerProfiles().map((profile) => [profile.id, { ...profile }]));
  const retired = new Set(routingConfig().retiredProfiles ?? []);
  let files: string[];
  try { files = readdirSync(directory).filter((name) => !name.startsWith(".") && name.endsWith(".json")).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return [...profiles.values()]; throw new Error("USAP profile catalog cannot be read."); }
  const seen = new Set<string>();
  for (const file of files) {
    let manifest: { id?: string; executable?: string; profiles?: Array<{ id?: string; name?: string; args?: string[]; workerDefault?: WorkerSelector; reviewerDefault?: WorkerSelector }> };
    try { manifest = JSON.parse(readFileSync(join(directory, file), "utf8")); }
    catch { throw new Error(`USAP cannot parse harness metadata ${file}; repair the catalog before dispatch.`); }
    if (typeof manifest.id !== "string" || !Array.isArray(manifest.profiles)) continue;
    // Other terminal harnesses (Claude Code, Gemini CLI, ...) share this catalog
    // directory with their own model names. They are never USAP worker routes,
    // so a foreign `--model NAME` must not make every dispatch fail.
    const executable = typeof manifest.executable === "string" ? basename(manifest.executable) : "";
    const piFamily = PI_FAMILY_HARNESSES.has(manifest.id) || PI_FAMILY_HARNESSES.has(executable);
    for (const entry of manifest.profiles) {
      if (manifest.id === "steak-pi" && typeof entry.id === "string" && retired.has(entry.id)) continue;
      if (typeof entry.id !== "string") continue;
      // Checked before any CLI-only or foreign-harness skip, so a retired route cannot hide there.
      try { assertActiveProfile(manifest.id, entry); }
      catch (error) {
        if (!(error instanceof RetiredModelSelectionError)) throw error;
        // A configured profile of the same id must not stand in for the retired one.
        profiles.delete(`${manifest.id}/${entry.id}`);
        onRetired?.(`${manifest.id}/${entry.id}`, error);
        continue;
      }
      if (!Array.isArray(entry.args)) continue;
      const modelFlags = entry.args.filter((arg) => arg === "--model");
      if (modelFlags.length === 0) continue; // CLI-only profiles are not native model routes.
      if (modelFlags.length !== 1) throw new Error(`Ambiguous model route in profile ${manifest.id}/${entry.id}.`);
      const model = entry.args[entry.args.indexOf("--model") + 1];
      if (typeof model !== "string" || !model.includes("/")) {
        if (!piFamily) continue;
        throw new Error(`Profile ${manifest.id}/${entry.id} needs a provider/model route.`);
      }
      const id = `${manifest.id}/${entry.id}`;
      if (seen.has(id)) throw new Error(`Duplicate USAP profile ${id}.`);
      seen.add(id);
      const thinking = entry.args[entry.args.indexOf("--thinking") + 1];
      const previous = profiles.get(id);
      const inherited = previous?.model === model ? previous : {};
      profiles.set(id, {
        ...inherited, id, model,
        ...(entry.args.includes("--thinking") ? { thinking: thinkingLevels.has(thinking) ? thinking as Thinking : undefined } : {}),
        // A retired default is refused when it is used, like any other selection.
        ...(entry.workerDefault !== undefined ? { workerDefault: selectorShape(entry.workerDefault, `${id}.workerDefault`) } : {}),
        ...(entry.reviewerDefault !== undefined ? { reviewerDefault: selectorShape(entry.reviewerDefault, `${id}.reviewerDefault`) } : {}),
      });
    }
  }
  return [...profiles.values()];
}

function assertActiveProfile(harness: string, entry: { id?: string; name?: string; args?: string[] }): void {
  assertActiveModelSelector(entry.id);
  assertActiveModelSelector(entry.name);
  assertActiveModelSelector(`${harness}/${entry.id}`);
  if (!Array.isArray(entry.args)) return;
  for (const [index, arg] of entry.args.entries()) {
    if (arg === "--model") assertActiveModelSelector(entry.args[index + 1]);
    if (typeof arg === "string" && arg.startsWith("--model=")) assertActiveModelSelector(arg.slice("--model=".length));
  }
}

/** Why a listed profile cannot be selected, when the operator retired what it names. */
export function retiredWorkerProfile(id: string, directory?: string): RetiredModelSelectionError | undefined {
  let found: RetiredModelSelectionError | undefined;
  loadWorkerProfiles(directory, (listed, error) => { if (listed === id || (!id.includes("/") && listed === `steak-pi/${id}`)) found = error; });
  return found;
}

/** The loaded profile ids closest to a missing one, for the not-found message. */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

function nearestProfileIds(id: string, ids: readonly string[], limit = 5): string[] {
  const tail = (value: string) => value.slice(value.lastIndexOf("/") + 1).toLowerCase();
  return [...new Set(ids)].map((candidate) => ({ candidate, score: editDistance(tail(id), tail(candidate)) }))
    .sort((a, b) => a.score - b.score || a.candidate.localeCompare(b.candidate)).slice(0, limit).map((item) => item.candidate);
}

export { CLAUDE_CODE_OPUS_MODEL, CLAUDE_CODE_SONNET_MODEL, CLAUDE_CODE_HAIKU_MODEL, CLAUDE_CODE_FABLE_MODEL, CLAUDE_CODE_MODEL, CLAUDE_CODE_EFFORTS, CLAUDE_CODE_DEFAULT_EFFORT,
  CLAUDE_CODE_OPUS_ROUTE, CLAUDE_CODE_SONNET_ROUTE, CLAUDE_CODE_HAIKU_ROUTE, CLAUDE_CODE_FABLE_ROUTE, CLAUDE_CODE_ROUTE, CLAUDE_CODE_ROUTES,
  claudeCodeModelOf, claudeCodeModelName, claudeCodeRouteModel, claudeCodeRouteOfProfile, claudeCodeRouteRefusal, claudeCodeServableModel,
  admitClaudeCodeRoute, claudeFallbackTier, defaultClaudeCodeRoute, resolveClaudeCodeSelection,
  ClaudeCodeEffortError, isClaudeCodeEffort, resolveClaudeCodeEffort, resolveClaudeCodeEffortDetail,
  assertClaudeCodeImageAdmission, type ClaudeCodeEffort, type ClaudeCodeEffortSource, type ResolvedClaudeCodeEffort, type ClaudeCodeModel, type ClaudeCodeFallbackRoute, type ClaudeFallbackTier,
  type ClaudeCodeRouteAdmission, type ClaudeCodeRouteProfile, type ClaudeCodeRouteSource } from "./claude-code-models.ts";

function route(model: Model): string { return `${model.provider}/${model.id}`; }

/** Free-route metadata for ranking only: the operator listed the route as free and the registry price is explicitly
 * zero, or it is a temporary free route (zero-price by its wire guard). Never a model name. */
function isFreeWorkerModel(model: Model, temporaryRoute: string | undefined, harness: HarnessId | undefined): true | undefined {
  // A proven free route: operator-listed, explicitly zero registry price and an all-zero raw models.json row.
  if (isProvenFreeRoute(model)) return true;
  // A temporary free route is free only while the operator's temporary route names exactly it, and never on the
  // steak-dsh harness, whose wire carries no zero-price guard.
  if (harness !== "steak-dsh" && temporaryRoute === route(model) && hasExplicitZeroPrice(model)) return true;
  // Unknown, not paid: the ranker then falls back to zero-cost evidence.
  return undefined;
}

/**
 * The native Pi registry serves Pi providers only. A `claude-code/<model>` route is a subscription
 * route the Claude Code adapter serves, so it is admitted from its three sources before any registry
 * lookup and refused with that admission's own words: the old hard-coded list of pinned ids could
 * mislabel a served route as registry-unavailable. A route that is admitted here still cannot run on
 * this selector; the caller must let the claude-code harness serve it.
 */
function assertNotClaudeSubscriptionRoute(key: string, profiles: readonly WorkerProfile[]): void {
  if (claudeCodeRouteModel(key) === undefined) return;
  const admission = admitClaudeCodeRoute(key, profiles);
  if (admission === undefined) return; // Not reachable: the shape check above owns the route.
  if ("refused" in admission) throw new Error(admission.refused);
  const name = claudeCodeModelName(admission.model);
  throw new Error(`USAP model ${key} is the ${name} Claude Code subscription route; name harness claude-code (or omit the harness) so the claude-code adapter serves it. The native Pi registry cannot serve it, so no run was started and no fallback was selected.`);
}

/**
 * The exact accepted form for a model selector the registry cannot serve, from the same profiles and registry
 * the validator uses: a profile id given as `model` is named as a profile, and a short alias or a near miss
 * names the closest exact registry route. Empty when nothing is close.
 */
export function modelSelectorSuggestion(key: string, registry: Registry, profiles: readonly WorkerProfile[] = []): string {
  const lower = key.toLowerCase();
  const tailOf = (value: string) => value.slice(value.lastIndexOf("/") + 1).toLowerCase();
  const profileMatches = profiles.filter((p) => p.id.toLowerCase() === lower || (!key.includes("/") && tailOf(p.id) === lower));
  if (profileMatches.length === 1) return ` ${JSON.stringify(key)} is a profile, not a model; pass profile: ${JSON.stringify(profileMatches[0].id)}.`;
  if (profileMatches.length > 1) return ` ${JSON.stringify(key)} names more than one profile; pass profile as one of ${profileMatches.map((p) => JSON.stringify(p.id)).join(", ")}.`;
  let catalog: readonly Model[] = [];
  try { catalog = registry.getAll?.() ?? registry.getAvailable(); } catch { return ""; }
  const routes = [...new Set(catalog.map(route))];
  const tail = tailOf(key);
  const exact = routes.filter((candidate) => candidate.toLowerCase() === lower || tailOf(candidate) === tail);
  if (exact.length === 1) return ` Did you mean model: ${JSON.stringify(exact[0])}?`;
  if (exact.length > 1) return ` Did you mean one of model: ${exact.slice(0, 5).map((value) => JSON.stringify(value)).join(", ")}?`;
  const limit = Math.max(2, Math.floor(tail.length / 3));
  const near = nearestProfileIds(key, routes, 3).filter((candidate) => editDistance(tail, tailOf(candidate)) <= limit);
  return near.length > 0 ? ` Did you mean model: ${JSON.stringify(near[0])}?` : "";
}

function findModel(key: string, registry: Registry, profiles: readonly WorkerProfile[] = []): Model {
  assertActiveModelSelector(key);
  const slash = key.indexOf("/");
  if (slash < 1 || slash === key.length - 1) throw new Error(`USAP model must use the exact provider/model form.${modelSelectorSuggestion(key, registry, profiles)}`);
  if (isDshRoute(key)) {
    throw new Error(`USAP model ${key} is a steak-dsh harness route; name harness steak-dsh (or omit the harness) so the steak-dsh adapter serves it. The native Pi registry cannot serve it, so no run was started and no fallback was selected.`);
  }
  assertNotClaudeSubscriptionRoute(key, profiles);
  const model = registry.find(key.slice(0, slash), key.slice(slash + 1));
  if (model) assertActiveModelIdentity(model);
  if (!model || route(model) !== key) throw new Error(`USAP model ${key} is unavailable. Choose an exact model from the authenticated registry; no fallback was selected.${modelSelectorSuggestion(key, registry, profiles)}`);
  return model;
}

/** Fail closed if explicit routing ever loses its provenance. */
export function assertWorkerSelectionOverride(input: WorkerSelector, selection: ModelSelection): void {
  if ((input.model !== undefined || input.profile !== undefined) && selection.source !== "override") {
    throw new Error("USAP model/profile: explicit selection must produce source override; no fallback was selected.");
  }
}

export function resolveWorkerSelection(
  parent: Model,
  inheritedThinking: ExtensionContext["thinkingLevel"],
  input: Pick<DispatchInput, "model" | "profile" | "tasks" | "thinking" | "thinkingReason" | "requireImages" | "harness">,
  registry: Registry,
  profiles: readonly WorkerProfile[] = loadWorkerProfiles(),
  parentProfileId = process.env.ULTRATERM_HARNESS_PROFILE,
  options: ChainOptions = {},
  roleDefaults?: RoleDefaults,
): { model: Model; thinkingLevel: Thinking; selection: ModelSelection; alternates?: ClassAlternate[] } {
  // The native Pi registry stream adapters cannot serve foreign harnesses.
  // Claude Code dispatch must branch to its explicit CLI route before selection;
  // fail closed here so no caller can route it through the registry by accident.
  if (input.harness === "claude-code") {
    throw new Error("USAP harness claude-code does not resolve through the native Pi registry; dispatch the explicit CLI route instead.");
  }
  if (input.harness === "steak-dsh") {
    throw new Error("USAP harness steak-dsh does not resolve through the native Pi registry; dispatch the exact steak-dsh/<provider>/<model-id> route instead.");
  }
  // Capture caller intent once, before consulting task/profile/registry objects.
  const requested: WorkerSelector = { model: input.model, profile: input.profile };
  assertActiveModelSelector(requested.model);
  assertActiveModelSelector(requested.profile);
  assertModelRoute(parent);
  for (const task of input.tasks) {
    if ("model" in task) assertActiveModelSelector(task.model);
    if ("profile" in task) assertActiveModelSelector(task.profile);
  }
  if (input.tasks.some((task) => "model" in task || "profile" in task)) {
    throw new Error("USAP model/profile selection is run-level only; split different routes into separate runs.");
  }
  if (input.requireImages !== undefined && typeof input.requireImages !== "boolean") throw new Error("requireImages must be a boolean.");
  const explicit = requested.model !== undefined || requested.profile !== undefined;
  const parentKey = route(parent);
  const profileById = (id: string): WorkerProfile => {
    assertActiveModelSelector(id);
    const matches = profiles.filter((p) => p.id === id || (!id.includes("/") && p.id === `steak-pi/${id}`));
    if (matches.length === 0) {
      const refused = retiredWorkerProfile(id);
      if (refused) throw refused;
      const near = nearestProfileIds(id, profiles.map((p) => p.id));
      throw new Error(`USAP profile ${id} is unavailable: not found in the loaded worker profiles${near.length > 0 ? ` (nearest available ids: ${near.join(", ")})` : " (none are loaded)"}; use its harness/profile identity.`);
    }
    if (matches.length > 1) throw new Error(`USAP profile ${id} is ambiguous: it matches ${matches.map((p) => p.id).join(", ")}; use its harness/profile identity.`);
    const claude = claudeCodeRouteOfProfile(id, profiles);
    if (claude) {
      throw new Error("route" in claude
        ? `USAP profile ${id} runs the Claude Code subscription route ${claude.route}, which is not a native Pi route; name model ${claude.route} (or harness claude-code) instead.`
        : claude.refused);
    }
    assertActiveModelSelector(matches[0].id);
    assertActiveModelSelector(matches[0].model);
    if (matches[0].id === PREFERRED_FREE_PROFILE && matches[0].model !== PREFERRED_FREE_PROFILE) {
      throw new Error("USAP approved free profile identity cannot be overridden by manifest metadata.");
    }
    return matches[0];
  };
  const parents = profiles.filter((p) => p.model === parentKey);
  const namedParent = parentProfileId && profiles.find((p) => p.id === parentProfileId || p.id === `${process.env.ULTRATERM_HARNESS_ID ?? process.env.ULTRATERM_HARNESS ?? "steak-pi"}/${parentProfileId}`);
  // A /model change must not inherit defaults belonging to a stale launch profile.
  const parentProfile = namedParent && namedParent.model === parentKey ? namedParent : parents.length === 1 ? parents[0] : undefined;
  const review = input.tasks.some((task) => task.role === "reviewer");
  // A configured task class steers an implicit text wave: its chain is walked first with the default chain's
  // own checks (authentication, catalog, spendability, quota veto, `onlyWhen`). When no step can launch the
  // normal route below resolves exactly as it would without a class.
  const classWalk = options.taskClass && !explicit && !review && input.requireImages !== true && !input.harness ? options.taskClass : undefined;
  const classUsable = classWalk?.steps.filter((entry) => entry.blocked === undefined) ?? [];
  type ClassUsable = (typeof classUsable)[number];
  /** Launchable steps with their models, ranked on evidence when the walk carries a ranker; chain order otherwise. */
  let classHit: { model: Model; index: number; entry: ClassUsable; ordered: Array<{ entry: ClassUsable; model: Model }> } | undefined;
  let classRanking: TaskClassRanking | undefined;
  if (classWalk && classUsable.length > 0) {
    // Every step that passes the default chain's own checks, in chain order: pick the first, drop it and the
    // ineligible steps before it, repeat. Ranking then reorders only these.
    const launchable: Array<{ entry: ClassUsable; model: Model }> = [];
    let rest = classUsable;
    while (rest.length > 0) {
      try {
        const picked = selectChainedWorkerStep(registry, rest.map((entry) => entry.step), { ...options, requireImages: false });
        // Match the harness too: a class may chain both `p/m` and `steak-dsh/p/m` as two routes.
        const at = rest.findIndex((entry) => entry.step.provider === picked.step.provider && entry.step.id === picked.step.id
          && (entry.step.harness ?? "pi") === (picked.step.harness ?? "pi"));
        launchable.push({ entry: rest[at], model: picked.model });
        rest = rest.slice(at + 1);
      } catch (error) {
        if (!(error instanceof NoChainRouteError)) throw error;
        break;
      }
    }
    // A candidate is (harness, model route): each carries the runner that would serve it, so the decision and its
    // receipt name the harness the evidence chose. The entry string stays the ranking key.
    let temporaryFreeRoute: string | undefined;
    try { const active = activeTemporaryWorkerRoute(); temporaryFreeRoute = active === undefined ? undefined : `${active.provider}/${active.model}`; } catch { temporaryFreeRoute = undefined; }
    classRanking = launchable.length > 0 ? classWalk.rank?.(launchable.map((item) => ({ entry: item.entry.entry, route: routeKey(item.entry.step), harness: harnessOf(item.entry.step.harness), free: isFreeWorkerModel(item.model, temporaryFreeRoute, harnessOf(item.entry.step.harness)) }))) : undefined;
    const ordered = classRanking
      ? classRanking.order.flatMap((entry) => launchable.filter((item) => item.entry.entry === entry))
      : launchable;
    if (ordered.length > 0) classHit = { model: ordered[0].model, index: classUsable.indexOf(ordered[0].entry), entry: ordered[0].entry, ordered };
  }
  // An implicit dispatch whose profile default landed on an exhausted provider re-resolves the
  // configured default text chain (`textWorkerChain`) with that provider skipped. An explicit selector
  // never takes this path, and neither do reviewer waves. An image wave takes it over `multimodalWorkerChain`.
  const forceChain = options.forceDefaultChain === true && !explicit && !review;
  // Only ordinary implicit text workers observe the temporary preference;
  // explicit model/profile/harness and all review/image gates remain exact.
  const temporary = !explicit && !review && !forceChain && !input.harness && !input.requireImages ? activeTemporaryWorkerRoute() : undefined;
  const defaults = explicit || temporary || forceChain ? {} : roleDefaults ?? loadRoleDefaults();
  const chainProfile = forceChain ? defaultChainProfile() : undefined;
  const configured = temporary ? { profile: PREFERRED_FREE_PROFILE } : forceChain ? (chainProfile ? { profile: chainProfile } : undefined) : review ? defaults.reviewerDefault ?? parentProfile?.reviewerDefault ?? parentProfile?.workerDefault : defaults.workerDefault ?? parentProfile?.workerDefault;
  const chosen = explicit ? selector({ ...(requested.model !== undefined ? { model: requested.model } : {}), ...(requested.profile !== undefined ? { profile: requested.profile } : {}) }, "USAP selection") : configured ? selector(configured, "USAP profile default") : undefined;
  const profile = classHit
    ? classHit.entry.profile !== undefined ? profiles.find((candidate) => candidate.id === classHit.entry.profile) : undefined
    : forceChain
      ? (chainProfile ? profiles.find((candidate) => candidate.id === chainProfile) ?? configuredWorkerProfiles().find((candidate) => candidate.id === chainProfile) : undefined)
      : chosen?.profile ? profileById(chosen.profile) : undefined;
  // Automatic defaults resolve the final chain; an explicit selector stays exact.
  const automatic = classHit !== undefined || forceChain || (!explicit && (chosen === undefined || (chosen.model === undefined && (profile?.autoChain === true || (review && profile?.autoReviewChain === true)))));
  // Explicit native Pi reviewer waves retain configured role metadata. Implicit
  // all-reviewer waves are admitted separately by the official Claude boundary.
  const headRoute = (key: string | undefined) => {
    const slash = key?.indexOf("/") ?? -1;
    return key && slash > 0 ? { provider: key.slice(0, slash), id: key.slice(slash + 1) } : undefined;
  };
  const chainImages = input.requireImages === true;
  // Chains are resolved only for automatic selections, so an explicit selector never needs
  // (or fails on) a configured chain. A reviewer wave whose profile head keeps no chain of its
  // own leads with the operator's `reviewerChainHead`, when one is configured.
  const resolveChain = (): readonly WorkerRouteStep[] => {
    if (classHit) return classHit.ordered.map((item) => item.entry.step);
    if (forceChain) return workerChainFor(undefined, chainImages);
    const head = headRoute(profile?.model);
    const config = routingConfig();
    const ownHead = head !== undefined && (config.tokenPlanChainHeads ?? []).some((entry) => entry.head.provider === head.provider && entry.head.id === head.id);
    return review && config.reviewerChainHead && !ownHead
      ? workerChainFor(config.reviewerChainHead, chainImages)
      : workerChainFor(head, chainImages);
  };
  const chain = automatic ? resolveChain() : [];
  const key = automatic ? undefined : profile?.model ?? chosen?.model;
  const chained = automatic && !classHit ? selectChainedWorkerStep(registry, chain, { ...options, requireImages: input.requireImages === true }) : undefined;
  const model = classHit ? classHit.model : chained ? chained.model
    : key ? findModel(key, registry, profiles)
    : selectWorkerModel(parent, input.tasks.map((task) => task.role), registry, options);
  // The winning step's harness rides the selection: a harness-qualified class or chain step sets the
  // run's harness, while the model stays the inner registry route.
  const winningStep: WorkerRouteStep | undefined = classHit ? classHit.entry.step : chained?.step;
  const harness: HarnessId = winningStep?.harness === "steak-dsh" ? "steak-dsh" : input.harness === "agy" ? "agy" : "pi";
  assertSubscriptionRequest(model, registry.isUsingOAuth(model));
  // Selection is not dispatch: lazy official proof is fetched at the call boundary.
  if (isTemporaryFreeModel(model)) assertTemporaryFreeRequest(model, undefined, undefined, false);
  // Authentication and dispatch membership consult the published catalog, never the
  // curated picker snapshot: an operator can still dispatch an authenticated route
  // that is deliberately not a picker choice (an ordered chain step).
  const dispatchCatalog = registry.getAll?.() ?? registry.getAvailable();
  if (!registry.hasConfiguredAuth(model) || !dispatchCatalog.some((candidate) => route(candidate) === route(model))) {
    throw new Error(`USAP model ${route(model)} is not available with configured authentication. Authenticate that provider in Pi; no fallback was selected.`);
  }
  if (!model.input?.includes("text") || typeof registry.getProvider(model.provider)?.streamSimple !== "function") {
    throw new Error(`USAP model ${route(model)} needs a native text/tool streaming adapter.`);
  }
  const images = model.input.includes("image");
  if (model.api === "pi-virtual" && (model.provider !== "steak-pi" || model.id !== "preferred-free")) throw new Error("USAP virtual worker route is not approved.");
  if (input.requireImages && !images) throw new Error(`USAP model ${route(model)} does not advertise image input. Select an authenticated vision model for image inspection; no fallback was selected.`);
  const thinkingLevel = selectWorkerThinking(model, profile?.thinking ?? inheritedThinking, input.thinking, input.thinkingReason);
  const result: { model: Model; thinkingLevel: Thinking; selection: ModelSelection; alternates?: ClassAlternate[] } = {
    model, thinkingLevel,
    selection: {
      provider: model.provider, modelId: model.id,
      ...(profile ? { profile: profile.id } : {}),
      ...(parentProfile ? { parentProfile: parentProfile.id } : {}),
      source: explicit ? "override" : automatic ? "chain" : configured ? "profile-default" : "legacy-default",
      ...(classWalk ? { taskClass: {
        name: classWalk.name,
        outcome: classHit ? "served" as const : "fallback" as const,
        reason: classHit ? `step ${classHit.index + 1} of ${classUsable.length} (${classHit.entry.entry}) launched`
          : classRanking && classRanking.excluded.length > 0 ? `every launchable step of the class chain is held out (${classRanking.excluded.map((item) => `${item.entry}: ${item.cause}`).join(" | ")})`
          : "no step of the class chain could launch",
        ...(classHit ? { step: classHit.entry.entry } : {}),
        ...(classRanking ? { decision: classRanking.decision } : {}),
        ...(classWalk.requiresTestGate ? { requiresTestGate: true } : {}),
        ...(classWalk.note ? { note: classWalk.note } : {}),
      } } : {}),
      // Ordered automatic routes, so a receipt shows the chain that produced the run (harness-qualified verbatim).
      ...(automatic ? { chainRoutes: chain.map((step) => routeKey(step)) } : {}),
      harness,
      images, tools: true,
    },
  };
  assertWorkerSelectionOverride(requested, result.selection);
  // The remaining launchable routes behind the winner, resolved now: a mid-run quota, 5xx, or content-filter
  // refusal (or an empty classed reply after its one retry) moves to the next of these in place without a new
  // dispatch, preserving the worker's session history. Routes whose profile runs an `ensure` hook are excluded
  // because that hook only wraps the route the run started on. Explicit routes (`source === "override"`) have
  // `automatic === false` and stay strictly fail-closed with no alternates. A steak-dsh winner keeps no per-task
  // alternates (its failover is wave-level), and a steak-dsh step is never a Pi alternate.
  const configuredProfiles = routingConfigOrEmpty().workerProfiles ?? [];
  const hookedIds = new Set(configuredProfiles.filter((candidate) => candidate.ensure !== undefined).map((candidate) => candidate.id));
  const hookedModels = new Set(configuredProfiles.filter((candidate) => candidate.ensure !== undefined).map((candidate) => candidate.model));
  if (classHit && classHit.entry.step.harness !== "steak-dsh") {
    const alternates = classHit.ordered.slice(1).flatMap((item): ClassAlternate[] => {
      if (item.entry.step.harness === "steak-dsh") return [];
      if (item.entry.profile !== undefined && hookedIds.has(item.entry.profile)) return [];
      try {
        const level = selectWorkerThinking(item.model, profiles.find((candidate) => candidate.id === item.entry.profile)?.thinking ?? inheritedThinking, input.thinking, input.thinkingReason);
        return [{ entry: item.entry.entry, model: item.model, thinkingLevel: level, step: item.entry.step, ...(item.entry.profile ? { profile: item.entry.profile } : {}) }];
      } catch { return []; }
    });
    if (alternates.length > 0) result.alternates = alternates;
  } else if (automatic && !classHit && harness !== "steak-dsh" && chained !== undefined) {
    const winnerIndex = chain.findIndex((step) => step.provider === chained.step.provider && step.id === chained.step.id
      && (step.harness ?? "pi") === (chained.step.harness ?? "pi"));
    const alternates: ClassAlternate[] = [];
    const seenRoutes = new Set<string>([route(model)]);
    let rest: readonly WorkerRouteStep[] = winnerIndex >= 0 ? chain.slice(winnerIndex + 1) : [];
    while (rest.length > 0) {
      let picked: { step: WorkerRouteStep; model: Model };
      try {
        picked = selectChainedWorkerStep(registry, rest, { ...options, requireImages: input.requireImages === true });
      } catch (error) {
        if (!(error instanceof NoChainRouteError)) throw error;
        break;
      }
      const at = rest.findIndex((step) => step.provider === picked.step.provider && step.id === picked.step.id
        && (step.harness ?? "pi") === (picked.step.harness ?? "pi"));
      rest = at >= 0 ? rest.slice(at + 1) : [];
      if (picked.step.harness === "steak-dsh") continue;
      const pickedRoute = route(picked.model);
      if (seenRoutes.has(pickedRoute)) continue;
      if (hookedModels.has(pickedRoute)) continue;
      seenRoutes.add(pickedRoute);
      try {
        const matchedProfile = profiles.find((candidate) => candidate.model === pickedRoute);
        const level = selectWorkerThinking(picked.model, matchedProfile?.thinking ?? inheritedThinking, input.thinking, input.thinkingReason);
        alternates.push({ entry: pickedRoute, model: picked.model, thinkingLevel: level, step: picked.step, ...(matchedProfile ? { profile: matchedProfile.id } : {}) });
      } catch { /* skip route whose thinking level is invalid for this request */ }
    }
    if (alternates.length > 0) result.alternates = alternates;
  }
  return result;
}

/** A ranked class or chain route behind the winner, resolved at dispatch for a per-task failover. */
export interface ClassAlternate { entry: string; model: Model; thinkingLevel: Thinking; profile?: string; step?: WorkerRouteStep }
