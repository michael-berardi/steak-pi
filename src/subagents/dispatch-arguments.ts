/**
 * Repairs the harmless mistakes models make in a dispatch call, before the host schema check, so a refusal never
 * costs a model request when the intent is unambiguous. Nothing here grants a permission, picks a route the caller
 * did not name, or changes a safety check: whatever cannot be repaired is left for the normal refusal, or refused
 * here with the exact change to make. A readPaths entry naming a file is the one grant wider than what was written
 * (its folder, under the same rules; see read-paths.ts). Every repair that drops or moves something the caller
 * wrote is reported in the result (`notes`); placeholder values of optional fields are simply not given.
 */
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { claudeCodeProfileName } from "./claude-code-models.ts";
import { isRetiredModelSelector, isRetiredRoute, retiredRouteError, RetiredModelSelectionError } from "../retired-model-selection.ts";

/** A named refusal of a repairable-looking call; the message says what to change. */
export class DispatchArgumentError extends TypeError {
  constructor(name: string, message: string) {
    super(`${name}: ${message}`);
    this.name = name;
  }
}

export interface DispatchFields { run: readonly string[]; task: readonly string[] }
export interface Repaired<T = unknown> { args: T; notes: string[] }

type Obj = Record<string, unknown>;
const REQUIRED = new Set(["goal", "tasks", "label", "task"]);
const PERMISSIONS = new Set(["mayEdit", "allowBash", "ownedPaths"]);
/** Unknown names (folded) that carry no instruction, restriction, ordering or place. Only these may be dropped. */
const IGNORABLE = new Set(["priority", "description", "id", "name", "title", "timeout", "timeoutseconds", "tags", "color", "emoji"]);
const IN_TASK = "put that text in task (or goal/constraints)";
/** What to write instead of the unknown names (folded) models commonly use. */
const ADVICE: ReadonlyArray<readonly [readonly string[], string]> = [
  [["cwd", "workdir", "workingdirectory", "directory", "dir", "repo", "repository", "worktree", "provider"],
    'workers run in this session\'s directory and a route is one "provider/model" string in model'],
  [["dependencies", "dependency", "after", "needs", "requires", "blockedby", "waitfor"], "use dependsOn"],
  [["readonly"], "set mayEdit: false (and omit allowBash)"],
  [["forbiddenpaths", "excludepaths", "excludedpaths", "deniedpaths"], "list what it may write in ownedPaths and state the restriction in task"],
  [["instructions", "instruction", "prompt", "context", "notes", "description"], IN_TASK],
];
const PLACEHOLDERS = new Set(["", "omit", "auto", "none", "null"]);
/** Unknown text longer than this is instructions the worker would never see, not a stray field. */
const IGNORABLE_TEXT_LIMIT = 200;

const isObject = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);
const isPlaceholder = (value: unknown): boolean => value === null || value === undefined
  || (typeof value === "string" && PLACEHOLDERS.has(value.trim().toLowerCase()));
const fold = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "");
const shown = (value: unknown) => {
  const text = (typeof value === "string" ? value : JSON.stringify(value) ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ");
  return JSON.stringify(text.length > 60 ? `${text.slice(0, 57)}...` : text);
};

/** Drop optional fields that carry a placeholder, and placeholder entries inside optional lists. */
function dropPlaceholders(source: Obj, labels: ReadonlySet<string>): Obj {
  const out: Obj = {};
  for (const [key, value] of Object.entries(source)) {
    if (REQUIRED.has(key)) { out[key] = value; continue; }
    if (isPlaceholder(value)) continue;
    if (key === "forkFrom" && isObject(value) && isPlaceholder(value.runId)) continue;
    if (Array.isArray(value)) {
      // A writable path may really be called "auto" or "none", so only blank entries leave those lists.
      const kept = value.filter((entry) => key === "readPaths" || key === "dependsOn"
        ? !isPlaceholder(entry) || (typeof entry === "string" && labels.has(entry))
        : !(entry === null || (typeof entry === "string" && entry.trim() === "")));
      out[key] = kept.length === value.length ? value : kept;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** An unknown field: only a harmless name with a short plain value is dropped (and reported); the rest is refused. */
function unknownField(where: string, key: string, value: unknown, known: readonly string[], notes: string[]): void {
  const name = `${where}${key.replace(/[^\w.-]/g, "?").slice(0, 40)}`;
  const near = known.find((field) => fold(field) === fold(key));
  if (near) throw new DispatchArgumentError("UnknownField", `${name} is not a field; did you mean ${near}? Nothing was launched.`);
  const long = typeof value === "string" && value.length > IGNORABLE_TEXT_LIMIT;
  if (IGNORABLE.has(fold(key)) && !long && (value === null || typeof value !== "object")) {
    notes.push(`ignored unknown field ${name}`);
    return;
  }
  const advice = ADVICE.find(([names]) => names.includes(fold(key)))?.[1] ?? (long ? IN_TASK : `remove it, or ${IN_TASK}`);
  throw new DispatchArgumentError("UnknownField", `${name} is not a field, so no worker would read or obey it: ${advice}. Nothing was launched.`);
}

/** Per-task run settings move to the run when every task ends up with the same value; else one message says how to split. */
function liftRunFields(root: Obj, tasks: Obj[], fields: DispatchFields, notes: string[]): void {
  const misplaced = fields.run.filter((key) => !fields.task.includes(key) && !REQUIRED.has(key) && tasks.some((task) => key in task));
  if (misplaced.length === 0) return;
  // Reasons only explain a choice, so differing wording never forces a split.
  const reason = (key: string) => key === "thinkingReason" || key === "routeReason";
  // A task that does not name it gets the run's value, or none: lifting must not hand it another task's.
  const values = (key: string) => [...new Set([...(key in root ? [root[key]] : []), ...tasks.map((task) => key in task ? task[key] : root[key])].map((value) => JSON.stringify(value)))];
  const split = misplaced.filter((key) => !reason(key) && values(key).length > 1);
  if (split.length > 0) {
    const groups = new Map<string, string[]>();
    for (const [index, task] of tasks.entries()) {
      const settings = split.map((key) => {
        const value = key in task ? task[key] : root[key];
        return value === undefined ? `${key} omitted` : `${key}=${shown(value)}`;
      }).join(", ");
      const group = groups.get(settings) ?? [];
      group.push(typeof task.label === "string" ? shown(task.label) : `tasks[${index}]`);
      groups.set(settings, group);
    }
    const calls = [...groups].map(([settings, labels], index) => `call ${index + 1}: ${settings} with tasks ${labels.join(", ")}`);
    throw new DispatchArgumentError("RunLevelField", `${split.join(", ")} ${split.length === 1 ? "is" : "are"} set once per run, not per task, and these differ. Make ${groups.size === 1 ? "one call with one value" : `${groups.size} separate calls`} (field at the top level, not in tasks; dependsOn cannot cross calls): ${calls.join("; ")}. Nothing was launched.`);
  }
  for (const key of misplaced) {
    if (!(key in root)) root[key] = tasks.find((task) => key in task)![key];
    for (const task of tasks) delete task[key];
    notes.push(`${key} moved from tasks to the run`);
  }
}

/** Task settings written on the run: read grants and labels of work move down; permissions never do. */
function pushTaskFields(root: Obj, tasks: Obj[], fields: DispatchFields, notes: string[]): void {
  for (const key of fields.task) {
    if (!(key in root) || fields.run.includes(key) || REQUIRED.has(key)) continue;
    const value = root[key];
    delete root[key];
    if (value === false && PERMISSIONS.has(key)) {
      const granted = tasks.filter((task) => task[key] !== undefined && task[key] !== false);
      if (granted.length > 0) {
        throw new DispatchArgumentError("TaskLevelField", `${key}: false on the run contradicts ${key}: true on tasks ${granted.map((task) => shown(task.label)).join(", ")}; permissions are per task, so remove one of the two. Nothing was launched.`);
      }
    }
    if (value === false || (Array.isArray(value) && value.length === 0)) continue;
    if (PERMISSIONS.has(key)) {
      throw new DispatchArgumentError("TaskLevelField", `${key} is a per-task permission; set it on each task that needs it, not on the run. Nothing was launched.`);
    }
    if (key !== "role" && key !== "taskClass" && key !== "readPaths" && key !== "reviewRevision") {
      notes.push(`ignored ${key} on the run (it is a task field)`);
      continue;
    }
    const takers = tasks.filter((task) => !(key in task)
      && (key !== "readPaths" || task.mayEdit !== true)
      && (key !== "reviewRevision" || task.role === "reviewer"));
    for (const task of takers) task[key] = value;
    notes.push(`${key} moved from the run to ${takers.length} task${takers.length === 1 ? "" : "s"}`);
  }
}

/** Shape repairs that need no session: placeholders, unknown fields and fields at the wrong level. */
export function repairDispatchShape(raw: unknown, fields: DispatchFields): Repaired {
  if (!isObject(raw)) return { args: raw, notes: [] };
  const notes: string[] = [];
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : undefined;
  const labels = new Set((rawTasks ?? []).flatMap((task) => isObject(task) && typeof task.label === "string" ? [task.label] : []));
  const root = dropPlaceholders(raw, labels);
  if (rawTasks) {
    const tasks = rawTasks.map((task) => isObject(task) ? dropPlaceholders(task, labels) : task);
    root.tasks = tasks;
    const objects = tasks.filter(isObject);
    liftRunFields(root, objects, fields, notes);
    pushTaskFields(root, objects, fields, notes);
    for (const [index, task] of tasks.entries()) {
      if (!isObject(task)) continue;
      for (const key of Object.keys(task)) {
        if (fields.task.includes(key)) continue;
        unknownField(`tasks[${index}].`, key, task[key], [...fields.task, ...fields.run], notes);
        delete task[key];
      }
    }
  }
  for (const key of Object.keys(root)) {
    if (fields.run.includes(key)) continue;
    // Without a task list the normal refusal names what is missing.
    if (!rawTasks && fields.task.includes(key)) continue;
    unknownField("", key, root[key], [...fields.run, ...fields.task], notes);
    delete root[key];
  }
  return { args: root, notes };
}

/** A readPaths entry naming a file grants the folder holding it (itself still checked by the same rules). */
export function fileReadPathNotes(args: unknown, home: string = homedir()): string[] {
  if (!isObject(args) || !Array.isArray(args.tasks)) return [];
  const files = new Set<string>();
  for (const task of args.tasks) {
    if (!isObject(task) || !Array.isArray(task.readPaths)) continue;
    for (const path of task.readPaths) {
      if (typeof path !== "string") continue;
      const absolute = path.startsWith("~/") ? join(home, path.slice(2)) : path;
      try { if (lstatSync(absolute).isFile()) files.add(`readPaths: ${path.slice(-120)} is a file, so its folder ${dirname(path).slice(-120)} is readable`); }
      catch { /* a missing path is refused by name by the grant check */ }
    }
  }
  return [...files];
}

/** The routes a mistyped model id may be resolved to, and what is known about the one that was named. */
export interface ModelCatalog {
  /** Configured and authenticated `provider/model` routes, read only when the named one is not exact. */
  routes: () => readonly string[];
  /** The named route exists exactly (configured, or servable by its harness): never rewrite it. */
  isExact: (route: string) => boolean;
  /** Spends no metered money (subscription or proven free). */
  unmetered: (route: string) => boolean;
  /** Withdrawn by its provider. */
  withdrawn: (route: string) => boolean;
}

const idOf = (route: string) => route.slice(route.indexOf("/") + 1);
/** The ids a route answers to: its model id and, on a subscription CLI route, its short profile name. */
const namesOf = (route: string) => [idOf(route), ...(route.startsWith("claude-code/") ? [claudeCodeProfileName(route)] : [])].map((name) => name.toLowerCase());
const answersTo = (route: string, id: string) => namesOf(route).includes(id.toLowerCase());
const retired = (route: string) => isRetiredRoute(route) || isRetiredModelSelector(route) || isRetiredModelSelector(idOf(route));
const MAX_LISTED = 12;

/**
 * A bare model id, or one under the wrong provider, that matches exactly one configured and allowed route is that
 * route. Several matches, a retired one, or a rewrite into metered spend are refused with the list to choose
 * from; no match is left to the normal refusal. A retired or blocked model is never reached this way.
 */
export function resolveModelAlias(model: string, harness: unknown, catalog: ModelCatalog): { model: string; note?: string } {
  const named = model.trim();
  const slash = named.indexOf("/");
  const inHarness = (route: string) => harness === "claude-code" ? route.startsWith("claude-code/") : harness === "pi" ? !route.startsWith("claude-code/") : true;
  const allowed = () => catalog.routes().filter((route) => inHarness(route) && !retired(route) && !catalog.withdrawn(route));
  const list = (routes: readonly string[]) => routes.length === 0 ? "none is configured"
    : `${routes.slice(0, MAX_LISTED).join(", ")}${routes.length > MAX_LISTED ? ` (+${routes.length - MAX_LISTED} more)` : ""}`;
  if (isRetiredRoute(named) || isRetiredModelSelector(named)) {
    throw new RetiredModelSelectionError(`${retiredRouteError(named)} Choose one of: ${list(allowed())}.`);
  }
  if (/^(steak-dsh|agy|claude-code-api)\//.test(named) || catalog.isExact(named)) return { model };
  const routes = catalog.routes();
  let matches = routes.filter((route) => answersTo(route, named));
  if (matches.length === 0 && slash > 0) matches = routes.filter((route) => answersTo(route, named.slice(slash + 1)));
  matches = matches.filter(inHarness);
  if (matches.length === 0) return { model };
  if (matches.some((route) => retired(route) || catalog.withdrawn(route))) {
    throw new RetiredModelSelectionError(`${shown(named)} names a retired model. Choose one of: ${list(allowed())}.`);
  }
  if (matches.length > 1) {
    throw new DispatchArgumentError("AmbiguousModel", `model ${shown(named)} matches several routes; set model to one of: ${list(matches)}. Nothing was launched.`);
  }
  // A named provider is never swapped for one billed per use: that is a spending choice, left to the normal refusal.
  if (slash > 0 && !catalog.unmetered(matches[0])) return { model };
  return { model: matches[0], note: `model ${shown(named)} resolved to ${matches[0]}` };
}

/** Is this route certainly not a Claude model? Claude on an API or another account is not "certainly not". */
export const isNonClaudeRoute = (route: string): boolean => !/claude|anthropic|opus|sonnet|haiku|fable|mythos/i.test(route);
