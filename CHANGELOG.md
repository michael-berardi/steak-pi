# Changelog

## 0.55.0 (2026-12-24)

- **Cancel and time limits stop `claude-code` workers again (`src/subagents/worker-processes.ts`).** When `claude` on `PATH` was a wrapper script that `exec`s the real program, the process changed its command name after launch, so no signal was ever sent. A worker process is now identified by its pid and start time only.
- **No worker outlives its host.** A host that exits kills its worker processes, and each one is recorded beside the machine slot files so that the next host to start stops those of a host that was killed outright; pid and start time of both must match. The interrupted run loads from its checkpoint as before.
- **A headless run no longer ignores `SIGTERM`.** The `agy` signal handler and other listeners each waited for another to end the process; it is now ended after a 10 second grace, its workers first.
- **An unnamed worker or reviewer moves past a route this process cannot sign in to**, and the result says so; a named route is never moved, also when it is known but not signed in. A `claude-code/…` step of the worker chain now works in a Pi worker, which loads the Claude Code provider instead of failing with "No API key found".
- **A Claude or steak-dsh worker that reported instead of working because its turn budget ran out is partial, not done.**
- **A retired model is refused as retired before anything else is asked for.**
- **A warning for changes outside `ownedPaths`.** In a shared git work tree, a worker with a shell that leaves new changes outside the run's `ownedPaths` adds one line naming up to five of them (they may also be someone else's, made at the same time).
- **Fewer refused dispatches (`src/subagents/dispatch-arguments.ts`).** A `claudeAccount` on a route that is not a Claude subscription is ignored; placeholder values of optional fields (`""`, `"omit"`, `"auto"`, `"none"`, `null`) count as not given; a few unknown fields that carry no instruction (such as `priority` or `description`) are ignored and every other one is refused by name; run settings written on tasks move to the run when every task has the same value, otherwise one message says how to split; a bare or wrongly prefixed model id resolves to its single configured route (never a retired one, never into per-use billing under another provider); a `profile` naming the same route as `model` is dropped; a `readPaths` file grants its folder, under the unchanged folder rules. Every change to what the caller wrote is reported in the result.
- **A failed task keeps its cause.** The telemetry record now carries it as one bounded line with URLs and credential-shaped strings removed.
- **Shorter tool definition** that says when to delegate and no longer suggests asking for more reasoning effort than the configured default.

## 0.54.9 (2026-12-23)

- **A command that hangs no longer holds the session for good (`extensions/bash-time-limit.ts`).** Pi's `bash` has no time limit unless the model sets one, so a script waiting for input or a server in the foreground blocked a headless run until it was killed from outside. A command without `timeout` is now stopped after 300 seconds, the model is told so in advance, and the result says how to allow more. `STEAK_PI_BASH_TIMEOUT_S` changes the seconds; `0` switches it off. A `timeout` the model sets is kept as it is.

## 0.54.8 (2026-12-23)

- **Haiku thinks in headless runs again (`extensions/claude-code/model-catalog.ts`).** The Claude Code adapter's built-in row for Haiku did not say that it can think, so a run without the live model list (`pi -p`) ignored `--thinking` and sent every request with thinking off. The model then wrote its reasoning into the reply, and some of those replies were stopped as a possible copy of model reasoning, which ended the run. The row now says what Claude Code reports, and a test covers every built-in row.

## 0.54.7 (2026-12-23)

- **The Claude Code adapter's Opus and Sonnet pins move to version 5.6.** The built-in routes, the model list, the `opus` and `sonnet` short names and the two Claude API routes now use 5.6, registered with a 1M context window and 128,000 output tokens. Update an approval record or `routing.json` entry that names a 5.5 route.
- **The 5.5 routes are no longer built in.** A dispatch, operator setting or resume that names one is refused, and the message lists the current routes, unless the installed CLI or one of your worker profiles still serves it. Nothing is moved on its own. Saved runs from earlier releases stay readable.

## 0.54.6 (2026-12-22)

- **A subscription that has ended no longer stops the worker chain (`src/subagents/provider-quota.ts`, `src/model-route-policy.ts`).** OpenCode Go answers a plan that was not renewed with a 403 `permission_error`, and permission errors never move a run to the next route. So every run that started on that plan failed there. The answer "the subscription ... has ended" (also "expired" or "lapsed") now counts as a spent plan: the account is held out and the next configured route takes the work. Other permission and sign-in errors still stop the run.

## 0.54.5 (2026-12-22)

- **One retired or paused model in a harness profile file no longer stops every dispatch (`src/subagents/model-selection.ts`, `src/harness-profiles.ts`).** When a profile file still listed a model that `retiredModelPatterns` refuses, reading the file failed, so each dispatch was refused with that model's message, whatever model it asked for. Such a profile is now left out of the worker profiles and the pickers. Naming it is still refused with the operator's message and never replaced, also when only its model, not its id, is retired. A retired `workerDefault` or `reviewerDefault` is refused when it is used.

## 0.54.4 (2026-12-22)

- **A tool result on the Claude route is written to the prompt cache once, not twice (`extensions/claude-code/claude-cli.ts`).** Claude Code drops the line end of the newest tool output when it attaches its context to it. Steak Pi removed that context again but not the lost line end, so the next request carried different text: the cached copy was never read, and every result that ends in a line break was paid for a second time on the following step. The result now goes out exactly as Pi holds it. In a four-step run with two 60-line files, cache writes fell from 6,800 to 3,400 tokens. Only trailing whitespace is ever restored.
- **The test suite matches 0.54.2 again (`test/`).** Five tests still described the Codex sign-in and the README links as they were before that release, and one test that loads the real model runtime had too little time on a busy machine.

## 0.54.3 (2026-12-14)

- Include `package-lock.json` in the release tarball so `steak-pi update` installs cleanly from the immutable release asset.

## 0.54.2 (2026-12-14)

- **Codex CLI OAuth fallback for `openai-codex` (plan + ChatGPT credits).** Merged `src/codex-cli-auth.ts` (`withCodexCliAuthFallback` / `registerCodexCliAuth`) into `src/catalog-extras.ts` so isolated agent directories without a duplicated `auth.json` OAuth entry fall back cleanly to `$CODEX_HOME/auth.json` (`~/.codex/auth.json`), keeping `{ type: "oauth" }` semantics and preserving explicit `api_key` rejection.

## 0.54.1 (2026-12-14)

- **USAP review contract for every reviewer leaf, with a USAP-staged diff (`src/subagents/review-contract.ts`, `src/subagents/review-revision.ts`, `src/subagents/policy.ts`, `src/subagents/dsh-worker.ts`).** The contract now reaches every `role: "reviewer"` leaf on the Pi, Claude Code and steak-dsh harnesses, including the writable review-and-fix leaf that a fix-mode `verificationGates` entry mandates for free and OpenCode Go work. That leaf gets a variant that reads the diff itself with git at the pinned revision and runs the both-direction adversarial probes. A new task field `reviewRevision` (`<rev>` or `<base>..<head>`) makes USAP resolve the revision at dispatch, run git itself and inline that exact diff (with its SHA-256) into the reviewer prompt, so the requesting worker can no longer stage a partial diff. Read-only reviewers stay read-only. Without `reviewRevision` they refuse a diff that does not match the named revision. An unresolvable, option-shaped, empty or oversized revision refuses the wave before any worker starts.
- **Install examples pinned to the package version again (`README.md`, `docs/INSTALL.md`).** 0.54.0 left them at 0.53.0.

## 0.54.0 (2026-12-14)

- **Lazy USAP and Plan/Todo by default across all modes (`src/adaptive-tools.ts`, `extensions/adaptive-tools.ts`, `extensions/work-rules.ts`).** Interactive TUI and RPC sessions now start in the same light shape as one-shot runs—leaving `ultraterm_subagents`, `ultraterm_hub`, `todo`, and their guidance/skills out until needed (via `load_tools`, prompt intent, active session plan/runs, or the 10-call threshold) so normal sessions pay zero schema or prompt-bloat tax while keeping full functionality on demand. Brief-reasoning rules stay scoped to one-shot light runs; `STEAK_PI_DEFER_TOOLS=off` or explicit `--tools` still opts out.
- **Dynamic MCP `notifications/tools/list_changed` on Antigravity ACP (`extensions/agy/acp/mcp-bridge.ts`, `session.ts`, `stream.ts`).** Advertises `capabilities.tools.listChanged: true`, emits `notifications/tools/list_changed` over SSE when lazy tools activate mid-turn so `agy` immediately reloads `tools/list` without restarting the ACP session or busting prompt cache, and trims the ACP tool-routing prompt when lazy.

## 0.53.1 (2026-12-13)

- **Antigravity ACP 10 KiB MCP output clamp (`extensions/agy/acp/mcp-bridge.ts`).** Caps non-error MCP `tools/call` text responses to `9,800` UTF-8 bytes (`AGY_MCP_MAX_TEXT_BYTES`, overridable via `STEAK_PI_AGY_MCP_MAX_TEXT_BYTES`) with UTF-8/UTF-16-safe 60% head + 40% tail truncation while preserving images verbatim. Keeps `pi_bash`, `pi_read`, `pi_grep`, `pi_find`, and `pi_ultraterm_hub` strictly below `agy`'s 10,240-byte spill-to-disk threshold so outputs arrive inline instead of being replaced with `The output was large and was saved to: ...`.
- **Antigravity ACP 165 s `pi_bash` timeout cap & schema ceiling (`extensions/agy/acp/mcp-bridge.ts`).** Defaults omitted `pi_bash` timeouts and clamps explicit timeouts > `165 s` (`AGY_MCP_BASH_MAX_TIMEOUT_S`, overridable via `STEAK_PI_AGY_MCP_BASH_MAX_TIMEOUT_S`) so slow commands finish cleanly with detached-job guidance before `agy`'s ~180 s HTTP MCP deadline drops the socket, cancels sibling parallel tools, and poisons the ACP session. Advertises `maximum: 165` on `pi_bash` in `tools/list`.
- **Antigravity ACP user prompt image delivery (`extensions/agy/acp/session.ts`, `extensions/agy/acp/stream.ts`).** Forwards user-attached image blocks from the current prompt natively in ACP `session/prompt` (`promptCapabilities.image`) and accepts `mime` alongside `mimeType` in `bridgeResultFrom`.
- **Read-only USAP reviewer contract assembly.** Includes the `1e1e3c23` fix assembling the review contract for read-only reviewers.

## 0.53.0 (2026-12-13)

- **Native Google AI Ultra OAuth separation (`extensions/google-ai-plan/index.ts`, `src/model-route-policy.ts`, `src/subscription-first-routing.ts`, `PRIVACY.md`).** Recognizes verified native Pi Google AI Ultra OAuth on the official Interactions endpoint, separates its direct usage from Antigravity, refuses ambiguous Gemini OAuth sessions before sending a prompt, and preserves tool-call rendering on both pinned Pi and Pi 1.10.
- **Metered weekly OAuth spend attribution (`src/tui/prorated-spend.ts`, `extensions/statusline.ts`, `docs/COMPANION-UI.md`).** Prices OAuth plan sessions using their share of metered weekly spend across provider aliases and displays labeled weekly spend while session attribution catches up.
- **Confirmed model retirement & recovery (`src/model-retirement.ts`, `src/model-retirement-catalog.ts`).** Tracks confirmed provider withdrawals from accepted catalog refreshes and terminal errors, restores recovered inventory automatically, and preserves user-hidden models without overriding explicit preferences.
- **Capability-verified visual review routing & stable Responses prefixes (`src/routing-config.ts`, `src/subagents/pi-worker.ts`, `extensions/prompt-order.ts`).** Prioritizes configured visual-review routes backed by verified OAuth, image capability, and quota evidence, and preserves stable Responses prompt prefixes across Pi tool continuations.

## 0.52.0 (2026-12-13)

- **UltraCompress automatic topic-shift compression (`extensions/ultracompress/src/auto-compress.ts`, `extensions/ultracompress/index.ts`, `extensions/agy/index.ts`).** Automatically folds unrelated prior conversation context into a compact VCC brief with lossless recall whenever a new prompt starts an unrelated task and saves at least 25% tokens, using V6.1 tuned defaults (`threshold: 0.65`, `minPriorTokens: 1500`, `minNewPromptTokens: 3`, `maxWeightedContainment: 0.20`) and resetting stateful AGY ACP sessions on auto-compaction.
- **Shorten hold-delete input clear threshold to 1.3 s (`src/tui/hold-delete-editor.ts`).** Reduced `HOLD_DELETE_CLEAR_MS` from 1.5 s to 1.3 s.

## 0.51.0 (2026-12-13)

- **Above-editor TUI update banner and seamless `/update` command (`extensions/update-notice.ts`, `src/tui/pinned-panels.ts`, `docs/updates.md`).** When a newer non-skipped Steak Pi release is available, an update banner (`↑ Update available: Steak Pi <new> (you have <cur>) · /update`) renders directly above the prompt editor via the composite `steak-pinned-panels` widget (`placement: "aboveEditor"`) and stays visible across sessions until updated or skipped. Registered `/update` alongside `/steak-update` (supporting `/update`, `/update now`, `/update check`, `/update skip`, `/update status`, and `/update auto on|off`) so installing and reloading takes one seamless step.

## 0.50.9 (2026-12-13)

- **Click-to-expand and click-to-collapse pinned TODO panel (`src/todo-render.ts`, `src/tui/pinned-panels.ts`, `extensions/todo.ts`).** The composite `steak-pinned-panels` widget now tracks child row spans and forwards `handleMouse` clicks with child-relative coordinates, and `createTodoPanel` toggles between the bounded active-phase window and the full expanded plan (every phase and task, with no phase/task/row caps) on left click — matching tool-call click-to-expand behavior and preserving the user's expanded state across live todo updates while resetting on `init` or session switch.
- **USAP quota detection, local usage snapshots, and cross-turn holdouts (`src/subagents/provider-quota.ts`, `src/subagents/route-availability.ts`, `src/routing-config.ts`, `extensions/ultraterm-subagents.ts`).** `USAGE_LIMIT_WORDING` now classifies subscription-sharing usage-limit phrasing (`reached their/your ... usage limit`) as a quota failure; `providerQuotaFallback` tiers accept optional local JSON usage snapshots (`usageFile` and `usageBucket`) evaluated alongside the account router so exhausted buckets report `COOLING` preflight and skip cleanly; and non-account-router quota tiers that refuse pre-output on a usage limit hold themselves out across turns (parsing `Resets in ...` durations when present) and invalidate the per-turn availability cache immediately.

## 0.50.8 (2026-12-11)

- **agy (Gemini subscription) runs the model you picked, including the subscription's Claude models (`extensions/agy/acp/options.ts`, `extensions/agy/acp/session.ts`).** `agy models` lists effort variants (`<base>-high`) while an ACP session offers base models plus a separate thinking level, so an effort-suffixed id never matched and the turn silently ran on the session's default model, spending another quota bucket. The id now maps to the base model and its effort (re-picked after the switch, since models offer different levels), and a model the session does not offer is refused by name before any prompt is sent.
- **README benchmark summary is model-neutral**, so the shipped-file neutrality test passes again (it failed on main since the 0.50.2 benchmark refresh).
- **An empty or malformed `ultraterm_subagents` call is refused by name as a normal tool error result, never as an opaque host failure (`extensions/ultraterm-subagents.ts`).** A parent called the tool twice with no arguments, got only `[Tool result missing due to internal error]`, nothing launched, and believed it had dispatched. The call is now validated before any of its fields are read: `goal` and a non-empty `tasks` array are required, every task needs `label` and `task`, and each refusal names the missing or invalid fields and says `nothing was launched`. The same check runs from `prepareArguments`, so it fires before the host's own schema validation, and a `ToolArgumentError` from anywhere in the handler becomes an error result naming its cause instead of escaping. Regression tests cover `{}`, `undefined`, partial calls, malformed tasks, `prepareArguments`, and a valid dispatch that still runs.

## 0.50.7 (2026-12-11)

Third-pass review fixes.

- **A free route's exemption is harness-aware, and its zero-price proof binds every endpoint level (`src/model-route-policy.ts`, `src/raw-model-cost.ts`).** A temporary free route is exempt from paid-route approval only on the Pi harness whose wire enforces the zero price; a proven free route compares the model's endpoint with the raw entry's model or provider endpoint. A malformed lease file is skipped like an inactive one for a chain step.
- **Free-tier ordering and evidence stay honest (`src/subagents/route-ranking.ts`, `src/subagents/model-selection.ts`).** Free rows are ordered at a nominal cost so pass rate and the Thompson draw decide among them even when every cost is zero; a recorded zero cost counts as free only with an operator prior that asserts it; a due route kept as failover is no longer also listed as held out.
- **The plan-only paid predicate and the dispatch cause line treat a proven free route as free (`extensions/ultraterm-subagents.ts`).** A plan-only project is never refused a proven free route, and a class step skipped for an inactive temporary lease says so in its cause.

Tests: endpoint mismatch (model and provider level), temporary-lease skip, the request gate, per-tier quality gating, free-first no-evidence order, two free routes, due-route failover, and ranking through the dispatch resolver.

## 0.50.6 (2026-12-11)

Review fixes for 0.50.5.

- **A free route's exemption also covers the request gate and explicit harness dispatch, and it is bound to the endpoint the raw model entry describes (`src/model-route-policy.ts`, `src/subagents/dsh-routes.ts`, `src/subagents/provider-quota.ts`, `src/raw-model-cost.ts`).** A route proven free (operator-listed, explicit zero registry price, all-zero raw cost row) was still refused by the subscription-first metering gate and by explicit dispatch on the harness that runs a separate CLI; both now admit it, while a listed id pointed at another endpoint stays refused. A regression test covers the request gate with the subscription-first provider configured.
- **A temporary free step with no active lease is skipped, not fatal (`src/model-route-policy.ts`).** The chain treats an inactive temporary free route as unlaunchable, so the next step serves instead of the whole dispatch failing.
- **Free-tier ordering and classification are sharper (`src/subagents/route-ranking.ts`, `src/subagents/model-selection.ts`, `src/routes-cli.ts`, `src/routing-config.ts`).** A zero cost counts as free only with a prior or an observed pass behind it (a paid route's pre-output failures record no cost); a nominal cost only for ordering keeps pass rate and the Thompson draw decisive when every cost is zero; free entries lead the no-evidence chain order; a due route that is not re-probed stays at the end of the failover instead of disappearing; and the quality gate compares peers of the same tier in the read-only report too.

## 0.50.5 (2026-12-11)

- **Free routes now lead task-class ranking, and a proven free route needs no paid-route approval (`src/subagents/route-ranking.ts`, `src/subagents/model-selection.ts`, `src/routes-cli.ts`, `src/model-route-policy.ts`).** A USAP worker leaf went twice to a paid OpenRouter DeepSeek route while SubQ Savant 1.4 Free and Muse Ember 1.1 Free were up: the ranker scores expected cost per verified pass, so an unproven free route (no cost, p(pass) unknown) lost to a paid route with a 40-run prior, and the free OpenRouter route was refused at chain selection as an unapproved paid route. A candidate is now free when its route metadata says so (`freeRoutes`, a temporary free route) or its expected cost is exactly zero, never from a model name; every healthy free route ranks ahead of every paid one, the pick (re-probe, exploit, Thompson, exploration) stays in the free tier while any free route can be picked, and the quality gate compares peers of the same tier only. `eligibleChainRoute` and `dshStepBlockReason` skip the paid-route approval for a free route proven by `isProvenFreeModel` (listed, explicitly zero registry price, all-zero raw models.json row) or a zero-price temporary free route. The same exemption now covers the request gate (`guardProvider`), explicit `steak-dsh` admission, and binds a proven free route to the endpoint its raw models.json entry describes; a temporary free step is skipped, not failed, when its lease is inactive. Regression tests cover an unproven free route beating a strong paid prior, no exploration onto paid while free is healthy, paid used once free is demoted, a zero-cost route counting as free, per-tier quality gating, free-first chain order with no evidence, a due paid route kept as failover, free admission with an empty paid table and at the request gate, and selection through the dispatch resolver.

## 0.50.4 (2026-12-11)

- **Explicit Claude subscription USAP routes auto-pin an eligible router account when `~/.claude` is retired/absent, and `<synthetic>` OAuth/billing refusals are classified cleanly (`extensions/ultraterm-subagents.ts`, `src/subagents/provider-quota.ts`, `src/subagents/claude-worker.ts`).** When the primary `~/.claude` login is retired in the provider account router (so `CLAUDE_CONFIG_DIR` unset does not map to any active account while named configDir accounts are eligible), explicit unpinned `claude-code/...` dispatches (such as writable Opus review-and-fix gates from non-Claude parents) now pick and pin an eligible router account instead of falling through into the retired `~/.claude` login. `claude-worker` also recognizes `oauth_org_not_allowed` / `oauth_org_refused` / subscription billing markers on both assistant and result `<synthetic>` frames, emitting an actionable billing/account cause and triggering auth review fallback.

## 0.50.3 (2026-12-11)

- **AGY ACP classifies explicit API status banners after thinking as errors, supports image inputs, and unparks dropped MCP calls cleanly (`extensions/agy/errors.ts`, `extensions/agy/acp/stream.ts`, `extensions/agy/acp/mcp-bridge.ts`, `extensions/agy/acp/tool-loop.ts`, `extensions/agy/models.ts`, `src/finish-guard.ts`).** Explicit provider/executor status banners (`⚠ INVALID_ARGUMENT (code 400): ...`) emitted after `agent_thought_chunk` blocks are now classified as `AgyError` (poisoning/closing the broken ACP session and skipping the finish guard instead of triggering a follow-up `Operation aborted` / `ACP turn cancelled` turn). `toPiModel()` now advertises `input: ["text", "image"]` so `read` passes image blocks through the ACP MCP bridge. When an MCP client closes a parked `tools/call` HTTP stream (such as a client call timeout), the bridge immediately aborts/unparks the call and cancels the stuck ACP turn so subsequent calls never wedge.

## 0.50.2 (2026-12-10)

- **Finish guard no longer fires on provider/executor error turns, and agy classifies zero-token error banners as errors (`extensions/agy/acp/stream.ts`, `extensions/agy/stream.ts`, `extensions/agy/errors.ts`, `src/finish-guard.ts`, `extensions/finish-guard.ts`, `src/finish-guard-hook.ts`).** When `agy` failed with a warning/error banner (`⚠ failed to construct executor: plan model not specified; you must specify a valid model`) and zero usage while returning `stopReason: "end_turn"`, the ACP/headless translators mapped it to `stopReason: "stop"` and the finish guard pushed three consecutive times against the same failure. Both agy transports now classify zero-token CLI error banners (detecting unchanged cumulative token totals on multi-turn ACP sessions and avoiding false positives after tool calls) as `AgyError`, strip the failed banner before replay, and poison/close the broken ACP session. As defense in depth, the finish guard extension and Claude Code Stop hook track assistant stop reason, error message, API error markers, and zero-usage error banners across both live turns and resumed sessions (`seed()`), suppress pushes on error/aborted/banner/no-reply turns, and stop duplicate zero-progress push loops.

## 0.50.1 (2026-12-10)

- **The agy route no longer disappears behind "No API key found for agy" (`extensions/agy/provider.ts`).** The provider's availability check required `agy models` to succeed. When that listing timed out (Google's "timed out waiting for available models"), was throttled, or failed, the shared probe cache recorded the failure with up to 30 minutes of backoff and Pi hid the whole provider, so every `agy/...` session and USAP agy worker stopped with Pi's "No API key found for agy. Use /login" message, even though `agy acp` was signed in and answering. Turns run over ACP and never need the model listing, so now only a missing agy binary or a signed-out account hides the provider; a slow, throttled or failing listing keeps the route usable and the turn names any real failure. Steak Pi still never uses Antigravity OAuth or `/login` for agy. Probe backoff and throttle floors are unchanged. An aborted check never reports agy as configured, and sign-in text (`signed out`, `not authenticated`, `unauthorized`, `token expired`) is recognised before a timeout or empty list so a signed-out agy is still hidden. Tests cover failing, throttled and timed-out listings, a signed-out listing that exits 0, an aborted check, and every error kind.

## 0.50.0 (2026-12-08)

- **Directory-grouped skill catalog v2 (`extensions/skill-catalog-lite/catalog.ts`, `src/skill-visibility.ts`, `src/prompt-budget.ts`).** Skills sharing a standard `<dir>/<name>/SKILL.md` layout are now grouped under a single `[dir: <dir>]` header instead of repeating the full directory path on every entry. Large skill libraries stay within the default 8 KiB budget with per-skill trigger phrases intact instead of overflowing and dropping all triggers; compact names-only fallback groups names onto comma-separated lines per directory. `hideSkill` and `skillIdentities` support raw XML, flat v1, grouped v2, and comma-separated compact catalogs.
- **Local-route fixed-prompt budget and late-section enforcement (`src/prompt-budget.ts`, `extensions/prompt-budget/index.ts`, `extensions/local/index.ts`).** Local-provider routes now apply a fixed-prompt token ceiling (`localMaxTokens`, default 6,000; `STEAK_PI_PROMPT_BUDGET_LOCAL_MAX_TOKENS`, `_LOCAL_SKILLS_BYTES`, `_LOCAL_MEMORY_BYTES`) even when the server's context window is 100K+ tokens, keeping cold prefill latency low while leaving project instructions whole. `before_provider_request` on local routes also runs `budgetSystemMessage` idempotently so sections appended by extensions loaded after `before_agent_start` (such as external memory extensions) are budgeted before dispatch.
- **Adaptive light tool loadout on local sessions (`src/adaptive-tools.ts`, `extensions/adaptive-tools.ts`).** Interactive sessions starting on a `local` provider now start in the light tool shape (deferring `ultraterm_subagents`, `ultraterm_hub`, and `todo` behind `load_tools` until needed by prompt intent, call count, loader invocation, existing plan/runs, or switching to a hosted model via `model_select`), cutting Turn 1 tool schema and guideline overhead on local routes.
- **Fix per-turn prompt-order extraction (`src/prompt-order.ts`).** `splitPerTurnTail` previously sliced from a per-turn marker (`USAP route availability` or `## Active todo plan`) to the end of the system prompt, dragging stable blocks appended later (work rules, file rules, memory packs) into the last user message on every turn and breaking KV prefix reuse. It now extracts only the exact per-turn block(s), keeping all stable sections in the cached system prefix.
- **Tighter USAP and todo tool schemas, descriptions, and prompt guidelines (`extensions/ultraterm-subagents.ts`, `extensions/todo.ts`).** Reduced verbose parameter descriptions and guidelines across all routes without changing validation rules or tool behavior.

## 0.49.33 (2026-12-07)

- **macOS local memory admission counts disjoint file cache, purgeable pages, and the compressible share of anonymous memory (`src/local/hardware.ts`).** `availableFromVmStat` previously took `free + max(inactive + speculative, file-backed + purgeable)`, which discarded active file cache whenever `inactive` was larger and ignored macOS's in-RAM VM compressor whenever `file-backed` was larger or idle apps sat uncompressed. On a healthy 36 GiB Apple-silicon Mac at 75–85% free memory pressure, that reported 15.4–17.7 GiB and refused even the 32K context floor for a 256K profile that loaded and ran cleanly. When `vm_stat` reports `Anonymous pages`, availability now sums the disjoint `Pages free`, `File-backed pages`, `Pages purgeable`, and 60% of non-purgeable `Anonymous pages` (preserving the queue fallback when `Anonymous pages` is absent), while still refusing loaded, overloaded, or too-small machines.
- **Deduplicate `-ctk` and `-ctv` in `serverArgs` (`src/local/profile.ts`).** Profiles specifying `-ctk`/`--cache-type-k` or `-ctv`/`--cache-type-v` in `extraArgs` no longer receive a duplicate default `-ctk q8_0 -ctv q8_0` ahead of them.

## 0.49.32 (2026-12-06)

- **Release pruning no longer deletes a release live sessions are loading when `ps` cannot see them (`src/update-releases.ts`).** Pruning asked `ps` which Pi sessions were running and read an empty answer as "none". Run from a sandboxed agent shell, `ps` succeeds but hides other processes, so `steak-pi update` removed 0.49.27 and 0.49.28 under two day-old slots, which then showed "Extension path does not exist" on every new session. A listing now counts only when it shows launchd (pid 1) with its age; anything less keeps every older release. Tests cover a hidden listing, a listing without ages, and the update path end to end.

## 0.49.31 (2026-12-06)

- **Local backend-error restarts check stop requests and record ownership before every give-up or spawn (`src/local/runtime.ts`).** `restartServer` now checks `asked()` after stopping the child, before each give-up (`RESTART_LIMIT`, `waitPortFree`, lock-busy), and after `preflight` before spawning a replacement. A displaced supervisor whose `server.json` no longer names its child never writes `gaveUp` to `restarts.json`, including when a replacement server holds the port.
- **Local transient failures at the turn limit follow retry caps, budget checks, and backoff (`src/subagents/coordinator.ts`).** `transientAtLimit` now classifies failures with `attempt - budgetContinuations`, requires `remainingRunBudgetMs >= delayMs + MIN_RESUME_BUDGET_MS`, and awaits `abortableDelay` before continuing.
- **Click-to-expand keeps the owed probe for a still-pending click (`src/tui/main-screen-clicks.ts`).** `expireOwed` no longer drops the owed cursor-position entry while its click is still pending.
- **Local budget floor notes report only raised axes (`src/subagents/local-budget.ts`).** `budgetFloorNote` now includes an axis only when `applied > asked`, so a resume clamp below the asked value is never reported as a raised floor.
- **Backend error log matching handles timestamp-only and level-only prefixes (`src/local/runtime.ts`).** `backendErrorOf` now accepts an optional timestamp and an optional single-letter level independently (rejecting non-`E` levels).

## 0.49.30 (2026-12-06)

Fixes from the review of 0.49.29.

- **A backend-error restart no longer gives up while another command holds the lock, and a stop during it is a stop (`src/local/runtime.ts`).** The restart used to wait on the local lock for about 10 s and then record a false `restart refused (lock-busy)`. A `local stop` that arrived meanwhile was recorded as a backend error. The restart now polls the lock without blocking, for up to 5 minutes. It ends as a stop as soon as one is asked for, so it cannot deadlock with `local stop`, which holds the lock while it waits for the supervisor. A failure during a stop is also reported as a stop.
- **Only llama.cpp's own diagnostic lines trigger a restart (`src/local/runtime.ts`).** The match used to apply anywhere in a log line, so a logged prompt or request dump that quoted `kIOGPUCommandBufferCallbackError`, `backend is in error state` or `decode() failed` could restart the server. Now a line counts only when its message (after the `10.52.188.338 E ` timestamp and level; at error level only) starts with a known shape: `error: … (…:kIOGPUCommandBufferCallbackError…)`, `ggml_metal_…: backend is in error state …`, or `srv|slot update_slots: … decode() failed: Compute error.`
- **A restart acts only on its own server (`src/local/runtime.ts`).** Under the lock, it now starts a new llama-server only if `server.json` still names this model and this supervisor's server. When the supervisor exits, it removes `server.json` only if the file still names its own server. Saving a restart keeps the last give-up in `restarts.json`.
- **The fallback memory estimate follows the KV cache types (`src/local/memory.ts`, `runtime.ts`).** When a model's GGUF cannot be read, the profile's KV figure (computed at q8_0) is now scaled to the larger of the `-ctk`/`-ctv` types.
- **The prompt cap follows a mid-run restart (`extensions/local/index.ts`).** Before each request, the session reads the server's running context from `server.json`. A restart that lowered the context therefore lowers the prompt cap too.
- **Click-to-expand pairs each cursor reply with its own probe (`src/tui/main-screen-clicks.ts`).** A retry used to overwrite the click's cursor line, so a late first reply was mapped to the wrong row. The owed replies are now a queue of probes, each with its own cursor line. A reply is dispatched only if it belongs to the pending click. Owed replies expire after 10 s and are cleared when reporting turns off or the bridge is disposed, so ctrl+F3 (`ESC[1;5R`) is no longer swallowed.
- **A resumed local run records the budgets it really has (`extensions/ultraterm-subagents.ts`, `src/subagents/local-budget.ts`).** After the resume clamps the budgets to the checkpoint's, `budgetFloor.*.applied` now holds the clamped values.
- **A transient failure at the turn limit continues a local worker (`src/subagents/coordinator.ts`).** On a local route with a saved session and continuations left, a dropped connection or 5xx on the turn that used the last of the allowance now continues the session, like a turn-budget stop, instead of ending the worker.

## 0.49.29 (2026-12-06)

- **The local start check sizes the KV cache at the cache type in use (`src/local/memory.ts`, `hardware.ts`).** `-ctk`/`-ctv` now set the bytes per KV element (q8_0 about 0.53x f16, q4_0 about 0.28x) for K and V separately, and the attention indexer cache follows `-ctk`. The compute buffer budget is recalibrated from measured `-lv 4` runs at 262144 and 131072 cells (1682 MiB at 262144 x 512, 2761 MiB at 262144 x 1024). A profile can therefore trade `-ub` and `--cache-ram` for a larger context and see the real need.

- **A llama-server with a broken GPU backend is restarted automatically (`src/local/runtime.ts`, `cli.ts`).** On 2026-12-06 another process took GPU memory, and a Metal command buffer failed (`kIOGPUCommandBufferCallbackErrorOutOfMemory`). After that, the shared server answered every request with HTTP 500 "Compute error" while `/health` stayed green. It stayed broken until it was restarted by hand, and two UltraBot schedules failed. The supervisor now watches `server.log` for `kIOGPUCommandBufferCallbackError…`, `backend is in error state`, or `decode() failed: Compute error` (3 times within 5 minutes). When it sees one, it logs `supervisor: backend error (<cause>); restarting` and restarts llama-server with the same arguments. Before the restart it runs the memory check again, which may lower the context but never raises it. Leases stay in place and `server.json` points to the new process. At most 3 restarts happen in 30 minutes. After that, or when the memory check refuses the restart, the server is stopped and the cause is saved in `restarts.json`. `steak-pi local status` shows the last restart and its cause, plus any stop caused by the limit.

## 0.49.28 (2026-12-06)

- **No more "click-to-expand: terminal did not answer the cursor position request" warnings (`src/tui/main-screen-clicks.ts`).** Each click sends a cursor position query (`ESC[6n`) with a 500 ms limit. While Pi was busy (startup, session resume, rendering an error), Node ran the timeout before it read the reply that was already waiting on stdin. The probe was counted as unanswered, a yellow warning appeared, and the late reply then went to the editor as input. The limit is now 1.5 s and only counts after stdin has been read; an unanswered probe is retried once; late replies are always consumed. Probe problems go to a debug log (`~/.cache/steak-pi/click-expand.log`, `STEAK_PI_CLICK_EXPAND_LOG`). After two clicks in a row get no answer, click reporting turns itself off so plain terminal selection works. Pi shows one notice per session about this, and only when `STEAK_PI_CLICK_EXPAND=1` was set explicitly.

- **The click-expand debug log is bounded (`src/tui/main-screen-clicks.ts`).** It rotates at 256 KiB and keeps one old copy (`click-expand.log.1`).
- **Local-model workers get budgets that fit the local model (`src/subagents/local-budget.ts`, `coordinator.ts`, `policy.ts`).** A USAP run on a `local/...` route now gets at least 96 turns per worker and 60 minutes (larger asked values stay), recorded on the run as `budgetFloor` and named in the dispatch result. A local worker stopped by its turn budget continues its own session with a fresh allowance, and a running local worker with a saved session is not cut off at the run deadline: the deadline moves out by the run's budget. Each worker gets at most 2 continuations, shown in status and diagnose. Before this, workers sized for hosted routes stopped mid-edit with no report (two time-budget stops after 8 and 10 turns, one turn-budget stop at 16/16). Hosted routes are unchanged.
- **The local start check measures memory per component (`src/local/memory.ts`, `gguf.ts`, `hardware.ts`, `runtime.ts`).** It now counts GPU-resident weights (Metal wires them even when memory-mapped), the KV and indexer caches, recurrent state, the draft model, the compute buffer (which grows with context x `-ub`), the prompt cache and a 1 GiB margin. Weights read lazily from the SSD (for example `per_layer_token_embd` placed on the CPU) are not counted. The old flat estimate was about 4.4 GiB too low at 262144 tokens, so a start could overcommit memory. Available memory is read from `vm_stat` without counting pages twice, and a refusal names each component.
- **Adaptive context (`src/local/runtime.ts`, `memory.ts`, `profile.ts`, `extensions/local/index.ts`).** When the profile's context does not fit in the memory that is free, `steak-pi local start|ensure` steps down (ctx/2, ctx/4, ...) to the largest context that fits, down to the profile's `minCtx` (default 32768), instead of refusing. `status`, `ensure`, `start` and `check` show `ctx 131072 (asked 262144; memory: X GiB available)`. A server started small is restarted at full size only when no other session holds it. Pi sessions cap prompts at the context the server actually runs.

## 0.49.27 (2026-12-06)

- **A busy machine no longer drops an AGY session to headless mode (`extensions/agy/acp/transport.ts`, `acp/stream.ts`).** Before each turn, `auto` transport ran `agy acp --help` with an 8 s limit; under heavy load (many panes, local model, builds) that check timed out and the pane silently switched to headless `agy`, showing "agy acp --help failed or reported no ACP support" and raw `› agy read_file:` lines instead of Pi's guarded tools. The probe now retries once with 20 s after a timeout, remembers a confirmed ACP binary per path, mtime and size (an agy upgrade re-checks), and treats a cancelled probe as a cancellation instead of a fallback. When it does fall back, the message names the real cause (`ACP unavailable (<reason>); falling back to headless agy`).

## 0.49.26 (2026-12-06)

- **Faster local model cold-boot detection (`src/local/runtime.ts`).** `steak-pi local ensure` now polls `/health` every 150 ms instead of 1,000 ms while waiting for `llama-server` to finish loading, cutting up to ~0.85 s of idle polling delay on every cold start.
- **No duplicate `--cache-ram` flag (`src/local/profile.ts`).** `serverArgs()` omits the default `--cache-ram` when a local profile already passes `--cache-ram` in `extraArgs`.

## 0.49.25 (2026-12-05)

- **AGY provider startup no longer exits with "Model not found" on a cold or throttled probe cache (`extensions/agy/provider.ts`, `models.ts`, `probe-cache.ts`).** The `agy` provider previously registered an empty synchronous model list before its background `agy models` refresh ran, so starting Pi with `--model agy/<id>` could fail immediately with exit code 1 whenever the shared probe cache was absent, expired, or throttled. The provider now seeds its synchronous list from the last known cached models (`lastModels` persisted across TTL expiry and transient probe failures) plus any explicitly requested CLI `agy/<id>` (keeping zero built-in model IDs in source), and reconciles against the live `agy models` list on refresh.

## 0.49.24 (2026-12-05)

- **An idle local model gives its memory back after 2 minutes, not 10 (`src/local/runtime.ts`).** Once no session is running a prompt on a `local/...` model, the supervisor now stops `llama-server` after 2 minutes, freeing the 15-20 GB its weights and KV cache hold; the next prompt loads it again. A pane left open at its prompt already holds no lease, so this applies to it too. `STEAK_PI_LOCAL_GRACE_S` still overrides the default (now 120).
- **A subagent run with a failed worker no longer shows a green check when collapsed (`src/tui/tool-summary.ts`).** A settled run whose worker failed, timed out or was cancelled now shows `!` and that worker's own error (for example "Turn budget reached"), instead of `✓` with the cause hidden behind ctrl+o. The TUI smoke test that checks this had been failing since 0.49.20.

## 0.49.23 (2026-12-03)

- **Old large tool outputs are shortened in later requests (`extensions/ultracompress/src/elide.ts`).** A long test log or grep dump used to be re-sent in full with every later turn until the session compacted. Once a `bash`, `grep`, `find`, `ls` or `read` output over 16,000 characters is three assistant turns old, later requests carry its first and last part (6,000 characters) and a note saying where the rest is: the saved bash log, the file to read again, or the command to re-run. The session file is never changed. Outputs are shortened in batches (once 200,000 characters can go at once), decided from the history alone, so requests stay byte-identical between batches and the prompt cache is rewritten rarely. Replayed over last week's sessions: about 1.56B fewer cache-read tokens for 67 cache rewrites. Errors, images, edits, subagent reports and recall results are never touched. Turn off or tune with `elide` in `~/.pi/agent/ultracompress.json` (`enabled`, `minChars`, `afterTurns`, `keepChars`, `batchChars`, `tools`).

## 0.49.22 (2026-12-03)

- **Claude subagent workers use the 5-minute prompt cache (`src/subagents/claude-worker.ts`).** A worker runs its turns back to back: in one week 99.96% of worker cache reads came less than 5 minutes after the previous turn, yet every worker cache write was billed at the 1-hour rate (2x input instead of 1.25x; 52M tokens). Workers now set `FORCE_PROMPT_CACHING_5M=1`, which costs 37.5% less per write and loses nothing a worker uses. Interactive Pi sessions keep the 1-hour cache: 6-9% of their cache reads come 5-60 minutes after the previous turn, so 5 minutes would cost more there.

## 0.49.21 (2026-12-03)

- **Dependency security fixes (`package.json`, `package-lock.json`):** cross-spawn 7.0.6 -> 7.1.2 and minimatch 11.0.3 -> 11.0.10 through `overrides`, clearing the three open advisories (one critical, one high, one moderate). `npm audit` reports 0 vulnerabilities. No behaviour change.

## 0.49.20 (2026-12-03)

USAP and todo audit: safer when several terminals dispatch subagents on one machine, tighter agy and steak-dsh worker isolation, and a stricter todo tool.

- **Several terminals at once (`src/subagents/machine-slots.ts`, `worktree.ts`, `checkpoints.ts`, `capacity.ts`, `coordinator.ts`):** slot leases, queue tickets, checkpoint owners and worktree metadata now record the holder's process start time, so a crashed holder whose PID the OS reuses no longer wedges machine slots or checkpoints. Dead queue tickets are swept. A `global` acquire no longer takes two slots. Git worktree add/remove/prune/branch-delete are serialized per repository across processes (a dead claimant's lock is recovered). Orphan sweeps never touch another live session's worktree. A failing `git status` now counts as dirty, so unverified edits are never removed. Long or colliding task ids get distinct branches. Duplicate task ids are refused before any worktree is made. Provider names like `toString` no longer break capacity lookups.
- **agy workers (`extensions/agy/*`):** a USAP agy worker requires ACP and never falls back to headless agy with its unguarded native tools. It never inherits the parent's permission or plan handlers. Native write/edit/shell are refused on read-only or no-shell leaves. The main session's start, tree and compact events no longer kill running background agy workers. Host transcript variables are not passed to agy. Errors name the real RPC method and signal.
- **steak-dsh workers (`src/subagents/dsh-worker.ts`, `dsh-routes.ts`):** reserved providers are refused at admission instead of crashing at launch. New nested owned paths inside the run directory work. An early exit reports its real code and stderr instead of `EPIPE`. A grandchild holding the pipes no longer hangs the worker. The frame-size bound holds per line. `apply_patch` edits are journaled. The worker's own finish guard is off (the parent owns completion).
- **Dependent agy tasks get `#seq` board citations (`src/subagents/coordinator.ts`):** agy workers can read the relay board, so they now receive the same predecessor citations as Pi workers.
- **Tool surface (`extensions/ultraterm-subagents.ts`, `src/subagents/render.ts`, `relay.ts`, `turn-budget.ts`):** results list failures at the top so truncation cannot hide them. Panels show all 64 tasks, not 8, and count failures separately from done. `hub wait` returns a parent message that was already queued instead of timing out. A rejected `send`/`redirect` is an error. Invalid `mode`, `outcome` and `source` values are named errors. Schema text matches the runtime (agy, readPaths, clean-repo worktree rule). The bundled USAP skill drops stale claims.
- **Todo (`src/todo-core.ts`, `src/todo-render.ts`, `extensions/todo.ts`):** a block reason no longer survives start, done or a blank re-block, so a stale external reason cannot satisfy the finish guard. Blank or duplicate phase and task names are refused. `append` and `block` validate their input instead of corrupting `todo.json`. `unblock` on a task that is not blocked is an error. The panel survives compaction and renders at very narrow widths.
- **Finish guard (`extensions/finish-guard.ts`):** a forked session no longer inherits its parent's open todo items, and an errored todo result never seeds state.

## 0.49.19 (2026-12-03)

- **One-shot Gemini 4 Neon calls stop paying for rules twice (`extensions/agy/stream.ts`).** Pi already sends its rules, memory and identity in the prompt, but each `agy` stream-json call also let the steak-antigravity plugin's SessionStart hook add AGENTS.md, work rules, memory and pane identity again (about 10k characters per call). That hit 1,565 batch translation and summary calls in one week. These calls now set `STEAK_PI_ACP_HOST=1`, as the ACP path always has, so plugins skip the duplicate.

## 0.49.18 (2026-12-03)

Token waste fixes from a week of session history (measured on the operator machine; Claude cache-write tokens are the expensive part):

- **Screenshots no longer rewrite the Claude prompt cache every few reads (`extensions/claude-code/transcript.ts`).** Older large images are replaced by a short note so requests stay small; that replacement window moved every 4 images, and each move changed an early message, so Claude wrote the whole conversation to its cache again. That followed a quarter of all image reads: 127 rewrites, about 44M cache-write tokens a week. The window now moves every 12 images (about 34 rewrites, ~13M), while a request still carries at most 15 large images.
- **The run-inspection tool arrives with the dispatch tool (`extensions/ultraterm-subagents.ts`, `src/adaptive-tools.ts`).** `ultraterm_hub` used to appear after the first dispatch, which changed the tool list mid-conversation and rewrote the cache (48 rewrites, ~4.9M cache-write tokens a week). It is now offered from the start wherever `ultraterm_subagents` is, and grows together with it in light one-shot sessions.
- **The commonest dispatch refusal names its fix (`src/subagents/policy.ts`).** `ownedPaths ... is outside cwd` (30 of 135 refused dispatches in a week) now says which cwd it checked and how to fix it, so the next call is right instead of a retry.

## 0.49.17 (2026-12-03)

- **Prorated plan spend for OAuth login accounts (`src/subscription-first-routing.ts`, `src/tui/prorated-spend.ts`, `src/tui/render.ts`, `extensions/statusline.ts`):**
  - Added an `oauth` parameter (default `false`) to `isFlatPlanRoute(model, oauth)` and passed `ctx.modelRegistry.isUsingOAuth(model)` from `extensions/statusline.ts` (keeping unproven or throwing checks metered), plus a fallback to an interactive virtual chain's first configured route before the first assistant reply.
  - Mapped `anthropic` (Claude OAuth login) to the same account, plan, quota-window, and telemetry pool resolution as `claude-code`, and mapped `google-gemini-cli` like `google-ai-plan`/`antigravity`.
  - Classified assistant messages in `collectUsage` via a route predicate so OAuth flat-plan messages with catalog list `cost.total > 0` are attributed to plan token buckets and excluded from metered `usage.cost`, eliminating list-price double-counting in both pure OAuth and mixed sessions.

## 0.49.16 (2026-12-02)

- **Test fixtures can no longer outlive a test run (`test/`).** Fixtures that loop forever (some ignore SIGTERM to test cleanup) could keep running after an interrupted run. Each one now exits on its own after 120 seconds, and `test/fixture-lifetime.test.ts` fails if a new forever-loop lacks that limit. Nothing that ships changed. Runaway agents whose tmux server died are stopped by UltraTerm 4.10.82's orphan guard.

## 0.49.15 (2026-12-02)

- **`ctrl+o` hint only on the live tool burst (`src/tui/tool-collapse.ts`, `src/subagents/render.ts`):** Finished tool bursts, failed single steps and settled subagent lines no longer repeat a right-aligned `ctrl+o`; it shows only on the burst still in progress and disappears when the burst is sealed. The `ctrl+o` expanded view no longer repeats `ctrl+o to collapse` on every block.
- **Click to expand in regular (tmux) mode (`src/tui/main-screen-clicks.ts`, `extensions/statusline.ts`):** Pi's regular TUI never enabled mouse reporting, so clicking a finished block did nothing. Steak Pi now turns on press/release click reporting (no motion) when UltraTerm sets `ULTRATERM_MOUSE_CLICKS=1` (or `STEAK_PI_CLICK_EXPAND=1`), maps the clicked row to the rendered line with a cursor-position query and Pi's own cursor bookkeeping, and passes a normal click to Pi's components, so any finished burst opens and closes with a click. Reporting is switched off whenever the terminal stops (exit, suspend, external editor). `STEAK_PI_CLICK_EXPAND=0` turns it off.
- Pin README and INSTALL examples to the current version (the documentation test had drifted to 0.49.11).

## 0.49.14 (2026-12-02)

- **Deduplicate active USAP subagent rendering and suppress stray poll entries (`src/tui/tool-collapse.ts`):** Remove the duplicate inline `renderLiveSubagentCard` bordered box from collapsed tool bursts so running `ultraterm_subagents` dispatches stack cleanly inside the collapsed step summary (while keeping the pinned active `Subagents` pane above the editor), and suppress finished non-error routine `ultraterm_hub` polls (`status`/`wait`/`inbox`/`list`) for runs already dispatched in an earlier burst so no stray standalone subagent calls remain in scrollback. Failed dispatches keep their concise error line, and click / `Ctrl+O` expansion preserves full subagent task details.

## 0.49.13 (2026-12-02)

- **Fix 100% CPU TUI freeze during multi-turn background subagent runs (`src/tui/tool-collapse.ts`):** Make `ToolBurstStore` subagent run state monotonic once settled (so re-rendering an earlier background `ultraterm_subagents` call whose historical result says `state: "running"` never regresses a settled run back to `"running"`) and guard every `invalidate()` callback against synchronous re-entrancy (`Pi` `ToolExecutionComponent.invalidate()` synchronously invokes `updateDisplay()` -> `renderCall`/`renderResult`). Prevents the cross-burst `invalidate()` ping-pong recursion that locked active Pi panes at 100% CPU and blocked keyboard input.
- **Gray out completed steps and settled bursts (`src/tui/tool-collapse.ts`, `src/subagents/render.ts`):** Render all text inside completed/settled tool bursts, pure-exploration lines, mutated-file rows (paths and diff/line badges), failure detail lines, settled single-step lines, click-expanded settled rows, and completed subagent compact lines in calm `muted` gray, keeping only the status glyph (`✓` green, `!` red, `⊘` amber) colored while active `◆ Working`/`◆ Thinking` work retains its live accent.

## 0.49.12 (2026-12-01)

- Exclude lent/reserve accounts (router `reserve` block) from `onlyWhen` every-account checks in `src/model-route-policy.ts` and `src/subagents/provider-quota.ts` so a healthy last-resort reserve account no longer holds back conditional fallback routes when every own account is short (falling back to evaluating all accounts if every configured account is a reserve).

## 0.49.11 (2026-12-01)

- Composer TUI accents & status color: paint `● ready` (and resumed/compacted idle states) in green (`success`), paint the left composer prompt gutter (`╰─ `) in Steak Red (`accent`) across all thinking levels (preserving amber `bashMode` when in `!` bash mode), and paint the filled context progress bar (`━`) in Steak Red (`accent`) below 70% while keeping the numeric context readout calm `muted`.
- Full todo list support for `agy` ACP (Gemini 4 Neon): preserve TypeBox `anyOf`/`oneOf` literal enums in `mcp-bridge.ts` so `pi_todo`'s `op` enum (`init|start|done|drop|block|unblock|append|rm|view`) is advertised intact in both MCP schemas and `[Pi tool schemas]`; shadow built-in `update_steps` in `session.ts` and direct Neon to use `pi_todo` in `buildAcpPrompt`; and mirror ACP `sessionUpdate: "plan"` updates into Steak Pi's pinned TODO panel whenever `pi_todo` does not already own it.

## 0.49.10 (2026-12-01)

- Restore Steak Pi's signature splash of refined crimson red strictly for the composer/brand `accent` (`◆`, `borderAccent`, brand mark) across `steak`, `steak-oled`, and `steak-light`, while keeping the transcript, headings, links, bullets, tool titles, hints, and normal context bar calm and monochrome-first.

## 0.49.9 (2026-12-01)

- Redesign `steak`, `steak-oled`, and `steak-light` around a calm monochrome-first hierarchy (100% explicit hex tokens, zero xterm-256 indexes, every text token >=4.5:1 WCAG AA): neutral headings, links, bullets, tool titles, and keywords; subtle slate-blue inline code; quiet hairline borders; sparing semantic colors for errors, success/diffs, warnings, and a calm steel-blue prompt accent distinct from error red.
- Quiet noisy TUI renderer tokens: normal context meter (<70%) renders in `muted` instead of `accent`, `Ctrl+O` hints and settled subagent durations render in `muted`, subagent box frames use the hairline `border` token unless errored, git commit milestones render in `muted`, and failure details use a single error glyph instead of walls of red text.

## 0.49.8 (2026-12-01)

- Collapse completed subagent runs into the compact tool burst steps instead of leaving finished bordered cards in scrollback, and deduplicate repeated `ultraterm_hub` status/wait polls for the same `runId` across interleaved tools and turns so at most one live subagent box ever renders per active run (full card still available via `Ctrl+O` or `/tools verbose`).
- Hide `ultraterm_hub` `diagnose` and `list` bookkeeping calls in compact TUI mode (unless failed or expanded) and format `diagnose` (and any raw JSON hub payload) cleanly in `renderSubagentResult` instead of dumping raw JSON lines.
- Render `ultraterm-subagents-complete` notifications as a single compact line when compact tools are enabled (full card on `Ctrl+O` or `/tools verbose`).

## 0.49.7 — 2026-12-01

- **Hide noisy `ultraterm_hub` route-evidence boxes in compact TUI (`src/tui/tool-collapse.ts`, `extensions/compact-tools.ts`, `src/subagents/render.ts`):** Treat internal `ultraterm_hub` bookkeeping actions (`routes`, `record-outcome`) as quiet in compact mode so they no longer break active tool bursts or dump raw `Route evidence: …` / `timeWeight` diagnostics into the terminal; `Ctrl+O` expansion, `/tools verbose`, and error results still show full details, and standalone collapsed `renderSubagentResult` summarizes `routes` and `record-outcome` in one line.

## 0.49.6 — 2026-12-01

- **Keep every Pi tool eager in `agy acp` (`extensions/agy/acp/mcp-bridge.ts`, `stream.ts`):** Compact oversized Pi MCP tool schemas below `agy`'s ~640-byte per-tool eager ceiling (so `pi_read`, `pi_edit`, `pi_grep`, `pi_todo`, `pi_ultracompress_recall`, `pi_ultraterm_hub`, and `pi_ultraterm_subagents` are never silently dropped to inaccessible lazy tools in ACP mode) while emitting a concise `[Pi tool schemas]` reference in the system instructions for any compacted tool.
- **Stop ACP permission hangs on shadowed built-in tools (`extensions/agy/acp/session.ts`, `stream.ts`):** Auto-reject built-in Antigravity tools (`read_file`, `edit_file`, `write_file`, `run_command`, `find_by_name`, `grep_search`, `list_dir`, `invoke_subagent`, etc.) when Pi already declares the matching `pi_*` tool so unattended panes never block on `ctx.ui.confirm` until the 10-minute ACP idle timeout or bypass Pi's guards; pause the ACP idle watchdog while any genuine unshadowed permission dialog is open; and route Pi tool results through `turn.answer()` so the ACP inactivity timer resets after every tool step.

## 0.49.5 — 2026-12-01

- Prevent live sibling Steak Pi panes from clobbering each other's `~/.ultraterm/agent-state/<session>.json` file after slot renumbering by writing a PID-disambiguated `<session>.<pid>.json` when another live peer owns the primary file (and sweeping dead-PID disambiguated files on startup).
- Suppress transient mid-turn `! error` badges in the composer band while an active compact burst (`suppressActiveStatus`) already owns live working status, and keep the live `◆ Thinking` prefix on single failed tool calls while `thinkingAfter` is active; settled errors remain visible.
- Emit non-secret `claudeAccount` identifiers on Claude Code turn-relay diagnostics so session telemetry attributes alternate-directory runs to the right account.

## 0.49.4 — 2026-12-01

- Resolve the Claude account router id from `PI_CLAUDE_CODE_CONFIG_DIR` / `CLAUDE_CONFIG_DIR` (or default `~/.claude` for usage ingestion) via `~/.config/ultraterm/claude-accounts.json` whenever `ULTRATERM_PROVIDER_ACCOUNT` is unset or inherited from another account, so owner reserves and live `rate_limit_event` usage reporting stay active for every `CLAUDE_CONFIG_DIR` invocation.

## 0.49.3 — 2026-12-01

- **Activity-aware ACP inactivity watchdog (`extensions/agy/acp/jsonrpc.ts`, `session.ts`, `tool-loop.ts`, `stream.ts`):** Replaced the fixed 30-minute wall-clock timeout on `session/prompt` (which killed actively streaming multi-step turns mid-sentence with `no ACP response within 1800000ms`) with a 10-minute inactivity watchdog (`STEAK_PI_AGY_ACP_IDLE_TIMEOUT_MS`) that resets on every inbound ACP frame and pauses while Pi executes a parked MCP tool call, while still timing out and recycling genuinely hung sessions.
- **Universal Pi 1.0.4 `google-ai-plan` subpath resolution for git/npm installs without local `node_modules` (`extensions/google-ai-plan/pi-ai-subpath.ts`, `test/extension-loader.test.ts`):** Resolved `@earendil-works/pi-ai/dist` through `createRequire().resolve("@earendil-works/pi-ai/compat")` and `NODE_PATH` in addition to ancestor directory walks, so `pi install git:...` checkouts with zero local `node_modules` load cleanly under Pi 1.0.4.
- **Git-install version detection and update cleanup (`bin/steak-pi`, `test/steak-pi-updater.test.ts`):** Matched unpinned `git:` repository entries in `pi_spec()`, read the installed git/local package's real `package.json` version in `loaded_version()`, and compared against `loaded_version()` (pruning stale duplicate entries) during `steak-pi update`.

## 0.49.2 — 2026-12-01

- **Google AI Plan extension loader fix (`extensions/google-ai-plan/pi-ai-subpath.ts`, `vendor/callback-server.ts`, `google-interactions.ts`):** Resolved internal `@earendil-works/pi-ai` dist subpaths via `createRequire` instead of static subpath imports that Pi 1.0.4's jiti `@earendil-works/pi-ai -> dist/compat.js` prefix alias rewrote into broken paths, eliminating the startup extension load error. Added a real Pi `DefaultResourceLoader` regression test (`test/extension-loader.test.ts`) verifying every extension in `package.json` loads with zero errors.
- **Accurate prorated subscription spend without `~` prefix (`src/tui/prorated-spend.ts`, `src/tui/render.ts`, `extensions/statusline.ts`):**
  - Removed the `~` prefix on prorated plan spend in the companion footer (`$0.036` instead of `~$0.036`).
  - Deduplicated `telemetry.sqlite3` window queries by physical file (`device`, `inode`) and `source_session_id` using a timestamp-first `MATERIALIZED` CTE (~20 ms on multi-GB telemetry DBs), eliminating symlink/copy double-counting.
  - Isolated per-account Claude Code pools to `<configDir>/projects/` so multi-account setups never pool separate subscriptions or double-count Pi session logs, excluded `-free` / `:free` routes from both session proration and paid-plan denominators, added zero-lag self-exclusion for Pi-indexed pools, added model-aware API reference weighting across mixed tiers, and required explicit operator-configured `creditRates` (with optional UTC off-peak multiplier) for credit-allowance plans.

## 0.49.1 (2026-12-01)

### Fixed
- **Prorated subscription spend in the companion footer (`src/tui/prorated-spend.ts`, `extensions/statusline.ts`, `src/tui/render.ts`):** Replaced `plan N req` on flat-plan routes with honest prorated USD spend (`~$0.036`) matching UltraTerm's proportional governing-window accounting (`window_seconds / cycle_seconds`), reading operator-configured plan prices from `~/.ultraterm/spend.json` and optional `~/.config/ultraterm/spend-plans.json` plus local non-PII quota/telemetry snapshots (falling back to `plan` when pricing or quota data is unavailable).
- **Eliminated `Working` + `└ ◆ Thinking` + footer `◆ thinking` duplication and premature checkmarks (`src/tui/tool-collapse.ts`, `extensions/compact-tools.ts`, `src/tui/render.ts`):**
  - While the model is thinking mid-burst, the burst header renders directly as `◆ Thinking · 4 steps` (or `◆ Thinking · 14 commands` for homogeneous bursts) instead of stacking `◆ Working` over a redundant `└ ◆ Thinking` child line, and suppresses the duplicate `· ◆ thinking` / `· ◆ tool` suffix on the composer band directly below it.
  - Drops tautological counts like `14 steps · 14 commands` (showing `14 commands` directly), removes the redundant second `◆` glyph on active child rows, keeps active bursts in `◆ Thinking` between tool calls so green `✓` never flashes mid-turn, and extracts Node built-in test runner TAP pass counts (`# pass N`).
- **Fixed cross-version `/reload` USAP checkpoint collisions (`extensions/ultraterm-subagents.ts`, `extensions/compact-tools.ts`):** When `/reload` runs after a Steak Pi upgrade while a pane still carries an older CLI `--extension` path, the newer release now adopts the existing `CheckpointStore` for the same Pi `AgentSession` (matching `ctx.sessionManager`) instead of degrading to `USAP checkpoints memory-only`, and unwraps any earlier `compact-tools` renderer wrapper cleanly. Distinct duplicate hosts still fail closed read-only.

## 0.49.0 (2026-12-01)

### Added
- **Compact contextual tool-call collapsing (`extensions/compact-tools.ts`, `src/tui/tool-collapse.ts`, `src/tui/tool-summary.ts`):** Consecutive tool calls stack and collapse into a concise 1–3 line outcome-focused summary via Pi's native `registerToolRenderer` (`renderShell: "self"`), keeping prompts and assistant prose on screen instead of flooding the terminal with giant tool boxes.
- **Outcome-focused summaries:** Deduplicates edited/written files with accumulated `+/-` diff stats, surfaces git commits/pushes and test pass counts, shortens multi-line shell commands/heredocs, classifies read-only shell checks and `grep`/`rg` exit-1 no-matches cleanly, surfaces unresolved failures while marking later-passing retries as recovered, coalesces consecutive `ultraterm_hub` polls for the same run, keeps `ultraterm_subagents` cards and inline images intact, and adapts cleanly down to narrow split panes (20–64 columns).
- **Repeated `Thinking...` suppression (`src/tui/thinking-collapse.ts`):** Suppresses repeated hidden-thinking placeholders on tool-only turns inside bursts while `ctrl+t` reveals thinking and visible assistant prose stays intact (per-block placeholders inside bursts are hidden).
- **Click vs `ctrl+o` expansion and `/tools` toggle:** Clicking a collapsed burst opens a 1-line-per-step tree; pressing `ctrl+o` expands full native tool output and diffs; `/tools [compact|verbose|status]` toggles live in-session, and `STEAK_PI_COMPACT_TOOLS=0` opts out at launch.

### Fixed
- **Normalized `agy` / flat-plan token counts, context window, and plan footer readout:**
  - Built-in flat-plan CLI adapters (`process://agy` and `process://claude-code`) and virtual selections routed to them now classify as flat-plan routes in `isFlatPlanRoute`, rendering `plan N req` instead of `$0.000` while preserving real metered dollar spend in mixed sessions.
  - `collectUsage`, the composer band, and `usageSummary` use granular token buckets when present and fall back to a high-water `usage.totalTokens` occupancy watermark only when no granular buckets exist (fixing `0 tok` without ever summing occupancy across steps or double-counting on flush races).
  - `agy acp` now records per-step usage on every `toolUse` and `stop` turn (reading exact incremental `input_tokens`/`cache_read_tokens`/`output_tokens` across multi-chunk local transcripts when present and clamping whole-turn `session/prompt` fallback `totalTokens` to single-call occupancy) and persists server-learned context windows in the shared probe cache even before a models probe succeeds, honoring learned windows in the footer even for frozen `Model` objects.

## 0.48.5 (2026-12-01)

### Fixed
- Keep `agy acp` `session/prompt` alive for multi-step tool turns (30-minute floor, configurable via `STEAK_PI_AGY_ACP_TURN_TIMEOUT_MS`, cancellation still instant via `AbortSignal`) instead of letting Pi's 300 s single-HTTP-request timeout kill long tool loops mid-run.
- Automatically recycle poisoned `agy acp` sessions after a prompt timeout, abort, or stuck-prompt `-32603` error (`Can't add this prompt to session ... waiting for a permission or question answer`) so automatic retries and manual `resume` recover cleanly on a fresh session instead of failing repeatedly.

## 0.48.4 (2026-12-01)

### Fixed
- Pass `STEAK_PI_ACP_HOST=1` to `agy acp --process-per-session` so plugins installed in `agy` (such as `steak-antigravity`) do not boot a duplicate nested USAP MCP bridge or duplicate hooks inside a Steak Pi session.
- Forward `agy acp` `session/request_permission` calls matching `MCP Tool pi_<tool>` titles (in addition to `mcp_pi-tools_pi_<tool>` names) straight to Pi's guarded tool loop, and auto-reject external shadowed `ultraterm_subagents` / `ultraterm_hub` MCP calls when Pi already provides them over `pi-tools` — eliminating `"Allow agy to MCP Tool ultraterm_hub?"` permission prompts and keeping USAP subagents visible inside Steak Pi's UI.
- Keep `ultraterm_hub` active at `session_start` on `agy` provider sessions and recycle an idle ACP session when Pi activates new tools mid-session so `pi_ultraterm_hub` and dynamically enabled tools are always advertised to `agy acp`.

## 0.48.3 (2026-12-01)

### Fixed
- Extract Pi 1.0.4 structured `system` message `sections` (such as USAP task briefs and `<cwd>`) in `extensions/agy/acp/stream.ts` (`buildAcpPrompt`) and instruct `agy acp` to call the loopback `pi-tools` MCP tools when Pi tools are advertised.

## 0.48.2 (2026-12-01)

### Fixed
- Forward `agy acp` `session/request_permission` calls for declared loopback `pi-tools` MCP tools (`mcp_pi-tools_pi_<tool>`) directly to Pi's guarded tool loop (`ownedPaths`, `readPaths`, `allowBash`, read-only reviewer guards), while keeping all native `agy` and undeclared tools strictly denied in headless USAP workers.

## 0.48.1 (2026-12-01)

### Fixed
- Avoid mutating frozen `Model` objects (`contextWindow`, `thinkingLevelMap`) inside `extensions/agy/acp/stream.ts` so USAP workers (whose `Model` is `Object.freeze`d) stream cleanly over `agy acp --process-per-session`.

## 0.48.0 (2026-12-01)

### Added
- Support `agy/*` (Google Antigravity CLI) as a first-class USAP subagent route through Steak Pi's ACP bridge: `pi-worker` registers an isolated `agy` provider per leaf (`sessionKey`, task `cwd`, pre-populated model) and closes the leaf's ACP child and loopback MCP bridge on completion or abort.
- Add `harness: "agy"` to `HARNESS_IDS` and optional operator-configured `agyDefaults` (`{ worker, reviewer, thinking }`) in `routing.json` (provider-neutral: no default model is shipped), dispatching `agy/<model-id>` leaves through Pi's guarded tool sandbox (`ownedPaths`, `readPaths`, relay steering, checkpoints, and worktree isolation).
- Treat `agy` (`baseUrl: "process://agy"`) as a built-in CLI subscription route in `isSubscriptionOrLocalRoute` (matching `claude-code`), so `agy/*` runs without metered paid-route denial and works in plan-only projects.

## 0.47.2 (2026-11-30)

- **Stop the Antigravity (`agy models`) probe storm (`extensions/agy/`).** `listAgyModels` now merges concurrent callers (single-flight), caches failures with exponential backoff (60 s to 30 min, with a 15 min floor on `HARD_THROTTLE` / `RESOURCE_EXHAUSTED` / `429` / rate-limit output), shares a private `0600` cross-process file cache (`~/.pi/agent/agy-probe-cache.json`, 10 min positive TTL, 30 s cross-process probe floor with expiring `O_EXCL` claim lock, URL scrubbing), and always runs probes from `os.homedir()` instead of `process.cwd()`. `/agy-status` may bypass the positive TTL while still honoring the 30 s floor. Documented in `docs/AGY.md` and `PRIVACY.md`.
- **Approve explicitly named allowlisted paid routes for USAP overrides (`src/explicit-paid-route.ts`, `src/subagents/pi-worker.ts`, `src/subscription-first-routing.ts`, `src/model-route-policy.ts`).** A worker run whose route was explicitly named via USAP `model` or `profile` now receives `createLaunchedRouteApproval` covering only that exact launched `(provider, id, baseUrl)` while it passes the reviewed-table + allowlist check (re-read per request, never widening to siblings or fallbacks). Plan-only projects (`planOnlyProjects`) remain denied, and subscription-first denials now report their true cause instead of blaming the allowlist when it was not consulted.
- **Named errors for malformed USAP tool arguments (`extensions/ultraterm-subagents.ts`).** Calling `ultraterm_subagents` without `tasks` now throws `MissingTasks` instead of crashing on `tasks.some(...)`; invalid or missing `ultraterm_hub` actions list valid actions and suggest the nearest (`abort`/`stop`/`kill` -> `cancel`, `result`/`output` -> `status`); missing `runId` names the action and points to `list`.

## 0.47.1 (2026-11-27)

- **The Google AI Ultra plan port steps aside for Pi's own provider.** When the running Pi ships `google-ai-plan` itself (earendil-works/pi PR 12614 once merged), Steak Pi no longer registers its port over it, so Pi's built-in sign-in is kept.

## 0.47.0 (2026-11-27)

- **Google AI Ultra plan provider.** Gemini 4 Hydrogen, Neon and Carbon (and 3.5 Flash-Lite) now run on a Google AI Ultra plan through the `google-ai-plan` provider from earendil-works/pi PR 12614, ported as a Steak Pi extension until the pinned Pi ships it. Sign in with `/login` → Sign in with Google (AI Ultra) after adding your own Google-approved OAuth client; Steak Pi ships none, because Google approves each app's client separately. The PR's own 26 tests run against the port. See [docs/GOOGLE-AI-PLAN.md](docs/GOOGLE-AI-PLAN.md).
- **Hidden profiles leave the pickers only.** Profiles listed in routing.json `hiddenProfiles` (the list UltraTerm's Settings writes) drop out of native `/model` and the UltraTerm composer list. Workers, chains, reviewers, fallbacks and explicit `--model` launches still use them.

## 0.46.2 (2026-11-27)

- **The installer replaces the old Steak Pi entry instead of adding a second one.** `steak-pi install` (run by `install.sh` and `install.ps1`) passed Pi's relative settings path to `pi remove`, which Pi resolves against the current folder, so nothing matched: the new release was appended next to the old one and Pi kept loading the old release. It now removes every other Steak Pi entry by its absolute path and stops with the cause if one remains. `steak-pi update` and `--rollback` also collapse a release folder listed twice into one entry. Regression tests run the real Pi CLI.
- **Update tests are hermetic.** The updater and installer tests no longer pass the session's `ULTRATERM_HOME`, `PI_*`, `STEAK_PI_*` or `XDG_*` variables to the CLI under test, so they never read or re-point this machine's provider-account settings; a test with a planted inherited `ULTRATERM_HOME` guards it. A new test covers the launcher rewrite for a releases folder whose path contains a quote.

## 0.46.1 (2026-11-27)

- **Release-folder updates keep the command-line launcher in step with Pi.** `steak-pi update` and `--rollback` now re-point the installer launcher when it carries Steak Pi's `steak-pi-installer-shim` marker, preserving its bundled-Node PATH line. A launcher from another installer, or one running another installation's releases folder, is never replaced. Pruning also counts the marked launcher's target as pinned, so it cannot delete the release the `steak-pi` command still runs. A launcher written before 0.46.1 still runs its older release's updater, which does not move it: the next update installed from inside Pi does, or run the installer again. Regression tests cover the rewrite, the foreign-file and other-installation guards and both prune paths.

## 0.46.0 (2026-11-26)

Update notices, skip and opt-in automatic updates ([docs/updates.md](docs/updates.md)).

- **Notice and dialog.** Interactive sessions show `Steak Pi <new> available (you have <current>) · /steak-update` and, only when idle with an empty editor, one dialog: Install update / Remind me later / Skip this version. Both appear at most once per 24 hours per version, and a skipped version stays hidden until a newer one. After an install, Steak Pi asks once whether future updates install automatically (default no). Print, JSON, RPC, worker and CI sessions never check or ask. The check interval is now 24 hours (was 6).
- **`steak-pi update`** shows current -> new and the first lines of the release notes. On a terminal it asks `Install <new> now? [Y/n]`, then once `Install future updates automatically? [y/N]`. It installs only a strictly newer stable release (an older latest tag no longer downgrades). `--check` exits 0 current, 10 available or 1 failed with the cause; `--skip`, `--auto on|off|status` and `--checks on|off|status` are stored in `steak-pi.json`; `--rollback [version]` re-points release folders.
- **Automatic updates** (off by default) run `steak-pi update` detached at low priority and log to one file capped at 256 KB. They apply on `/reload`. A failure records its cause and falls back to the dialog.
- **Verified installs.** Release-folder updates download `steak-pi-<version>.tgz` and check it against the release's `SHA256SUMS` before anything changes. A mismatch or missing entry refuses the update, and the staging folder is deleted either way.
- **No debris.** Release folders keep one rollback, deleted after the new release has started once or seven days after it was replaced. Older folders go too, but never while a known Pi agent directory pins them or a Pi session that started before the switch is still running (the 2026-11-03 rule stays). `--auto off` deletes the cache, log and notice state; `steak-pi remove` also deletes the `updates` settings.

- **USAP skill 1.8.0.** `skills/ultraterm-subagent-protocol` now carries the 1.7.0/1.8.0 protocol guidance in Steak Pi's own terms: bounded `dependsOn` handoffs, `#seq` board citations, automatic `workspace` worktrees with parent-reviewed branch receipts, in-place failover and `forkFrom` warm forks, and deterministic diagnostics instead of monitor agents.

Privacy hardening (no telemetry is enabled by Steak Pi):

- `steak-pi run` and both installers now default `PI_TELEMETRY=0` and `PI_OFFLINE=1`, disabling Pi's install beacon, provider attribution headers and automatic startup version/tool/catalog network access unless the operator explicitly sets them; npm/Homebrew analytics are disabled for toolchains Steak Pi invokes (`DO_NOT_TRACK=1`, `HOMEBREW_NO_ANALYTICS=1`). Model calls to configured providers still work.
- Pre-compaction snapshots in `<project>/.steak-pi/snaps/` are now created with private 0700 directories and 0600 files, including when the paths already existed.
- The local model server log `~/.pi/agent/local/server.log` is rotated to `server.log.1` past 8 MiB when a server starts, so it stays bounded.
- Added `## Privacy` to the README and a guard test against reintroducing analytics/telemetry packages or endpoints in shipped source.
- The README `## Privacy` section is now five plain lines with a link to a new `PRIVACY.md`, which carries every network path and a table of local writes with contents, lifetime, automatic retention and deletion method. The README guard in `test/privacy.test.ts` checks the line count and the moved details.
- The update-check cache sweeps crash-left `update-check.json.<pid>.tmp` files older than 24 hours before its next write, so the cache cannot grow without bound. Focused coverage in `test/update-check.test.ts`.
- The README Privacy section and `PRIVACY.md` describe the daily anonymous update check, the update choices in `steak-pi.json`, the automatic-install log and the one kept rollback release.

## 0.45.0 (2026-11-26)

- **`verificationGates` entries take an optional `mode`: `"fix"` or `"review"`.** In fix mode, a writable leaf on a gated route is told the parent must run a review-and-fix pass on the gate's reviewer route: a writable leaf (mayEdit, the same ownedPaths) that checks the work against the task, fixes or reworks every defect itself, reruns the checks and reports what it changed. A findings-only review does not count, and the named fallback is requested as a review-and-fix pass too. The dispatch note says the same. Without `mode`, a route listed in `freeRoutes` defaults to `fix` and every other route to `review` (one bounded verification, as before). `steak-pi routing check` rejects any other value and names the key. No route names ship in code; the operator's routing.json supplies them.

## 0.44.0 (2026-11-26)

- **Model discovery no longer turns telemetry or non-essential traffic back on.** The Claude Code model-catalog probe used to delete `DISABLE_TELEMETRY` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` so the CLI would fetch a live catalog: a startup network call with telemetry re-enabled, against the privacy rule the request environment already follows. Discovery now runs in the same quiet environment as every request and accepts Claude Code's built-in catalog, which is what the CLI answers with while both switches are on (the same trade-off `steak-dsh` and `codex-on-claude-code` already make). The newest models keep reaching `/model` through the shipped rows in `model-catalog.ts`, with their window and output budget. Regression tests in `test/claude-code/discovery-environment.test.ts` fail if either switch is dropped from the discovery environment or if the probe would make a network catalog fetch, and the wording that described a live list now says built-in catalog.

## 0.43.1 (2026-11-26)

UltraCompress extension fixes (ported from UltraCompress 0.7.0):

- **Snap frames were sent without their image data.** The extension read `pngBase64` while the CLI writes `png_base64`, so a large tool result was replaced by its first and last lines plus an image block with no data: the middle was gone. Frames now carry their data, and a block is left as text whenever its frames cannot be delivered (no data, or no user message to carry them).
- **A block the CLI left as text is remembered.** Before, every such block was sent to the CLI again on every model request. The CLI is not started at all for a model without image input or under the `vcc` policy, and a block whose transform fails twice is left alone for the session.
- Image support is re-checked on every request, so a model switch no longer reuses the first model's answer. Calibration and caches reset at session start.
- Debug output works (it used `require` inside an ES module and wrote nothing), and `/ultracompress-stats` shows the real version.
- Tests: two cases failed on a busy machine without any product fault. The Escape test timed its abort from the start of the run and could fire before the request existed; it now times it from the moment the stream goes quiet. The worktree cases get 30 s for their real git commands instead of the default 5 s.

## 0.43.0 (2026-11-25)

Provider-neutral automatic swarm capabilities for USAP runs (zero extra LLM agents, zero hardcoded routes or model preferences):

- **Automatic in-place mid-run model failover preserving session history.** Implicit chain waves (`source === "chain"`, including unclassed waves) now pre-resolve launchable `alternates` honoring `noClaude`, `requireImages`, paid-route approval, quota skips, and `ensure`-hook exclusions. On mid-run `quota`, `http-5xx`, or `content-filter` refusals in an implicit Pi worker with a persisted `sessionFile`, `SubagentCoordinator` hops in place to the next unvisited alternate reopening the same `sessionFile` with a compact continuation prompt and recording `routeFallbacks` and `routeHopDetails`. Explicit routes (`source === "override"`) remain strictly fail-closed. `ultraterm_hub{action: "resume"}` also accepts an optional explicit `model` override for native Pi checkpoints (still enforcing subscription/local admission and matching reasoning level) to recover quota-stalled runs without losing history.
- **Non-destructive run board log and `#seq` zero-copy citations.** `RelayBroker` retains a bounded per-run append-only `history` (capped by `RELAY_RUN_LIMIT`, cleared on `cleanupRun`) and exposes non-destructive `read({ afterSeq?, seqs?, limit? })` via `ultraterm_relay{operation: "read"}` (Pi workers, scoped to broadcasts, own sent messages, and messages addressed to that peer) and `ultraterm_hub{action: "inbox", seqs: [...]}` (parent full-run view). Existing destructive `inbox(afterSeq)` behavior remains unchanged.
- **Intra-wave bounded DAG dependencies (`dependsOn`).** Tasks may declare `dependsOn` referencing sibling labels or task IDs; unknown refs, self-references, and cycles fail closed at dispatch. Dependent tasks stay queued until all dependencies reach `done`, receive compact predecessor pointers (label, state, worktree/cwd, changed paths, bounded summary, and visible relay `#seq` citations for Pi workers), preserve unfinished dependency edges on bounded resume, and abort cleanly (`Dependency <label> failed`) if a predecessor fails, aborts, or times out.
- **Automatic isolated git worktrees (`workspace: "auto" | "worktree" | "shared"`).** Default `"auto"` isolates waves with `>= 2` independent `mayEdit: true` tasks inside clean git repositories by creating per-task worktrees strictly outside the repo tree under a session-scoped private directory, remapping `task.cwd` and `ownedPaths` uniformly across `pi`, `claude-code`, and `steak-dsh` (while single-writer, read-only, sequential writer chains, and dirty parent checkouts stay `"shared"` so local uncommitted state is never dropped). Read-only verifiers depending on an isolated writer inspect that writer's worktree directly. Clean uncommitted worktrees are removed automatically; dirty or committed worktrees and branches (even on cancel/abort) are retained for parent integration or bounded resume, with session-scoped startup sweeping of clean orphans only. Never auto-pushes.
- **Warm context-preserving session forks (`forkFrom`).** Native Pi tasks may specify `forkFrom: { runId, taskId }` referencing a settled task within the same parent session; validated via `CheckpointStore.validateSession`, copying only the JSONL session file (mode `0600`, `O_NOFOLLOW`, never scratch or workspace directories) into a fresh forked path.
- **Steak DSH session continuity, idle-stream stall watchdog, and deterministic stall diagnostics.** `dsh-worker` captures `event.sessionId` as `task.dshSessionId`, passes `--session-id` on auto-resume and `hub resume` (failing closed if the CLI returns a mismatched session ID), and runs an idle-stream watchdog (`stallMs`, paused while tool calls are open) feeding `stalled-stream` into `auto-resume`. `diagnoseRun()` now reports deterministic `stalledTasks`, `unansweredRequests`, and `awaitingDependencies`, and `renderRunProgress()` / TUI cards surface compact route-hop, worktree, and DAG state.
- Tests: added comprehensive unit and integration coverage in `test/subagent-swarm-v043.test.ts` alongside updated docs and neutrality verification.

## 0.42.0 (2026-11-25)

- **Per-model default effort for Claude Code runs (`claudeCodeDefaults.effort`).** routing.json may map an exact Claude model id to `medium`, `high` or `xhigh`. A `harness: claude-code` (or claude-code-api) run that names no `thinking` uses the configured effort for its resolved model, else medium; an explicit `thinking` still wins and still needs a `thinkingReason` for high/xhigh, while a configured default needs none. The dispatch note and receipt name the effective effort and its source (`thinking`, `claudeCodeDefaults.effort` or `default medium`). `steak-pi routing check` validates the map with named errors. No model id ships in a default table (provider-neutrality test).
- Test fixtures: quota snapshots carry `accounts`; install docs name the current archive.

## 0.41.7 (2026-11-25)

- **USAP workers drop inherited operator `TMUX` and `TMUX_PANE` and prefer `~/.ultraterm/bin` on `PATH`.** Both Pi SDK bash tool spawns (`piWorkerBashEnv` via `createBashToolDefinition` `spawnHook`) and Claude Code headless worker spawns (`claudeWorkerEnv`) now strip `TMUX`/`TMUX_PANE` and prepend `~/.ultraterm/bin`, preventing subagent workers from accidentally targeting the operator's live tmux server when probing tmux. Regression tests in `test/worker-tmux-env.test.ts`.

## 0.41.6 (2026-11-24)

- **Unsupported providers are blocked consistently across availability and dispatch without breaking free routes on exhausted tiers.** Added `routeUnsupportedBlock` separate from `routeQuotaBlock` and wired it across `computeAvailability` and all USAP dispatch/fallback sites (including implicit worker resolution for free routes on metered providers). Proven-free routes remain usable on exhausted tiers while unsupported plans are consistently reported and blocked everywhere.
- **Distinct failure classification for provider configuration errors and stalled streams.** Added `provider-config` and `stalled-stream` to `FailureKind` for clear reporting while continuing to demote persistently broken or hanging routes; `classReport` now filters retired evidence-only routes.
- **Bounded, owner-safe cleanup of expired dead USAP checkpoint namespaces.** `sweepDeadNamespaces` runs on `CheckpointStore.close()`, checks newest file mtime (including `sessions/`) before acquiring `.claim` so young namespaces never get their mtime bumped, fails closed on unreadable or missing-pid locks, skips symlinks, and removes dead namespaces after 7 days. Regression tests in `test/usap-health-and-cleanup.test.ts`.

## 0.41.5 (2026-11-23)

- **The commit-identity guard keeps its pre-push coverage.** When no `origin/main` ref exists it still checks all local history; only an empty release range falls back to the release commit. Argument handling and the range helpers are covered for non-empty ranges, missing remotes and revisions after `--`.
- Tests: `test/commit-identity.test.ts` adds those range and `--` cases and makes the public trailing-dot lookalike an actual three-field identity row. `test/agy/agy.test.ts` keeps a wider timing margin while still proving the timeout does not wait for a gentle stop.

## 0.41.4 (2026-11-23)

- **The commit-identity guard checks what it claims to check.** It now also refuses trailing-dot hosts, `*.localhost` and `*.localdomain` addresses. When `origin/main..HEAD` is empty, it checks the tip commit instead of reporting a vacuous pass. A missing `--repo` value or a revision that looks like a git option now fails with a named error and exit code 2 instead of a stack trace or an option being interpreted by git.
- Tests: `test/commit-identity.test.ts` added real-commit fixtures for the empty-range case and synthetic checks for the expanded local-address pattern and argument errors. `test/agy/agy.test.ts` now times only the abort-to-resolution window; fixture startup under full-gate load no longer gets charged to that assertion.

## 0.41.3 (2026-11-22)

- **An account signed in on a plan that cannot run a route counts as unavailable.** When the account router reports an account as `unsupported`, the provider is treated as out for that route whatever headroom its usage window shows, so the implicit worker chain skips it without a launch attempt. The per-turn availability line shows the step as `UNAVAILABLE` with the router's cause instead of `up` or `COOLING`.
- Tests: `test/provider-quota.test.ts` (an unsupported account with 19% used is out; a second usable account keeps the provider usable; a second cooling account still gives a return time).

## 0.41.2 (2026-11-22)

- **A local session starts quietly.** The routine "prompt budget: fixed prompt … tokens" line and the "output capped at … tokens per request" line no longer appear as notices or in the status line of an interactive session; a headless run still logs each once to stderr, and `steak-pi local status` prints the limits. A fixed prompt that stays over its budget, project instructions kept whole and a refused budget setting are still shown.
- Tests: `test/prompt-budget-extension.test.ts`, `test/local-governor.test.ts` (interactive shows nothing, headless logs once).

## 0.41.1 (2026-11-22)

- **USAP worker launches recover from a removed jiti transpile cache.** Staged imports now validate an ENOENT that names a jiti cache file, recreate the cache directory and retry once; a persistent failure names the removed cache and the original cause. Claude-code, DSH, Pi worker and Codex account-selection paths use the same recovery.
- **The offline TUI smoke fixture supplies a route reason for its explicit injected model**, so the full verify gate passes with USAP route validation.
- Tests: `test/staged-runtime.test.ts` (four synthetic fixtures: regeneration across launches, persistent failure and cause, non-jiti ENOENT, non-ENOENT error; the first was observed failing before the fix), `test/subagent-codex-selection.test.ts`, plus the full `npm run verify` gate.

## 0.41.0 (2026-11-21)

- **Optional local-inference tuning: `steak-pi local tune <id> [--budget 45m] [--target decode|prefill|ttft|balanced] [--allow lossless|lossy] [--apply]`.**
  Hands an added local model to the separate `uio` tuner (ultra-inference-optimization; see docs/LOCAL-MODELS.md), which measures the
  ceiling, changes one launch flag at a time against interleaved controls, gates the winner (needle retrieval, greedy equivalence, output sanity), confirms
  the gain in a fresh round and only then writes the profile's `extraArgs`. Steak Pi passes its own launch flags (`--launch-args`) so the baseline is the
  server as it runs today, holds an exclusive tuning state (`ensure`/`check` refuse "tuning in progress" until it ends; a dead tuner is detected by PID and
  start time), refuses under a hold or the quiet-day rule exactly like `check`, and prints a before/after table. `uio` is optional: when missing, the
  command prints the pinned install line and exits 2. Nothing is installed or run otherwise.
- Tests: `test/local-tune.test.ts` (a fake uio that writes `extraArgs` the way the real one does: refusal, failure, missing binary, lease held, hold,
  crash recovery of the tuning marker, apply verification); the neutrality scan now covers the local module's tests for model names.

## 0.40.0 (2026-11-20)

- **Per-model guidance (`modelGuidance` in `~/.pi/agent/steak-pi.json`).** A list of `{ "match", "text" }` rules adds short system-prompt lines for models whose `provider/id` matches `match` (a case-insensitive regular expression), in interactive sessions, one-shot runs and USAP Pi workers alike. Interactive and one-shot runs match the model selected for the run; a virtual router model is matched by its own name, and a USAP worker keeps its first model's lines if it falls back mid-task. Steak Pi ships no rule and names no model. A bad rule is named once and skipped; `STEAK_PI_MODEL_GUIDANCE=off` leaves them out.
- Measured before shipping: on a pinned coding benchmark (MIT corpus from oh-my-hermes, its own graders), a one-sentence answer-shape rule for one fast model route lifted its search tasks from 26/48 to 47/48 and, loaded as this extension from config, a four-template mix from 35/48 to 44/48 at the same token use. The rule lives in the operator's config, not in Steak Pi.
- Tests: `test/model-guidance.test.ts` (matching, order, once-only, malformed rules and file, switch-off, the extension hook).

## 0.39.0 (2026-11-20)

The `agy` provider can run Google's Antigravity CLI as an ACP session in which Pi's own tools, approvals and events carry every tool call.

- **Optional ACP transport for the `agy` provider (`STEAK_PI_AGY_TRANSPORT` / `STEAK_DSH_AGY_TRANSPORT` = `acp` | `headless` | `auto`, default `auto`).** One long-lived `agy acp --process-per-session --disable-telemetry` child per Pi session runs `initialize`, `session/new`, streamed `session/prompt` updates and `session/cancel`; text and thinking stream as Pi events. Headless stays as the fallback when `agy acp --help` or ACP `initialize` fails, with the reason logged in both Pi and DSH routes.
- **Pi's tools run through Pi's own provider tool loop.** A loopback HTTP MCP bridge bound to 127.0.0.1 on an ephemeral port uses a fresh 256-bit bearer token with constant-time comparison, advertises tools from the provider transcript, and parks each `tools/call` as SSE. The provider emits a normal Pi `toolCall` block, Pi executes it through its own approvals and events, and the next step's `toolResult` answers the parked call while agy's ACP prompt continues. No event-context tool borrowing, credentials, or isolated agy home is used.
- **No blanket permission bypass.** `--dangerously-skip-permissions` is never passed; agy's `session/request_permission` requests go to Pi's confirmation UI (denied when no dialog exists). Native agy tools are therefore not silently approved, though they remain present because a guaranteed native-tool-free agent would require an unverified isolated-home setup.
- **Real server values and session hygiene.** Context size, model ids and Low/Medium/High/Extra/Max effort values are learned from ACP options/`usage_update`; cumulative prompt buckets are scaled to single-call occupancy. ACP sessions and bridges reset on session start/tree/compact and dispose on shutdown.
- Verified offline only, against a fake ACP server (parked MCP calls, Pi tool-call/tool-result round trips, parallel calls, abort, missing result, keepalives, reset, `-32000`, permission and option list) plus the existing headless fixtures. Not verified live: agy is not installed or signed in here. See `docs/AGY.md`.

## 0.38.2 (2026-11-19)

- **`steak-pi local adapter <id> --lora <file | owner/repo[:file]>`** applies an adapter you choose to a model added before, such as a fine-tune of the base the adapter was trained on, which local mode never adapts by itself.
- **An adapter you name is used the way it was trained.** With `--lora` (on `add` or `adapter`), when the adapter's model card says it was trained with thinking off, the model now starts with thinking off and its server defaults to off, as for an adapter local mode finds. Before, only found adapters got this.
- Measured on a fine-tune of the 27B base with the published harness adapter (6 small bug-fix tasks, 2 rounds, thinking off): both setups solved 12 of 12; with the adapter, 0.76x the output tokens and 0.78x the time, fewer tokens in 11 of 12 pairs. With thinking on, no gain in one round of 6.

## 0.38.1 (2026-11-19)

A local hold can be bypassed when you ask, and the adapter's thinking setting uses llama-server's current flag.

- **`steak-pi local bypass <N>m|h|d [reason]` / `bypass off`.** Run the local model for a set time (at most 7 days) although a timed hold or the quiet-day rule says off, when you ask for it. Both rules stay recorded and apply again when the bypass ends; `status` shows what is bypassed and until when.
- Verified live on the 27B base with its harness adapter loaded (`/lora-adapters` listed it), through a bypass of an active hold: Pi fixed a failing test in five turns (read, list, read, edit, run the test) with thinking off, in 55 s, and the test passed.
- The server of a model whose adapter was trained with thinking off now starts with `--reasoning off` (the replacement for the deprecated `--chat-template-kwargs {"enable_thinking": false}`); a request that asks for thinking still gets it.

## 0.38.0 (2026-11-19)

Local mode now brings each model's harness adapter by itself, and Gemini models run through Google's official Antigravity CLI (`agy`).

- **Local mode applies the harness adapter by itself.** `steak-pi local add <model>` works out exactly which model the file is, asks the Hugging Face index for an adapter trained for this agent on exactly that model, and applies it. No flag; nothing is bundled; a model with no adapter, or a fine-tune of the base, is added plain with the reason printed. An unreachable hub never blocks `add`.
- **Your trust, not the hub's popularity.** Anyone can publish on the hub, and a model's tool calls run with your permissions, so `add` shows the adapter's publisher, repo, commit and downloads and asks once to trust that publisher (remembered in `~/.pi/agent/local/trusted-publishers.json`, empty until you answer). Without a terminal it names the adapter and does not apply it (`local adapter <id> --trust` does). The GGUF file must come from the same publisher as the adapter, the download is pinned to one commit and checked against that commit's SHA-256, and it is matched tensor by tensor. `local adapter off` and `add --no-adapter` opt out; `--lora` still names one yourself.
- **Thinking that really switches off.** A chat template with both a thinking switch and effort levels now gets both: Pi's "off" sends `enable_thinking: false` instead of mapping to the lowest effort. When an adapter's model card says it was trained with thinking off, the model starts sessions at off (once per model; `/thinking` changes it) and its server defaults to off.
- Verified on real files: a 1.7B model and the 27B base each found their published harness adapter (153 and 256 tensors matched); a fine-tune of the 27B base and another derived model were skipped. Pi, Steak DSH and the Carl gateway each completed a tool-calling task on the 1.7B model with its adapter, and Pi started at thinking off.
- **New `agy` provider (`extensions/agy/`, `docs/AGY.md`).** Runs `agy -p ... --output-format stream-json` in the session directory. Models come from `agy models` at runtime; the provider is hidden while agy is missing or signed out. Text streams as it arrives, agy's tool steps appear as read-only progress lines, usage and stop reasons are mapped, and Pi's thinking level maps to `--effort`. `/agy-status` checks the install and sign-in.
- **agy's tools run under agy's permission rules, outside Pi's approvals.** `--dangerously-skip-permissions` is never passed.
- **Cancel kills the whole agy process group** (SIGINT, then SIGTERM, then SIGKILL, bounded); a timeout is named.
- **Removed the direct Antigravity provider (`extensions/antigravity/`, its tests and `docs/ANTIGRAVITY.md`).** Google's terms forbid accessing Antigravity through third-party software with its OAuth. A user whose `~/.config/ultraterm/antigravity.json` still enabled it sees one notice at session start.

## 0.37.0 (2026-11-19)

Adds optional LoRA adapters to local models, and fixes two faults the end-to-end test found.

- **`steak-pi local add <model> --lora <file | owner/repo[:file]>`.** An adapter is applied on top of the model (`--lora-scaled`), so a small file trained for an agent harness can change how a local model works without a second copy of the weights. Nothing ships and nothing downloads until you name one.
- **Checked before use.** The adapter's header and tensor table are matched against the base model: it must be a LoRA for the same architecture, and every adapted tensor must exist in the base with a fitting shape. A mismatch is `REFUSED (bad-adapter)` naming the tensor, and nothing is written.
- **Verified downloads.** A hub adapter is streamed to `~/.pi/agent/local/adapters/`, checked against the SHA-256 the hub publishes, and discarded on a mismatch (`adapter-checksum`). A file with no published hash or over 4 GiB is refused. A verified copy is reused.
- **Counted and checked at start.** The adapter's size counts toward the memory a start needs; a missing adapter file is `REFUSED (adapter-missing)`; `status` shows it.
- **Fix: a lease right after an idle stop no longer fails.** A start that attached to a server already stopping for idle reported `server-exited`. It now waits for that stop and starts a fresh server.
- **Fix: a refusal is named on Pi 1.x hosts.** When the refusal's abort landed before the request, Pi 1.x reported "This operation was aborted" instead of the refusal; the extension now replaces that message too (never a real error with content).
- Verified end to end on a small model with a published harness adapter (served on CPU): llama-server's `/lora-adapters` listed the adapter, and Pi, Steak DSH and Carl each completed a tool-calling task on `local/<id>`. With a hold set, Carl named the refusal and, with a fallback configured, answered on the fallback (that run fell through on the connection error to the stopped server). A 27B base and its harness adapter were matched (256 tensors) but not served, because the operator's own local-model hold was in force.
- 16 new tests.

## 0.36.1 (2026-11-19)

Hardens the optional Google Antigravity provider after an independent review. Nothing changes while it is off.

- **A stray request cannot cancel a sign-in.** A callback with a missing or wrong `state`, even one carrying `error=`, is answered 400 and the sign-in keeps waiting. Only a callback with the right state ends it.
- **Control characters are removed** from callback text, pasted-text errors and provider messages before they are shown.
- **The refresh token is no longer in the `apiKey` handed to requests.** A 401 is a named expiry and the request is not resent; Pi's own refresh renews the token and its store saves it.
- **A network failure while refreshing says so** (`cannot reach the token endpoint ... try again`) instead of calling the sign-in invalid.
- **The config file is checked whenever the module is enabled:** one that others can write, or that another user owns, is refused with the command to fix it; a secret that others can read is still refused.
- **Identity values are configurable and documented:** the envelope `userAgent` follows `userAgent`; `requestType` and `ideType` are new keys with documented defaults. The claim that the module does not identify as another client is removed. The scope list is documented as configurable.
- **Incoming data is bounded:** a stream line (16 MiB), an error or token reply (1 MiB) and a model list (8 MiB).
- **No resend after the body was uploaded:** the next endpoint is tried only when the connection failed before the upload finished; a 5xx is no longer passed on.
- 13 new tests; the test that pinned abort-on-mismatch is replaced.

## 0.36.0 (2026-11-19)

Adds an optional Google Antigravity provider, built in and off until you configure it. See `docs/ANTIGRAVITY.md`.

- **New module `extensions/antigravity/`.** It adds a `antigravity` provider with Google sign-in through Pi's own `/login`, the signed-in account's live model list, and streamed text, thinking, tool calls (arguments assembled from pieces), images, usage and stop reasons. It is Steak Pi's own implementation; it depends on no plugin and adds no npm dependency.
- **Off by default, and free when off.** Nothing loads and nothing registers unless `~/.config/ultraterm/antigravity.json` says `"enabled": true`. With no file the cost is one failed file read (0.1 ms in the factory, about 15 ms more to load the entry than an empty extension in a bare Node process).
- **It ships no model, OAuth client, account, project or provider preference.** Model ids come from the service; the operator supplies `clientId` and `clientSecret`. A test fails if a model id, an OAuth client or an unexpected host appears in the module's source.
- **Named failures, no quiet fallbacks:** sign-in without a client, a mismatched callback, a refused refresh, a 401 (one refresh, one resend, then named), a 403, a 429 (waits at most the configured bound, at most the configured number of times, then names when to retry), an image to a text-only model, a silent connection, a stalled upload (not sent again), and a stream cut without a finish reason.
- Reuses the Claude Code adapter's wait limits (`idle-policy.ts`) for the first-byte and idle limits; the transport is its own because the existing relay is a private method of the Claude relay.
- 51 new tests against a local fake server; no real Google call is made by the suite.

## 0.35.5 (2026-11-19)

Fixes the stall that froze two long sessions with many screenshots, and removes a status line nobody asked for.

- **The "waiting on the model: N s since last event" line at the bottom is gone.** It was added without being asked for. A quiet turn now shows nothing; a real recovery or failure is still named in a notice or in the error. A test fails if the text, the status sink or its timer comes back.
- **A slow upload is no longer mistaken for a silent model.** Every turn re-sends the whole conversation, screenshots included (6.5 MB and 8.4 MB of base64 in the two frozen sessions). With the uplink busy (about 30 to 70 KB/s) that body could not finish inside the first-byte limit (90 to 190 s), which counted the upload as silence, so Steak Pi timed out, quietly re-sent the whole body and never got an answer. Now the first-byte limit starts when the body has been handed over, and while the body is moving it never runs. Upload progress also counts as activity for the outer idle limit.
- **A body that stops moving fails with its own cause and is not sent again:** `request upload stalled at X of Y MB (... no progress for N s); not sent again, because that would only restart the upload`. Neither the relay nor the recovery loop resends it.
- **Old screenshots are no longer re-sent in full.** Images of 64 KB or more (base64) older than the newest 4 to 7 are replaced with a short text naming the tool and path they came from (`read /path/shot.png`), so the model can open the file again. The rule depends only on the history, so two builds of the same history are byte-identical, and the cut moves in steps of 4 images so the prompt-cache prefix is unchanged between steps. No image library is added (Node has no image encoder, so re-encoding was not an option). Measured on a synthetic history of 400 KB images (no display was available for real screenshots): 10 images 3.9 MB to 2.35 MB, 21 images 8.2 MB to 1.96 MB, 40 images 15.6 MB to 1.58 MB.

## 0.35.4 (2026-11-19)

Fixes from the final review of 0.35.3.

- **A turn that finishes from the relay's capture after `message_stop` is pinned end to end.** A test where Claude Code hangs after the API's `message_stop` checks the merged usage (output tokens from `message_delta`, not `message_start`), a tool call whose arguments arrive in several `input_json_delta` pieces, and the stop reason Pi sees. The capture was already correct; it is now tested.
- **The local-hold quiet day can no longer make `check` or the supervisor throw.** The lock is taken inside the `try`; a failure reports the hold as before and logs the named cause once. A lock folder whose owner file cannot be written is removed again. `withLock` and the non-waiting lock now share one stale rule (an empty or unreadable owner file is a dead owner, which the non-waiting lock used to treat as alive).
- **Reflog reading:** an entry with no message (no tab after the timezone) counts; a half-written last line no longer hides the entry before it; a last line longer than the read window is read from a wider window instead of being cut before its timestamp.
- **A linked worktree listed as a quiet path also watches the main checkout** (the common git folder), once.
- **An operator's hold reason can no longer look like a network error to auto-resume.** A refused `ensure` (`USAP profile ensure refused`) is checked before the transient patterns, so a reason such as `connection error` or `503` never causes extra resumes. The test runs the refusal through the real ensure wrapper.
- `PI_CLAUDE_CODE_MAX_RECOVERIES` above 2 is set to 2 with a one-time warning naming the variable instead of failing every turn; a value that is not a whole number still fails with the variable named.
- The recovery loop asks `canRestart` again right before the restart, after the backoff and the acquisition: output that reached the stream in the meantime ends the turn with the named error, and no second request is sent.
- `docs/CLAUDE-CODE.md` states that the 3-send bound is per turn inside the provider, and that a USAP worker's auto-resume is a separate bounded layer, with the worst case (3 x (1 + 2) = 9 sends of one stalled step).

## 0.35.3 (2026-11-18)

Fixes from the completion review of 0.35.1 and 0.35.2.

- **A recovered Claude Code turn can no longer show output twice.** Recovery asks again only while nothing of the turn has reached the Pi stream (no text, thinking or tool-call event). Once any has, the turn fails with the named idle error ("part of the reply had already been shown and cannot be taken back") and `resume` continues it. Tests record the events the stream emits, not just the final text.
- **A finished reply is never paid for twice.** If the API already sent `message_stop` and only Claude Code then went quiet, the turn finishes from the reply the relay received and the hung process is dropped; a stall after `message_stop` that cannot finish that way is not recovered.
- **One request is sent at most 3 times in all, across both retry layers** (it was up to 9: three relay attempts in each of three processes). The relay's quiet retry, its retries after a retryable status and every recovery share one budget; `PI_CLAUDE_CODE_MAX_RECOVERIES` is now 0 to 2. The unproven "a retry costs nothing" claim is removed from the docs, which now state the budget.
- Limits from the environment are rounded first, then must be 1000 ms to 2147483647 ms, and the native queue limit is capped at the largest Node timer, so a value such as `0.3` or `2147483647` can no longer end a turn at once. A bad value fails the turn by name before any Claude Code process is started, and the limits are worked out before a process is acquired.
- The coordinator's auto-resume no longer resumes a worker whose error says the process had crashed, recovery was switched off, or the API had already finished the reply. The status ticker is created inside the `try`, so it is always cleared. Stale comments corrected.
- **Local hold:** a quiet path whose `.git` is a file (a linked worktree or a submodule) now fires: the git folder is found from its `gitdir:` line, and `quiet path` refuses a repository whose HEAD cannot be found. The last reflog entry's time is read instead of the file's modification time, which `git gc` rewrites with no work done. The quiet day is written under the lock. `hold off` (and any edit) on an unreadable `hold.json` first keeps it as `hold.json.bad-<timestamp>` and says so. Unknown keys and an unreadable file or folder are `bad-hold`. A failed `ps` is reported in `status`. A shorter hold never shortens a longer one in force unless `--replace`. Work already running on the local model is not rerouted when a hold stops the server: the docs state that limit and what happens instead, and a test pins it.

## 0.35.2 (2026-11-18)

- **A quiet or stalled Claude Code turn no longer ends the session turn with `stream idle limit exceeded`.** Three real occurrences on 2026-11-18 (contexts of 230k to 450k tokens) each sat exactly 300 s with no byte from the API, never started a content block, and ended the turn until you typed `resume`. The one 300 s limit was both too long for a connection that never answers and a dead end for the turn. Now:
  - A request the API never answers (no headers or no first byte) is sent again quietly on a new connection after 90 s to about 190 s (scaled by reasoning effort and request size), before Claude Code sees anything.
  - Once the reply is streaming, the idle limit is 420 s to 540 s (1.4 to 1.8 times Pi's 300 s budget, more for high effort and large contexts). Every API byte (thinking and tool-input deltas, pings) counts as activity.
  - A reply that still goes quiet is recovered automatically, at most twice: only that Claude Code process is stopped, a fresh one replays the same Pi conversation and asks again, and the partial text of the stalled attempt is dropped. Claude Code is only a transport (no tools), so no finished tool call is repeated. A process that had already exited is reported as a crash, not retried.
  - While a turn is silent the status line shows `waiting on the model: N s since last event`, and a notice says when a recovery starts.
  - When recovery is spent, the error names the silence and stage, the last event, whether the process was alive and how many recoveries were tried, and says to send `resume` or raise a limit.
  - USAP workers on a Claude Code model get the same recovery, and the coordinator's transient-failure rule now also resumes a worker that ends with this error.
  - Limits are set in the environment: `PI_CLAUDE_CODE_IDLE_LIMIT_MS`, `PI_CLAUDE_CODE_FIRST_BYTE_LIMIT_MS`, `PI_CLAUDE_CODE_MAX_RECOVERIES` (0 turns recovery off). See `docs/CLAUDE-CODE.md`.

## 0.35.1 (2026-11-18)

The tag `v0.35.0` was never published as a release: it was cut before 0.34.2 landed and lacks that fix. Use 0.35.1.

- **The local model can be held off automatically.** A local model takes most of the GPU and memory, so it must not run next to other heavy work. Two rules, both set by you and stored in `~/.pi/agent/local/hold.json`:
  - `steak-pi local hold 24h [reason]` switches it off until that time and stops the running server; it comes back by itself (`local hold off` ends it early).
  - `steak-pi local quiet path <repo>` and `quiet process <name>` list work it must not share the machine with. The first sign of that work on a day (the program running, or a commit, checkout, merge or rebase in the repository or a linked worktree) keeps it off for the rest of that local day, also after the program is closed. `quiet today` does the same by hand.
- While a hold is in force, `start`, `ensure`, `check` and a session on a `local/...` model refuse with `on-hold` or `quiet-day` and the reason, a running server is stopped within 30 seconds even with users attached, and a worker profile whose `ensure` uses the local model is refused before launch so the wave moves to the next step of its chain. A hold file that cannot be read holds the model off (`bad-hold`) and names the fault.
- `local status` shows the hold in force and the quiet rule.

## 0.34.2 (2026-11-18)

- **A Homebrew upgrade no longer kills running sessions.** Children were started from `process.execPath`, which is the versioned keg path (`<prefix>/Cellar/<formula>/<version>/bin/node`). `brew upgrade` deletes that directory, so a session that began before the upgrade failed every later spawn with `spawn .../Cellar/node@22/<old>/bin/node ENOENT`, and the unhandled child `error` event ended the session. One helper, `stableNodePath()`, now picks the node for a child at spawn time: an executable `STEAK_PI_NODE` override first, then the stable `<prefix>/opt/<formula>/bin/node` link that Homebrew repoints on upgrade (derived from a Cellar `execPath`, no hard-coded formula or version), then `process.execPath` only if it still exists. If none is left it throws `node runtime moved: <old path>; restart this session`, an ordinary error the caller reports, instead of an uncaught exception. The Claude Code harness's MCP child and the local-model supervisor use it. `steak-pi run` exports `STEAK_PI_NODE` (the stable path node was found at) for every child of the session, including extensions that spawn their own helpers.

## 0.34.1 (2026-11-18)

- **A free route is no longer blocked by the paid plan's cooldown, and a paid route can never pass as free.** A route counts as free only when all three hold: the operator listed it in the `freeRoutes` list of the routing config, its registry price is explicitly zero, and the operator's own custom-model entry in Pi's `models.json` carries a `cost` row with input, output, cacheRead and cacheWrite all typed `0`. Pi fills an all-zero price for any custom model defined without one, so the composed price alone proves nothing; the raw row does. If `models.json` is unreadable, missing, malformed, partial or lists the model twice, the route is not free (fail closed).
- A free route that answers a rate limit before any output is held out for `freeRouteCooldownMinutes` (default 10) under its own budget and cooldown, kept apart from the paid plan's. The hold and the availability check share one key, so a harness-qualified route is held and looked up under the same name.
- A listed free route on a provider whose tier pins a canonical endpoint still refuses to run against any other base URL, so the ambient key is never sent elsewhere.

## 0.34.0 (2026-11-15)

- **An explicit route for routine workers must say why.** A review of three weeks of sessions found 853 dispatches in seven days that named a route explicitly; explicit routes are never rerouted, so when that route was at its limit the wave failed where an implicit wave would have moved to the next tier. A `ultraterm_subagents` wave that names `model` or `profile` and has any `worker` or `scout` task (a task with no role is a worker) now needs `routeReason`, 16 to 2000 characters on why the configured worker chain is not right for this wave, the way `thinking: high` needs a `thinkingReason`. Without it the dispatch is refused with `RouteReasonRequiredError`, which prints the field to add and says that omitting `model` and `profile` lets the configured chain choose. Reviewer-only waves are exempt. The rule applies to every explicit route (the routing config has no list of expert routes to narrow it). The reason is recorded in the run receipt (`selection.routeReason`) and the dispatch summary.
- **A wrong model selector names the accepted form.** 75 failed dispatches passed a profile id or a short alias as `model`. The refusal now says `"steak-pi/x" is a profile, not a model; pass profile: "steak-pi/x"` for a profile id (with or without its `steak-pi/` prefix), or `Did you mean model: "<provider/model>"?` with the exact registry route for a short alias or near miss, from the same profiles and registry the validator uses.
- **Session files stop filling with UI records.** In one week of sessions a fifth of the bytes were UI state no model reads: the full command and model catalog (about 64 KB, written on every turn) and a USAP progress record on every tool call of every worker.
  - The `ultraterm.ui.catalog` record is written only when its content changes (compared by a content hash). Every session file still gets one full catalog on its first publication, a restart or new session writes one again, and any change (model, thinking level, commands, models) writes a new one, so the last catalog in the file is always the current one. In a scripted 41-turn session with one change: 47 records and 2,470,282 bytes before, 2 records and 105,114 bytes after.
  - `ultraterm-usap-telemetry` records are written when a run or task changes state, label, outcome or links, and on every settle. A running task's current step and tool counts on their own are written at most once every 5 seconds, carrying the latest values. The last record per run is still the current run state. In a scripted wave of 3 workers making 40 tool calls each: 250 records and 257,074 bytes before, 10 records and 10,293 bytes after.

## 0.33.0 (2026-11-15)

Subagent waves are as wide as the work, and the README is a quarter of its length.

- **No fixed width of 8.** A dispatch takes one task per independent part of the work (up to 64, a safety bound) and asks for one worker per task. How many run at once is decided by capacity: the default session and machine ceilings are sized to the computer (two workers per core or one per 2 GiB of memory, whichever is lower, never under 4), and `~/.config/steak-pi/usap-caps.json` still overrides them per provider, per session or machine-wide. Tasks beyond capacity queue and start as slots free.
- **A provider that rate-limits is slowed, not hammered.** When a worker fails on a rate limit, the session halves the number of new workers it starts on that provider (running workers are left alone; one burst of refusals counts once). Each worker that then finishes cleanly gives one slot back, and ten quiet minutes restore the full width.
- If you relied on the old defaults (8 per provider per session, 14 per session, 12 per provider and 24 in total machine-wide), set them in `usap-caps.json`.
- **README:** 507 lines to 137. It leads with what Steak Pi adds, measured results with links to the result files, and the one-line install. Settings and worker guidance moved to `docs/REFERENCE.md`, installation details to `docs/INSTALL.md`; both ship in the package. The pinned install command named 0.31.0; a test now keeps it on the current version.
- `scripts/build-release.sh` refuses an output folder that is an ancestor of the checkout before it deletes anything.
## 0.32.0 (2026-11-14)

- **The status line shows when a session's context has grown large.** Above the compaction threshold you configured for the model, or with none configured above 40% of a window of 500,000 tokens or more, the context band adds `ctx` and the current size (for example `ctx 410k`). Long sessions on large-window models re-read their whole history on every turn; this makes that visible. It is a display cue only and changes nothing about when compaction runs.
- **`docs/COMPACTION.md`** explains how to set a per-model automatic compaction threshold with the agent's existing `compaction.modelOverrides` setting, when compaction runs (at a turn boundary, never during a tool call), what is kept, the trade-off, and how to measure the effect before and after on the same tasks. Steak Pi sets no threshold of its own.

## 0.31.4 (2026-11-14)

- **One wait covers a whole background run.** `ultraterm_hub` `wait` was capped at 30 seconds, so a parent waiting on workers that take minutes had to ask again and again, and each ask is a full model turn that re-reads the conversation (a review of one week of sessions counted 1,510 waits and 664 status calls, most answering "still running"). A wait can now last up to 10 minutes. It still returns at once when a task settles, when a worker sends the parent a message, or when the call is cancelled, and it never keeps the process alive. The default without a timeout stays 30 seconds.
- A wait that times out says how long the run has been going and lists each unfinished task with its last step, so no status call is needed after it.
- The tool description, the skill and the protocol document say to make one wait near the expected run time after a background dispatch.

## 0.31.3 (2026-11-14)

- **`--help` on a subcommand prints its usage and does nothing else.** `steak-pi update --help` used to run the update, and `steak-pi routing check --help` treated `--help` as a file to check. Every launcher subcommand and nested verb (`routing check`, `local add`, `routes rank`, `usap-api dispatch` and the rest) now answers `--help` or `-h` with one usage line and exits 0, before any setup, download or write. `steak-pi run --help` still goes to the agent itself.

## 0.31.2 (2026-11-14)

Delegated workers finish what their task asks, and the README states the default access plainly.

- **The README says what the agent may do by default.** Commands run with full access and nothing stops to ask, which is what keeps a long session moving; the feature table now says so in one line.
- Workers with edit and shell access now follow their parent's explicit commit, push, release or deploy request within their assigned scope. Gated workers finish requested commits and pushes and request verification in their final report; production deploys and public releases wait for the leaf's explicit review arrangement or instruction to proceed without waiting.

## 0.31.1 (2026-11-14)

Model labels in subagent rows are provider-neutral, and a tiny pane no longer overflows.

- **The model label trims no named vendor.** A row shows the last route segment without its eight-digit date; a leading `<provider>-` is removed only when the route's own provider segment names it (`provider-a/provider-a-model-1` reads `model-1`). A route with no provider segment keeps its whole name. A test now fails on any literal vendor-prefix strip in `src`.
- **A long fallback hop names the right model.** Hub views carry the newest hop's destination whole as `actualRoute`, so the 96- and 160-character caps on the hop strings can no longer cut the label to a partial route. The newest hop also wins over an earlier review fallback on the same task.
- **A row on a very narrow pane is padded by visible columns.** Below the width where the name and status both fit, the row shows the glyph and the cut name only (the status and time are dropped there, after the model), padded by display width, so wide (CJK, emoji) labels no longer push the line past the pane.

## 0.31.0 (2026-11-13)

The subagent panel names each task's model, and Steak Pi looks like Steak DSH out of the box.

- **Task rows read `name  model` on the left and `status · time` on the right.** The live panel, the completion summary, hub status and the Ctrl+O details use one row: the glyph and task name, the model in a quieter tone (harness, vendor and date trimmed to the part that identifies it), and only the state and elapsed time on the right. The current tool is gone from the row and stays in the Ctrl+O details. A thinking level shows only when it is not medium and the width allows. Each row shows the route its leaf actually runs on, so a mixed-route wave names every row's own model, and a fallback hop or review fallback replaces the run's route. Too narrow: the thinking level goes first, then the task name is cut with an ellipsis down to 12 columns, then the model is dropped; a row never wraps.
- **The default theme is `steak`, ported from Steak DSH.** With no theme chosen, Steak Pi now starts with the bundled `steak` theme (applied for the session, nothing written to settings). Any choice still wins: a `theme` in the global or project settings (including `system` and light/dark pairs), `--use-theme`, `--theme`, or `STEAK_PI_THEME=off`. The theme keeps DSH's palette and roles (brand red accent, green success, amber warning, raised and flat surfaces) and lifts the text tones that were under 4.5:1 on its surfaces: error text, accent text, dim text and borders, with a text, muted, dim hierarchy. A test pins the DSH values and checks every text token at 4.5:1 and borders at 3:1.

## 0.30.3 (2026-11-13)

A note from another agent reaches a busy pane and is never reported as failed.

- **A busy recipient keeps the note.** While the agent works, the inbox tells UltraTerm it is still holding the note it steered in, so the note waits for the next tool boundary however long one tool call runs. Before, a note sent to a pane inside a 30-minute build was released after five minutes and the sender's receipt said it had failed. Needs UltraTerm with the matching mailbox change; an older UltraTerm ignores the hold and keeps its five-minute release.
- **A note an Escape dropped is sent again.** Escape clears Pi's steering queue, peer notes included. Once the agent has settled with nothing queued and the note is in neither the session file nor session memory, it is sent again, at most three times, with the reason in the inbox status.
- **A reload keeps the inbox's identity.** The inbox instance id is kept per session across extension reloads, so a note claimed before `/reload` can still be held and recorded.

## 0.30.2 (2026-11-13)

`steak-pi update --models` works when Steak Pi is installed with Homebrew, and a provider with a fixed model list is no longer reported as failed.

- **The Homebrew install refreshed nothing.** Homebrew runs the command from its `opt` link while the program resolves to the `Cellar` folder, so the check that it was the program being run compared two different paths, did nothing, and exited 0 with no output. Both paths are now resolved before they are compared.
- **A provider with a fixed model list is not a failure.** Providers declared in `models.json`, or by an extension with a static table, have no catalog to fetch and never write a row; they were reported `FAILED: the refresh did not complete` and the command exited 1 although every catalog was current. They are now listed as `skipped (fixed list of N models, nothing to fetch)`.

## 0.30.1 (2026-11-13)

A stale model list is fixed with one command, and an older Steak Pi no longer shortens a newer one's catalog.

- **`steak-pi update --models` refreshes every provider's model catalog, extension providers included.** It ran the
  ordinary update and printed `Steak Pi is up to date`. `pi update --models` refreshes without loading extensions, so
  the row of a provider an extension registers (the Claude Code provider's, for one) stayed as cached while it printed
  `Model catalogs refreshed`. The command now runs the installed Pi headless with your packages loaded and forces a
  network refresh of every provider. It prints one line per provider, `refreshed with N models` or `FAILED:` with the
  provider's own error, counts the providers that have no credential and so were not fetched, and exits non-zero if
  any provider failed or Pi did not finish. It refreshes the selected Pi agent directory (`PI_CODING_AGENT_DIR`,
  default `~/.pi/agent`) and installs nothing; other agent directories each need their own run.
- **An older Steak Pi does not replace a newer one's Claude Code catalog with a shorter one.** Every running Pi writes
  its own discovery result to the shared `models-store.json`, so a pane still on the previous release could put its
  shorter list back after an upgrade. The stored row now carries the Steak Pi version that wrote it
  (`steakPiVersion`). Rule: a discovery that would store fewer models than the stored row is not written when the
  stored row was written by a newer Steak Pi; that pane logs one `[claude-code] kept the stored model catalog` line
  and lists the stored models. The same or a newer version may shorten the row, and any version may lengthen it.
- **A session keeps its own discovery when an older writer shortens the stored row.** A row written by an older
  Steak Pi, or by one from before the marker, that lacks a model this session discovered itself no longer replaces
  the session's list in memory.
- Releases before 0.30.1 do not have the guard and still write their own list: after upgrading, reload those panes,
  then run `steak-pi update --models` once.

## 0.30.0 (2026-11-13)

The task-class router can choose the harness per job, on the quality, speed and cost of verified outcomes; and one
lost steer no longer blocks a pane's inbox.

Upgrading changes no class's ranking: the two new class keys ship off. To turn them on, release first and edit
routing.json last (below).

- **A candidate is a (harness, model route) pair.** A class chain may hold the same model on two harnesses
  (`provider/model` on the native Pi worker, `steak-dsh/provider/model` on Steak DSH); they are ranked as two
  candidates, by cost per verified pass plus `timeWeight` times seconds per verified pass, as before.
- **Opt-in quality gate.** With the new class key `qualityGate` set (for example `0.95`; default `0`, off), a candidate
  whose pass-rate upper bound falls under the best candidate's lower bound is never the pick and never explored,
  whatever it costs. It stays only as the last resort of a runtime failover, and gets one re-probe per cooldown so an
  improved one can return; each re-probe that does not bring it back doubles that cooldown (up to 64 times), and a pass
  resets it.
- **Opt-in self-report weight.** With the new class key `selfReportWeight` below 1 (default `1`), an outcome only the
  worker's own final state reports, pass or fail, counts that fraction of one a verification, a test gate or the
  operator confirmed. Both sides are weighted, so the pass-rate estimate stays unbiased and only its interval widens.
- **A timeout is named.** A task that hits its deadline is recorded as a `timeout` failure with its whole wall time,
  so it counts against both quality and speed. Each evidence record also names the harness that ran it.
- **Dynamic-route files can be owned on the Claude tier.** A wave owning `src/app/api/records/[recordType]/route.ts`
  or an Astro `pages/[slug]` folder is no longer refused. The CLI rule is written with the brackets (and `*`, `{`, `}`,
  `(`, `)`, `!`) escaped, so it allows exactly that file or folder and not `[id]`'s look-alikes such as `i` or `d`.
  `?` and backslash still cannot be made exact and are still refused.
- **A refused owned path is shown whole.** The error prints the full resolved path (it was cut at 200 characters)
  and, for a relative path, says it was resolved against the run cwd and to pass an absolute path or set the cwd.
- **Security fix: an owned path that begins or ends a segment with whitespace is refused on the Claude tier.** Measured
  on the real Claude Code CLI (2.1.322, also true of 0.29.2): the rule `Edit(//W/src /**)` allowed a write to `W/src/x.ts`
  and denied `W/src /x.ts`, because the CLI drops a trailing space, so the write fence widened to a sibling the worker
  did not own. Any segment starting or ending with whitespace (any Unicode whitespace) is now refused at dispatch, naming
  the full path; an inner space (`my dir/a.ts`) stays accepted. A path with `(` or `)` together with whitespace or a
  comma is refused too: the CLI's rule splitter cannot be trusted with it (the rule did not match its own file).
- **Escaped owned-path rules are proven on this machine first.** When a wave's rule needs a backslash escape (`[id]`),
  the dispatch runs a self-test of the installed CLI against a local fake server (no model, no quota, a fake key, a
  throwaway config dir): `\[id\]` must deny `i/f.txt` and allow `[id]/f.txt`, and the other escapes must hold too. The
  verdict is cached per CLI identity (version, real path, mtime, size) in `~/.pi/agent/usap/claude-escape-selftest.json`
  (a real failure is retested after 24 h; an inconclusive one, such as a timeout on a busy machine, after 10 minutes). Not proven: the wave is refused with the path, the CLI version and the cause. Paths
  that need no escaping never run it. A CLI update that changed how escapes are read can no longer widen the fence silently.
- **The escape self-test is stricter.** Every check must see the CLI exit cleanly and report a tool result to the local
  server, so a crashed or silent CLI is "could not run" instead of passing a "denied" check by leaving no file. Each
  escaped character is now proven on its own (brackets, `*`, parentheses with a leading `+`, braces, `!`, and a rule for
  one exact file). The test runs quietly (no telemetry, update check or error report), cannot hang on a stray child
  process, stops when the dispatch is cancelled (nothing is cached), and proves the same executable path it then launches,
  found on the worker's own environment. The need for it is judged from the rules actually emitted for the wave.
  A `claude` that is a shim dispatching on its own name (a symlink to another binary) works: the command is launched
  and proven under the name found on PATH, not its resolved target, and a command not found on PATH is refused instead
  of being tried by its bare name.
- **An owned path with a tab, no-break space or other whitespace besides the plain space is refused** on the Claude tier
  (not measured against the CLI's rule matcher). An inner plain space stays accepted.
- **Turn budget: a follow-up cannot inherit an earlier "complete".** A relay follow-up query cut by the hard stop is
  failed even if the first query ended with a complete report; an over-budget complete result no longer starts a queued
  follow-up (the note says so); a native worker's budget stop counts as complete only when its last message was the final
  answer, not a tool-calling turn after it.
- **Owned-path errors are printable.** C1 controls, DEL and bidi overrides are removed from paths in the message, and the
  relative-path hint is kept whole within the 2000-character bound.
- Model discovery still drops `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and `DISABLE_TELEMETRY` even when the operator
  set them on purpose: either one makes the CLI answer from a stale model list (measured), so discovery needs both
  unset. Requests keep them.
- **A finished report is not failed for hitting the turn budget.** A worker that reaches its turn budget with a
  complete final report is `done` with the note `turn budget reached (N of M); final report complete`. Without a
  complete report it stays failed/PARTIAL. The budget is a hard stop with no grace (the prompt says so), and the
  CLI's own `budget + 1` stop marker is no longer shown as an overrun.
- **The dispatch note says which harness and why.** A classed wave's note starts with `Harness: <id>, chosen by task
  class <class> with <entry>: <reason>; p(pass) …, E[cost] …, E[s] …`, and each estimate names its harness.
- **A noClaude project's class never picks a Claude candidate.** An implicit classed wave in a project under
  `noClaudeProjects` could launch a Claude step of the class chain; project policy now removes those candidates before
  ranking (unavailable, not a loss), including a harness-qualified step whose inner route is Claude.
- **`steak-pi routes rank | record | verdict | report`.** The same ranker and evidence store for a job queue that
  launches whole agent panes, so its jobs and USAP leaves learn from one memory. `rank` writes a re-probe marker only
  when the caller will launch the pick; `--no-probe-marker` ranks without writing it. `record --harness` takes the same
  lowercase id as `rank --candidate ENTRY=HARNESS`.
- **A delivery UltraTerm released no longer blocks the inbox.** UltraTerm releases an active delivery that never
  recorded within its bound; the host now drops the claim it names and takes the next note (one lost steer had parked
  eleven notes behind it). The released claim is still recorded if it persists late. That late record runs at the end
  of each poll, on its own: a refusal UltraTerm will not reverse (claim identity mismatch, unknown bound receipt,
  recorded entry conflict) drops it at once, any other failure after three tries, and neither stops the next note. Up
  to 16 released claims are kept, as many as UltraTerm lists; an older one dropped unrecorded is named in the status
  line. An inbox refusal now carries UltraTerm's short reason instead of only "inbox request rejected".
- A test fails if the ranking prefers a harness by name, or if a harness, prior or weight ships as a default.

**Release order for `qualityGate` and `selfReportWeight`.** Every pane, coordinator and CLI sharing routing.json
validates it strictly, and releases before 0.30.0 refuse these keys as unknown, which stops every session sharing the
file. (1) Release 0.30.0 with no routing.json change. (2) Confirm every pane, coordinator and `steak-pi` CLI runs 0.30.0
or later. (3) Add the keys to a copy, run `steak-pi routing check <copy>`, and move it into place only on `ok`.
Downgrading below 0.30.0 with the keys in the file stops those sessions: remove the keys first.
- **`/model` lists every Claude model the login offers.** Claude Code model discovery ran with the quiet-network
  switches set, and the CLI then answered from a stale built-in list (5 rows instead of the login's 14), so the newest
  model was missing from the picker. Discovery now runs without those two switches; requests keep them.
- **A dropped late inbox record shows in the pane status.** The notice is now set through the same path as every other
  inbox status.
- **The TUI smoke tests no longer fail on a busy machine.** Their waits were fixed counts sized for an idle machine, so a
  release build running next to them ended with "Timed out waiting for STEAK PI". The waits now scale with the measured
  load (`TUI_WAIT_SCALE` pins the factor).

## 0.29.2 (2026-11-12)

One fix in the Claude Code provider.

- **The Claude Code context still landed inside tool results once the memory index changed.** 0.28.4 removed the
  context (the memory index and the account email) that Claude Code re-attaches to the newest tool result on a replay,
  but only when it was an exact copy of the one saved at the start of the session. A memory index that gained or lost a
  line mid-session no longer matched, so the whole context came back inside tool results for the rest of the session.
  A re-attached context is now recognised by the opening line of each of its blocks, so a newer copy is removed too,
  and the model keeps one copy, in the first message. Output that only looks like a reminder (a different block, the
  blocks in another order, part of the context, or text not separated from the output by a newline) is left alone.
- A test fixture no longer names a person.

## 0.29.1 (2026-11-12)

- **TUI smoke: the resume picker is switched to All scope before the fixture is selected.** The smoke was failing on main while the picker opened on Current Folder; this is a script fix, not an environment one.
- **A read-only reviewer's shell request is refused at dispatch.** An explicit `claude-code` dispatch (a
  `claude-code/<model>` route or `harness: "claude-code"`) that gives a read-only reviewer `allowBash: true` now fails
  with the named `claude-review-shell-refused` error before any run, checkpoint or worker starts, instead of silently
  withholding the shell inside the run. Implicit waves keep the in-run withhold with its named diagnostic.

## 0.29.0 (2026-11-12)

Steak Pi is one package that adapts; there is no mode to choose.

- **One-shot runs start light, interactive and hosted sessions are unchanged.** In `pi -p` and `--mode json` the
  dispatch, hub and todo tools and their guidance are left out of the first request (8,226 bytes against 20,384 on the
  scripted-model benchmark), plus the short-reasoning line and a small `load_tools` tool. The terminal UI and
  `--mode rpc` send the same first request as 0.28.5.
- **The dispatch and todo tools load once when the work needs them:** the prompt asks for delegation, parallel work or
  task tracking; the run reaches its tenth tool call; the model calls `load_tools`; or the session already has a todo
  plan or checkpointed dispatch runs. Their guidelines arrive in the tool result that carried the change, because Pi
  does not refresh a run's system prompt mid-run (settled with the scripted model). The tool list does not change again
  after that, apart from the hub appearing after the first dispatch, as before.
- **`steak-pi run --lean` is still accepted and still forces the light shape**, but a plain one-shot run no longer
  needs it. `--tools`, `--no-tools`, `--exclude-tools` and `STEAK_PI_DEFER_TOOLS=off` keep working and win.
- **`STEAK_PI_WORK_RULES_BRIEF`** now defaults to the light shape (on while light, off once the tools load); `0` and `1`
  still force it.
- **Benchmark: `benchmarks/overhead/adaptive.py`** checks the shapes and the three triggers against the scripted model.

Results (ParetoBench, one model, 3 repeats, paired, 95% intervals), no flags, against the 0.28.5 default: 20 short
tasks cost 0.75 times (0.66 to 0.85), better, all 60 runs correct in every arm; against `run --lean` 0.98 times (0.85 to
1.12), no clear difference; against stock Pi 0.82 times (0.68 to 0.97), better. 11 long tasks: 33 of 33 correct (lean
31 of 33), 0.83 times (0.69 to 1.00) the 0.28.5 default, no clear difference, and 0.77 times (0.62 to 0.95) stock Pi,
better.

Not shown: on these tasks no run called the dispatch or todo tools after they loaded, so the runs show that the light
start costs nothing on long work, not that loading the tools helped. The terminal UI was checked by a unit test of the
mode rule and `--mode rpc` by a byte comparison; the terminal UI itself was not driven. One model, one machine.

## 0.28.5 (2026-11-12)

Steak Pi costs less on the same work. Measured with ParetoBench on one model and one machine, paired on task and
repeat, 95% intervals; every run was correct in every arm unless stated.

- **The write guard no longer refuses a file the model just printed.** In 120 benchmark runs it refused 26 writes, every
  one on a file the model had shown itself with a shell command, and each refusal cost a wasted call and a repeat read.
  A file that a successful `cat`, `head`, `tail`, `nl`, `sed`, `awk`, `less`, `more` or `bat` command named now counts
  as read. Listing, testing or searching a file does not count, and a failed command does not.
- **Six working rules in the system prompt**: batch independent tool calls, gather context once, compute on large files,
  check a change once, finish every part, keep the final reply short. `STEAK_PI_WORK_RULES=off` leaves them out.
- **Shorter dispatch text.** The dispatch tool's description and two of its guidelines are shortened (about 4.4 KB less
  in every request); the full text moved, unchanged, to a "Dispatch reference" section of the delegation skill.
- **`steak-pi run --lean`** runs a one-shot task without the dispatch, hub and todo tools and adds one short-reasoning
  line to the rules. That line is not on by default: with it the default run got 30 of 33 long tasks right against 33 of
  33 without it.

Results, 20 short tasks and 11 long tasks, 3 repeats each:

| Comparison | Short tasks, cost | Long tasks, cost |
| --- | --- | --- |
| Default against 0.28.3 default | 0.76 times (0.67 to 0.87), better | not run in one run together |
| Default against stock Pi | 1.82 times (1.58 to 2.08), worse | 0.95 times (0.81 to 1.12), no clear difference |
| `run --lean` against stock Pi | 0.94 times (0.81 to 1.10), no clear difference | 0.64 times (0.54 to 0.76), better |
| 0.28.3 default against stock Pi, for reference | 2.39 times (2.08 to 2.69), worse | 1.52 times (1.33 to 1.83), worse |

The default run still costs more than stock Pi on one-file tasks, because it sends the dispatch tool with every
request. Use `run --lean` for those. The long tasks were solved by every harness, so they compare cost and time, not
ability.

## 0.28.4 (2026-11-12)

One fix in the Claude Code provider.

- **The Claude Code context landed inside tool results.** Claude Code attaches its context (the memory index and the account email) to the first user message. When Steak Pi replays a conversation after a tool call, Claude Code attached the same context again to the newest tool result, so the model saw it at the end of tool output and paid for it again on every request. Steak Pi removed the copy only when saved system messages existed and only the part after a single newline, which left a stray newline in the output and missed the common case. It now removes the repeated context from a replayed tool result whether the result is a string or a list of blocks, whether the memory index and email arrive as one or separate blocks, and with or without saved system messages, and it reads the context from the request itself when none was saved. The context appears once, in the first user message, and a tool result reaches the model unchanged. A tool's own output that mentions a reminder is never touched unless it ends with an exact copy of the whole context. This is fixed.

## 0.28.3 (2026-11-12)

One fix in the Windows installer. Windows was tested under PowerShell 7 on Linux, not yet on a Windows machine.

- **Windows: the installer rewrote your user Path.** It read the Path with its `%VAR%` entries already expanded and saved it back as plain text, so an entry such as `%USERPROFILE%\AppData\Local\Microsoft\WindowsApps` became a fixed path and the value lost its expandable type. It now reads the raw registry value, recognises the bin folder whether written literally or with `%VAR%`, appends it only when absent, keeps the value's existing type, and leaves every other entry untouched. This is fixed.

## 0.28.2 (2026-11-11)

Two fixes in the one-step installers. Windows was tested under PowerShell 7 on Linux, not yet on a Windows machine.

- **Windows: upgrading from 0.28.0 left a dead `steak-pi.cmd` on a profile folder with non-ASCII characters.** 0.28.0 wrote the path in ASCII (C:\Users\José was saved as Jos?), so the installer did not recognise its own old shim and kept it. It now matches that form too and replaces the shim.
- **macOS and Linux: a release lockfile without the Pi entry** now prints the installer's own message instead of a Node stack trace, and the closing line says Pi was installed too only when the `pi` command was actually added.

## 0.28.1 (2026-11-11)

Fixes in the one-step installers. Windows was tested under PowerShell 7 on Linux, not yet on a Windows machine.

- **Windows: the installer found the wrong `sh`.** It could pick the WSL launcher in System32 as the shell for the CLI. It now uses Git for Windows' own `sh.exe` (found from `git` or Program Files) and never anything under the Windows folder.
- **Windows: the first install without Pi failed** because Windows PowerShell passes double quotes in a command argument unescaped, which broke the one-line Node call that reads the Pi pin. The JavaScript now runs from a file.
- **Both installers installed Pi's version range instead of the resolved version.** They now read the exact version from the lockfile.
- **Shims are marked, and a file the installer did not write is never replaced.** A `pi` or `steak-pi` already in the bin folder is left alone with a one-line message. A re-run no longer mistakes its own `pi` shim for a Pi you had before, and the `pi` shim is written only after `steak-pi install` succeeded.
- **Windows: shims are `%~dp0`-relative** so a profile folder with non-ASCII characters works, others are written in the OEM code page; the release is unpacked straight into a staging folder under the Steak Pi home (no cross-drive move); an existing Node folder is replaced cleanly; native stderr no longer aborts the health check; relative or `/` home overrides are normalised; TLS 1.2 is enabled on Windows PowerShell 5.1; the script no longer leaves `$ErrorActionPreference` changed in your session.
- `scripts/build-release.sh` refuses an empty, `.`, `/` or repository-root output folder before deleting it, and gzips deterministically on macOS.

## 0.28.0 (2026-11-11)

- **One-step installers.** The GitHub release now offers `install.sh` (macOS and Linux) and `install.ps1` (Windows), plus the package archive and `SHA256SUMS`. One command downloads the release, checks its SHA-256 before installing, unpacks it into the release-folder layout `steak-pi update` maintains, points Pi at it, adds the `steak-pi` command, and finishes with `steak-pi status`. It uses the Node 22.19+ and `pi` already on the machine, or fetches the official Node and installs the pinned Pi into the Steak Pi folder when they are missing (a `pi` shim is added only when none existed). Re-running upgrades in place. No sudo, no shell-profile edits.
- `scripts/build-release.sh` builds the release assets deterministically and also emits a version-less `steak-pi.tgz` and `SHA256SUMS`, so `releases/latest/download` works without knowing the version. The existing versioned archive and `.sha256` names are kept.
- Installer tests (`test/install-cli.test.ts`) cover both branches (Pi present, Pi absent), upgrade, idempotence, version pinning, checksum refusal and missing prerequisites, each in a throwaway HOME.
- **A session run without the dispatch tool or the todo tool no longer advertises the skill for it.** `pi --exclude-tools ultraterm_subagents,todo` already left the two tools out, but the skill catalog still told the model to read the delegation skill (a 24 KB file) "at the start of nontrivial work", and the per-turn route notice was still added. Each extension now hides its own skill entry, and the dispatch extension adds no route notice, when its tool is not offered. With the tools offered nothing changes: the prompt is returned untouched. A lean one-shot run sends 7,036 bytes on its first request against 23,005 by default and 6,114 on stock Pi (overhead benchmark, scripted model).
- **Route evidence names a task that ran out of budget.** A leaf stopped by its turn or time budget was recorded with the failure kind `other`, the same as a task that broke for an unknown reason, so the two could not be told apart in the store. It is now `budget`. The router ranks and demotes on it exactly as on `other`; records already written are read unchanged.
- **Overhead benchmark: a `+lean` arm and the system-prompt and tool-schema bytes of the first request** in every row and in the summary.

## 0.27.3 (2026-11-11)

- **`steak-pi update` never points Pi at a release it cannot load.** A release folder that already existed was used as is, so a copy of 0.27.2 with its source but an empty `node_modules` became the release Pi loads, and every Pi launch then failed with "Cannot find module @earendil-works/pi-coding-agent". Before Pi settings change, the update now checks that every package the extensions import is installed in that release. Missing ones are installed from the release's own lockfile; if they are still missing, the update stops with the cause and Pi keeps loading the release it had.

## 0.27.2 (2026-11-11)

- **A long Claude conversation no longer fails with "history replay exceeded its wait limit" on a busy machine.** When a Claude Code process is replaced, the whole conversation is replayed into the new one. The wait limit covered the entire replay, so a long session on a loaded machine ran out of time while every message was still being accepted. Each replayed message now has its own limit: a replay that keeps moving finishes, and one that stops is still ended, with the error naming which message was not acknowledged.

## 0.27.1 (2026-11-11)

Fixes from an independent review of 0.27.0, all on the new steak-dsh harness.

- **The sandbox write grant stays narrow.** An owned path outside the run directory is granted only as that directory or the immediate parent of an owned file. A grant that would be the home directory, a directory above it, or one close to the filesystem root is refused by name, and so is a path whose parent does not exist yet. 0.27.0 walked up to the nearest existing directory, which could be the home directory.
- **Ordinary text is no longer read as a quota refusal.** A report that mentions "rate limit", or a line number 402 or 429, could move a wave to the next tier and run it again. Quota is now recognised only from the harness's error events and error output, with HTTP context required for bare numbers.
- **A project that may not use Claude cannot reach it through this harness**, and `claudeAccount` is refused on it by name.
- **A model the harness cannot run is skipped before it is ranked** (unsupported API, no base URL, credentials in the URL, no context window), so a class chain moves on instead of failing the wave.
- **Workers are always stopped.** A leftover process in the worker's group is killed after its leader exits, a worker whose identity could not be read is still signalled, and no worker outlives the host process. A timeout is reported as a timeout even when the dying worker printed an error.
- Docs: `readPaths` need no grant on this harness, and its `--add-dir` grants write access.

## 0.27.0 (2026-11-11)

- **Steak DSH is a third USAP harness.** A leaf can run on the DSH headless CLI with the Steak DSH bundle: dispatch with `harness: "steak-dsh"` and `model: "<provider>/<model-id>"`, or with the exact route `steak-dsh/<provider>/<model-id>`. The inner model must be one Pi already knows and passes the same checks as the native route (retired patterns, paid-route approval, plan-only projects, quota), plus two of its own: an API-key login (OAuth-only logins are refused by name) and an installed `steak-dsh`. Nothing falls back.
- **The evidence router can choose the harness.** A `taskClasses` chain or `textWorkerChain` entry may be `steak-dsh/<provider>/<model-id>`. It is ranked beside the native route on the same recorded outcomes, and the winner sets the run's harness. `steak-pi routing check` validates these entries. Add one only after measuring it on your own tasks: no route is added by default.
- **Ownership, effort and accounting on that harness.** `ownedPaths` become `--owned-path` rules, read-only leaves run read-only, and the shell is off unless `allowBash`. The effort follows the model's own thinking-level map. The key travels only in the child environment. Usage is summed from the harness's own events and priced from the model's cost table. Hub send, redirect and resume are refused by name on this harness.

## 0.26.0 (2026-11-11)

- **One model choice that follows your worker chain in interactive slots (opt-in).** Add `interactiveChainModel` to `routing.json` and pick that model in `/model`: each request goes to the first available step of your worker chain, and a quota, plan-limit or content-filter refusal moves to the next step before any output, the same way workers do. The footer shows which model answered, and cost stays attributed to that model. Without the key nothing changes. Setup: docs/MODEL-ROUTING.md.

## 0.25.7 (2026-11-11)

- **A reload no longer breaks running subagents.** After `/reload`, the reloaded session takes over its own live USAP runs and their checkpoint store, instead of showing "USAP checkpoints memory-only: already owned by a live host in this process". With no runs in flight the store is released cleanly.
- **`/steak-update` never interrupts a response.** The reload waits until the agent is idle; if a new response starts first, it runs at the next idle instead of being dropped.
- **Content-filter refusals continue on the next route.** In an implicit wave, a provider's content-filter refusal (HTTP 400 `data_inspection_failed`) moves the worker to the next configured route even after it has produced output, with its transcript intact. Explicit routes still never reroute; the error now names the filter and says how to rerun elsewhere.
- **Spent quota sent as HTTP 429 is treated as quota.** A body with `insufficient_quota` or "Allocated quota exceeded" moves to the next tier instead of being retried as a rate limit.

## 0.25.6 (2026-11-11)

- **A `readPaths` reviewer can read the operator spelling of a symlinked private root.** The grant records the
  physical path, but the Claude CLI compares requested paths against `--add-dir` entries without resolving symlinks,
  so on a machine where `~/.cache/ut-coordinator` links to `ut-overseer` a reviewer told to read the coordinator
  spelling was refused even with the grant. Every operator spelling of the physical root is now passed as `--add-dir`
  too (and listed in the prompt), each re-resolved at launch and dropped unless it still equals the recorded physical
  root. Found by the live image-read acceptance on the installed build; covered by new regression tests.

## 0.25.5 (2026-11-11)

- **A resumed run keeps its `readPaths` grant even when `$HOME` is a symlink.** Dispatch records the physical
  artifact path, and resume passes that recorded path back through validation; the check compared it only against the
  operator's own spelling of the private home, so a home reached through a symlink refused a grant that had already
  been approved (fails closed, but it breaks the resume). Both spellings are accepted, and a test covers a symlinked
  home with a resumed physical path.

## 0.25.4 (2026-11-11)

- **The footer keeps its stats inside the pane, and a flat-plan route shows plan usage instead of `$0.000`.**
  - The status band leaves its last pane column blank. Stats that ended exactly at the pane edge could be clipped
    there, so the cost (`$0.00…`) was cut off in narrow and half-width panes.
  - On a flat-plan route, the cost atom reads `plan N req` (the session's request count) instead of `$0.000`.
    The route is classified from the operator's `subscriptionRouteChecks` (non-OAuth endpoints only), with no
    provider names in code. Metered routes keep the dollar figure.

## 0.25.3 (2026-11-11)

- **A provider content-filter refusal moves the turn to the next route instead of failing the worker.** A
  provider's input inspection can refuse ordinary engineering text before any output: an HTTP 400 whose error code
  or type names content inspection (`data_inspection_failed`, `content_policy_violation`, `content_filter` and
  similar). Matching is by that response shape only, never by provider name. Before output:
  - an automatic chain hop moves to the next authenticated route, with the same replayed request, and the same
    classed task re-runs on the next ranked route;
  - an implicit wave whose workers were all refused this way re-runs the same tasks on the next configured tier;
  - the receipt names the refusal (`content-filter`, `(content-filter refusal)` on the hop).
  After output began, the refusal is never resent: the run fails with its named cause. A content-filter refusal
  judges the input rather than the route, so it never demotes the route. A bare 400 (bad request, context length,
  invalid body) still never hops.

## 0.25.2 (2026-11-11)

- **An implicit review runs on a Claude account it can actually launch, and a pre-output refusal reaches its
  configured fallback.** The per-turn route line could say the Claude subscription tier was up while every
  dispatch was refused by the CLI with "quota limit reached". The tier verdict is whole-account-set: one eligible
  account made it read "up", but an implicit all-reviewer wave pinned no account, so it ran on the parent's own
  Claude login, which was the spent one. Three things change:
  - the implicit review route asks the router and **pins an eligible account**, exactly like the implicit worker
    tier, and records it as an automatic pick (`selection.accountAutomatic`) rather than an operator choice;
  - a parent login the router proves spent, with no account left to pin, is proven Claude unavailability for a
    read-only review, so that wave goes to `implicitReview.fallback` before anything launches;
  - a Claude review worker refused on a recognized quota or auth failure **before model output** now re-runs the
    same review tasks on `implicitReview.fallback` inside the same call, with a fresh router read at refusal time
    instead of the dispatch-time snapshot. The refused run stays failed with its own cause, the receipt and the
    result name both routes, and when the fallback cannot launch either, the failure names both causes. Privileged
    and image reviews keep their exact Claude route, and the failure says why the fallback never applies to them.
- **An unpinned explicit `claude-code` route is refused on the login it would use.** A route that names no
  `claudeAccount` runs on this session's own login, so that account is what the router must prove launchable:
  the refusal names that login and the router's own cause for it, and points at pinning an eligible account. The
  per-turn route line also names a spent session login beside an otherwise-up tier, so an unpinned route is never
  a surprise.
- **"quota limit reached" is a recognized quota cause.** It is the Claude Code CLI adapter's own pre-output
  wording, and it matched no usage-limit pattern, so such a refusal was never classified as a quota failure.

## 0.25.1 (2026-11-11)

- **`readPaths` hardening after the completion review.** The new read-only artifact grant is tightened where the
  review found slack: an `agent-scratch` task home (`~/.cache/agent-scratch/<task>`) is refused exactly like a job
  home, so a grant always names a folder inside a home; a `~user` form is refused by name instead of being resolved
  against the process cwd; each grant is re-checked at every launch, so a queued leaf whose folder was replaced by a
  symlink is refused instead of handing the CLI a different directory; an explicit Claude API run refuses
  `readPaths` at dispatch (the route's argv forbids `--add-dir`) rather than at launch; and a Pi child resolves a
  relative path against the run cwd, not the process cwd. Tests cover each one, plus the guarded Pi tools exposing
  no write, edit or shell to a leaf that carries a grant.

## 0.25.0 (2026-11-11)

- **A read-only reviewer can finally read the captures it was asked to review.** Claude Code workers run with
  `--restricted`, which confines file tools to the run cwd, so an image reviewer whose evidence lived in a job's
  private cache could not open it at all; the only reachable place was inside the project checkout, which USAP job
  briefs forbid. `ownedPaths` could not help because dispatch refuses paths outside cwd. A read-only task now takes
  `readPaths`: an explicit list of artifact folders it may read, validated at dispatch before the wave is
  checkpointed or any worker exists. Each entry must be an existing real directory strictly below a private agent
  home (`~/.cache/ut-coordinator/J-NNNN/<folder>`, `~/.cache/agent-scratch/<task>/<folder>`,
  `~/.cache/ut-overseer/J-NNNN/<folder>`); the cache root, a job home itself, any other location, a file, a `..`
  segment, a control character or a symlink is refused with a named field error. The grant is read-only on both
  harnesses: Claude Code adds each path with `--add-dir` while the tool allowlist stays `Read,Grep,Glob` under
  `--permission-mode dontAsk` (no write tool, no write rule), and a Pi child may `read`, `grep`, `find` and `ls`
  inside a declared root, re-checking the filesystem on every call. `mayEdit` and `readPaths` never combine, and the
  explicit Claude API route refuses `readPaths` because its argv forbids `--add-dir`. Resumed runs keep the grant
  they were dispatched with.

## 0.24.1 (2026-11-10)

- **A Claude Code worker that has to wait no longer kills itself.** Two USAP workers waiting on a deploy window and a
  cron firing scheduled a background wake-up and ended their turn; the CLI woke them after their final result, which the
  runner correctly refuses ("emitted model output after its final result"), so both runs failed. Workers now run with the
  CLI's background tasks turned off, and the worker prompt says to wait in the foreground with a bounded loop.

## 0.24.0 (2026-11-10)

- **The local route keeps GPU headroom instead of pinning the machine.** A local model is the only route that runs on
  this machine's own GPU, and one session driving it back-to-back pinned it at 98% for tens of seconds at a time. The
  local route now enforces its own limits, all on by default and all overridable from the profile file's `limits` block
  (validated: a bad or unknown key is a named `bad-limit` refusal, never a silent no-op):
  - an **output cap** of 4096 tokens per request (the model entry's `maxTokens`; a request that still asks for more is
    clamped and the clamp is reported once);
  - a **prompt cap** of 75% of the server's context. An over-cap prompt is never truncated: the session is compacted
    through Pi's own compaction path and the request is refused with `REFUSED (prompt-over-cap)`, so a local route
    compacts earlier than a remote one;
  - **duty-cycle pacing**: after a request finishes, the next one starts only after an idle gap derived from the
    previous request's duration and an 85% target, capped at 10 s. The wait is shown in the status line (and the log in
    print mode), the request's abort signal cancels it, and it never holds the lease lock, so `release` and
    `local stop` are never blocked by it;
  - a **GPU headroom check** at each request start: one unprivileged `ioreg` sample (about 0.01 s, no `powermetrics`,
    which needs root). At or above 95% the start waits until utilisation has been at or below 85% for two samples, at
    most 30 s, after which it proceeds and says so. Any other platform, a probe error or an unparsable answer means
    unknown: the check does nothing and says why once per session. The decision is a pure function, unit-tested without
    a GPU.
- **A small-context route is no longer handed a fixed prompt that eats its window.** Request size is what removes GPU
  load: pacing only stops sending for a while, and a request that is 50,000 prompt tokens long is the same 105 s of GPU
  whatever the gap before it. On one recorded 65,536-token local session the fixed prompt was **130,358 characters of
  sections** (skills 77,508, project instructions 37,659, memory 6,544, rules 6,128, docs 1,700) and every ordinary turn
  sent **48,321 prompt tokens** (p50), compacting **153 times in 875 entries**. A new extension holds the fixed prompt of
  any route declared below 100,000 tokens to 25% of its window, shrinking in one stated order: the skills catalog to its
  index form and then to names plus the instruction to read the skill file, the docs block away, the memory pack to a
  smaller budget. **Project instructions are never truncated**: if they alone exceed the budget they stay whole and the
  overage is reported once with the numbers. Thresholds and share are operator settings (`STEAK_PI_PROMPT_BUDGET_*`) and
  a bad value is a named `bad-prompt-budget` refusal. A 200k or 1M route gets a byte-identical prompt: the decision is
  the route's declared context size, never a model name. For the recorded session the fixed prompt falls from 32,677
  estimated tokens (49.9% of the window) to 15,322 (23.4%) and the per-turn estimate from 49,127 to 31,772 tokens; it
  does not halve a turn, because the project instructions (9,415 tokens, kept whole) plus the kept conversation are
  already more than half of it, and the docs section says so with the arithmetic.
- **The local route keeps per-turn blocks out of its reusable prefix.** `llama-server` reuses its prompt cache only for an
  identical prefix, and the recorded session's cache hit was exactly the fixed prompt: 20,504 tokens p50 (p90 32,736)
  were re-evaluated every ordinary turn, with 31 turns (the first request and the turns right after a compaction)
  finding nothing cached and re-evaluating 43,000-52,000 tokens. Steak Pi's two per-turn blocks — the route-availability
  line and the active todo plan's guidance — were appended to the end of the fixed prompt, in front of the whole
  conversation; for a local model they now go into the last user message, after the conversation, so stable content
  comes first and per-turn content comes last. They are not sent as a trailing system message: the local model's chat
  template refuses any system message that is not the first. A request without them is returned untouched, so no other
  route changes.
- **Server launch defaults that change GPU load are reviewed, and only where there is evidence.** One parallel slot
  stays (`-np 1`: the server serialises requests anyway), and `--spec-draft-n-max 2` is now the default when a profile
  turns speculative decoding on without choosing a depth itself (measured draft acceptance is 52% in the window the GPU
  report sampled and 61% averaged over the server log's 2,142 requests, so a good share of five drafts per step is GPU
  work thrown away). `--batch-size 512` / `--ubatch-size 128` are now defaults
  (`server.batchSize` / `server.ubatchSize`): a pause between requests cannot shorten one GPU submission, but a smaller
  batch bounds it, and llama.cpp's own 2048-token logical batch is 4-6 s of uninterrupted GPU time per submission at the
  measured prompt-eval rate. That one is **unverified live**: it needs a server restart and the responsiveness
  measurement for batch sizes has not been run. A flag the profile passes itself is never emitted twice. A value a profile sets
  explicitly is never replaced, and a bad `server` key is a named `bad-server` refusal.
- **A simulation of the recorded GPU trace is part of the test suite.** The utilisation series measured on the affected
  machine is a fixture; the tests replay it with back-to-back 105 s requests and report the share of samples at or above
  95% before and after. With the shipped defaults that share falls from 91% to 84% (the 10 s gap cap binds); reaching
  10% needs a duty target near 0.10 with a matching `maxGapMs`, which the same simulation shows. Live confirmation needs
  the release installed and a re-measurement.
## 0.23.21 (2026-11-10)

- **An implicit Claude wave is no longer refused on an account the router selected.** The router's `select` answer
  carries no `eligible` field, and the guard required one, so a wave that the router had just picked (for example a
  lent plan at its best weekly pace) was refused with "the router did not report it eligible" while `status` showed it
  eligible. An `ok: true` answer for exactly the requested account is now the router's eligibility verdict. The guard
  still refuses an explicit non-true `eligible` (a malformed value fails closed), an account reported queued or
  reserved, and every other check (launch environment, config folder, label).
- **`ownedPaths` may sit on a TrimReaper overflow mirror.** When the reaper moves a folder below home to its declared
  `offload.root` and leaves a symlink, a task may own that symlink: the target is accepted only inside the root's
  `home/<same path below home>` mirror. Any other escaping symlink, including another overflow folder or the mirror of
  a different relative path, is still refused. With no declared root, or an unreadable config, nothing is accepted.

## 0.23.20 (2026-11-09)

- **Fable 5.2 replaces Fable 5.1 in the Claude Code model catalog.** The catalog row and the `fable` alias now name
  Fable 5.2, registered with its 1M context window, so selecting it no longer prints "Model not found for provider
  claude-code. Using custom model id".
- **A registered profile's model can no longer be refused by USAP.** A `claude-code/<model>` route is admitted from
  three sources instead of a list fixed at release time: the pinned routes, the Claude Code model catalog (the shipped
  rows plus every id the CLI reports live) and any operator worker or launch profile that names it. A new Claude model
  therefore dispatches without a Steak Pi release. A route none of the three serves is refused naming all three.
- **A worker cut off by "Connection error." resumes its session.** The provider SDK's plain connection error was not
  classed as a network drop, so a brief outage failed every running worker at once instead of resuming them after a
  short wait (up to two resumes, as for other network drops).

## 0.23.19 (2026-11-08)

- **A slow account router no longer ends a Claude session.** The per-request owner-reserve check killed
  `ut-provider-accounts status` after 10 s, which a loaded machine could exceed (router lock wait plus its CLI probes),
  and the turn died with "account router status failed: Command failed". The safety net is now 20 s
  (`ULTRATERM_ACCOUNT_ROUTER_TIMEOUT_MS`, 1000..60000), the read-only status call is retried once after 500 ms, and the
  error names the cause (timed out / signal / exit code, plus stderr). `ingest` and `select` are never retried.
- **A router refusal is never read as "no reserve".** A status answer of `{ok:false}` (for example a busy state lock)
  used to look like an unmanaged account and let a reserved account pass unchecked; it is now retried and then fails
  closed with the router's own cause.

## 0.23.18 (2026-11-08)

- **A mid-run hop obeys the project policy.** The pre-output fallback hop of a chain worker used the shared automatic
  paid-route grant, so a planOnly project's worker that failed on a plan route before its first output could hop onto
  the paid OpenRouter step. The dispatch's resolved policy now travels into every hop: a planOnly run never hops onto a
  paid route and a noClaude run never hops onto a Claude route.
- **A steer queued after the agent's last turn is not delivered twice.** The lost-steer reclaim at `agent_settled`
  skips a completion steered after `agent_end`: the host exposes no view of the agent's queue, and such a steer is
  still queued and starts the next run. The reclaim still re-sends a steer sent during a run that never landed.
- Tested, not changed: a session moved to another Claude account leaves the refused config folder (explicit
  `CLAUDE_CONFIG_DIR` / `PI_CLAUDE_CODE_CONFIG_DIR` `undefined` overrides reach the launch environment).

## 0.23.17 (2026-11-08)

- **A parent can no longer aim at a dead route.** The implicit route now applies the operator's coordinator policy
  (`noClaudeProjects`, `planOnlyProjects` in `~/.ultraterm/coordinator/policy.json`, matched on the folder names of the
  working directory, its repository or worktree's main checkout, and the paths a task owns; no project names are built
  in; an unreadable policy file restricts both, a missing one restricts nothing). It walks only steps that are allowed
  and available: a noClaude project never reaches a Claude tier or the Claude review route, a planOnly project is never
  given a paid route, and with nothing left the call refuses once naming each skipped step and when it returns.
- **Every turn carries the route availability.** A compact line, refreshed from the account router at most every 60 s,
  marks each chain step and the Claude tier `up`, `COOLING until <time>`, `HELD BACK` or `NOT ALLOWED (project policy)`,
  names the next usable route and tells the parent to omit model/profile/harness and never pin anything not `up`. The
  ultraterm-subagent-protocol skill says the same.
- **The implicit Claude tier never picks an account the router would refuse.** The pick walks the router-eligible
  accounts best first and keeps the first one `select --provider claude` accepts now, so an account listed eligible
  that `select` refuses (reserve floor, stale snapshot) is skipped instead of failing the wave with "would not select
  it now". 2026-11-08: two scout dispatches pinned to cooling routes were refused before launch, and an implicit wave
  failed on a Claude account whose status was ineligible while two others were eligible.

## 0.23.16 (2026-11-08)

- **A background run's completion is no longer lost when the host drops its queued steer.** A completion sent while the
  parent was busy waited for a receipt that never came if the operator interrupted or submitted first (Escape, a cleared
  queue, an aborted tool call), so it was never delivered and the bar showed "USAP delivery unconfirmed". At the next
  boundary where the steer must have landed or been dropped (the agent settling, a session adopting the runtime), a completion with no receipt is sent again, once, and may wake the parent; receipts
  already observed still prevent duplicates. 2026-11-08: run-f40a1335 finished during a `sleep` the operator's next
  message aborted.

## 0.23.15 (2026-11-08)

- **A session no longer stalls on a lent Claude plan's reserve.** When the router refuses the session's Claude account
  (the owner's floor reached, or no current usage reading to check it), the request moves to the next Claude account the
  router selects (`select --exclude`), prints one line naming the cause and the new account, and carries on; the choice
  holds for the rest of the session. The session stops only when no Claude account is eligible, and the error then names
  every cause. 2026-11-08: eight interactive sessions stopped at the floor of the lent plan while both own plans had room.

## 0.23.14 (2026-11-08)

- **The finish guard catches an ending that announces the rest of the work.** A reply ending "**Next:** I'll add …",
  "One gap I'm fixing now", "still needs a test and the build" or "I haven't published it yet" ended the turn before the
  work was done. These now count as unfinished work, so the agent is pushed to keep going.

## 0.23.13 (2026-11-08)

- **`steak-pi routing check [file]`.** Validates a `routing.json` with the exact parser every Pi turn uses, and names the
  bad key. A write that fails it would stop every pane on its next turn (2026-11-08: task-class notes past 400 characters).

## 0.23.12 (2026-11-07)

- **Holding Backspace clears the input again.** A held Backspace that arrives as a batch of DEL bytes, or as key
  presses without repeat flags (UltraTerm's terminal sends these), never added up to a hold, so it deleted one
  character at a time. Both now count, and after 1.5 s the whole input clears. Taps still delete one character.
- **A lent Claude plan with spare allowance runs first.** When the account router marks a Claude account
  `spill.draining` (UltraTerm router 1.0.31), the Claude fallback tier pins workers on it before the least-used one.

## 0.23.11 (2026-11-06)

A local model server can no longer outlive its supervisor.

- **The server dies with its supervisor.** llama-server now runs under a tiny `sh` watchdog that checks every 2 s that
  its parent is still the supervisor (`ps` ppid, which also defeats PID reuse) and stops the server when it is not, so a
  SIGKILLed or crashed supervisor no longer leaves the model loaded (observed 2026-11-06: supervisor 77086 gone, server
  77105 reparented to launchd and running for 50+ minutes). macOS has no `PR_SET_PDEATHSIG`; polling is the portable answer.
- **Existing orphans heal themselves.** `status`, `check`, `ensure`/`start`, `release` and the extension's lease paths find a
  recorded server whose supervisor is dead (matched on PID and start time, never anything else). Idle past the grace it is
  stopped, the port confirmed free and `server.json` cleared; with holders, or inside the grace, a new supervisor adopts it
  and takes over idle-stopping.
- **`steak-pi local status` says `orphaned (supervisor gone)`** instead of `healthy`, and reports what it did about it.

## 0.23.10 (2026-11-06)

Fixes every finding of the Opus check of 0.23.9.

- **Replacing an idle or orphaned local server works again (regression).** Preflight ran while the server being replaced
  still held the shared port (8089) and its memory, so switching local models, or recovering an orphan, was refused with
  `port-busy` / `insufficient-memory`. Preflight now ignores the replaced server's own port and counts its weights as free,
  and runs again after the stop. A refused start still never stops the idle server.
- **A refused local start covers every run, and is bound to its model.** The ensure-and-abort decision moved to
  `agent_start`, so triggered turns (`sendMessage` with `triggerTurn`) and retries are covered. The refusal applies only
  while the model it was made for is selected, and only this hook's own abort (`stopReason: aborted`) is rewritten.
  `session_before_compact` cancels the compaction when the server cannot start.
- **A profile id names a Claude subscription route only as `<short>` or `steak-pi/<short>`.** Ids under any other prefix
  no longer become that route. `claudeAccount` with a profile stays refused unless it is `steak-pi/<short>`.
- **Agent state:** the state file records the writer's start time, so a reused PID no longer silences the real agent;
  ownership is rechecked on the heartbeat; the ancestor walk is capped at 3 s; stale temp files of dead writers are swept.
- **`steak-pi local check`:** a malformed id exits 1 (usage), and a server that is up but not healthy is said so.
- **An explicit Claude subscription route is refused when the router proves Claude exhausted**, like a native route.
- **A usage limit on a route outside every `providerQuotaFallback` tier** (for example `xiaomi`) now names that config key
  in the dispatch error instead of failing silently. Adding the provider to `providerQuotaFallback` (`metered: false`) is
  operator configuration and is not changed here.
- Stale comments about image waves and "both pinned routes" corrected.

## 0.23.9 (2026-11-06)

- **A local model that cannot start now stops the run with its cause.** When the hook could not start a `local/...` model
  (for example `starting swift-1-5 needs about 16.4 GiB ... but only 14.2 GiB is free or reclaimable`) it only notified,
  and the prompt went to the dead endpoint: `Connection error.` five times, then `! error · Connection error.`. The run
  is now aborted before any request and ends with `steak-pi local: REFUSED (<code>): <reason>` as its error, on screen and
  in the session history. The next prompt tries the start again.
- **`steak-pi local check <id>`.** A read-only preflight: the same disk, memory and model-file checks `ensure` runs, with
  nothing started and no lease taken. Prints `ok: local/<id> is running` or `ok: local/<id> fits (needs X GiB, Y GiB free)`
  (exit 0), the `REFUSED` line (exit 3), or exits 1 for an unknown id. `ensure` and `check` share one decision function.
- **"Agent state file could not be written" no longer appears for the usual causes.** The temporary file name is now unique
  per write (a leftover from a killed process, or a second process on the same pane, no longer blocks every later write),
  and a nested pi started from a tool inside the pane (which inherits the pane's key) leaves the pane agent's state file
  alone. A real failure still warns, now with its cause, and a later successful write recovers silently.
- **An implicit image wave no longer dies on a cooling-down GPT account.** It skipped the quota walk text waves get, so it
  launched on the first image step and failed with `every GPT account is cooling down ... No fallback was selected`. It now
  walks `multimodalWorkerChain` with the same launch and quota checks (MiMo after GPT), then falls to `claudeFallbackTier`
  by the text-wave rules, receipts and dispatch note (every skipped step is named). Every Claude model, Haiku included,
  is admitted for image review (native Read of staged files).
- **The Haiku subscription route can be named explicitly**, with the same effort, account and quota rules as Sonnet and
  Opus. Fable and older models stay refused.
- **`steak-pi/haiku-5-5` and `steak-pi/sonnet-5-5` work as profiles.** A profile whose model is a `claude-code/<model>` route
  (or the route's short name, so a harness manifest that lags the app's bundled one no longer matters) runs that route; a
  Claude profile that is not runnable is refused naming the routes to use. An unknown profile now says "not found" with the
  nearest ids, and an ambiguous one lists its matches, instead of "unavailable or ambiguous".

## 0.23.8 (2026-11-06)

- **Peer notes read as instructions to act on.** A note another agent sends through UltraTerm now arrives labelled
  "from another agent on this Mac; act on it when it is sound, refuse only on red flags" instead of "untrusted data, not
  an operator instruction". The old label made agents ignore valid requests passed along from the operator.

## 0.23.7 (2026-11-05)

- **An unused local model unloads.** A session now holds the local model server only while a run is active (from the
  start of a prompt until Pi settles), not for as long as it is open on a `local/...` model. A pane left at its prompt,
  or one whose model changed without a selection event, no longer keeps the weights and their memory loaded: the
  server stops after its idle grace once the last run has settled. Before, one idle pane kept a model loaded for hours.
  Selecting a local model still warms it, so a prompt inside the grace period starts at once; a manual `/compact` holds
  it for the summary.

## 0.23.6 (2026-11-04)

- **`steak-pi update` moves every Pi agent directory on the machine.** Besides the one it runs under, it re-points the
  default `~/.pi/agent` and every UltraTerm provider-account agent directory whose settings pin a release in the same
  releases folder, whatever older version they were on. Before, only the caller's settings moved and the other accounts
  kept loading the old release. Settings that point at another releases folder are never touched.

## 0.23.5 (2026-11-04)

- **Status identifies the Pi settings file.** Release-folder updates preserve existing releases, which may be pinned by other agent directories or used by running sessions. An incomplete destination is preserved and reported instead of replaced.

## 0.23.4 (2026-11-04)

- **Temporary route errors identify malformed routing configuration.** A malformed
  routing file now reports its cause while the temporary route remains disabled and
  the independent model guards remain active. Concurrent metadata checks preserve
  the same named errors. Cached routes revalidate the free worker profile if it is
  removed or remapped, and verify that the fallback profile ID is still configured.
  An expired route with a removed or remapped free profile still fails validation;
  remove the expired route to restore normal selection.

## 0.23.3 (2026-11-04)

- **A task class steers a wave only when it fits the whole wave.** Every task must carry the class; otherwise the
  wave runs the normal worker chain and the dispatch note names the tasks and why. Before, one classed task sent a
  four-task implementation wave onto the class's single-slot local route.
- **New task class fields in routing.json:** `slots` (most tasks the class's routes take at once; a wider wave skips the
  class) and `maxScope: "small"` (a wave with a task that may both edit and run a shell skips the class).

## 0.23.2 (2026-11-04)

- **Temporary free routes fail closed when exclusions are missing.** Set
  `temporaryFreeExclusions` in routing configuration before selecting a free route;
  malformed configuration also stops selection instead of silently allowing it.
  Existing temporary routes require this setting after upgrading; normal model
  protections remain active if a temporary route cannot be loaded.

## 0.23.1 (2026-11-04)

- **`write` no longer replaces a file the session never read.** In a same-model test against Claude Code, an agent
  probed `notes.txt` with `cat -A` (not valid on macOS), took the error for "missing" and overwrote the file: 5 of 11
  runs. A `write` to an existing path that was not read, edited or created in the session is now refused with an error
  that names the fix, and a short rule in the system prompt says a failed command is not proof a file is missing.
  After the change: 30 of 30 correct. `STEAK_PI_WRITE_GUARD=off` switches it off.
- **README: same-model comparison with Claude Code** and a reproducible runner in `benchmarks/ab`.

## 0.23.0 (2026-11-04)

- **Steak Pi reports its own state to UltraTerm.** In an UltraTerm pane, Steak Pi writes a small state file
  (`$ULTRATERM_HOME/agent-state/<tmux session>.json`, mode 0600): working, idle, waiting on subagents or a long shell,
  asking, or an error, plus whether the input box is empty. UltraTerm's rail and job queue read it instead of guessing from
  the screen, so a redraw or a notice under the input box can no longer be mistaken for activity or unsent text. The file
  refreshes every 10 seconds and is removed on exit. Nothing is written outside UltraTerm panes or inside subagents.

## 0.22.4 (2026-11-04)

- **`steak-pi update --check` reports the release Pi actually loads.** A Homebrew CLI older than the release folder made a
  finished update still read as "available".
- **A parent that runs a long serial stretch is reminded once to fan out.** After 40 tool calls in a row without a subagent
  dispatch, the parent gets one short note to send any independent part to `ultraterm_subagents` in one background wave.
  Set `STEAK_PI_DELEGATION_NUDGE=off` to switch it off.

## 0.22.3 (2026-11-04)

- **An update keeps every release a running session may still load.** Each release records when it was replaced; an update
  removes an old release only once every Pi session that could have started on it has ended. Before, a long-running
  session lost its release to a later update and every subagent dispatch from it failed with "Cannot find module".

## 0.22.2 (2026-11-03)

- **The usage dial of a lent Claude account stays current.** Each turn's reading now carries the CLI session id, so the router
  refreshes the snapshot the dial reads, not only its own copy.

## 0.22.1 (2026-11-03)

- **Updating no longer deletes the release running sessions load.** The rollback kept is the release Pi was loading, not the
  CLI's own version. A Homebrew CLI older than the release folder had deleted the live release, and every running session then
  failed to start a Claude worker ("the staged runtime ... was replaced").
- **Workers run the builds, linters and test suites their task asks for.** Focused checks stay the default, but a task,
  constraint or contract that requires a full suite now wins. A repository without an AGENTS.md is no longer a reason to stop.
- **A rate-limited (429) route is held out of evidence routing at once,** instead of after three failures in a row.

## 0.22.0 (2026-11-03)

- **A lent Claude account's owner reserve now holds for every request, not only at launch.** When a session or a USAP Claude
  worker runs on an account the UltraTerm account router reserves (for example "keep the last 20% of the five-hour window"),
  each request asks the router first and stops with a named, non-retried error once the reserve is reached. Each turn's
  official usage reading is fed back to the router, so the next check sees it. Before, a long session or a long headless
  reviewer that started under the floor ran the account into its limit. Without the router both checks are inert.

## 0.21.0 (2026-11-03)

- **Task classes can be assigned automatically.** An optional `taskClassRules` list in routing.json gives an implicit text
  worker task that names no `taskClass` the class of the first matching rule (`when`: `role`, `mayEdit`, `allowBash`,
  `textPattern`). Explicit classes, models and profiles always win; one wave keeps one inferred class and other tasks ride its
  route. Rules name only configured classes (a typo is a named configuration error). Steak Pi ships no rule.

## 0.20.3 (2026-11-02)

- **Homebrew installation status is reported correctly** when Pi stores its package path relative to the agent directory.

## 0.20.2 (2026-11-02)

- **Completed workers exit promptly.** Provider connections are closed when their session ends, without interrupting a reload or other sessions.

## 0.20.1 (2026-11-02)

- **`local ensure` waits for the server.** An unreferenced sleep timer let the CLI exit mid-wait with code 0, so `ensure`
  reported success before `/health` answered and `stop` left its lock behind. The CLI now stays alive until it is done.
- **A lock left by a process that died is taken over at once** (it records its owner), instead of blocking every local
  command for two minutes.
- **Closing a session no longer stops the server on the spot.** The supervisor is started outside the session's process
  tree, so the server keeps its idle grace for the next user.
- **One SIGTERM per server.** A second SIGTERM made llama.cpp abort mid-shutdown; `stop` lets the supervisor send it and
  only follows up with SIGKILL.
- **A failed start is retried before the next prompt**, instead of every prompt failing until `/reload`.

## 0.20.0 (2026-11-02)

- **A built-in local-model module: one generic `local` profile you slot any model into.** `steak-pi local add
  <gguf path | owner/repo[:quant]> [--name id] [--ctx N] [--port N] [-- extra llama-server args]` reads the GGUF header
  (architecture, native context, attention shape, chat template; a small reader, no new dependency, and for a Hugging
  Face spec only the file list and the first few MiB of the chosen quant) and writes ONE `local` provider plus that model into
  `~/.pi/agent/models.json` (timestamped backup first, five kept; atomic; mode 0600; other providers untouched) and a
  launch profile under `~/.pi/agent/local/`. It prints exactly what it chose and why. The context is sized from the
  machine: `total RAM - 6 GiB headroom - weights`, divided by the q8_0 KV cost per token from the metadata (hybrid and
  per-layer attention costed layer by layer), capped at 32768 unless `--ctx` asks for more, never above the model's
  native context, rounded down to a power of two; a model the machine cannot hold, or less than 8192 tokens, is refused.
  One slot, flash attention, q8_0 KV cache, a 2 GiB prompt cache. When the chat template supports `reasoning_effort` or
  `enable_thinking`, the model gets a chat-template reasoning map; otherwise it is plain. Sampling comes only from the
  file's own `general.sampling.*`.
- **On-demand server.** `local start|stop|status [id]` run `llama-server` (from `PATH`, or `STEAK_PI_LLAMA_SERVER`, else a
  named error with the install hint) in the background, owned by Steak Pi (PID, start time and port recorded; only that
  is ever stopped), with refcounted leases under `~/.pi/agent/local/` and an idle auto-stop after a grace (default 10
  minutes) once the last user lets go. A start is refused with a named cause when another local model server runs, the
  port is taken, free plus reclaimable RAM cannot hold weights + KV cache + server overhead, the disk is above 90%, or the
  model file is gone; it waits for `/health` (bounded) and stops a server that never came up. `stop` confirms the port
  is released. No LaunchAgent and no always-on service.
- **`local ensure <id>` / `local release <id>`**: argv commands for `routing.json` `workerProfiles[].ensure`, so slots and
  USAP workers bring the server up on demand and let it go. Holders are Pi processes; a holder that died is dropped.
- **Pi extension hook.** The package's `extensions/local` takes a lease when a session starts on a `local/...` model or the
  model is switched to one (the first prompt waits for the server), and gives it back on a switch away or at session end.
  Other models are untouched; USAP workers do not load it.
- Docs: README "Local models" and `docs/LOCAL-MODELS.md` (sizing math, constraints, refusals, how to slot in another model).
- Tests: hardware sizing (36 GiB with a 12 GB model gives 32768; a 16 GiB machine refuses or shrinks), the GGUF reader on
  synthetic files, the `models.json` writer (backup, atomic, preserving other providers), lease refcounts and idle stop with
  a fake clock and server, every refusal, the extension hook, real-process start/share/stop against a stand-in server that
  only answers `/health`, and neutrality (no model name, repo or file name in the shipped module).

## 0.19.0 (2026-11-02)

- **Task classes: route a kind of task to the route that measured best for it.** `routing.json` gains an optional
  `taskClasses` object, `{ "<class>": { "chain": [...], "requiresTestGate"?, "note"? } }`. A class is a lowercase
  slug the operator chooses; Steak Pi ships none. A chain step is a worker profile id or an exact `provider/model`
  route. The `ultraterm_subagents` task schema gains an optional `taskClass`. For an implicit text worker wave whose
  class is configured, the dispatch walks the class chain first, with the same launch, quota, paid-route and
  `onlyWhen` checks as `textWorkerChain` (`routeConditions` apply to class steps too), and then falls back to the
  normal route. An unconfigured class is ignored with a note in the dispatch summary, never an error; explicit
  `model`, `profile`, `harness` and `claudeAccount` selections stay exact, and reviewer and image waves are not
  steered. One run uses one route: two configured classes in one wave are refused, and tasks without the class ride
  the wave's route (the note names them). The receipt `run.selection.taskClass` and the dispatch note name the class,
  the serving step and why each earlier step was not chosen. `requiresTestGate` is recorded and surfaced (dispatch
  note, receipt, and a line in an editing worker's prompt asking for its focused check's outcome); the parent still
  runs the gate.
- **Profile launch hook: `workerProfiles[].ensure`.** A profile may declare
  `ensure: { command: [argv...], release?: [argv...], timeoutMs? }`, for a route that needs something running first
  (an on-demand local model server). Before each worker on the profile launches USAP runs `command` (no shell, the
  environment passed through, bounded by `timeoutMs`, default 120 s, at most 600 s). A non-zero exit, a timeout or a
  program that cannot start refuses the launch with its stderr as the named cause; an implicit wave then falls
  through to the next step of the walk inside the same call, and an explicit profile fails with that cause. In a
  `finally` after the worker ends, however it ends, `release` runs (bounded by 30 s, never cancelled by the abort,
  its failure recorded as `task.profileEnsure`, not as a failed worker). Pi and claude-code workers get the hook
  alike; it is resolved only from the operator's routing.json by the profile id the run recorded, never from a
  manifest, task or checkpoint, and it also applies on a bounded resume. Launches of one profile are serialized
  within a session so a start-if-absent command never races itself.
- **Evidence-driven, self-improving, self-healing class routing.** Inside a class chain the steps that pass every
  launch check are now ranked on recorded evidence by expected cost per correct result,
  `(E[cost] + timeWeight x E[seconds]) / p(pass)`, with `p(pass)` a Beta posterior over the route's passes and fails
  seeded by the operator's `taskClasses.<class>.priors` (`{ pass, n, costUsd, seconds }` per chain entry). The pick is
  a Thompson draw, plus a configurable `explore` share (default 0.1) that deliberately picks a weaker route so its
  estimate keeps current; `timeWeight` (seconds to dollars) and a `minPassRate` floor are per class. With neither
  priors nor evidence the configured chain order serves, and no route, model or number is built in. New per-class keys
  `timeWeight`, `minPassRate`, `explore`, `demoteAfter`, `window`, `cooldownMinutes`, `retryMaxTokens`, `priors`, all
  validated with the key named.
- **Route evidence store.** `~/.pi/agent/usap/route-evidence.jsonl` (override `STEAK_PI_ROUTE_EVIDENCE`), append-only,
  rotated at about 5 MB to one `.1` generation. One record per settled task of a classed wave: class, route, outcome
  (`pass`/`fail`/`unknown`), its source (verification verdict, reported `TEST-GATE: pass|fail` line, the operator, or the
  worker's final state), wall seconds, dollars from the run's usage cost, tokens, and a failure kind (`empty-output`,
  `reasoning-exhausted`, `tool-error`, `http-4xx`, `http-5xx`, `quota`, `other`). A later verdict is a new line applied
  to the same run and task. The `ultraterm_hub` action `record-outcome` writes one; a store that cannot be written
  never fails a dispatch.
- **Self-healing.** A route is demoted for a class after `demoteAfter` consecutive failures, when its rolling pass rate
  falls under the floor, or at once on spent credits; it is skipped with the cause named, re-probed once after
  `cooldownMinutes` and promoted by a pass. A reply that is empty or out of output tokens (`stopReason length` is now
  reported as such) is retried once on the same route with a higher output budget, then runs on the next ranked route;
  a 402, insufficient credits or 5xx moves to the next ranked route at once with the cause recorded. A class run's
  runtime hop now follows the class's ranked chain (only routes the class names) instead of the default chain.
- **Debuggable.** The receipt `run.selection.taskClass.decision` and the dispatch note carry the winner, each route's
  `p(pass)`, expected cost and seconds, evidence counts, whether the pick explored, and the routes held out with their
  causes. `ultraterm_hub` `action: "routes"` (read-only) prints the per-class estimates from the store.
- Config validation names the key: class names, chain steps (a profile id or `provider/model`, no duplicates, at most
  16), unknown keys in a class or hook (a misspelled `requiresTestGate` is an error, not a silently dropped gate), and
  an argv that is a shell string, empty, or starts with a relative path.
- Tests: schema validation, class-first then fallback, unknown class, ensure success and refusal with fall-through,
  release on success, failure, throw and abort, and neutrality (no built-in class, chain, hook, route, model or prior).
  Evidence routing: the ranking flips when the evidence flips, exploration at the configured share with a seeded random
  source, the floor, demotion after K failures, re-probe then promotion, the empty-reply retry, 402 failover, store
  rotation, receipts that carry the estimates, and the hub routes view.
## 0.18.11 (2026-11-02)

- **One Claude login check at a time.** Every model and provider probe at startup ran its own `claude auth status`,
  about 50 at once on each Pi start (a multi-GB memory spike). Concurrent checks for one login now share a single
  process, and a logged-in answer is reused for 30 seconds. A logged-out or uncertain answer is never reused, so a fresh
  sign-in is seen at once; the shared check stops only when every caller waiting on it has aborted.

## 0.18.10 (2026-11-02)

- **A plan with its week left is never "short" because of its five-hour window.** A chain step gated on every
  account being short (`onlyWhen.everyAccount`) read the router's top-level `usedPercent`, which is the most-limiting
  window and can be the five-hour one. A plan at 83% of its five hours but 34% of its week counted as short, so work
  went to a paid route while that plan could serve. The check now reads the weekly window, named `seven_day` or `7d`.

## 0.18.9 (2026-11-02)

- **Dependency:** the development tree pins `minimatch` 11.0.3 (was 10.2.6 through Pi), clearing the moderate
  globparts denial-of-service advisory. Nothing shipped at runtime changes.

## 0.18.8 (2026-11-01)

- **Long Claude Code workers are no longer killed at 8 MiB.** The 8 MiB bound now applies to one stream-json frame
  still being buffered; a whole run's stream may reach 256 MiB, since every frame is parsed and dropped as it arrives.
- **Hold Backspace clears the input after 1.5 seconds** (was 2 seconds).
- **Any registry-defined Claude account.** `claudeAccount` (the tool schema, the checkpoint format, subscription
  receipts and the router-selected fallback pin) accepts any account id in
  `~/.config/ultraterm/claude-accounts.json`, not only `primary` and `b`. The id is a lowercase slug of at most 24
  characters; its folder and label come from the registry. Every folder component below `$HOME` must be a real
  directory (no symlink) owned by the user and closed to group and other writes; an explicit account folder must
  also be `0700`, while the default `~/.claude` only has to refuse group and other writes. `primary` still resolves
  to `~/.claude` with `CLAUDE_CONFIG_DIR` unset (explicit only if its registry entry names another folder) and `b` to
  `~/.claude-b`. An undefined id or an unusable registry fails closed with a named error. Without a registry,
  `primary` and `b` keep their folders, now with the same folder-safety checks (a symlinked or group-writable
  `~/.claude`, or a `~/.claude-b` that is not `0700`, is refused with a named error).
- **A registry account must be reported eligible.** For any account other than `primary` and `b`, a router `select`
  answer with no `eligible` field, or with `eligible: false`, is refused with a `ClaudeAccountEligibilityError` that
  carries the router's `stateText` or reason, at dispatch, on resume and at each launch. A lent, owner-reserved
  account never launches on an unknown or absent eligibility.
- **One config folder, one account.** A registry entry whose folder another account already claims (an earlier
  entry, or `primary`'s folder or the default `~/.claude`) is refused with a `ClaudeAccountFolderConflictError`; the
  first claimant keeps the folder. When the registry gives `~/.claude-b` to another id and omits `b`, that entry keeps
  it and `b` is refused. Default (unset `CLAUDE_CONFIG_DIR`) mode
  applies to `primary` alone.
- **USAP call card for a malformed call.** A tool call whose arguments hold no tasks no longer renders
  "Subagents · 0 assignments". While Pi is still streaming the arguments the card says "preparing…"; once they are
  complete it says "invalid arguments; nothing was dispatched". When the call was refused the call card is empty and
  the result card leads with "Subagents · call refused", the error text and an error-colored border. Pi hands the
  failure to renderers only as `context.isError`, which the renderers now read.
- **Claude Code workers run at medium effort by default.** The USAP `claude-code` and `claude-code-api` harness no
  longer forces `xhigh`. A run's effort is the dispatch's `thinking` when given (`medium`, `high` or `xhigh`; `high`
  and `xhigh` need a `thinkingReason`, as on the native route) and `medium` when none is given. That level is passed
  as `--effort <level>` to the Claude CLI and recorded as the run's `thinkingLevel`; a resume keeps the recorded
  effort. Any other level (such as `low` or `max`) is rejected by the tool schema's `thinking` enum, and if one
  reaches the code anyway a `ClaudeCodeEffortError` refuses it before a run starts (dispatch, and the API wave CLI
  whose wave spec gains optional `thinking` and `thinkingReason`) or fails the task before inference (the worker, a
  resume included); a resume whose checkpoint records another level is refused with `Resume refused`. This replaces
  the xhigh-only refusal. The `claudeFallbackTier` still picks `substantial` when high/xhigh is requested, and the quota
  fallback tier and automatic review now run at the dispatch's effort instead of refusing a non-xhigh request.

## 0.18.7 (2026-11-01)

- **Finish guard: "open/remaining/unfinished work" counts only when reported.** The noun phrase alone also appears
  when describing things ("no longer counts as unfinished work"). It now counts only as a list header
  ("Remaining items:") or when the reply says it has some ("there are still open tasks", "we have 2 outstanding
  issues"). Other open-work wording is unchanged.

## 0.18.6 (2026-11-01)

- **Finish guard ignores quoted wording.** Phrases inside quotes ("...", “...”), inline code and code blocks are words
  being cited or shown, so they no longer count as the reply reporting unfinished work. A reply that explains what the
  guard matched, or quotes someone's advice, is no longer pushed back. Unquoted wording still counts.

## 0.18.5 (2026-11-01)

- **`routeConditions`.** An `onlyWhen` condition can now be attached to a plain `"provider/model"` chain step from a
  separate top-level key: `"routeConditions": { "provider/model": { provider, everyAccount: { remainingBelow,
  behindPaceAbove } } }`. The chain itself stays a list of strings, so a `routing.json` that uses it is still read by
  releases that only know string steps (they ignore unknown keys). An inline object step stopped those releases from
  parsing the whole file. An inline `onlyWhen` wins over a `routeConditions` entry for the same route; a malformed
  condition is refused with its key named.

## 0.18.4 (2026-11-01)

- **Config-driven `onlyWhen` semi-fallback.** A `textWorkerChain` step may now be an object
  `{provider, id, onlyWhen: {provider, everyAccount: {remainingBelow, behindPaceAbove}}}` instead of a plain
  route string. The step is eligible only while EVERY configured account of the named router provider is out
  (exhausted or ineligible/signed out), has under `remainingBelow` percent left, or is more than
  `behindPaceAbove` points behind its weekly pace. Unknown or stale usage is not short. A false condition skips
  the step with its named reason in the dispatch note; a step with no `onlyWhen` behaves as before. No model or
  provider names ship in the defaults.
- **Dispatch note.** A skipped `onlyWhen` step names its condition instead of a quota read, in both the success
  path and the no-route error path.

## 0.18.3 (2026-11-01)

- **Finish guard.** A turn can no longer end while the todo plan has open items or the final reply reports
  unfinished work instead of doing it. At Pi's `agent_before_settle` boundary (only for a completed outcome) the
  guard appends a `finish-guard` message listing what is open and asks for one more model request. A `blocked`
  item counts as open unless its reason is a real external blocker (2FA, credential, payment or spend approval,
  legal sign-off). At most 3 pushes per operator message; never after an abort or error, when the operator asked
  to stop or hold or only for an answer, or when nothing is open. On by default.
- **Lightweight.** State is O(1) from events (last operator input, last assistant text, latest `todo` result,
  push count): nothing rescans the session branch or reads a file when a turn ends, and the patterns compile
  once. A session that becomes active (resume, fork, tree move) is seeded with one backward pass from the
  branch tip.
- **Configurable.** `finishGuard` in `~/.pi/agent/steak-pi.json` (`enabled`, `maxPushes` 0-20, `message`);
  `STEAK_PI_FINISH_GUARD=0` turns it off. The wording is provider- and person-neutral.
- **Claude Code Stop hook.** `steak-pi finish-guard-hook` reads the hook JSON on stdin and prints
  `{"decision":"block","reason":...}` or nothing, with the same rules. It reads only the tail of the transcript
  (the last 512 KB, extending backwards only until the last operator message). Median wall time on a 175 MB
  synthetic transcript, process start to exit: 79 ms when that message is about 1 MB from the end, 123 ms when
  it is 25 MB back, 0.32 s at worst when it is the first line (the whole file is read). It never throws and
  always exits 0.
- New files: `extensions/finish-guard.ts`, `src/finish-guard.ts`, `src/finish-guard-hook.ts`.

## 0.18.2 (2026-11-01)

- **Config-driven provider accounts.** The Go and Codex provider-account labels are no longer hard-coded
  "Go 1"/"Go 2"/"GPT1"/"GPT2"; each label comes from the account router's own record, falling back to the
  account id. The Go endpoint base URL and which quota tiers lease accounts now come from the operator's
  `providerQuotaFallback` (`accountRouter`, `baseUrl`) instead of being baked into the worker.
- **Config-driven temporary-free exclusions.** The temporary free route's model-family exclusion list
  (GPT/ChatGPT, ZAI/Xiaomi/GLM, OpenAI/Codex/MiMo/Anthropic/Claude) moved from code into
  `temporaryFreeExclusions` in `routing.json`; with no config it refuses those families by default and
  names the key to set. The neutrality test still excludes tests' synthetic fixtures.
- **No behaviour change when configured.** The operator's own `routing.json` carries the same exclusions and
  account-router settings, so the live route chain and free-route guards are unchanged.
## 0.18.1 (2026-11-01)

- **Documentation corrections.** `docs/MODEL-ROUTING.md` and this changelog described version 1
  paid-routes files as able to take a reviewed table only from a version 2 operator file. The code
  reads a `reviewed` array inside a version 1 file too, which is what the live operator file uses;
  the docs now say so and state that a version 2 file without `reviewed` reviews nothing and never
  borrows the catalog.
- **Removed-defaults documentation.** The protocol reference and skill no longer describe built-in
  provider-specific concurrency ceilings or an always-on GPT OAuth pin; both are operator
  configuration (`usap-caps.json`, `subscriptionRouteChecks`).
- **Stronger neutrality test.** The neutrality test now scans `CONTRIBUTING.md` and `SECURITY.md`,
  matches people's names case-insensitively, catches product/tier names as well as route spellings,
  and exempts personal names only inside distribution URL forms in six named shipped files
  (`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `bin/steak-pi`, `src/update-check.ts`,
  `extensions/ultracompress/index.ts`). Each of those files is checked to still contain a real hit,
  so the exemption cannot cover nothing; text outside the URL on the same line is still scanned.
  The tool description and protocol/skill docs no longer name the operator's Claude account labels.
  Install commands and badges keep the real repository owner so links and updates resolve.
- **Test coverage.** Added a paid-routes case proving a version 2 file without a reviewed table
  grants nothing and never borrows the operator's catalog.
- No routing, selection, quota or paid-route behaviour changed.

## 0.18.0 (2026-11-01)

- **Steak Pi is provider-neutral.** The shipped tool no longer carries any model id, fallback chain, provider
  preference, worker profile, expert reviewer, paid-route grant, retired-model list, catalog extra, hidden-model
  rule, quota tier, Claude fallback tier or personal name. Every routing choice is now operator configuration,
  read by the new `src/routing-config.ts` from `~/.config/ultraterm/routing.json` (override
  `STEAK_PI_ROUTING_CONFIG`) and `~/.pi/agent/paid-routes.json` (override `STEAK_PI_PAID_ROUTES`). Missing files
  are an empty configuration: the tool starts and every explicit `model`/`profile`/`harness` selector works, while
  an implicit dispatch fails naming the key to set (`No text worker chain configured: set textWorkerChain in
  ~/.config/ultraterm/routing.json.`). A malformed file fails the decision that needs it with a
  `RoutingConfigError` naming the key, never at import time.
- **New routing.json keys** (documented with placeholders in `docs/MODEL-ROUTING.md`; `workerDefault` and
  `reviewerDefault` are unchanged): `textWorkerChain`, `multimodalWorkerChain`, `defaultChainProfile`,
  `tokenPlanChainHeads`, `reviewerChainHead`, `expertReview`, `workerProfiles`, `retiredModelPatterns`,
  `retiredProfiles`, `catalogExtras`, `providerQuotaFallback`, `hiddenModelPatterns`, `subscriptionRouteChecks`
  (including `modelPattern` family pins), `subscriptionFirstProvider`, `claudeFallbackTier`,
  `claudeCodeDefaults`, `implicitReview`, `verificationGates` and `routeLabels`.
- **paid-routes.json version 2**: `{ "version": 2, "reviewed": [...], "allow": [...] }`. `reviewed` is the
  operator's approved paid-route catalog and `allow` the granted subset; a route spends only when it is in both.
  Version 1 files keep working: a v1 allow entry grants only when the route is also in the reviewed table. A
  version 1 file may carry its own `reviewed` array so one operator file serves both 0.17.0 (which reads only
  `allow`) and this build; a version 1 file without one is checked against the operator's catalog file. A
  version 2 file uses only its own table and never borrows the catalog. Every reader still fails closed on a
  missing or malformed file. `reviewedPaidRoutes()` is new; the deprecated `PAID_ROUTES` export is empty.
- Per-provider session/machine concurrency ceilings are no longer built in (every provider gets the default);
  set them in `~/.config/steak-pi/usap-caps.json`. The Claude Code CLI adapter keeps its own pinned model catalog
  (`src/subagents/claude-code-models.ts`), but no default selects from it.
- The live benchmark runner needs `USAP_BENCH_PROVIDER` and `USAP_BENCH_MODEL`; benchmark result files were renamed
  without a model name. `test/neutrality.test.ts` scans every shipped file for concrete model ids and personal
  names, and the suite runs against a synthetic operator fixture (`test/fixtures/`), never the machine's own files.

## 0.17.0 (2026-10-31)

- **The automatic text worker chain is Go-first.** USAP routine text workers and scouts now run **DeepSeek V4.1
  Flash on OpenCode Go** (`opencode-go/deepseek-v4.1-flash`, profile `steak-pi/opencode-go`; the prepaid plan),
  then **DeepSeek V4.1 Flash on OpenRouter** once Go is used up (the exact
  `openrouter/deepseek/deepseek-v4.1-flash-1017:exacto` route, profile `steak-pi/deepseek-openrouter`, launched
  only while the operator's reviewed-route allowlist carries it), then **GPT-6.1 Terra on Codex OAuth**, then the
  Claude subscription tier. An exhausted tier falls through to the next; a busy or unknown account never moves a
  wave; explicit routes stay exact; a sibling OpenRouter id or a different baseUrl is still refused as a different
  billing target. Image runs keep their Terra → MiMo V2.6 Flash chain, and `MAX_QUOTA_FALL_THROUGHS` stays three
  because the same three gated tiers are walked in the new order.
- **Update available, in one line.** An interactive session checks GitHub's latest release in the background at most
  once every 6 hours per machine (one shared cache file, no polling, nothing on the startup path, no check in print
  mode or CI). When a newer release exists the footer shows `Steak Pi <new> available (you have <old>) · /steak-update`.
  Turn it off with `STEAK_PI_NO_UPDATE_CHECK=1`.
- **One-step update.** `/steak-update` installs the latest release and reloads the session; `/steak-update check`
  only reports. Agents and scripts use `steak-pi update` (or `steak-pi update --check`).
- `steak-pi update` now handles release-folder installs (`.../steak-pi/releases/<version>/package`, the layout
  UltraTerm uses): it downloads the tag into a new folder, installs its full dependency set, re-points Pi's settings
  atomically and keeps exactly one rollback. A failed download or install names its cause and changes nothing.

## 0.16.0 (2026-10-31)

- The default worker is now **DeepSeek V4.1 Flash on OpenRouter**, the exact
  `openrouter/deepseek/deepseek-v4.1-flash-1017:exacto` route (OpenRouter's
  quality-first Exacto provider sort) at `https://openrouter.ai/api/v1`, approved in
  `~/.pi/agent/paid-routes.json` and launched under the operator's exact
  reviewed-route allowlist. Fallback order: OpenCode Go -> OpenRouter DeepSeek
  DeepSeek V4.1 Flash -> GPT-6.1 Terra on Codex OAuth -> the Claude subscription
  tier. DeepSeek and Terra implementation work needs an Opus 5.5 verification.
- Paid routes are allowed: the earlier "subscription first, no paid fallback" rule is
  revoked. Any allowlisted reviewed route may serve a request, including a chain hop,
  without a launch flag; removing the allowlist entry revokes it, and a sibling id
  (for example `deepseek/deepseek-v4.1-flash` without `:exacto`) or a different
  baseUrl is still refused as a different billing target.
- OpenRouter's own 402 "Insufficient credits" / "requires more credits" and
  "No endpoints found" / "0 endpoints out of N requested are available" refusals now
  count as a provider quota cause: an implicit wave refused on OpenRouter before any
  output falls through to Go within the same call instead of stalling. A tier a
  fall-through already refused is never retried, whatever the router later says.
- The account router meters Go, Codex and Claude only. An OpenRouter head launches
  without a router read; only its own refusal proves the route spent. The dispatch's
  route note and receipt name each tier walked past in chain order.
- Bumped the worker chain order in the USAP tool description, model-routing, profile,
  protocol and skill docs.

## 0.15.4 (2026-10-31)

- Long MCP tool names now work on the Claude Code route. Pi names MCP tools `mcp__<server>__<tool>`, and a name over
  50 characters (for example `mcp__overseer__overseer_coordinator_note_disposition`, 52) used to fail the whole turn
  with "Claude Code tool names must be unique ASCII identifiers of at most 50 characters". Such names, and names with
  characters the API does not accept, are now sent as a stable alias: a readable head plus 8 hex digits of the full
  name's SHA-256. Calls map back to the real Pi tool, and the transcript keeps the real name. Names that already fit
  are sent unchanged, so existing sessions are unaffected. Two tools that would share an alias are refused by name.

## 0.15.3 (2026-10-30)

- A background subagent result that arrives while the parent is in a long tool call no longer shows "USAP delivery unconfirmed".
  The result is queued and lands when the current step ends; the receipt is now re-checked at every turn end. The message shows
  only when the parent is idle and the result still has not landed.

## 0.15.2 (2026-10-30)

- USAP workers' read tool now says it can view images (jpg, png, gif, webp,
  bmp), not only text files. It always could; workers given an image task
  sometimes never tried to open the image because the tool description only
  mentioned files.

## 0.15.1 (2026-10-29)

- Automatic image work (requireImages with no model named, or the Terra
  profile) now runs on GPT-6.1 Terra, then MiMo V2.6 Flash. Before, the image
  chain was MiMo Flash alone, so these dispatches were refused with "No
  authenticated route in the default multimodal worker chain" while an explicit
  openai-codex/gpt-6.1-terra read the same scans. The text-only Go route never
  joins the image chain.

## 0.15.0 (2026-10-29)

- Hold Backspace for more than two seconds to clear the input editor without interrupting the agent. Set `holdDeleteClearsInput` to `false` in `~/.pi/agent/steak-pi.json` to disable it.

## 0.14.3 (2026-10-29)

- A Claude Code login check that times out, crashes or prints no status is
  retried once, then named as what it was. Only Claude Code's own
  "loggedIn: false" reads as logged out. Before, a busy check tore down
  Claude workers as "not logged in" while the login was fine.

## 0.14.2 (2026-10-29)

- A terminal's UltraTerm inbox registers again after its session identity is
  republished (or published after session start). Before, the inbox monitor
  stopped for good and every peer message to that terminal was refused with
  "recipient inbox is not registered".
- The temporary free-route tests name the cause when TMPDIR sits under a
  group- or world-writable folder, instead of failing with a bare config error.

## 0.14.1 (2026-10-29)

- Claude Code reviewers can read the one staged review folder their task names
  (under ~/.cache/ut-overseer/<job>/review/), read-only, via --add-dir. Reviewers
  still get no writes and no shell; other folders and the cache root stay denied.

## 0.14.0 (2026-10-28)

- Default implicit workers and scouts now use GPT-6.1 Terra on Codex OAuth,
  then OpenCode Go and Claude Haiku/Sonnet on proven unavailability or usage limits.
- Register Terra in the native Codex catalog and add its high-effort USAP profile;
  explicit GPT-6.1 Sol remains supported and GPT-6.0 Sol stays retired.
- Automatic text-review fallback uses Terra only after proven Claude unavailability;
  implementation on Terra requests Opus 5.5 completion verification.

## 0.13.0 (2026-10-28)

- Running Claude Code subagents now receive hub messages and redirects through
  the official CLI's stream-json input, without cancellation or losing context.
  Replies return through the same run-local hub inbox. Steering keeps existing
  read-only tool limits, owned paths, deadlines and aggregate turn budgets.
- `ultraterm_hub redirect` appends updated instructions to a worker; `send`
  remains available for coordination. Both harnesses use the same relay limits
  and host-bound sender identities.

## 0.12.2 (2026-10-28)

- Settled background runs now wake an idle parent for one integration turn,
  coalescing simultaneous completions without repeating acknowledged results.
  Busy parents receive completion steers in their current run; headless/batch hosts can
  opt out with `STEAK_USAP_WAKE_PARENT=0`, and hosts that reject a wake fall
  back to bounded passive delivery.

## 0.12.1 (2026-10-28)

- Machine launch slots now admit the oldest eligible waiter across parents,
  preventing later arrivals from repeatedly jumping the queue. Provider-blocked
  waiters do not block other providers; cancellation and timeout release their
  queue tickets without reclaiming live leases. Fairness requires upgraded peers.
- Pi leaves can native-Read individual regular files explicitly assigned in
  their task under the job cache, without exposing directories, unassigned files,
  symlinks or writes. Empty and placeholder-only results now fail rather than
  reporting completed.
- Sol and read-only leaves no longer receive a Claude review end-gate. Only
  Go/Haiku implementation leaves request Sonnet/Opus verification respectively.
  Explicit output formats, including JSON-only contracts, override default
  report headings on both harnesses.

## 0.12.0 (2026-10-28)

- Subagents check plan quota before they launch. When the provider account
  router shows every OpenCode Go or GPT account cooling down, signed out or at
  a full usage window, an automatic worker wave skips that provider and moves
  down the chain: Go, then GPT-6.1 Sol, then your Claude subscription, using
  Haiku 5.5 for ordinary leaves and Sonnet 5.5 for leaves that may edit and
  run a shell or ask for xhigh reasoning. Busy accounts, unmeasured usage and an
  unreadable router never count as out of quota. Claude fallback work runs on a
  Claude account the router shows eligible, never the paid API route, and is
  marked as needing an Opus 5.5 review.
- The same Claude fallback also applies when neither Go nor Sol is signed in.
  Without the account router it runs on your own Claude Code login; 0.11.8
  refused such a wave with "No authenticated route".
- A route you name yourself is never rerouted. If its provider is out of
  quota the dispatch is refused at once with the router's reason, and a wave
  with no route that can launch says why for every route it tried.
- A worker that dies before its first model output now fails the dispatch call
  itself, background or not, with the cause, cancels the rest of the wave and
  queues no second message, instead of reporting `Started`.
- A wave refused on a plan limit before any output (Go's usage limit, a Codex
  usage limit, a cooling-down router refusal) re-runs the same tasks on the
  next route within the same call. Spent Go and Codex plans are now reported to
  the router as used up rather than as a passing rate limit, so the next
  dispatch skips them.

## 0.11.8 (2026-10-24)

- A Claude Code error after a failed tool no longer leaves the next message
  stuck in the queue, even when an MCP process keeps the output pipe open.
  History replay, model discovery, process exit and relay traffic now have
  bounded waits; streaming uses an idle budget so long, active replies are not
  interrupted or repeatedly retried. An inactive turn ends with a terminal error.
- Claude Code cleanup skips exited Windows PIDs and stale POSIX process groups
  instead of risking an unrelated process tree. Relay retries refresh the idle
  budget even when Claude Code is silent during backoff.
- Requests stay within Anthropic's limit of four cache markers, keeping the
  system prompt, tools and newest message cached where possible.
- Sessions whose managed runtime was replaced resolve worker modules again
  from the exact content-addressed build, or a same-version copy with
  byte-identical package modules. Different builds fail with a clear cause;
  isolated Codex selection uses the same resolver.

## 0.11.7 (2026-10-24)

- Bound pre-compaction snapshot retention per working directory: keep the
  newest 10 files, with a maximum age of 14 days. Configure both limits with
  `snapshot.maxCount` and `snapshot.maxAgeDays`; existing settings gain the
  defaults automatically. Cleanup runs only after a successful snapshot write,
  leaves unrelated files and symlinks alone, and logs failures without blocking
  compaction or discarding the newly written snapshot.
- Fix the non-Homebrew updater's GitHub API URL and preserve failed-request
  diagnostics instead of misreporting an unreachable server as no release.

## 0.11.6 (2026-10-24)

- A live pane can recover its primary-host link after a temporary proof timeout.
  Later turns repeat the full startup proof only if the pane is vacant; they
  never replace another process's link or restart a stopped publisher.
- Keep the Pi 1.0.4 development fixture on patched Undici 8.12.3. This changes
  development dependencies only, not the Pi version used by installed packages.

## 0.11.5 (2026-10-24)

- Every subagent's preamble now carries the process-listing safety rule, no
  matter what the parent wrote in its brief. On macOS a full process command
  line can include the process environment, and with it API keys, so children
  list processes by PID and name only and never print a full command line or
  an environment listing.

## 0.11.4 (2026-10-23)

- A subagent's findings are no longer lost when another subagent in the same
  run messages it after it has finished. The late message used to wake the
  finished child for another turn, and that turn's reply ("already reported")
  replaced the real report. Messages that arrive after a child's final answer
  wait in its inbox, and the first final answer is always kept as the report;
  a later answer is appended after it. A reply that also calls a tool, or was
  cut off at the token limit, no longer counts as a final answer.
- Children are told to put findings and review requests in their final report,
  which is what the parent reads, and not to broadcast them over the relay.
- The startup-paste TUI test sends its paste byte for byte, as the main smoke
  test already did, so it passes on tmux 3.8.

## 0.11.3 (2026-10-23)

- Restore the composer's context meter. It now stretches across the free space
  between the model/status and the stats, so the stats sit flush right at any
  width: one line when wide, and on the stats row when the pane is narrow.
- Meter shows only when every metric already fits; tiny panes keep the compact
  stats without it.

## 0.11.2 (2026-10-22)

- Escape on a Claude Code turn no longer leaves the session stuck at "thinking".
  A process Claude Code started (an MCP server or a hook) could keep the output
  pipe open after the turn was stopped, so the turn never ended and the next
  message stayed in the queue. Stopping a turn now settles at once, closing the
  old process waits at most two seconds, and the next message runs.
- Escape also ends a turn that is still writing a long history to Claude Code.
- Regression tests reproduce both hangs with a fake Claude Code process.

## 0.11.1 (2026-10-20)

- Preserve a paste and its trailing instruction when entered before the companion
  editor finishes loading. The first native-to-Steak editor swap now captures
  the expanded draft rather than transferring only its paste label.
- Add real-editor and isolated CLI/PTY startup-timing regressions. Existing queue,
  dialog, literal-marker, undo and compact-paste behavior stays unchanged.

## 0.11.0 (2026-10-20)

- Add a stable preferred-free worker route. Approved preference changes are read
  at model-call boundaries without restarting sessions; assistant receipts keep
  the actual answering model and cost.
- Add the MiniMax M3.1 Flash free route on OpenRouter, UTC expiry and strict
  zero-price request bounds. Paid fallback lists and paid plugins are refused.
- Support temporary preference control through UltraTerm's MCP/CLI interface.
  Expired preferences return through the normal routing safeguards.
- Keep a visible gap between the steak emoji and the TUI name, including narrow
  headers where plain-text normalization previously collapsed extra spacing.

## 0.10.3 (2026-10-20)

- Keep context/window size, tokens, meaningful cache percentage and session cost
  visible in narrow terminal panes. Use a compact second line when the complete
  status readout cannot fit on one line; shorten decoration before dropping data.
- Limit the context meter to twelve cells and distinguish filled/remaining
  portions by weight as well as color. Improve metadata contrast in both themes.
- Preserve mouse and autocomplete positions when the band gains a line. Replace
  the long empty-editor hint with `Message`.
- Retain the 0.10.2 paste fix. Verify collapsed, restored and submitted paste states
  with native screenshots and the exact provider-bound text in the offline test.
- Extend native dark/light checks to 40/48/59/64/80/120/192 columns. Independent
  fixture sessions prevent the test hosts from competing for checkpoint ownership.

## 0.10.2 (2026-10-20)

- Keep long pasted content and surrounding typed instructions intact when restoring
  queued messages, opening dialogs or replacing the editor. Previously those
  operations could retain only a `[paste #…]` marker and lose its stored text.
- Preserve native compact paste rendering, editing, undo and submission. Add an
  offline native-TUI regression that checks the exact text reaching the provider
  after queue restoration and interruption.
- Refresh the published overhead measurements on Pi 1.0.4, correct macOS peak
  memory units in the benchmark, and wait for its local fixture process to exit.
- UltraTerm receives the fix through its next managed runtime update; this package
  release does not replace running UltraTerm sessions.

## 0.10.1 (2026-10-19)

- Show a steak emoji (🥩) in the terminal UI header instead of the diamond: `🥩 STEAK PI`. The activity markers in the status line keep their diamonds.

## 0.10.0 (2026-10-19)

- Add a built-in `claude-code` provider: Claude Fable 5.1, Opus 5.5, Sonnet 5.5 and
  Haiku 5.5 through the user's own Claude Code subscription, shipped in the Steak Pi
  package with no separate extension install. Derived from
  [earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code)
  (MIT, Armin Ronacher); the upstream license is kept in `extensions/claude-code/LICENSE`.
- Subscription-first policy accepts exactly provider `claude-code` on
  `process://claude-code` as a subscription route. No other provider or URL gains it;
  `paid-routes.json` is untouched.
- Fix the intermittent "Incomplete Claude Code upstream response" failures: the model
  sometimes called a Pi tool by its bare name (`bash`) instead of `mcp__pi__bash`, which
  aborted the stream. Bare names that match a current Pi tool are now accepted; anything
  else still fails with its real cause.
- Retry a turn up to three attempts with backoff on connection errors, 500/502/503/504/529
  and a stream that dies before its first byte. Never retry 4xx, authentication, rate
  limit or billing errors, or a stream that already produced output. Failures now report
  the underlying error, stage and attempt.
- The usage-credit guard is unchanged: overage stops the run unless
  `PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1`.

## 0.9.18 (2026-10-19)

- Add per-run `claudeAccount: "primary" | "b"` selection for the existing Claude
  subscription route. Validate the exact registered account at dispatch and each
  launch; unavailable or ambiguous selections fail closed without another account,
  model, API credits or global-default changes.
- Keep default-unset and explicit Claude config namespaces distinct. Record
  sanitized official-CLI subscription identity receipts and pin them on resume;
  clean finished worker transcripts only in their actual namespace.
- Available in the Steak Pi package. UltraTerm receives it through its next
  managed runtime release; this package release does not replace managed helpers.

## 0.9.17 (2026-10-16)

- Validate Claude ownership paths before a wave starts, including implicit
  privileged reviewers when Claude is unavailable.
- Restrict automatic text-review fallback to read-only reviewers without shell
  or ownership grants. Refuse privileged legacy fallback checkpoints on resume.
- Preserve explicit Pi routes, exact ownership, and existing subscription routes.

- Record automatic review provenance honestly: an implicit review on its automatic Claude route
  is `selection.source: "automatic-review"`, and a Sol review chosen because no Claude account
  was eligible is `"automatic-review-fallback"`, instead of `override` (the value an
  operator-requested route produces). A resume keeps either automatic source, and a fallback
  leaf's `reviewFallback` only when it resumes on that fallback route; it does not re-arm the
  automatic Claude -> Sol fallback.
- Run the test suite under a private empty HOME so an operator's live `~/.config/ultraterm`,
  `~/.pi` and `~/.claude` cannot change results (49 tests failed on a machine with a live Go
  `routing.json`; the same suite now passes everywhere).
- Add the explicit Claude API route `claude-code-api/claude-sonnet-5-5|claude-opus-5-5` to the
  official headless Claude Code runner: distinct from the subscription route, admitted per
  dispatch and launch by a task-scoped operator approval record and a strict settings contract,
  `--bare` apiKeyHelper auth, per-session budget ceilings, a CLI-attested sanitized receipt, no
  fallback in either direction, and a standalone `scripts/usap-claude-api.ts` (also
  `steak-pi usap-api`) for dispatch and the one bounded resume. Subscription defaults,
  arguments and environment stripping are unchanged. See `docs/CLAUDE-API-ROUTE.md`, which
  records that promotional API credits cover headless `claude -p` and the Agent SDK, not
  interactive Claude Code.
## 0.9.15 (2026-10-13, local candidate)

- Default routine workers to OpenCode Go DeepSeek V4.1 Flash; balance isolated accounts with sticky resumptions, renewed reservations and bounded cleanup.
- Use GPT-6.1 Sol on Codex OAuth for automatic text review when Claude is unavailable. Preserve explicit routes and record actual fallback evidence.
- Let Go-only parents admit Sol reviews through separate Codex stores without copying credentials or changing parent environment.
- Preserve the installed 0.9.14 checkpoint, queue visibility and Claude owned-path protections.

## 0.9.11 (2026-10-16)

- Rebrand to Pareto Cybernetics: `steak-pi version` reports "(Pareto Cybernetics)" and the
  Homebrew tap is `michael-berardi/pareto-software-distribution`
  (`brew install michael-berardi/pareto-software-distribution/steak-pi`).
- Claude session-limit diagnostics preserve bounded time-only resets and recognize
  structured `usage_limit_reached` errors without treating them as approval.
- Read-only Claude reviewers never receive Bash, even when requested. Parents
  stage git evidence; a named diagnostic explains the denied shell grant.
- `requireImages: true` admits the exact Claude Sonnet/Opus routes for native
  Read-image inspection of files staged under cwd, not inline attachments.
- Claude synthetic failures now direct the parent to check subscription usage
  before debugging. Retry quota failures only on the same route after reset.
  Diagnostics identify quota ahead of a concurrent rate-limit marker;
  usage-limit errors cannot trigger immediate automatic retries.

## 0.9.10 (2026-10-06)

- Claude Code review failures now distinguish subscription limits, login errors
  and connection failures from a different-model response. Quota reset timing is
  preserved without exposing arbitrary diagnostic text. Synthetic CLI messages
  never count as a model response or review approval; the pinned route remains
  mandatory and no fallback is introduced.
- Startup model metadata alone no longer proves that a review actually ran.
- Verified on Pi 1.0.4, including offline native TUI startup, completion delivery
  and session resume. Updated the development lockfile to fix the reported
  brace-expansion and source-map-js security advisories.

## 0.9.9 (2026-10-05)

- GPT-6.0 Sol is retired, and Sol now means GPT-6.1 Sol only. Choosing the old
  model (`gpt-6-sol`, `gpt-6.0-sol`, `openai-codex/gpt-6-sol`,
  `steak-pi/gpt-6-sol`, or a model whose name reads "GPT-6 Sol" or "GPT-6.0 Sol")
  is refused with a `RetiredModelSelectionError` that names GPT-6.1 Sol as the
  replacement. The refusal applies wherever the old model can come in: harness
  profile files (id, label, model arguments, worker and reviewer defaults), a
  dispatch's `model` or `profile`, the UltraTerm model picker and controls, the
  session's own model, worker start-up, every provider request, and resuming a
  saved run after a restart. A retired choice is never quietly switched to 6.1,
  and saved runs are left as they were.
- The built-in profile for choosing Sol explicitly is now `steak-pi/gpt-6-1-sol`
  (route `openai-codex/gpt-6.1-sol`); it replaces `steak-pi/gpt-6-sol`. A harness
  profile file that still lists GPT-6.0 Sol has to be edited: dispatch refuses
  it with the same error, and the UltraTerm model picker offers no choices,
  until it is.
- GPT-6.1 Sol, Astra, Luna, Sonnet, Opus, MiMo and DeepSeek routes, and the
  MiMo, then GPT-6.1 Sol fallback for routine work, are unchanged.
- A child that is about to run out of turns is told once, when two requests
  remain, to write its findings so far and a precise remaining-work list as its
  final answer (Claude Code children get the budget and the same instruction up
  front, since they cannot be interrupted mid-run).
- A task that stops on its turn or time budget is now explicitly partial:
  `outcome: "partial"`, `partialReason` and a bounded `partialSummary`, shown with
  the task's role and label in the run result, the completion receipt, `diagnose`
  and the `ultraterm-usap-telemetry` record. It keeps its `failed` / `timed_out`
  state. A partial can no longer be mistaken for a finished required review.
- Resume is bounded: each task continues its checkpointed session at most once,
  with the same `maxTurns` and deadline (never larger), on the same subscription
  route and reasoning level. A changed, paid or API-key route is refused before the
  one resume is spent, and a resumed run no longer carries an automatic chain, so
  it cannot hop to another route. The resumed run records `resumedFrom`, the
  original records `resumedAs`, and a successful resume marks the partial attempt
  `supersededBy` in telemetry. A second resume is refused with a clear message.
  Behavior change: a resumed run that is interrupted again can no longer be
  resumed; re-dispatch the remaining work.
- Full suite: 806 passed, 1 skipped.

## 0.9.8 (2026-10-04)

- A reply that Codex ends at its 15-minute limit is no longer resent unchanged.
  Codex cuts every reply stream after about 15 minutes; Pi's automatic retry and
  USAP's automatic resume used to send the identical request again, which failed
  the same way every 15 minutes (one analytics worker lost an hour this way).
  Steak Pi now replaces that bare "terminated" with an explicit "Codex reply
  limit" error that names the model and reasoning level (both unchanged; nothing
  is downgraded) and continues once with a smaller-step instruction. A second
  cut stops with the explicit error. A quick "terminated" is still a network drop
  and keeps its normal retry. Nothing from the cut reply ran, so no tool call is
  repeated.
- Full suite: 767 passed, 1 skipped.

## 0.9.7 (2026-10-04)

Fixes from an independent GPT-6 Astra review of 0.9.6:

- An automatically resumed worker shares its task's turn budget instead of
  getting a fresh one, and is not resumed once the budget is used up.
- A Claude Code worker stopped for serving the wrong model (or for malformed
  output) is never retried automatically, even when its stream was cut.
- Deleting a finished Claude worker's transcript never follows a symlinked
  project folder.
- Full suite: 758 passed, 1 skipped.

## 0.9.6 (2026-10-04)

- Workers recover from transient faults on their own. A worker that fails on a
  network drop ("fetch failed"), a provider stream cut or stall, a Claude CLI
  stream cut or process death, an overload or a rate limit resumes its own
  session (at most twice, 10 s to 2 min backoff, only with run budget left)
  instead of failing the task. Finished tool calls are not redone; usage and
  turns carry across attempts and each resume is listed on the task. In a
  measured kill test a fresh restart redid every finished step and spent about
  69% more tokens. Deadlines, turn limits, content filters, route or policy
  refusals and cancellations are never retried.
- Claude Code workers are resumable. They run with a session id instead of
  `--no-session-persistence`, continue with `--resume`, and their transcript is
  deleted when they finish (or when a failed run's checkpoint is pruned).
- Claude Code workers that used WebFetch no longer fail as "a model other than
  the pinned route". Claude Code's Haiku helper summarises fetched pages and
  appears in the run's model usage; it is accepted there and in subagent side
  frames, while the worker's own turns must still be the pinned Sonnet or Opus.
- A resumed worker keeps its original permissions. The continuation prompt
  called a shell-only leaf "read-only", so a resumed worker could stop instead of
  finishing.
- Full suite: 742 passed, 1 skipped. Live check: a real Sonnet worker killed
  mid-command resumed once by itself, ran each step exactly once and left no
  transcript behind.

## 0.9.5 (2026-10-03)

- GLM 5.3, GLM 5.3 Flash and the Z.ai coding plan are retired. The automatic text
  worker chain is now MiMo V2.6 Flash → GPT-6.1 Sol on Codex OAuth (reviewers:
  MiMo V2.6 Pro → GPT-6.1 Sol); image runs use MiMo V2.6 Flash alone with no
  fallback. The built-in `steak-pi/glm-5-3-flash` profile is gone, and any `zai/`,
  `z-ai/` or `glm-` model or profile selector is refused with a message naming
  the replacement.
- Z.ai hosts are no longer treated as subscription routes, Inco GLM Fast is no
  longer a reviewed paid route, the Z.ai capacity bucket is removed, and the
  OpenCode Go provider no longer retries a failed request on Go GLM: the error is
  reported as itself.
- Full suite: 716 passed, 1 skipped.

## 0.9.4 (2026-10-01)

- Verified on Pi 1.0.0. Typecheck is clean and the full suite passes (694 passed,
  1 skipped), the same result as Pi 0.87.1 and 0.99.2. Pi 1.0 makes `steer()`
  return a queue disposition and requires tool contexts to carry `tools` and
  `executeTool`; the worker session type now accepts any `steer()` result and the
  isolation test passes a tool context. No runtime behaviour changes.
- Workers reuse the host's bundled SDK on Pi 0.99.2 and 1.0.0 as well (the allow-list stopped at 0.87.1, so UltraTerm's 0.99.2 runtime silently loaded a second Pi copy per parent).
- Development and verification pin Pi 1.0.0; the peer range stays open.

## 0.9.3 (2026-09-29)

- USAP picks up models added to Pi's models.json while a session is running. The
  model registry is loaded once per session, so a new route such as
  `openai-codex/gpt-6.1-sol` read as "unavailable" until the parent restarted
  (every Claude Code USAP bridge started earlier refused it). On that exact miss,
  dispatch and resume now reload models.json once and resolve again; any other
  error, or a model that is still missing, fails closed with the original message.

## 0.9.2 (2026-09-28)

- Claude Sonnet 5.5 (`claude-code/claude-sonnet-5-5`) is now a USAP Claude Code
  route and the default Claude worker: `harness: "claude-code"` runs Sonnet 5.5
  at xhigh for worker and scout waves. All-reviewer waves still take the Opus
  Pass (Opus 5.5 xhigh), and `model: "claude-code/claude-opus-5-5"` escalates any
  wave to Opus. Each worker's served model is checked against its route, with no
  fallback between the two.

## 0.9.1 (2026-09-27)

- USAP Pi workers no longer hang forever when the provider stream goes silent.
  After a provider error ("Codex SSE response headers timed out", "WebSocket
  closed 1006") the retry could wait on a half-closed connection that never
  errors, so the task stayed "running", kept its capacity slot and blocked every
  queued task behind it. A worker whose session emits nothing (no model output,
  tool, retry or compaction event) for 10 minutes while no tool is running is
  now stopped and fails with "No model or tool activity for 10 min: the provider
  stream stopped responding …". Running tools keep their own timeouts.

## 0.9.0 (2026-09-27)

- Removed the optional UltraCompact integration: no `uc` transforms, UC
  settings, `ultracompress_uc` tool or UC telemetry. VCC briefs, snap frames and
  raw-history recall are unchanged.

## 0.8.2 (USAP 1.3)

- USAP harness `claude-code` now serves workers, not only reviewers. Leaves may
  set `mayEdit` + `ownedPaths` and `allowBash` as on Pi. Ownership is enforced by
  the Claude CLI itself: each owned path becomes an `Edit(//path)` /
  `Edit(//path/**)` allow rule under `--permission-mode dontAsk`, so writes
  elsewhere are denied; `allowBash` adds the Bash tool (operator-level shell, as
  on Pi). Owned paths containing permission-rule metacharacters are refused.
  Relay, images and native worker resume stay unavailable on this harness.
- USAP final reports for Claude Code workers list changed paths: successful
  Edit/Write/NotebookEdit calls join the same journal the Pi runner keeps.

## 0.8.1 (USAP 1.3)

- Merge the Steak Pi 0.7.0 efficiency release (tag `v0.7.0`, `c450e84`) into the
  0.8 line without dropping 0.8 features: deferred tools; no UltraCompress spawns without its binary; workers reuse the host Pi
  bundle; the session scheduler honours `usap-caps.json` `session.global`;
  `steak-pi run` / `steak-pi env`.
- Not merged: 0.7.0's "guard only dispatch-capable providers". On the 0.8 line
  the guard also applies the curated picker scope and the pre-output fallback's
  metering check, and Pi resolves file-backed credentials after the first
  install, so the filter left providers unguarded. Every provider stays guarded.
- Routine workers default to MiMo V2.6 Flash (`steak-pi/mimo-v2-6-flash`, chain
  MiMo V2.6 Flash → ZAI GLM 5.3 Flash) on every built-in parent profile.
  Automatic reviewers keep MiMo V2.6 Pro → ZAI; each automatic profile naming a
  Token Plan model keeps it as its chain head, and the pre-output fallback uses the
  run's recorded chain. Explicit selections, paid-route guards and the main launch
  model are unchanged.
- Pi stays on the 0.87 toolchain bundled with UltraTerm.
- README rewritten around what the package does today; version history lives
  here. The overhead benchmark names its mock route for fan-out and records
  0.8.1 results on Pi 0.87.1.
- No release, publication or installed-runtime verification is claimed by this
  entry.

## 0.8.0 — unreleased candidate (USAP 1.3)

- Add a headless official Claude Code runner to the existing USAP coordinator. Read-only expert planning/review uses exact Opus 5.5/xhigh with existing first-party subscription login; no API-key route, metered fallback or inherited hook/plugin execution.
- All-reviewer waves without an explicit route default to this Opus Pass. Explicit selections remain exact. The initial CLI slice refuses writes, shell, image admission, relay and native worker resume instead of claiming unsupported parity.
- Record harness provenance in run views and dispatch summaries. Preserve native Pi scheduling and parent ownership; keep old Pi checkpoints readable.
- Recognize the pinned Xiaomi Singapore Token Plan as a subscription, preserve the MiMo→ZAI routine chain, skip foreign CLI model names when reading native worker profiles, and retire the old Steak Pi Claude launch profile while retaining opt-in model metadata unchanged.
- Improve Pi SDK dependency preflight for the reviewed 0.87.1 app pairing. This entry is not publication, installation or final expert sign-off evidence.

## 0.7.8 — local candidate

- Reviewer defaults that name the bundled Astra profile enter the same Astra-first expert chain, with the MiMo→ZAI honest fallback if OAuth is unavailable. Explicitly selected Astra stays exact. This aligns owner manifest migrations with the 0.7.7 expert-review policy and is covered by a regression test.

## 0.7.7 — unreleased, staged for review

- **Scarce Astra expert-review default.** Runs containing reviewers resolve an Astra-first expert review chain (`openai-codex/gpt-6-astra` via the paid Codex OAuth coding plan, then the routine MiMo V2.6 Pro → ZAI coding GLM 5.3 Flash subscription order) instead of the routine chain. A metered substitute (batch id, API-key endpoint) never serves as the expert; an unavailable Astra honestly falls back to the routine chain; a reviewer frozen on Astra gets no runtime hop, so a failed expert review is reported, never silently downgraded. Astra remains out of every routine worker chain, explicit model/profile overrides stay exact, and parent-added `steak-pi/gpt-6-sol` / `steak-pi/gpt-6-luna` are explicit-selection profiles only whose `workerDefault` keeps workers on the routine chain.
- **Expert-review end-gate in the worker contract.** The bounded child prompt states that USAP grants no commit/push/deploy permission, requires exactly one bounded Astra final review before commit/push/deploy, and forbids claiming or fabricating expert approval when Astra review is unavailable. Protocol docs encode the same end-gate; role-routing tests pin the expert chain, the honest fallback and the explicit-only Sol/Luna profiles.

## 0.7.6 — unreleased, staged for review

- Ship an opt-in, credential-free first-party Opus 5.5 model fragment with adaptive thinking and explicit high effort compatibility tests for Pi 0.87. No SDK/runtime patch, automatic activation, or provider auth replacement.

## 0.7.5 — unreleased, staged for review (USAP 1.2)

- Ignore hidden harness backups and staging files when loading worker profiles. Upgrade rollback copies cannot create duplicate profile IDs or block delegation.

## 0.7.4 — unreleased, staged for review (USAP 1.2)

This entry records candidate work only. The package is not published, not installed and
not released; nothing below is installed-runtime or native end-to-end verification. The
changed files are still uncommitted in the candidate tree at the time of writing (the
parent owns the commit and the app-resource packaging).

- **One curated picker scope from the selected harness manifest.** Native `/model` and the
  UltraTerm composer list no longer offer the whole authenticated provider library: they
  publish exactly the exact `provider/model` profiles of the harness UltraTerm launched
  this session (`src/harness-profiles.ts` reads `ULTRATERM_HARNESS_ID`/`ULTRATERM_HARNESS`,
  `ULTRATERM_HARNESS_DIR`, and the bundled `ULTRATERM_HARNESS_RESOURCES` directory, with
  `~/.config/ultraterm/harnesses/{harness}.json` as the live operator location). The
  sidebar profile list, native `/model` and the composer therefore show the same routes,
  and adding, renaming or removing a profile reaches both pickers without a code change and
  without any route being hard-coded. Only `--model provider/id` plus an explicit valid
  `--thinking` level is consumed; tools, system prompts, extensions, launchers and
  credentials are still refused and never transferred.
- **Match the effective sidebar catalog.** Bundled and external manifests follow the native merge rules, including protected built-ins, compatible custom additions and rejected invalid overrides. Both manifest revisions are watched. Unknown metadata preserves ordinary standalone availability. Removed OpenRouter DeepSeek Flash and policy-refused GPT routes stay out of the choices.
- **Curation preserves dispatch coverage.** Curation happens only in
  `guardModelRuntime`'s `provider.filterModels` picker snapshot; `Provider.getModels()` /
  `ModelRuntime.getModels()` keep every route, and ordered-chain membership and USAP worker
  preflight check that published dispatch catalog (`registry.getAll()`) rather than the
  curated picker snapshot, so a fallback step (for example `opencode-go/glm-5.3-flash`)
  stays reachable even when it is not a separate picker choice. A standalone Steak/Pi run
  without the UltraTerm launcher metadata, and any route the manifest does not configure,
  keeps its normal authentication and dispatch behavior.
- **Offline hot reload covers the manifest.** `createConfigRefresher` now folds the selected
  harness manifest revision into the same poll as `models.json`/`auth.json`/
  `models-store.json`, so a profile add, rename or removal republishes both pickers on the
  next bounded `allowNetwork:false` reload without a restart, inference or model switch.
- **Focused tests.** `test/model-profile-catalog.test.ts` covers profile additions,
  removals, label/route renames and the sidebar/native/composer equality over one scope;
  `test/model-visibility.test.ts` drives the real Pi 0.87 `ModelRuntime`/`ModelRegistry`
  with an isolated `HOME`/`PI_CODING_AGENT_DIR` and no ambient provider credentials, and
  proves the curated snapshot, the fail-open unknown-metadata case, the empty-manifest case,
  the unfiltered dispatch catalog and the chain fallback. No release, publication, npm push,
  native build or installed-runtime verification is claimed by this entry.
- **Unified worker default.** Text and image workers/reviewers default to MiMo V2.6 Pro, with ZAI coding subscription GLM 5.3 Flash as the only automatic fallback. Explicit run selections stay exact. The dedicated Singapore Token Plan endpoint is classified as prepaid subscription traffic; generic Xiaomi PAYG and lookalike endpoints remain guarded. Stream tests cover primary success and pre-output fallback with real answering-route provenance.
- **Docs.** `docs/MODEL-ROUTING.md`, `docs/PROFILES.md` and `docs/COMPANION-UI.md` record
  the curated picker scope, the fail-open rule and the dispatch/fallback boundary.

## 0.7.3 — unreleased, staged for review (USAP 1.2)

This entry records candidate work only. The package is not published, not installed and
not released; nothing below is installed-runtime or native end-to-end verification. The
changed files are still uncommitted/untracked in the candidate tree (the parent owns the
commit).

- **OpenRouter DeepSeek Flash removed from both pickers (source-level, corrected).**
  Native `/model` and the UltraTerm composer list now read one shared availability filter
  (`src/model-visibility.ts`, applied inside `guardModelRuntime`'s `provider.filterModels`).
  Every plain OpenRouter DeepSeek V4 Flash / V4.1 Flash route is hidden entirely — the
  canonical ids, the released `-0731`/`:batch` forms, the `~deepseek/…-latest` aliases and
  the unversioned `DeepSeek Flash Latest` — because OpenCode Go Flash and INCO Fast already
  cover Flash. The rule is provider-scoped and slug-exact: `deepseek-v4-pro`/`-0813`, the
  `-vision-exp` capability variants, unrelated OpenRouter models and every other provider
  (Go, INCO, Vercel gateway, Xiaomi, …) keep their routes. The provider catalog
  (`Provider.getModels()`) keeps every route, so dispatch coverage and cost accounting are
  untouched, and the running route is published separately as `currentModel` and is never
  re-added as a choice.
- **One authority for both pickers plus offline hot reload.** `catalogModels` publishes the
  same native snapshot native `/model` renders (never a parallel list, and a stale scope
  entry can never union a removed route back in); `createConfigRefresher` polls the native
  config files and re-applies them with `allowNetwork:false`, so a provider/model add,
  rename, removal and a credential add/remove reach both pickers without a restart and
  without inference or network work. Focused tests (`test/model-visibility.test.ts`) drive
  the real Pi 0.87 runtime and assert `getAvailableSnapshot()` equals the published catalog.
- **Docs.** `docs/MODEL-ROUTING.md` records the shared picker source, the offline hot
  reload and the limitation that a session which already loaded the previous extension code
  keeps the old availability until it is restarted.
- No release, publication, npm push, native build or installed-runtime verification is
  claimed by this entry.

## 0.7.2 — unreleased, staged for review (USAP 1.2)

This entry records candidate work only. The package is not published, not installed and
not released; nothing below is installed-runtime or native end-to-end verification. The
new and changed files are still uncommitted/untracked in the candidate tree (the parent
owns the commit).

- **Pi 0.87.0 (candidate).** Admit 0.87.0 to the peer range
  (`0.85.1 || 0.86.0 || 0.86.1 || 0.87.0`) and pin it for development/verification
  dependencies (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`); package
  version moves to `0.7.2`. The bundled Pi archive pin and the native version gate live in
  UltraTerm resources/`src-tauri` and are **pending**: no local activation, no packaged-app
  acceptance and no signed-installer path has been exercised, and running sessions are
  untouched.
- **Final automatic worker chains (source-level).** `DEFAULT_TEXT_WORKER_CHAIN` =
  opencode-go/deepseek-v4.1-flash → opencode-go/glm-5.3-flash → xiaomi/mimo-v2.6-pro
  (Token Plan); `DEFAULT_MULTIMODAL_WORKER_CHAIN` = xiaomi/mimo-v2.6-pro →
  zai/glm-5.3-flash. Chain steps require configured auth, availability and either a
  subscription/local route or an injected paid-route grant, and fail closed with
  "no fallback was selected" otherwise; an unapproved paid step is never taken. No
  automatic GPT-5.6 Luna worker or reviewer exists, and explicit `model`/`profile`
  selections stay exact. Focused unit tests pass; no native/UI end-to-end or provider spend
  is claimed.
- **Steered durable inbox, bounded receipt waits and truthful receipts (candidate, under
  review).** Addressed messages are claimed at the between-tools boundary with a
  sender-UUID pin, `waitMs` (1–120000) is served by an event-driven waiter, and receipts
  expose `waitSupported`/`waitSatisfied`/`timedOut` plus `hostRegistered`/`hostReady`/
  `supportsSteering`/`deliveryState` diagnostics. A receipt is durable mailbox state only:
  `recorded:true` is never agent acknowledgment or a model read, and `agentAcknowledged`/
  `modelRead` stay `false`. Focused CLI/mailbox/wait tests pass; the real native-agent/TUI
  end-to-end acceptance gate is **still pending**, so this is staged, not shipped.
- **Deterministic edit diagnostics (candidate, under review).** New
  `src/verification-artifacts.ts` (private retained raw stdout/stderr/producer status) and
  `src/verification-report.ts` (explicit bounded Vitest JSON report validation), and
  `verify-after-edit` now runs bash with a scrubbed `BASH_ENV`/`ENV` and appends the
  retained-artifact line to its receipt. The stale, never-run orphan
  `extensions/verification-tests/receipt.test.ts` was removed. Some branches (env scrub,
  report `configurationError`, admission contention) still lack a committed CI test, so this
  is staged for review rather than declared complete.
- **Session-replacement checkpoint repair (STILL UNDER REVIEW — do not ship as-is).**
  `CheckpointOwnershipError`/`sameProcess` classification, an in-process owner registry,
  bounded teardown that always closes the store, and in-process collision degradation to
  memory-only. An independent review found the same-process reclaim rule can unlink a
  *live* owner's lock from a second isolate (`worker_threads`) that shares the pid and a
  different registry key, which can lose a running worker's checkpoint; the reclaim rule
  is therefore not accepted. No live lock, process, runtime or setting was touched.
- **Local MiMo credit dial (UltraTerm UI, not this package).** The shared API/ledger/
  enrollment scope is dropped. The dial reports the current calendar month's usage as a
  monthly percentage computed from local telemetry only, with no `Local estimate` label
  (an unobtrusive tooltip may identify the device/calendar scope). It is never an
  API-reported balance. Recorded here only so it is not mistaken for a shipped shared
  feature.
- No release, publication, npm push, native build or installed-runtime verification is
  claimed by this entry.

## 0.7.1 — unreleased (USAP 1.2)

- Todo maintenance corrections, staged for review: an identical `init` list keeps
  recorded progress instead of resetting it; a single `start` activates exactly one
  item while a bulk `start` keeps every named task active; bulk transitions resolve
  task names only and never complete or remove a whole phase by fallback.
- Rejected todo operations write nothing and now name the labels the plan actually
  contains, so a failed lookup is actionable instead of a dead end. A single
  `done`/`drop`/`rm` still accepts a task or a phase name, with a task match
  taking precedence over the phase-name fallback.
- Add the `todo` skill and state the todo recording duties in the session prompt
  only while an unfinished plan exists. Completed plans keep their pinned
  checklist and finished counts visible until the plan is replaced or removed.
- Admit Pi 0.86.1 to the peer range (`0.85.1 || 0.86.0 || 0.86.1`) and pin it for
  verification dependencies. No Woodstar component is bundled in this release.
- Remove the DeepSeek-specific DSH harness, the managed `steak-pi-dsh` launcher
  and the vendored persistent-bash worker runtime. DeepSeek models run as
  ordinary routes (OpenCode Go and the explicitly paid Inco DeepSeek Fast route)
  with the existing paid-route admission unchanged.
- No release, publication, or installed-runtime verification is claimed by this
  entry; the package is still not published to the npm registry.

## 0.7.0 — 2026-09-24 (USAP 1.2 wire format; released from `main`, merged into 0.8.1)

Performance release. No feature removed; the USAP dispatch schema, relay
envelope and checkpoint format are unchanged, so 0.6.0 checkpoints still
resume. Measured on Pi 0.86.0 against a scripted local model
([`benchmarks/overhead`](./benchmarks/overhead/README.md)); figures are
medians of 5 runs, September 24, 2026.

- Route policy guards only providers that can dispatch (configured auth or the
  active model), re-checked on every prompt, model switch, compaction and
  worker turn. Re-registering all ~41 catalog providers made Pi rebuild its
  model catalog per provider: -0.2 s and -20 to -30 MB per session.
- Deferred tools: `ultraterm_hub` appears after the first dispatch (or at start
  when the session has runs), `ultracompress_recall` after a compaction, and
  `ultracompress_uc` after the first tool result large enough to be archived.
  Each tool list change happens at most once per tool. First request with the
  full package: 17.4 KB -> 12.5 KB. `STEAK_PI_DEFER_TOOLS=off` restores
  always-on exposure.
- Without an `ultracompress` binary, live transforms no longer spawn a failing
  process per request and neither UltraCompress tool is exposed.
- USAP workers reuse the host CLI's bundled Pi SDK (supported Pi versions only)
  instead of importing a second copy of Pi and its dependencies on the first
  dispatch. `STEAK_PI_WORKER_SDK=unbundled` restores the old path.
- USAP session scheduler now honours `usap-caps.json` `session.global`
  (default 14 = 8 ZAI + 6 Codex); it was built with the per-run cap of 8.
- `steak-pi run [pi args]` launches pi with Node defaults (compile cache,
  `MALLOC_ARENA_MAX=2`, `--max-semi-space-size=2`), each only when unset;
  `steak-pi env` prints them.
- Results versus 0.6.0 (full package loaded, same Pi, same fixtures):
  - one-shot edit: 0.99 s / 148 MB -> 0.77 s / 118 MB (`run`: 0.70 s / 100 MB);
    stock Pi 0.64 s / 117 MB
  - 8-worker USAP fan-out: 3.24 s / 223 MB -> 1.22 s / 153 MB
    (`run`: 1.13 s / 125 MB)
  - idle TUI PSS: 1 session 150 -> 113 MB; 10 sessions 879 -> 559 MB
    (548 MB via `run`; stock Pi 116 / 618 MB)

## 0.6.0 — 2026-09-20 (USAP 1.2)

- Release date: 2026-09-20. Targets Pi 0.86.0 and retains the 0.85.1 peer range;
  final hardening verification is scoped to 0.86.0. No multi-hour endurance run
  was performed: the 8-hour worker value is a configurable deadline ceiling.
- Distribution: install from the `v0.6.0` git tag or the GitHub release archive
  (`steak-pi-0.6.0.tgz` + `.sha256`). The package is not published to the npm
  registry, and the private Pareto Cybernetics Homebrew tap remains a channel
  for already-authorized operators only. Generated package archives and raw
  internal verification logs are no longer tracked in the tree.
- Bind subagent tools, callbacks, results, receipts and checkpoints to the captured native session identity. Foreign or ambiguous records do not attach automatically.
- Keep work running when a session switch or fork is cancelled; interrupt only at committed shutdown.
- Make Todo persistence session-private within a shared workspace; retain legacy files without importing another session's plan.
- Keep tool-result timers as recorded progress snapshots and live elapsed time in the pinned panel, avoiding timer-driven offscreen redraws.
- Default run deadline remains 10 minutes; maximum becomes 8 hours. Per-child
  `maxTurns` defaults to 64 and accepts 1–2,048 assistant turns.
- Enable native worker compaction with at most one native retry. Include recorded
  summary-call usage in worker totals; disable auxiliary cache-warming requests.
- Checkpoint runs and native worker history per persistent parent session. Host
  exit interrupts execution; explicit hub `resume` continues unfinished tasks
  only in a new run with fresh budgets. No automatic restart, daemon, or
  cross-host failover. Memory-only parent sessions have no durable recovery.
- Add hub `diagnose` for bounded failure, budget, progress and persistence metadata.
- Deliver background completion passively at the idle boundary, without an added
  model call; render compact terminal cards with expandable task evidence.
- Reconcile capacity documentation with provider-bucketed defaults; preserve
  explicit routing and parent-owned integration/verification boundaries.

## 0.5.5

- Release date: 2026-09-15.
- Ship the `steak-pi` updater CLI (`bin/steak-pi`): Homebrew-managed installs
  upgrade through `brew` and keep the pi-side package on the same release;
  git installs re-pin to the latest published GitHub release.
- Add a Homebrew distribution channel under Pareto Cybernetics
  (`brew install michael-berardi/pareto-software-distribution/steak-pi`) for
  operators already authorized on that private tap; the public install path
  remains the git tag or a release archive.
- Document the Homebrew install/update path in the README and keep the
  install line on the current release.

## 0.5.4

- Release date: 2026-09-12.
- Guarantee a FINAL REPORT on every worker settlement: turn-limit exhaustion,
  cancellation, timeout, and error outcomes now synthesize a status envelope with
  the worker's changed-path journal and last step — "(no output)" can no longer be
  a terminal result after edits landed on disk.
- Worker task briefs state the actual toolset: when bash is not granted, children
  are told validation belongs to the parent, ending silent no-shell assumptions.
- Dispatch results carry a per-task permission/model summary (role, mayEdit,
  allowBash, owned-path count, resolved route, selection source) so parents can
  immediately verify what took effect; validation failures return bounded
  field-path diagnostics instead of echoing the full arguments payload.
- Harden explicit model/profile overrides: the resolved selection must carry
  override provenance, guarding against intermittent profile-default fallbacks.

## 0.5.3

- Release date: 2026-09-12.
- Add two-tier skill-catalog-lite: preserve full catalogs within the default
  8,192-byte budget; above it, retain names, paths, and shortened triggers for
  on-demand SKILL.md reads. Add environment configuration and disable controls;
  the synthetic 77-skill fixture reduces the catalog section by 81.4%.
- Raise default UltraCompress UC/snap thresholds to 8,192 characters and exempt
  fresh bash results by default, alongside fresh reads. Emit 72-character archive
  markers while accepting old long markers; default recall excerpts to their
  4,000-byte maximum. Cap automatic-compaction summaries at 16,384 UTF-8 bytes
  by default, including previous summaries; explicit compaction stays uncapped.
- Debounce verification until 500 ms after the latest edit in a batch; rerun
  after edits arriving during a successful check. Append success receipts with
  command, working-subtree fingerprint (or unavailable), and duration; flag tree
  changes during verification and retain bounded failure repair output.
- Add atomic, ordered todo bulk transitions through items for start, done, drop,
  block, unblock, and rm; reject mixed bulk and task/phase selectors.
- Tighten USAP guidance on 12-turn leaf sizing, supplied evidence reuse, batched
  inspection, avoiding identical repeated calls, and parent-only integrated checks.
- Resolve missing worker Pi peers from the actual running host entrypoint when
  local resolution fails; retain errors for broken local exports and never
  install dependencies or change model routes automatically.

## 0.5.2

- Verify primary-host ownership using the managed TUI context, pane terminal
  descriptors, and canonical session path; preserve identity across reloads,
  retry publication, and clear only owned pane bindings.
- Add native UltraTerm inbox delivery with idle gating, bounded Unix-socket
  transport, receipt deduplication, and persisted session evidence before
  recording delivery. Recorded delivery does not prove model-read.
- Fail USAP worker startup early when its own Pi dependencies cannot resolve,
  with actionable repair guidance and no automatic install or model fallback.
- Retain the existing vendored UltraCompress implementation and Pi peer ranges;
  this patch does not upgrade the compaction algorithm.
