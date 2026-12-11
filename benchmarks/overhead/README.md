# Harness overhead benchmark

Measures what the harness itself costs, with the model taken out of the
picture: startup, peak memory, per-request prompt size, and USAP fan-out
orchestration. A scripted OpenAI-compatible endpoint (`mock-model.py`) plays a
fixed plan per fixture, so every arm makes the same tool calls and the same
number of model requests. Nothing leaves the machine.

```sh
python3 benchmarks/overhead/run.py --n 5 \
  stock=stock v060=/path/to/steak-pi-0.6.0 v070=. v070run=.+run
```

`stock` runs Pi with no extensions. A path loads that Steak Pi package root
(all extensions, UltraCompress, skill-catalog-lite, skills). `+run` applies
the `steak-pi run` Node defaults. `+lean` leaves out the dispatch and todo
tools (`--exclude-tools ultraterm_subagents,todo`) and skips the fanout case.
Each row also records the first request's system-prompt and tool-schema bytes. `PI_BIN` selects the host Pi (default:
`./node_modules/.bin/pi`); `MOCK_PORT` the local port.

`adaptive.py` checks the adaptive tool loadout (docs/ADAPTIVE-TOOLS.md) against the scripted model: first-request size
of a one-shot run, hosted sessions unchanged, the prompt, call-count and loader triggers, explicit flags, the opt-out. It
exits 1 on any failed check; `mock-model.py` plans `steps:N` (N serial bash calls) and `loader:` (call `load_tools`).

Cases: `direct` (one file), `modules` (four files), `gate` (eight files,
inline), `fanout` (eight files through one `ultraterm_subagents` dispatch,
eight workers). A run passes when Pi exits 0 and every expected file exists.

Idle multi-session memory uses PSS, following jcode's
`scripts/bench_memory_cli.py`: N interactive TUI sessions in pseudo-terminals,
summed `Pss` from `/proc/<pid>/smaps_rollup` over each process tree.

## Steak Pi 0.50.2 on Pi 1.0.4 (macOS)

December 11, 2026, Apple silicon, macOS. Scripted local fixtures (`mock-model.py`), Pi 1.0.4 for stock Pi, the 0.50.2
source as the package, with the `steak-pi run` Node defaults (`+run`) and the lean arm (`+lean`). Medians of five; all
75 of 75 synthetic runs passed. This measures local harness overhead, not provider inference or model quality.
The fan-out case needed a fix to the scripted wave: dispatches that pin a model now require a `routeReason`, which the
mock did not send, so every fan-out run failed until `mock-model.py` supplied one.

```sh
python3 benchmarks/overhead/run.py --n 5 stock=stock cur=. run=.+run lean=.+lean
```

| Case: wall / peak RSS | Stock Pi | 0.50.2 | 0.50.2 via `steak-pi run` | 0.50.2 `+lean` |
| --- | ---: | ---: | ---: | ---: |
| direct | 0.286 s / 105.7 MB | 0.596 s / 172.3 MB | 0.678 s / 147.1 MB | 0.593 s / 172.1 MB |
| modules | 0.264 s / 120.0 MB | 0.57 s / 172.4 MB | 0.551 s / 132.2 MB | 0.58 s / 172.5 MB |
| gate | 0.258 s / 120.0 MB | 0.598 s / 157.0 MB | 0.664 s / 144.8 MB | 0.592 s / 159.9 MB |
| fanout | 0.288 s / 120.1 MB | 1.797 s / 234.5 MB | 1.807 s / 195.6 MB | n/a |

| One-shot edit (`direct`) | Stock Pi | 0.50.2 | 0.50.2 `+lean` |
| --- | ---: | ---: | ---: |
| Tools on the first request | 4 | 5 | 5 |
| First request, bytes | 6,117 | 8,098 | 10,557 |
| of which system prompt | 3,010 | 4,793 | 5,097 |
| of which tool schemas | 2,956 | 3,169 | 5,479 |
| All requests of the run, bytes | 12,523 | 16,485 | 21,403 |

Request bytes are exact and repeatable; wall times on a shared machine are indicative. The first request is now
8,098 bytes against stock Pi's 6,117 (adaptive tool loadout), down from 23,005 bytes on 0.27.3.

## Lean one-shot arm, Steak Pi 0.27.3 on Pi 1.0.4 (macOS)

November 11, 2026, Apple silicon, macOS. `+lean` runs the package without the dispatch and todo tools
(`--exclude-tools ultraterm_subagents,todo`); the fanout case does not apply to it. Arms: stock Pi, the 0.27.3
source before the skill-visibility change, the current source, and the current source run lean. Medians of five;
all 75 synthetic runs passed. Two things were checked: the default arm is unchanged against the previous source
(tool schemas byte-identical at 12,352 bytes; first request 23,014 and 23,005 bytes, the 9 bytes being the length of
the package path), and the lean arm's first request is close to stock Pi's (7,036 against 6,114 bytes, 1.15 times).
These checks were set down with the results, not before them.

```sh
python3 benchmarks/overhead/run.py --n 5 stock=stock main=/path/to/previous-source cur=. lean=.+lean
```

| One-shot edit (`direct`) | Stock Pi | 0.27.3 before | Current | Current `+lean` |
| --- | ---: | ---: | ---: | ---: |
| Tools on the first request | 4 | 6 | 6 | 4 |
| First request, bytes | 6,114 | 23,014 | 23,005 | 7,036 |
| of which system prompt | 3,007 | 10,840 | 10,831 | 3,932 |
| of which tool schemas | 2,956 | 12,352 | 12,352 | 2,956 |
| All requests of the run, bytes | 12,517 | 46,317 | 46,299 | 14,361 |
| Wall time | 0.32 s | 0.88 s | 0.84 s | 0.63 s |

Request bytes are exact and repeatable; wall times on a shared machine are indicative. This measures what is sent,
not what a task costs: a lean session cannot delegate, so compare cost and correctness on real tasks before using it
for anything but bounded one-shot work.

## Steak Pi 0.12.1 on Pi 1.0.4 (macOS)

October 28, 2026, Apple silicon, macOS. Same scripted local fixtures and
Pi 1.0.4 dependency tree for stock, the published 0.12.0 source, 0.12.1 and
launcher mode. Medians of five; all 80 synthetic runs passed. The predeclared
gate required correct output and every current median within 20% of baseline;
it passed (largest increase including launcher mode: 10.9%). This measures
local harness overhead, not provider inference, model quality or hardware input.

| Case: wall / peak RSS | Stock Pi | 0.12.0 | 0.12.1 | 0.12.1 via `steak-pi run` |
| --- | ---: | ---: | ---: | ---: |
| direct | 0.202 s / 118.2 MiB | 0.402 s / 164.3 MiB | 0.384 s / 164.2 MiB | 0.376 s / 122.1 MiB |
| modules | 0.219 s / 131.0 MiB | 0.377 s / 163.6 MiB | 0.360 s / 149.0 MiB | 0.418 s / 136.6 MiB |
| gate | 0.234 s / 130.9 MiB | 0.426 s / 164.0 MiB | 0.403 s / 164.2 MiB | 0.407 s / 123.8 MiB |
| fanout | no subagents | 1.191 s / 220.9 MiB | 1.269 s / 220.1 MiB | 1.297 s / 193.3 MiB |

Stock completes the eight-file fixture without workers; its timing is not an
orchestration comparison. RSS is platform `getrusage`, not PSS.

## Steak Pi 0.11.7 on Pi 1.0.4 (macOS)

October 24, 2026, Apple silicon, macOS. Same scripted local fixtures and
Pi 1.0.4 dependency tree for stock Pi, the 0.11.6 release source, 0.11.7 and
its launcher mode. Medians of five; all 80 synthetic runs passed. Every
current-release median wall time stayed within 20% of 0.11.6 (largest
increase: 11.8%). No provider inference or hardware input is tested.

| Case: wall / peak RSS | Stock Pi | 0.11.6 | 0.11.7 | 0.11.7 via `steak-pi run` |
| --- | ---: | ---: | ---: | ---: |
| direct | 0.217 s / 130.3 MiB | 0.365 s / 161.4 MiB | 0.340 s / 161.4 MiB | 0.373 s / 134.4 MiB |
| modules | 0.215 s / 131.2 MiB | 0.366 s / 162.1 MiB | 0.364 s / 161.5 MiB | 0.374 s / 134.5 MiB |
| gate | 0.198 s / 131.3 MiB | 0.363 s / 146.9 MiB | 0.357 s / 161.4 MiB | 0.406 s / 134.7 MiB |
| fanout | no subagents | 1.134 s / 215.9 MiB | 1.141 s / 216.3 MiB | 1.245 s / 190.4 MiB |

Stock Pi passes the eight-file fixture without workers; its timing is not an
orchestration comparison. Peak RSS is the platform's `getrusage` value
converted to MiB, not PSS. These fixtures measure harness overhead, not
snapshot cleanup throughput or model quality.

## Steak Pi 0.11.6 on Pi 1.0.4 (macOS)

October 24, 2026, Apple silicon, macOS, Node 22.22.2. Same scripted local
fixtures and Pi 1.0.4 host dependency tree for stock Pi, the v0.11.5 source
archive, 0.11.6 and its launcher mode. Medians of five; all 80 synthetic runs
passed. Every current-release median wall time stayed within 20% of 0.11.5
(largest increase: 13.8%). No provider inference or hardware input is tested.

| Case: wall / peak RSS | Stock Pi | 0.11.5 | 0.11.6 | 0.11.6 via `steak-pi run` |
| --- | ---: | ---: | ---: | ---: |
| direct | 0.193 s / 130.8 MiB | 0.292 s / 146.6 MiB | 0.327 s / 161.2 MiB | 0.319 s / 133.8 MiB |
| modules | 0.200 s / 131.0 MiB | 0.321 s / 161.4 MiB | 0.316 s / 161.3 MiB | 0.335 s / 133.8 MiB |
| gate | 0.194 s / 130.6 MiB | 0.298 s / 147.1 MiB | 0.300 s / 161.3 MiB | 0.339 s / 134.6 MiB |
| fanout | no subagents | 1.102 s / 216.1 MiB | 1.055 s / 216.4 MiB | 1.125 s / 190.2 MiB |

Stock Pi passes the eight-file fixture without workers; its timing is not an
orchestration comparison. Peak RSS is the platform's `getrusage` value converted
to MiB, not PSS. The initial baseline attempt lacked peer dependency resolution
and was discarded; the table is from a complete repeat of all four arms.

## Steak Pi 0.10.3 on Pi 1.0.4 (macOS)

October 20, 2026, Apple silicon, macOS. Same scripted local fixtures and host for
stock Pi, the public 0.10.2 archive, 0.10.3 and its launcher mode. Medians of five;
all 80 runs passed. No current-release median wall time regressed by 20% against
0.10.2. This measures harness overhead, not model quality.

| Case: wall / peak RSS | Stock Pi | 0.10.2 | 0.10.3 | 0.10.3 via `steak-pi run` |
| --- | ---: | ---: | ---: | ---: |
| direct | 0.291 s / 121.9 MiB | 0.430 s / 149.9 MiB | 0.417 s / 150.2 MiB | 0.429 s / 122.8 MiB |
| modules | 0.288 s / 121.7 MiB | 0.419 s / 150.4 MiB | 0.430 s / 150.2 MiB | 0.437 s / 122.9 MiB |
| gate | 0.283 s / 121.7 MiB | 0.435 s / 150.5 MiB | 0.408 s / 150.2 MiB | 0.398 s / 122.7 MiB |
| fanout | no subagents | 1.241 s / 202.6 MiB | 1.251 s / 195.6 MiB | 1.262 s / 160.9 MiB |

Stock Pi passes the eight-file fixture without workers; its timing is not an
orchestration comparison. Peak RSS is converted from the platform's native
`getrusage` units to MiB and is not PSS.

## Steak Pi 0.10.2 on Pi 1.0.4 (macOS)

October 20, 2026, Apple silicon, macOS. Scripted local provider, medians of five
runs per cell; all 80 fixture runs passed. The previous release was the public
0.10.1 archive. The same inputs and host were used for all four arms.

| Case: wall / peak RSS | Stock Pi | 0.10.1 | 0.10.2 | 0.10.2 via `steak-pi run` |
| --- | ---: | ---: | ---: | ---: |
| direct | 0.369 s / 107.8 MiB | 0.577 s / 150.2 MiB | 0.520 s / 150.1 MiB | 0.493 s / 122.5 MiB |
| modules | 0.279 s / 108.7 MiB | 0.447 s / 149.9 MiB | 0.451 s / 150.1 MiB | 0.444 s / 109.8 MiB |
| gate | 0.286 s / 109.2 MiB | 0.447 s / 136.6 MiB | 0.435 s / 150.2 MiB | 0.431 s / 123.0 MiB |
| fanout | no subagents | 1.487 s / 203.0 MiB | 1.273 s / 197.8 MiB | 1.402 s / 161.4 MiB |

Stock Pi passes the fanout fixture by writing the files without USAP; that arm
is not a parallel-worker timing comparison. All four current-release median
wall times stayed within 20% of 0.10.1. Peak RSS uses the platform's native
`getrusage` units converted to MiB (bytes on macOS, KiB on Linux); it is not PSS.
Timings measure harness overhead, not model quality or internet latency.

## Results — September 24, 2026

Pi 0.86.0, Node 22.22, Linux x86-64, 4 vCPU. Medians of 5 runs per cell; the
host Pi and the package's own Pi peer were separate installs, as with
`pi install git:...`.

| Case | Stock Pi | Steak Pi 0.6.0 | 0.7.0 | 0.7.0 via `steak-pi run` |
| --- | ---: | ---: | ---: | ---: |
| direct: wall / peak RSS | 0.64 s / 117 MB | 0.99 s / 148 MB | 0.77 s / 118 MB | 0.72 s / 100 MB |
| modules | 0.65 s / 116 MB | 1.00 s / 148 MB | 0.78 s / 118 MB | 0.68 s / 100 MB |
| gate | 0.66 s / 116 MB | 0.98 s / 137 MB | 0.83 s / 118 MB | 0.70 s / 100 MB |
| fanout (8 workers) | n/a | 3.24 s / 223 MB | 1.22 s / 153 MB | 1.13 s / 125 MB |
| first request bytes | 6,132 | 17,453 | 12,560 | 12,564 |
| tools on first request | 4 | 9 | 6 | 6 |
| pass | 20/20 | 20/20 | 20/20 | 20/20 |

Idle TUI PSS:

| Sessions | Stock Pi | Steak Pi 0.6.0 | 0.7.0 |
| ---: | ---: | ---: | ---: |
| 1 | 116 MB | 150 MB | 113 MB |
| 10 | 618 MB | 879 MB | 559 MB |

With `steak-pi run`: 113 MB for one session, 548 MB for ten. The defaults
matter most under load (fan-out peak 153 -> 125 MB).

Reference point: jcode v0.88 (Rust, one daemon hosting all sessions) measured
115 MB for one session and 159 MB for ten under the same PSS method. Past one
session that gap is architectural: every Pi session is its own Node process.

Limits: a scripted model measures harness overhead only, not model quality or
provider latency. Timings include process start and exit.

## Steak Pi 0.8.1 on Pi 0.87.1 (macOS)

September 24, 2026, Apple silicon, macOS, Pi 0.87.1 as host. Medians of 5 per
cell; every run passed. Peak memory here is `getrusage` peak RSS of the process
tree (macOS reports bytes; the table is converted to MB), not Linux PSS, so it
is not directly comparable with the tables above.

| Case | Stock Pi | 0.8.1 | 0.8.1 via `steak-pi run` |
| --- | ---: | ---: | ---: |
| Direct edit: wall | 0.32 s | 0.52 s | 0.47 s |
| Direct edit: peak RSS | 113 MB | 154 MB | 112 MB |
| Four modules: wall | 0.35 s | 0.49 s | 0.52 s |
| Eight-worker fan-out: wall | no subagents | 1.43 s | 1.69 s |
| First request | 8.8 KB | 16.2 KB | 16.2 KB |

0.8.1 keeps the registry guard on every provider (see the changelog), which
accounts for part of the plain-launch memory difference from 0.7.0.

Open item: on macOS the fan-out peak RSS is about 762 MB with or without
host-bundle reuse (`STEAK_PI_WORKER_SDK=unbundled`), so it is dominated by
something other than worker code. It is not reported as a result until the
source is identified.

Since 0.8.1 the mock model names its route (`mock/mock-coder`) for the fan-out
dispatch: on the 0.8 line an unconfigured parent resolves the subscription
worker chain, which correctly fails closed without credentials.

