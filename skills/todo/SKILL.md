---
name: todo
description: Use when the operator asks for explicit task tracking, or when a todo plan is already active in this session. Record verified starts, completions, and blockers in the native `todo` tool instead of narrating progress.
---

# Todo maintenance

The `todo` tool is the only checklist. When a plan is active, keep it true
while you work — the pinned panel and the tool result must never disagree.

## Contract

- One update per real state change. Never re-mark or re-view the same step.
- `op:"start"` an item before you work on it.
- `op:"done"` only after you verified the result yourself. Tool activity, file
  edits, and passing tests never mark an item by themselves.
- `op:"block"` with a concrete external reason (e.g. 2FA, credential, approval,
  payment, sign-off) only when you cannot proceed yourself; internal issues
  still count as open work. `op:"unblock"` returns a `blocked` task to `pending`
  before retrying.
- Do not move to a later phase while an earlier item is unfinished.
- Before your final response, `op:"view"` once and reconcile every item.
  Report unfinished or blocked items as such; never imply success.

## Operations

`init` (full phased plan), `start`, `done`, `drop`/`rm` (aliases to remove),
`block`, `unblock`, `append`, `view`.

- `init` requires unique non-empty phase and task names across the plan.
  Re-running `init` with an identical list (same phases and items, same order)
  keeps the recorded progress; a different list replaces the plan.
- Single `done`/`drop`/`rm` accept `task` (content or unique prefix) or `phase`;
  `start`/`block`/`unblock` target tasks only; `append` requires `phase` and
  non-empty `items`.
- Bulk `start|done|drop|block|unblock|rm` take `items` (ordered, atomic) with no
  `task` or `phase`. If any target is unknown, ambiguous, or invalid (e.g.
  `unblock` on a non-blocked item), the whole batch fails and nothing is written.
- Failures name the cause and known labels; use one of those labels.

## State

The plan is private to one native session (`<cwd>/.steak-pi/todo/<namespace>/`
with `todo.json` and `TODO.md`). It survives session reload, tree navigation,
and compaction, is never inherited across forks, and stays isolated when
multiple terminals share a working directory.
