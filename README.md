# Steak Pi

[![Latest release](https://img.shields.io/github/v/release/michael-berardi/steak-pi?style=flat-square&label=release)](https://github.com/michael-berardi/steak-pi/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat-square)](LICENSE)
[![Pi 0.87+](https://img.shields.io/badge/Pi-0.87%2B-6d28d9?style=flat-square)](package.json)
[![Node.js 22.19+](https://img.shields.io/badge/node-22.19%2B-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)

**Adaptive subagents, local compaction, and edit checks for the Pi coding agent.**

[Measured](#measured) · [Install](#install) · [First use](#first-use) · [What you get](#what-you-get) · [Local models](#local-models) · [Privacy](#privacy)

Subagents, local compaction and edit verification for the [Pi coding agent](https://pi.dev).
For developers working through multi-file changes and long terminal sessions:
keep Pi's editor and tools, add bounded workers, a session plan and a status line.

Provider-neutral: no model, provider preference or paid route is selected for you.
Use your own Pi credentials and model selection; configure worker routes separately.

Steak Pi also ships inside UltraTerm.

## Measured

ParetoBench harness runs on 2026-12-22 (20 small Python tasks, hidden deterministic checkers, paired on task and repeat; every harness stock and every run correct): on two frontier subscription models Steak Pi 0.54.4 cost 0.68x (0.61 to 0.76) and 0.50x (0.43 to 0.59) as much as the reference harness, over three repeats; on a low-cost API model Steak Pi 0.54.3 cost 0.72x as much as the stock reference harness (0.60 to 0.86), over two. Small tasks, not a claim about every workload; cost is list price applied to token counts. Its workers, compaction and checks are built for long sessions, which costs time on short tasks. Per-model tables, times and full rows are published with [ParetoBench](https://github.com/michael-berardi/paretobench/blob/main/docs/RESULTS.md). Harness overhead on the scripted fixtures (startup, memory, first-request size) is in [benchmarks/overhead](benchmarks/overhead/README.md).

If Steak Pi cut your Pi token spend or kept multi-file sessions on track, starring the repo helps other developers find it. Rough edges → [open an issue](https://github.com/michael-berardi/steak-pi/issues).

## Install

**macOS or Linux:**

```sh
curl -fsSL https://github.com/michael-berardi/steak-pi/releases/latest/download/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://github.com/michael-berardi/steak-pi/releases/latest/download/install.ps1 | iex
```

These commands execute the release installer. Inspect it first if needed.
It verifies the package archive's SHA-256, installs Node.js 22.19+ and the pinned
Pi version if missing, then registers the package with Pi. No sudo is needed.
If the installer prints a PATH instruction, apply it before continuing.

Already have Pi? Install the current package directly:

```sh
pi install git:github.com/michael-berardi/steak-pi@v0.54.4
```

Requires Node.js 22.19+ and Pi 0.87+; development checks use Pi 1.0.4.
Distribution is through Git tags and [release archives](https://github.com/michael-berardi/steak-pi/releases/latest), not npm.
See [installation details](docs/INSTALL.md) for paths, pins, archive installation and removal.

## First use

From a project you trust:

```sh
steak-pi status
steak-pi run
```

With a direct Pi install, start `pi` instead. Authenticate with `/login` and
choose your model with `/model` as needed. Ask: "Read this project's README and
summarize how to run its tests. Do not change any files."

**Shell access is unrestricted.** Workers' path ownership is coordination,
not an OS sandbox; a worker with shell access can bypass it. Use trusted
projects and review [the security model](SECURITY.md) before granting access.

## What you get

| Feature | Use |
| --- | --- |
| Subagents | Delegate bounded tasks with ownership, intra-wave DAG dependencies, automatic git worktree isolation, non-destructive relay board reads, warm session forks, and mid-run failover |
| Compaction | Use an optional local binary instead of a model call; retain raw-session recall |
| Verify after edit | Run a configured project check and return failures to the agent |
| Session plan | Keep phased todos visible and saved with the session |
| Write guard | Require a read before replacing an existing file |
| Finish guard | Request another turn for unfinished work, within a configured limit |
| Companion UI | Show state, model, context pressure, cache use, cost and compact stacked tool calls |

Verification is **off until configured**. Put this in `.steak-pi/config.json`
(replace the command with your project's check):

```json
{ "verify": { "command": "npm run -s typecheck", "failLimit": 2 } }
```

Subagents need an explicit selection or your own worker routing configuration.
See [worker setup and trust boundaries](docs/REFERENCE.md#subagents-usap) and
[model routing](docs/MODEL-ROUTING.md). No fallback chain ships with the package.

Local compaction requires [UltraCompress](https://github.com/michael-berardi/ultracompress)
on PATH; without it, Pi's built-in compaction remains available.
See [compaction settings](docs/COMPACTION.md) and
[snapshot retention](extensions/ultracompress/README.md).

## Local models

Slot any GGUF into Pi as `local/<id>`: `steak-pi local add <file.gguf | owner/repo:quant>` reads the header, sizes the
context to this machine (one slot, flash attention, q8_0 KV cache, 6 GiB of RAM kept free) and writes one `local`
provider to `models.json`. Then `pi --model local/<id>`: `llama-server` starts on demand, is held only while a prompt runs, and stops after 10 minutes with no run.
It refuses, naming the cause, when memory is short, the disk is above 90% or another model server runs. No model ships
with Steak Pi; workers use `ensure`/`release`. When a model has an adapter trained for this agent on exactly that model, local mode finds it, asks once to trust its publisher, downloads it pinned and checked, and applies it; nothing is bundled. Details: [docs/LOCAL-MODELS.md](./docs/LOCAL-MODELS.md).

## Updates

A newer release shows one footer line in interactive Pi sessions and offers Install
update, Remind me later or Skip this version. Automatic updates are off until you
turn them on. Print, JSON and worker sessions never check or ask.

```sh
steak-pi update                       # install the latest release
steak-pi update --check               # 0 current, 10 available, 1 check failed
steak-pi update --skip                # hide this version's notice
steak-pi update --auto on|off|status
```

`steak-pi update --models` refreshes provider catalogs without installing a package.
Release-folder updates and rollbacks also move the marked installer launcher to the new release and keep that release folder while the launcher points at it.
Details: [docs/updates.md](docs/updates.md).

## Privacy

Steak Pi has no telemetry, analytics, crash reporter or install ID.
Update check: one anonymous GitHub GET per day in interactive sessions; opt out with `STEAK_PI_NO_UPDATE_CHECK=1`.
Your provider sees the prompts and files you send; other requests happen only when you run a command.
Sessions, models, logs and snapshots stay on this machine; logs and snapshots are capped, the rest stays until you delete it.
[PRIVACY.md](PRIVACY.md) lists every path, how long it stays and how to delete it.

## Reference

- [Session reference](docs/REFERENCE.md): workers, verification, finish guard, settings and adaptive tools
- [Installation and launcher](docs/INSTALL.md): paths, environment, updates and uninstall
- [Companion UI](docs/COMPANION-UI.md) and [themes](docs/THEME-PASS.md)
- [Worker profiles](docs/PROFILES.md) and [subagent protocol](docs/ULTRATERM-SUBAGENT-PROTOCOL.md)
- Optional [Claude Code adapter](docs/CLAUDE-CODE.md), [Antigravity CLI (`agy`) route](docs/AGY.md) for Gemini models through Google's official CLI and [local models](docs/LOCAL-MODELS.md)
- [Reproducible overhead benchmark](benchmarks/overhead/README.md) and [changelog](CHANGELOG.md)

## From source

```sh
git clone https://github.com/michael-berardi/steak-pi.git
cd steak-pi
npm ci --ignore-scripts
npm run verify
```

`verify` runs TypeScript checks, commit-identity checks, the full test suite and
isolated TUI tests (which require tmux and Python 3).
No runtime npm dependencies beyond Pi peers. See [CONTRIBUTING.md](CONTRIBUTING.md).
[MIT license](LICENSE).

---

**Works well with** [UltraCompress](https://github.com/michael-berardi/ultracompress) (local compaction) · [UltraPlan](https://github.com/michael-berardi/ultraplan) (phased task files) · [ParetoBench](https://github.com/michael-berardi/paretobench) (harness benchmarks) · [All projects →](https://github.com/michael-berardi)

Part of [Pareto Cybernetics](https://paretocybernetics.com/projects/steak-pi/): free, private, open-source tools for working with AI agents.
