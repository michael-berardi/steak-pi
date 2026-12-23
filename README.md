# Steak Pi

Steak Pi adds helpers, a visible plan and automatic checks to the [Pi coding agent](https://pi.dev). It is for larger changes and long sessions.

[Website](https://paretocybernetics.com/projects/steak-pi/) · [Reference](docs/REFERENCE.md) · [Releases](https://github.com/michael-berardi/steak-pi/releases) · [Changelog](CHANGELOG.md)

Big jobs tend to go wrong in the same ways: the agent loses the plan, breaks something it did not look at, or stops early and calls it done. Steak Pi keeps the plan on screen, can run your tests after each change, and asks the agent to finish what it started. On 20 small tasks, it also cost 32% less than Claude Code. [See the numbers](#measured)

You keep Pi's editor, your models and your logins. Steak Pi never chooses a model or a paid service for you.

<picture>
  <source media="(max-width: 700px)" srcset="docs/assets/status-compact-dark.png">
  <img src="docs/assets/status-wide-dark.png" alt="The Steak Pi status line in a Pi session: folder, model, context used, cache and cost">
</picture>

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
pi install git:github.com/michael-berardi/steak-pi@v0.54.6
```

[More about installing and removing it](docs/INSTALL.md)

## First use

Open a project you trust and run:

```sh
steak-pi run
```

If you added it to your own Pi, run `pi` instead.

Sign in with `/login`, choose a model with `/model`, and ask for something small, such as "Read this project's README and tell me how to run its tests."

## What you get

- **Helpers.** Split a job between several agents, each with its own files. [Set up helpers](docs/REFERENCE.md#subagents-usap)
- **Checks after edits.** Steak Pi runs your test command after a change and shows the agent what failed. You choose the command. [Set up checks](docs/guide.md#what-you-get)
- **A plan you can see.** Tasks stay on screen and are saved with the session. If the agent stops early, it is asked to finish.
- **Longer sessions.** With [UltraCompress](https://github.com/michael-berardi/ultracompress), old messages are shortened on your computer first. A model does it only if that fails. [Settings](docs/COMPACTION.md)
- **Safer edits.** The agent has to read or edit a file before its write tool can overwrite it.
- **Local models.** Add a model file from your computer, and Steak Pi starts and stops it for you. [Local models](docs/LOCAL-MODELS.md)

## Measured

On 20 small coding tasks, run three times each on the same model, Steak Pi 0.54.4 cost 32% less than Claude Code. Both solved every task. Steak Pi took longer on these tasks.

Costs are list prices for the tokens used, and the tasks are too small to show how it does on a large project. [All results](https://github.com/michael-berardi/paretobench/blob/main/docs/RESULTS.md)

## Before you use it

Agents can run any command with your permissions. Giving a helper its own files keeps the work tidy, but it does not lock the helper in. Use projects you trust and read [Security](SECURITY.md).

## Privacy

- Steak Pi has no telemetry, analytics or crash reports. It also turns off Pi's own install report; if you start `pi` yourself, set `PI_TELEMETRY=0`.
- Your prompts and files go to the model provider you choose.
- When you start a session, it checks for a new version anonymously, at most once a day. Set `STEAK_PI_NO_UPDATE_CHECK=1` to turn it off.
- Sessions, models and logs stay on your computer.
- [PRIVACY.md](PRIVACY.md) lists every file and how to delete it.

## License

[MIT](LICENSE). To work on Steak Pi, see [Contributing](CONTRIBUTING.md).

Part of [Pareto Cybernetics](https://paretocybernetics.com/projects/steak-pi/).
