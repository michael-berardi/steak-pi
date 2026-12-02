#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SESSION="compact-smoke"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/steak-pi-compact-smoke.XXXXXX")"
printf 'TUI workspace: %s (new, disposable)\n' "$TMP"
TMUX_SOCKET="$TMP/tmux.sock"
SAFE_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

tmux_private() {
  env -i HOME="$TMP/home" PATH="$SAFE_PATH" TMPDIR="$TMP" \
    LANG="en_US.UTF-8" LC_ALL="en_US.UTF-8" \
    tmux -S "$TMUX_SOCKET" "$@"
}

SERVER_PID=""
SERVER_IDENTITY=""
SOCKET_IDENTITY=""
PANE_PIDS=()
PANE_STARTS=()
process_identity() { ps -p "$1" -o pid=,lstart=,comm= 2>/dev/null || true; }
socket_identity() { python3 -c 'import os,sys; s=os.lstat(sys.argv[1]); print(f"{s.st_dev}:{s.st_ino}")' "$TMUX_SOCKET" 2>/dev/null || true; }
record_ownership() {
  local pane
  if [[ -z "$SERVER_PID" ]]; then
    SERVER_PID="$(tmux_private display-message -p -t "$SESSION" '#{pid}')"
    SERVER_IDENTITY="$(process_identity "$SERVER_PID")"
    SOCKET_IDENTITY="$(socket_identity)"
  fi
  pane="$(tmux_private display-message -p -t "$SESSION" '#{pane_pid}')"
  PANE_PIDS+=("$pane")
  PANE_STARTS+=("$(ps -p "$pane" -o lstart=)")
}
wait_scale() {
  local pinned="${TUI_WAIT_SCALE:-}"
  if [[ "$pinned" =~ ^[1-8]$ ]]; then printf '%s\n' "$pinned"; return; fi
  local load cores
  load="$(LC_ALL=C uptime 2>/dev/null | sed -n 's/.*load average[s]*: *\([0-9.]*\).*/\1/p')"
  cores="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
  awk -v l="${load:-0}" -v c="${cores:-4}" 'BEGIN { s = int(l / (c > 0 ? c : 4) * 2 + 0.999); if (s < 1) s = 1; if (s > 8) s = 8; print s }'
}
WAIT_SCALE="$(wait_scale)"

cleanup() {
  local i alive=0
  if [[ -n "$SERVER_PID" && -n "$(process_identity "$SERVER_PID")" ]]; then
    if [[ "$(process_identity "$SERVER_PID")" != "$SERVER_IDENTITY" || "$(socket_identity)" != "$SOCKET_IDENTITY" ]]; then
      echo "TUI cleanup identity changed; preserving $TMP" >&2
      return 1
    fi
    tmux_private kill-server >/dev/null 2>&1 || true
  fi
  for ((_w = 0; _w < 30 * WAIT_SCALE; _w++)); do
    alive=0
    for ((i=0; i<${#PANE_PIDS[@]}; i++)); do
      if [[ "$(ps -p "${PANE_PIDS[$i]}" -o lstart= 2>/dev/null || true)" == "${PANE_STARTS[$i]}" ]]; then alive=1; fi
    done
    [[ "$alive" == 0 ]] && break
    sleep 0.1
  done
  if [[ "$alive" != 0 || ( -n "$SERVER_PID" && "$(process_identity "$SERVER_PID")" == "$SERVER_IDENTITY" ) ]]; then
    echo "TUI processes have not exited; preserving $TMP" >&2
    return 1
  fi
  rm -rf "$TMP"
  [[ ! -e "$TMP" ]] && echo "Compact tools smoke cleanup verified."
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

PI_EXECUTABLE="${PI_EXECUTABLE:-$ROOT/node_modules/.bin/pi}"
[[ -x "$PI_EXECUTABLE" ]]
mkdir -p "$TMP/home" "$TMP/config" "$TMP/sessions"

cat > "$TMP/config/settings.json" <<'JSON'
{
  "hideThinkingBlock": true,
  "quietStartup": true,
  "collapseChangelog": true,
  "theme": "steak"
}
JSON

# Generate a realistic multi-tool Pi 1.0.4 session fixture (12 tools + 6 Thinking turns + 600L write + failure/recovery).
node -e '
const fs = require("node:fs");
const [root, outFile] = process.argv.slice(1);
const now = Date.now();
let seq = 0, prevId = null;
const entries = [{ type: "session", version: 3, id: "compact-smoke-1", timestamp: new Date(now).toISOString(), cwd: root }];
const push = (obj) => { const id = `e${++seq}`; entries.push({ ...obj, id, parentId: prevId, timestamp: new Date(now + seq * 1000).toISOString() }); prevId = id; };
push({ type: "message", message: { role: "user", content: [{ type: "text", text: "Fix the redirect bug and run tests." }], timestamp: now } });
const addTurn = (thinking, calls) => {
  const content = [];
  if (thinking) content.push({ type: "thinking", thinking });
  for (const c of calls) content.push({ type: "toolCall", id: c.id, name: c.name, arguments: c.args });
  push({ type: "message", message: { role: "assistant", content, api: "anthropic-messages", provider: "anthropic", model: "demo-model", usage: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 550, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: now + seq * 1000 } });
  for (const c of calls) push({ type: "message", message: { role: "toolResult", toolCallId: c.id, toolName: c.name, content: [{ type: "text", text: c.output }], details: c.details || {}, isError: !!c.isError, timestamp: now + seq * 1000 } });
};
addTurn("Inspecting files", [
  { id: "c1", name: "ls", args: { path: "src" }, output: "a.ts\nb.ts\n" },
  { id: "c2", name: "read", args: { path: `${root}/src/tui/model.ts` }, output: "export const x = 1;\n".repeat(40) },
  { id: "c3", name: "grep", args: { pattern: "redirect", path: "src" }, output: "src/a.ts:10: redirect()" },
]);
addTurn("Checking git", [
  { id: "c4", name: "bash", args: { command: "set -euo pipefail\ncd /tmp\ngit status -sb" }, output: "## main" },
  { id: "c5", name: "bash", args: { command: "rg -n \x27foo|bar\x27 src/" }, output: "Command exited with code 1", isError: true },
]);
addTurn("Writing module", [
  { id: "c6", name: "write", args: { path: `${root}/src/web-fetch.ts`, content: "// line\n".repeat(600) }, output: "Wrote 600 lines" },
  { id: "c7", name: "edit", args: { path: `${root}/src/config.ts`, oldText: "a", newText: "b" }, output: "ok", details: { diff: "-1 a\n+1 b\n+2 c\n" } },
]);
addTurn("First test run", [
  { id: "c8", name: "bash", args: { command: "npm test" }, output: "FAIL test/a.test.ts: bad redirect\nCommand exited with code 1", isError: true },
]);
addTurn("Fixing and re-testing", [
  { id: "c9", name: "edit", args: { path: `${root}/src/web-fetch.ts`, oldText: "6", newText: "5" }, output: "ok", details: { diff: "-10 6\n+10 5\n" } },
  { id: "c10", name: "bash", args: { command: "npm test" }, output: " Test Files 4 passed (4)\n Tests 42 passed (42)" },
]);
addTurn("Committing", [
  { id: "c11", name: "todo", args: { op: "done", task: "Fix redirect" }, output: "ok", details: { state: { phases: [{ name: "P1", items: [{ text: "Fix redirect", status: "done" }, { text: "Verify", status: "in_progress" }] }] } } },
  { id: "c12", name: "bash", args: { command: "git commit -m \x27fix redirect\x27" }, output: "[main f4e3d2c] fix redirect" },
]);
push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "All done: 42 tests pass and f4e3d2c committed." }], api: "anthropic-messages", provider: "anthropic", model: "demo-model", usage: { input: 600, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 640, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: now + seq * 1000 } });
fs.writeFileSync(outFile, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
' "$ROOT" "$TMP/sessions/fixture.jsonl"

capture() {
  tmux_private capture-pane -p -S - -t "$SESSION:0.0"
}

wait_for() {
  local needle="$1"
  local limit=$((60 * WAIT_SCALE))
  for ((i = 0; i < limit; i++)); do
    if capture | grep -Fq "$needle"; then return 0; fi
    sleep 0.1
  done
  echo "Timed out waiting for: $needle" >&2
  capture >&2
  return 1
}

# Launch real Pi 1.0.4 in compact mode at 90x34.
tmux_private new-session -d -s "$SESSION" -x 90 -y 34 \
  "env PI_CODING_AGENT_DIR='$TMP/config' PI_OFFLINE=1 PI_TELEMETRY=0 STEAK_PI_NO_UPDATE_CHECK=1 '$PI_EXECUTABLE' --tui-mode regular --no-extensions -e '$ROOT' --session '$TMP/sessions/fixture.jsonl'"
record_ownership
wait_for "All done: 42 tests pass"
wait_for "STEAK PI"

COMPACT_TEXT="$(capture)"
COMPACT_LINES="$(printf '%s\n' "$COMPACT_TEXT" | awk 'NF' | wc -l | tr -d ' ')"
THINK_COUNT="$(printf '%s\n' "$COMPACT_TEXT" | awk '$0 ~ /^[[:space:]]*Thinking\.\.\.[[:space:]]*$/ { c++ } END { print c+0 }')"

printf 'Compact smoke: nonEmpty=%s, thinkingLines=%s\n' "$COMPACT_LINES" "$THINK_COUNT"
[[ "$THINK_COUNT" -eq 0 ]] || { echo "Expected 0 Thinking... lines in compact mode, found $THINK_COUNT" >&2; exit 1; }
printf '%s\n' "$COMPACT_TEXT" | grep -Fq "12 steps"
printf '%s\n' "$COMPACT_TEXT" | grep -Fq "committed f4e3d2c"
printf '%s\n' "$COMPACT_TEXT" | grep -Fq "42 passed"
! printf '%s\n' "$COMPACT_TEXT" | grep -Fq "590 more lines"

# Toggle ctrl+o expand and verify detail expands, then collapse back.
tmux_private send-keys -t "$SESSION:0.0" C-o
wait_for "Tool output: expanded"
EXPANDED_LINES="$(capture | awk 'NF' | wc -l | tr -d ' ')"
[[ "$EXPANDED_LINES" -gt "$COMPACT_LINES" ]] || { echo "Expected ctrl+o to expand ($EXPANDED_LINES <= $COMPACT_LINES)" >&2; exit 1; }

tmux_private send-keys -t "$SESSION:0.0" C-o
wait_for "Tool output: collapsed"

# Toggle /tools verbose and back to /tools compact.
tmux_private send-keys -t "$SESSION:0.0" "/tools verbose" Enter
wait_for "Tool display: verbose"
VERBOSE_LINES="$(capture | awk 'NF' | wc -l | tr -d ' ')"
[[ "$VERBOSE_LINES" -gt $((COMPACT_LINES + 20)) ]] || { echo "Expected /tools verbose to restore stock output ($VERBOSE_LINES vs $COMPACT_LINES)" >&2; exit 1; }

tmux_private send-keys -t "$SESSION:0.0" "/tools compact" Enter
wait_for "Tool display: compact"
BACK_LINES="$(capture | awk 'NF' | wc -l | tr -d ' ')"
[[ "$BACK_LINES" -lt "$VERBOSE_LINES" ]] || { echo "Expected /tools compact to collapse back ($BACK_LINES vs $VERBOSE_LINES)" >&2; exit 1; }


# Verify 120-column wide layout and 40-column narrow layout cleanly without overflow.
tmux_private resize-window -t "$SESSION:0" -x 120 -y 34
sleep 0.3
WIDE_TEXT="$(tmux_private capture-pane -p -t "$SESSION:0.0")"
printf '%s\n' "$WIDE_TEXT" | grep -Fq "12 steps"
# A resumed session has only finished bursts: none of them repeats the ctrl+o hint.
! printf '%s\n' "$WIDE_TEXT" | grep -Fq "ctrl+o" || { echo "Finished bursts must not show the ctrl+o hint" >&2; printf '%s\n' "$WIDE_TEXT" >&2; exit 1; }

tmux_private resize-window -t "$SESSION:0" -x 40 -y 34
sleep 0.3
NARROW_TEXT="$(tmux_private capture-pane -p -t "$SESSION:0.0")"
printf '%s\n' "$NARROW_TEXT" | grep -Fq "12 steps"

# Live click-expand and click-collapse in Pi's alternate-screen TUI (where mouse tracking is active).
tmux_private kill-session -t "$SESSION" >/dev/null 2>&1 || true
SERVER_PID=""
tmux_private new-session -d -s "$SESSION" -x 90 -y 34 \
  "env PI_CODING_AGENT_DIR='$TMP/config' PI_OFFLINE=1 PI_TELEMETRY=0 STEAK_PI_NO_UPDATE_CHECK=1 '$PI_EXECUTABLE' --tui-mode fullscreen --no-extensions -e '$ROOT' --session '$TMP/sessions/fixture.jsonl'"
record_ownership
wait_for "All done: 42 tests pass"
sleep 0.3

BURST_ROW="$(tmux_private capture-pane -p -t "$SESSION:0.0" | awk '/12 steps/ { print NR; exit }')"
[[ -n "$BURST_ROW" ]] || { echo "Could not locate burst row for click test" >&2; capture >&2; exit 1; }
tmux_private send-keys -t "$SESSION:0.0" -l "$(printf '\033[<0;5;%dM\033[<0;5;%dm' "$BURST_ROW" "$BURST_ROW")"
wait_for "click to collapse"
CLICK_LINES="$(capture | awk 'NF' | wc -l | tr -d ' ')"
[[ "$CLICK_LINES" -gt "$COMPACT_LINES" ]] || { echo "Expected live click to expand ($CLICK_LINES <= $COMPACT_LINES)" >&2; exit 1; }
tmux_private send-keys -t "$SESSION:0.0" -l "$(printf '\033[<0;5;%dM\033[<0;5;%dm' "$BURST_ROW" "$BURST_ROW")"
for ((i = 0; i < 40 * WAIT_SCALE; i++)); do
  if ! capture | grep -Fq "click to collapse"; then break; fi
  sleep 0.1
done
! capture | grep -Fq "click to collapse" || { echo "Expected second click to collapse burst" >&2; exit 1; }

# Click-to-expand in regular (main-screen) mode, the mode UltraTerm launches inside tmux.
tmux_private kill-session -t "$SESSION" >/dev/null 2>&1 || true
SERVER_PID=""
tmux_private new-session -d -s "$SESSION" -x 90 -y 34 \
  "env PI_CODING_AGENT_DIR='$TMP/config' PI_OFFLINE=1 PI_TELEMETRY=0 STEAK_PI_NO_UPDATE_CHECK=1 ULTRATERM_MOUSE_CLICKS=1 '$PI_EXECUTABLE' --tui-mode regular --no-extensions -e '$ROOT' --session '$TMP/sessions/fixture.jsonl'"
record_ownership
wait_for "All done: 42 tests pass"
sleep 0.5
[[ "$(tmux_private display -p -t "$SESSION:0.0" '#{mouse_standard_flag}#{mouse_sgr_flag}')" == "11" ]] || { echo "Expected regular mode to enable click reporting (1000+1006)" >&2; exit 1; }
FLAGS="$(tmux_private display -p -t "$SESSION:0.0" "#{mouse_all_flag}#{mouse_button_flag}")"; [[ "$FLAGS" == "00" ]] || { echo "Click reporting must not request motion or drag events (all/button=$FLAGS)" >&2; exit 1; }
REG_ROW="$(tmux_private capture-pane -p -t "$SESSION:0.0" | awk '/12 steps/ { print NR; exit }')"
[[ -n "$REG_ROW" ]] || { echo "Could not locate burst row for regular-mode click test" >&2; capture >&2; exit 1; }
tmux_private send-keys -t "$SESSION:0.0" -l "$(printf '\033[<0;5;%dM\033[<0;5;%dm' "$REG_ROW" "$REG_ROW")"
wait_for "click to collapse"
REG_ROW="$(tmux_private capture-pane -p -t "$SESSION:0.0" | awk '/click to collapse/ { print NR; exit }')"
tmux_private send-keys -t "$SESSION:0.0" -l "$(printf '\033[<0;5;%dM\033[<0;5;%dm' "$REG_ROW" "$REG_ROW")"
for ((i = 0; i < 40 * WAIT_SCALE; i++)); do
  if ! tmux_private capture-pane -p -t "$SESSION:0.0" | grep -Fq "click to collapse"; then break; fi
  sleep 0.1
done
! tmux_private capture-pane -p -t "$SESSION:0.0" | grep -Fq "click to collapse" || { echo "Expected second regular-mode click to collapse burst" >&2; exit 1; }
# No mouse report leaks into the editor as text.
! tmux_private capture-pane -p -t "$SESSION:0.0" | grep -Fq "[<0;" || { echo "Mouse report leaked into the editor" >&2; exit 1; }
# Without the host opt-in, regular mode leaves the mouse alone.
tmux_private kill-session -t "$SESSION" >/dev/null 2>&1 || true
SERVER_PID=""
tmux_private new-session -d -s "$SESSION" -x 90 -y 34 \
  "env PI_CODING_AGENT_DIR='$TMP/config' PI_OFFLINE=1 PI_TELEMETRY=0 STEAK_PI_NO_UPDATE_CHECK=1 '$PI_EXECUTABLE' --tui-mode regular --no-extensions -e '$ROOT' --session '$TMP/sessions/fixture.jsonl'"
record_ownership
wait_for "All done: 42 tests pass"
sleep 0.5
[[ "$(tmux_private display -p -t "$SESSION:0.0" '#{mouse_standard_flag}')" == "0" ]] || { echo "Regular mode must not enable mouse reporting without ULTRATERM_MOUSE_CLICKS" >&2; exit 1; }

echo "Compact tools live Pi 1.0.4 smoke passed (compact=$COMPACT_LINES, click=$CLICK_LINES, expanded=$EXPANDED_LINES, verbose=$VERBOSE_LINES, back=$BACK_LINES; 40/90/120 cols)."
