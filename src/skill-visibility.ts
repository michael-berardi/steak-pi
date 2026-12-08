import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Keep a skill out of the catalog when the tool it explains is not offered.
 *
 * Steak Pi ships skills that are instructions for one of its own tools. When the operator runs a session without
 * that tool (`--exclude-tools`, `--tools`), the catalog entry still told the model to read the skill "at the start of
 * nontrivial work": a file of several thousand tokens about a tool the session cannot call. The entry is removed for
 * such a session only. With the tool offered, or when the host cannot say which tools are offered, the prompt is
 * returned untouched, by identity.
 */
type ActiveToolsApi = Pick<ExtensionAPI, "getActiveTools">;

/** False only when the host positively reports a tool list without `name`. Unknown is treated as offered. */
export function toolIsOffered(pi: Partial<ActiveToolsApi>, name: string): boolean {
  if (typeof pi.getActiveTools !== "function") return true;
  try {
    const active = pi.getActiveTools();
    return !Array.isArray(active) || active.includes(name);
  } catch {
    return true;
  }
}

const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function removeFromGroupedCatalog(body: string, escapedName: string): string {
  const lines = body.split("\n");
  const out: string[] = [];
  let inDir = false;
  let changed = false;
  for (const line of lines) {
    if (line.startsWith("[dir: ") && line.endsWith("]")) {
      inDir = true;
      out.push(line);
      continue;
    }
    if (line.startsWith("</available_skills>")) {
      inDir = false;
      out.push(line);
      continue;
    }
    if (inDir) {
      if (line === escapedName || line.startsWith(`${escapedName}:`)) {
        changed = true;
        continue;
      }
      if (!line.includes(":") && line.includes(", ")) {
        const parts = line.split(", ");
        const filtered = parts.filter((part) => part !== escapedName);
        if (filtered.length !== parts.length) {
          changed = true;
          if (filtered.length > 0) out.push(filtered.join(", "));
          continue;
        }
      }
    }
    out.push(line);
  }
  if (!changed) return body;
  const pruned: string[] = [];
  for (let i = 0; i < out.length; i++) {
    const cur = out[i]!;
    const next = out[i + 1];
    if (cur.startsWith("[dir: ") && cur.endsWith("]") && (next === undefined || next.startsWith("[dir: ") || next.startsWith("</available_skills>"))) {
      continue;
    }
    pruned.push(cur);
  }
  return pruned.join("\n");
}

/**
 * Remove one skill's entry from the `<available_skills>` section, in any form the prompt can carry: the host's
 * `<skill>` element, the flat v1 index, or the directory-grouped v2 / compact-names index. Everything else is
 * conserved byte for byte, and a prompt without that entry is returned by identity.
 */
export function hideSkill(systemPrompt: string, skillName: string): string {
  const section = /<available_skills>[\s\S]*?<\/available_skills>/.exec(systemPrompt);
  if (!section || !skillName) return systemPrompt;
  const escaped = escapeXml(skillName);
  const name = escapeRegExp(escaped);
  const element = new RegExp(`[ \\t]*<skill>\\s*<name>\\s*${name}\\s*</name>(?:(?!<skill>)[\\s\\S])*?</skill>[ \\t]*\\n?`);
  const flatLine = new RegExp(`^${name} \\([^\\n]*\\):[^\\n]*\\n?`, "m");
  const body = section[0];
  let next = body;
  if (element.test(body)) next = body.replace(element, "");
  else if (flatLine.test(body)) next = body.replace(flatLine, "");
  else next = removeFromGroupedCatalog(body, escaped);
  if (next === body) return systemPrompt;
  return systemPrompt.slice(0, section.index) + next + systemPrompt.slice(section.index + body.length);
}
