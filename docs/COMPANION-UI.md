# Steak Pi Companion UI

## Design contract

Steak Pi is a native Pi companion for UltraTerm, not a replacement TUI. It
owns three bounded surfaces exposed by Pi's extension API:

1. a single-line, responsive identity and command header;
2. Steak Pi's adaptive status band and prompt gutter around Pi's native editor,
   including live lifecycle state and context pressure;
3. a conditional extension-status row only when another extension publishes one.

The composer extends Pi's `CustomEditor`; Pi still owns text editing, IME,
autocomplete, history, mouse positioning, paste handling, submission, and all
application keybindings. Pi continues to own the transcript, Markdown, selectors, scrolling, compaction
notices, and session restore, while Steak Pi registers a compact contextual
tool-call renderer (`extensions/compact-tools.ts`) through Pi's native
`registerToolRenderer` API. This
preserves upstream behavior while giving Steak Pi a purpose-built entry surface.

Long pastes remain collapsed visually, but editor snapshots expose their full
text. Restoring queued messages, opening dialogs or replacing the editor keeps
the pasted content together with the text typed before and after it. The first
native-to-Steak editor swap also preserves content pasted during startup.

## Visual hierarchy

```text
🥩 STEAK PI                             / commands · /model · /resume

[Pi's native transcript and tool rendering]

◆ model-name · high · ● responding ━━━━━━──────────── ◫ 18%/131k · 11.9k tok · 80% cache · $0.018
╰─ Message
[extension status appears here only when present]
```

The composer band communicates, in order:

- active model name, plus thinking level when space permits, never a provider label;
- current lifecycle state;
- context percentage/window, token volume, cache efficiency and session cost;
- a context meter that fills the free space between identity and stats, with a
  pressure-colored thick fill and a dim thin remainder; stats stay flush right.

No baseline footer is rendered. This avoids duplicating the composer status
band; a compact row appears only when another extension publishes status.

Statuses published by other Pi extensions remain visible on a conditional
row, matching the built-in footer contract.

The band uses one line when all values fit, otherwise two lines: identity on the
first, the meter and stats on the second. At
ordinary split-pane widths (40–64 columns), model, thinking level, lifecycle,
context percentage/window, tokens, meaningful cache percentage and cost remain
visible. The meter never takes space from data. Metadata uses the readable muted
text role rather than the faint decorative role.

At very small widths, compact units and up to three lines preserve as much as
possible. Individual numbers are never sliced; an indivisible value that cannot
fit is omitted. Long model names and status details truncate by grapheme. Zero
usage is shown as zero; an unavailable cache ratio is not invented.

The band leaves its last pane column blank, so the stats end inside the pane
edge and an edge-hugging pane cannot clip the cost. On a flat-plan route (a
subscription CLI adapter or a configured `subscriptionRouteChecks` endpoint,
including OAuth login accounts proven via `modelRegistry.isUsingOAuth`) the cost
atom shows the session's prorated share of the configured plan (`$0.036`),
calculated from the governing quota window's proportional cycle price and
observed window usage (falling back to `plan` when pricing or quota evidence is
unavailable, never `$0.000`). Plan messages exclude their catalog list price
from metered `usage.cost` so OAuth sessions are never double-counted, while
metered routes keep the exact dollar figure.

Native terminal captures with example data, cropped to the status band:

![Compact dark status band with all usage values](./assets/status-compact-dark.png)

![Compact light status band with all usage values](./assets/status-compact-light.png)

![Wide single-line status band](./assets/status-wide-dark.png)

## State model

| Event | Footer state |
| --- | --- |
| New/startup session | `ready` |
| Resumed session | `resumed` |
| Agent/provider reasoning | `thinking` |
| Text delta | `responding` |
| One tool running | `tool <name>` |
| Parallel tools running | `tools <count>` |
| Extension prompt open | `waiting` |
| Compaction in progress | `compacting` |
| Agent fully settled | `complete` |
| Provider/tool/compaction error | `error` |
| Abort/cancel | `stopped` |

State and meter changes are event-driven from usage Pi already persists. Meter
rendering is a bounded string operation on existing redraws. There are no idle
timers, polling loops, network calls, provider hooks or custom animation timers.
Plan estimates use bounded asynchronous read-only `sqlite3` queries.

## UltraTerm UI Mode controls

The bundled `ultraterm-ui` bridge exposes the current Pi model scope and saved-session controls to a compatible UltraTerm UI Mode. Its published catalog is curated by the selected harness manifest (`~/.config/ultraterm/harnesses/{harness}.json`, or the app-bundled manifest): it lists exactly the manifest's authenticated, policy-valid native routes, matching native `/model` and the sidebar profile list, and a profile add, rename or removal republishes it on the bounded offline reload without a restart. Model-only selection changes an idle session without sending a prompt. Confirmation comes from the runtime; stale requests fail without discarding the draft. Older bridges retain a next-message override rather than claiming an immediate change.

In UltraTerm UI Mode, `/session` opens the saved-session picker, as does `/resume`. Native Pi's `/session` command still shows session statistics. The picker supports filtering and preview; its search input has no focus ring or glow.

Selecting a model does not authorize paid inference. A metered route is admitted only when the operator's `~/.pi/agent/paid-routes.json` allowlist carries that exact provider, model and endpoint; an explicit paid selection also accepts the approved launch flag. Default workers follow the operator's configured `textWorkerChain`; a metered tier launches only while its exact route is reviewed and allowed in paid-routes.json.

## Compact stacked tool calls

Consecutive tool calls between user messages, assistant prose, or subagent cards
collapse into one outcome-focused block (1–3 lines) using Pi's native
`registerToolRenderer` + `renderShell: "self"` API:

```text
 ✓ 7 steps · 3 files · committed a7c3e91 · 1 recovered · 3 commands
   ├ src/ip-guard.ts 142 lines · src/web-fetch.ts +5 -2 · src/config.ts +1 -1
   └ ✓ npx vitest run test/web-fetch.test.ts · 48 passed
```

- **Outcome-first hierarchy:** modified files (deduplicated with net `+/-` diff
  stats or written line counts), git commits/pushes, unresolved failures (with
  recovered retries dimmed), and test/command summaries take priority over raw
  command dumps or 600-line `write` previews.
- **Zero scrollback churn:** only the last call in an open burst renders; earlier
  members return `[]` and never mutate again once superseded.
- **Repeated `Thinking...` suppression:** `ctrl+t` reveals thinking; per-block
  placeholders on tool-only turns inside bursts are hidden.
- **Inspection on demand:** click any collapsed burst, including finished ones,
  for a 1-line-per-step tree (click again to close it), or press `ctrl+o` for
  full native tool output and syntax-highlighted diffs everywhere. Only the live
  burst shows the `ctrl+o` hint; finished bursts do not repeat it.
- **Clicks in UltraTerm's regular mode:** Steak Pi turns on click reporting
  (press and release only) when UltraTerm sets `ULTRATERM_MOUSE_CLICKS=1`,
  which it does once plain drag still selects text in the pane. Force it on or
  off with `STEAK_PI_CLICK_EXPAND=1` or `0`. Reporting is switched off whenever
  Pi stops or suspends, so the shell never receives mouse codes. Each click asks
  the terminal for the cursor position (`ESC[6n`); a slow reply is retried once,
  and problems go only to `~/.cache/steak-pi/click-expand.log` (capped at 256 KiB, one rotated copy) (override with
  `STEAK_PI_CLICK_EXPAND_LOG`, `0` disables). If the terminal never answers,
  click reporting turns itself off. Pi shows one notice per session about it, and
  only when you forced the feature on with `STEAK_PI_CLICK_EXPAND=1`.
- **Toggle / opt-out:** run `/tools verbose` or `/tools compact` in-session, or
  launch with `STEAK_PI_COMPACT_TOOLS=0` to keep stock Pi tool boxes.

## Flat-plan and ACP usage normalization

Built-in subscription CLI adapters (`claude-code` on `process://claude-code` and
`agy` on `process://agy`) and configured `subscriptionRouteChecks` endpoints —
including OAuth login accounts (`anthropic`, `openai`, `openai-codex`, `google-gemini-cli`,
`google-ai-ultra`) verified through `modelRegistry.isUsingOAuth(model)` and
virtual models routed to them (falling back to the virtual chain's first
configured step before the first reply) — are classified as flat-plan routes.
Instead of `$0.000` or catalog list prices, the composer band shows the
session's prorated USD share (`$0.036`) computed from operator-configured plan
pricing (`~/.ultraterm/spend.json` and optional `~/.config/ultraterm/spend-plans.json`)
and local quota/telemetry snapshots (combined with any metered spend in mixed
sessions without double-counting OAuth list costs, or falling back honestly to
`plan` when pricing or quota data is unavailable). While GPT session indexing
catches up, `week $4.600` shows the account's prorated weekly consumption.
A missing or stale GPT reading shows `meter pending`. Session token totals sum
granular buckets when present and fall back to a high-water `usage.totalTokens`
watermark only when no granular buckets exist, `agy acp` records per-step usage
on both tool-use and final turns, and server-learned ACP context windows persist
in the shared probe cache across new panes (and apply in the footer even on
frozen model objects).

For [Google AI Ultra in official Pi](GOOGLE-AI-PLAN.md), use `/google-ai-ultra-status`
to see direct session token counts by model. Neither those counts nor the weekly
Antigravity meter measure the shared monthly third-party allowance.

For a ChatGPT subscription, configure the `openai` endpoint in
`subscriptionRouteChecks` with `oauth: true`. Use the account's actual price,
for example `{"provider":"codex","priceUsd":100,"billingMonths":1}` in
`settings.plans` (or `plans` in the overlay). A separate login uses its own
`codex-fallback` row. Metered API calls keep their recorded cost.

The composer pools OpenAI OAuth and Codex usage once. It prices the weekly
window as `priceUsd × 604800 / (2629800 × billingMonths)`, multiplies by the
weekly fraction used, then assigns the session's share of weighted telemetry
from the start of that week through the meter reading. At $100 per month,
20% used and a quarter of the activity, the band shows `$1.150`. The short
burst limit and changes in the whole account's percentage are not session
spend. If the weekly reading is stale or the session is not yet indexed,
the estimate waits for evidence rather than claiming another session's spend.

## Theme neutrality

The companion UI contains no RGB, hex, 256-color, dark/light, or UltraTerm
theme mapping. It asks the currently active Pi theme for semantic colors only:
`accent`, `text`, `muted`, `dim`, `success`, `warning`, and `error`.

The three Steak themes are optional choices; the companion UI neither
requires nor selects them. Only when the operator has chosen no theme (no
`theme` setting, `--use-theme`/`--theme`, `STEAK_PI_THEME=off`) the extension
applies the bundled `steak` theme for the session without saving a setting. Stock `dark`, stock
`light`, user themes, and future Pi themes all use the same renderer.

## Deterministic simulator

`src/tui/simulator.ts` is a pure headless contract simulator for the
companion-owned hierarchy around representative native transcript/editor
content. It covers startup, prompt, thinking, streaming, tool execution,
errors, completion, compaction, resume, history, scrolling, interruption, and
resize.

Run it without a model, network, or real session:

```sh
npm run ui:simulate -- --scenario tool --width 80 --height 24
npm run ui:simulate -- --scenario complete --width 40 --height 14 --plain
npm run test:tui
```

The simulator is intentionally not a fork or pixel clone of Pi's renderer.
The isolated native smoke test runs the pinned Pi host (currently 1.0.4) on a
private tmux socket with private config/session stores. It covers local submit,
Up/Down history, selector confirmation, real session resume, stock dark/light
themes, ANSI integrity, and 40/48/59/64/80/120/192-column redraws without touching UltraTerm's
tmux sessions. A local scripted provider also checks an exact mixed-paste
message after queuing and interrupting a response; it makes no network request.
A separate delayed-startup test pastes into the initial native editor before
Steak Pi installs its companion, then checks the exact submitted content.
Final visual acceptance still runs against the installed Pi TUI inside UltraTerm.

## Acceptance gates

- Every rendered line is within 20, 24, 32, 40, 80, 120, and 192 columns.
- ANSI styling never changes measured layout width.
- Model labels omit provider names and routing prefixes.
- Truncation never splits an emoji/grapheme.
- Session resume never clears transcript state.
- Editor submit/history/escape and resize remain deterministic in simulation.
- Native submit, Up/Down history, selector confirmation, and resume pass in an
  isolated pinned-Pi PTY smoke test.
- Long pasted content and typed text reach the provider intact after queue
  restoration and the first startup editor swap; native compact paste rendering
  and undo remain intact.
- Print/JSON/RPC modes do not install TUI components.
- Production UI code uses only semantic theme functions.
- The optional meter changes fill at 0%, mid-range, warning and error pressure
  without polling or hiding useful metrics.
- Adaptive band height preserves native content and autocomplete mouse positions.
- Full package tests and TypeScript checks pass before live verification.
- Live UltraTerm checks inspect dark and light themes at desktop widths (1440px
  and 1920px), including stacked panes, without replacing a live tmux pane.
