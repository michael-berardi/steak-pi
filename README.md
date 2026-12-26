# Steak Pi

Run Pi for 34% less than Claude Code on Sonnet and 46% less on Haiku. Both agents solved every short benchmark run.

**On harder Sonnet tasks, Steak Pi matched Claude Code’s 30/30 result at 20% lower cost and a median of 42 seconds instead of 50.**

[Website](https://paretocybernetics.com/projects/steak-pi/) · [Benchmarks](https://github.com/michael-berardi/paretobench/blob/main/docs/RESULTS.md) · [Guide](docs/guide.md) · [Reference](docs/REFERENCE.md) · [Releases](https://github.com/michael-berardi/steak-pi/releases) · [Changelog](CHANGELOG.md)

![Steak Pi status band on one line in a dark terminal](docs/assets/status-wide-dark.png)

## Measured against Claude Code

ParetoBench, December 23, 2026. Claude Code 2.1.357 is the stock comparison; lower cost is better.

| Model and tasks | Claude Code: solved, cost, time | Steak Pi: solved, cost, time | Steak Pi cost |
|---|---|---|---|
| Sonnet 5.6, 20 short tasks × 3 | 60/60, $0.0256, 6.5 s | 60/60, $0.0168, 10.3 s | 0.66× |
| Haiku 5.5, 20 short tasks × 3 | 60/60, $0.0026, 7.8 s | 60/60, $0.0014, 11.3 s | 0.54× |
| Sonnet 5.6, 15 hard tasks × 2 | 30/30, $0.1544, 50 s | 30/30, $0.1239, 42 s | 0.80× |

Cost is per run at list token prices, and time is the median. Short runs used Steak Pi 0.54.9 and the hard run 0.54.7, on one Mac. We make ParetoBench and Steak Pi, so [check the raw rows](https://github.com/michael-berardi/paretobench/tree/main/benchmarks).

## Why Steak Pi

Steak Pi gives the [Pi coding agent](https://pi.dev) parallel helpers for larger changes and long sessions. Big jobs fail in familiar ways: the agent loses the plan, breaks something it never looked at, or stops early and calls it done. Steak Pi keeps the plan on screen, runs your tests after each change and asks the agent to finish.

You keep Pi's editor, your models and your logins. Steak Pi never chooses a model or a paid service for you.

## Install

On macOS and Linux:

```sh
curl -fsSL https://github.com/michael-berardi/steak-pi/releases/latest/download/install.sh | sh
```

On Windows, install [Git for Windows](https://git-scm.com/download/win), then run this in PowerShell:

```powershell
irm https://github.com/michael-berardi/steak-pi/releases/latest/download/install.ps1 | iex
```

The installer adds Node.js and Pi if you do not have them. If you already have Pi 0.87 or newer, you can add Steak Pi to it instead:

```sh
pi install git:github.com/michael-berardi/steak-pi@v0.55.0
```

[More about installing and removing it](docs/INSTALL.md)

## First use

Open a project you trust and run:

```sh
steak-pi run
```

If you added it to your own Pi, run `pi` instead. Sign in with `/login`, choose a model with `/model`, and ask for something small, such as "Read this project's README and tell me how to run its tests." The agent reads the file and answers with your test command.

## What you can do

- **Run helpers in parallel.** Split a job between several agents, each with its own files. [Set up helpers](docs/REFERENCE.md#subagents-usap)
- **Catch breakage immediately.** Your test command runs after a change and the agent sees what failed. You choose the command. [Set up checks](docs/guide.md#what-you-get)
- **Watch the plan.** Tasks stay on screen and are saved with the session. An agent that stops early is asked to finish.
- **Work longer.** With [UltraCompress](https://github.com/michael-berardi/ultracompress), old messages are shortened on your computer before any model is asked to. [Settings](docs/COMPACTION.md)
- **Protect files.** The write tool overwrites a file only after the agent has read or edited it.
- **Use local models.** Point Steak Pi at a model file and it starts and stops the server for you. [Local models](docs/LOCAL-MODELS.md)

## Compatibility and limitations

- Runs on macOS, Linux and Windows with Git for Windows, using Pi 0.87 or newer.
- On short Claude tasks, Steak Pi's median time was 1.37× to 1.48× that of Claude Code.
- On the hard set with Haiku 5.5, Steak Pi solved 26 of 30 and Claude Code 29 of 30.
- These are small coding tasks; they do not measure work on a large project.
- Agents run commands with your permissions. A helper's own files keep work tidy but do not sandbox it. Use projects you trust and read [Security](SECURITY.md).

## Privacy

- Steak Pi has no telemetry, analytics or crash reports. It also turns off Pi's own install report; if you start `pi` yourself, set `PI_TELEMETRY=0`.
- Your prompts and files go to the model provider you choose.
- When you start a session, it checks for a new version anonymously, at most once a day. Set `STEAK_PI_NO_UPDATE_CHECK=1` to turn it off.
- Sessions, models and logs stay on your computer.
- [PRIVACY.md](PRIVACY.md) lists every file and how to delete it.

## License

[MIT](LICENSE). To work on Steak Pi, see [Contributing](CONTRIBUTING.md).

Part of [Pareto Cybernetics](https://paretocybernetics.com/projects/steak-pi/).
