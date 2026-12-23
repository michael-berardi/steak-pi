import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Pi's `bash` has no time limit unless the model sets one, so a command that hangs (a program waiting for input, a
 * server in the foreground) holds the session until somebody stops it, and a headless run never ends. A command
 * without `timeout` gets this one, and when it is reached the result says how to allow more.
 * `STEAK_PI_BASH_TIMEOUT_S` sets the seconds; 0 switches it off.
 */
export const DEFAULT_BASH_TIMEOUT_S = 300;
const MAX_BASH_TIMEOUT_S = 2_147_483;

export function bashTimeLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STEAK_PI_BASH_TIMEOUT_S?.trim();
  if (!raw) return DEFAULT_BASH_TIMEOUT_S;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, MAX_BASH_TIMEOUT_S) : DEFAULT_BASH_TIMEOUT_S;
}

export const timeRule = (seconds: number): string =>
  `Commands: bash stops a command after ${seconds} s unless you set \`timeout\` (seconds). Set it higher for long builds and tests.`;

export default function bashTimeLimitExtension(pi: ExtensionAPI): void {
  const limited = new Map<string, number>();

  pi.on("before_agent_start", event => {
    const seconds = bashTimeLimit();
    if (!seconds || event.systemPrompt.includes(timeRule(seconds))) return undefined;
    return { systemPrompt: `${event.systemPrompt}\n\n${timeRule(seconds)}` };
  });

  pi.on("session_start", () => limited.clear());

  pi.on("tool_call", event => {
    if (event.toolName !== "bash") return undefined;
    const input = event.input as { timeout?: number };
    const seconds = bashTimeLimit();
    if (!seconds || input.timeout !== undefined) return undefined;
    input.timeout = seconds;
    limited.set(event.toolCallId, seconds);
    return undefined;
  });

  pi.on("tool_result", event => {
    const seconds = limited.get(event.toolCallId);
    if (seconds === undefined) return undefined;
    limited.delete(event.toolCallId);
    const timedOut = event.isError
      && event.content.some(part => part.type === "text" && part.text.trimEnd().endsWith(`Command timed out after ${seconds} seconds`));
    if (!timedOut) return undefined;
    return {
      content: [...event.content, {
        type: "text" as const,
        text: `This is the default limit. If the command needs longer, set \`timeout\` (seconds) or run it in the background with its output in a file. If it was waiting for input or hung, change it first.`,
      }],
    };
  });
}
