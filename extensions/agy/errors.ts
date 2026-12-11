// Named failures of the agy route. Every error says its cause; none is swallowed into a fallback.
export const INSTALL_COMMAND = "curl -fsSL https://antigravity.google/cli/install.sh | bash";

export type AgyErrorKind = "missing" | "signed-out" | "model-unavailable" | "timeout" | "cancelled" | "interrupted" | "failed" | "protocol" | "throttled";

export class AgyError extends Error {
  override name = "AgyError";
  kind: AgyErrorKind;
  constructor(kind: AgyErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.kind = kind;
  }
}

export const missingMessage = (bin: string) =>
  `agy (Google's Antigravity CLI) was not found${bin === "agy" ? " on PATH" : ` at ${bin}`}. Install it with: ${INSTALL_COMMAND}`;

/** Drop control characters and URLs (a sign-in prompt carries a one-time URL) from text taken from agy. */
export function cleanAgyText(text: string, max = 300): string {
  const clean = text.replace(/https?:\/\/\S+/g, "<url>").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export const SIGNED_OUT = /authentication|sign in|not signed in|be signed in|signed out|log ?in|logged out|unauthenticated|not authenticated|unauthorized|credential|token (?:has )?expired/i;
const MODEL_UNAVAILABLE = /not recognized as a known model|invalid model selection|unknown model|not available (?:for|on) your|does not have access/i;
/** agy was started without a usable model. "failed to construct executor" alone is not enough: it also wraps other causes. */
const MODEL_NOT_SPECIFIED = /plan model not specified|must specify a valid model/i;

/** Turn the text of an agy `result` with status ERROR into a named error. */
export function errorFromResult(text: string, model: string): AgyError {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !/^fetching /i.test(l));
  const first = cleanAgyText(lines.find((l) => SIGNED_OUT.test(l) || MODEL_NOT_SPECIFIED.test(l) || MODEL_UNAVAILABLE.test(l)) ?? lines[0] ?? "");
  if (MODEL_NOT_SPECIFIED.test(text)) {
    return new AgyError("model-unavailable", `agy could not construct an executor for the model "${model}" (agy said: ${first}); choose a model your plan includes (run \`agy models\` to list them).`);
  }
  if (MODEL_UNAVAILABLE.test(text)) {
    return new AgyError("model-unavailable", `agy does not offer the model "${model}" on this account's plan (agy said: ${first}). Run \`agy models\` to see the models your plan includes.`);
  }
  if (SIGNED_OUT.test(text)) {
    return new AgyError("signed-out", `agy is not signed in (agy said: ${first}); run agy once to sign in.`);
  }
  return new AgyError("failed", `agy reported an error: ${first || "no message"}`);
}

/** Explicit provider/executor status banner: `⚠ <UPPER_CODE> (code <NNN>): ...` or `⚠ failed to construct executor: ...`. */
export const EXPLICIT_ERROR_BANNER = /^\u26a0\s+(?:[A-Z][A-Z0-9_]+\s*\(code\s+\d+\):|failed to construct executor:)/i;

/**
 * agy's CLI/ACP reports some failures as ordinary assistant text: a `⚠ ...` banner (e.g. "⚠ failed to construct executor:
 * plan model not specified; you must specify a valid model") with a normal end of turn. That is an error, not an answer:
 * return the banner text (from the banner line on) so the caller can name it through {@link errorFromResult}.
 * A generic `⚠ ...` banner counts only with zero turn tokens and no tool calls. An explicit status banner
 * (`⚠ INVALID_ARGUMENT (code 400): ...`, `⚠ failed to construct executor: ...`) counts whenever no tool ran
 * (`hasToolCalls` false), even if thinking/tokens ran before the failure — thinking alone is not the model
 * delivering an answer, and treating it as one left the poisoned session to fail the next turn.
 */
export function agyErrorBanner(text: string, turnTokens: number, hasToolCalls = false): string | undefined {
  if (hasToolCalls) return undefined;
  const lines = text.split("\n");
  let firstNonEmpty = true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    // Explicit banners may follow thinking lines captured before the failure.
    if (EXPLICIT_ERROR_BANNER.test(line)) return lines.slice(i).join("\n").trim();
    // A generic banner counts only as the first non-empty line, with zero turn tokens.
    if (firstNonEmpty && line.startsWith("\u26a0")) return turnTokens === 0 ? lines.slice(i).join("\n").trim() : undefined;
    firstNonEmpty = false;
  }
  return undefined;
}
