# Steak Pi guide

The details behind the [README](../README.md).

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
See [worker setup and trust boundaries](REFERENCE.md#subagents-usap) and
[model routing](MODEL-ROUTING.md). No fallback chain ships with the package.

Local compaction requires [UltraCompress](https://github.com/michael-berardi/ultracompress)
on PATH; without it, Pi's built-in compaction remains available.
See [compaction settings](COMPACTION.md) and
[snapshot retention](../extensions/ultracompress/README.md).

## Local models

Slot any GGUF into Pi as `local/<id>`: `steak-pi local add <file.gguf | owner/repo:quant>` reads the header, sizes the
context to this machine (one slot, flash attention, q8_0 KV cache, 6 GiB of RAM kept free) and writes one `local`
provider to `models.json`. Then `pi --model local/<id>`: `llama-server` starts on demand, is held only while a prompt runs, and stops after 10 minutes with no run.
It refuses, naming the cause, when memory is short, the disk is above 90% or another model server runs. No model ships
with Steak Pi; workers use `ensure`/`release`. When a model has an adapter trained for this agent on exactly that model, local mode finds it, asks once to trust its publisher, downloads it pinned and checked, and applies it; nothing is bundled. Details: [docs/LOCAL-MODELS.md](LOCAL-MODELS.md).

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
Details: [docs/updates.md](updates.md).

## From source

```sh
git clone https://github.com/michael-berardi/steak-pi.git
cd steak-pi
npm ci --ignore-scripts
npm run verify
```

`verify` runs TypeScript checks, commit-identity checks, the full test suite and
isolated TUI tests (which require tmux and Python 3).
No runtime npm dependencies beyond Pi peers. See [CONTRIBUTING.md](../CONTRIBUTING.md).
[MIT license](../LICENSE).

**Works well with** [UltraCompress](https://github.com/michael-berardi/ultracompress) (local compaction) · [UltraPlan](https://github.com/michael-berardi/ultraplan) (phased task files) · [ParetoBench](https://github.com/michael-berardi/paretobench) (harness benchmarks) · [All projects →](https://github.com/michael-berardi)

Part of [Pareto Cybernetics](https://paretocybernetics.com/projects/steak-pi/): free, private, open-source tools for working with AI agents.
