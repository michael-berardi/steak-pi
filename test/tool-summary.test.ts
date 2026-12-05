import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  extractErrorLine,
  formatShortPath,
  isReadOnlyBashCommand,
  middleTruncatePath,
  parseDiffStats,
  sanitizeInline,
  summarizeToolStep,
  unwrapShellCommand,
} from "../src/tui/tool-summary.ts";

describe("tool-summary", () => {
  it("middle-truncates long paths while preserving the filename", () => {
    const short = middleTruncatePath("src/components/deeply/nested/directory/tool-collapse.ts", 28);
    expect(visibleWidth(short)).toBeLessThanOrEqual(28);
    expect(short).toContain("tool-collapse.ts");
    expect(short).toContain("…");
  });

  it("formats paths relative to cwd cleanly", () => {
    expect(formatShortPath("/workspace/repo/src/index.ts", "/workspace/repo")).toBe("src/index.ts");
    expect(formatShortPath("/workspace/repo", "/workspace/repo")).toBe(".");
  });

  it("parses edit diff stats accurately and ignores headers", () => {
    const diff = [
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -10,4 +10,5 @@",
      " 10 unchanged",
      "-11 old line",
      "-12 old line 2",
      "+11 new line 1",
      "+12 new line 2",
      "+13 new line 3",
    ].join("\n");
    expect(parseDiffStats(diff)).toEqual({ added: 3, removed: 2 });
  });

  it("strips shell boilerplate, collapses heredocs and inline scripts", () => {
    const wrapped = unwrapShellCommand("set -euo pipefail; cd /tmp/work && npm test\necho done");
    expect(wrapped.head).toBe("npm test");
    expect(wrapped.extraLines).toBe(1);

    const heredoc = unwrapShellCommand("cat <<'EOF' > src/web-fetch.ts\nline1\nline2\nEOF");
    expect(heredoc.head).toBe("write src/web-fetch.ts");
    expect(heredoc.heredocTarget).toBe("src/web-fetch.ts");

    const py = unwrapShellCommand("python3 -c '\nimport json\nprint(1)\n'");
    expect(py.head).toContain("python3 script");
    expect(py.extraLines).toBeGreaterThan(0);
  });

  it("classifies read-only bash commands vs mutating commands", () => {
    expect(isReadOnlyBashCommand("git status -sb")).toBe(true);
    expect(isReadOnlyBashCommand("git -C ~/dev/repo log -n 10 --oneline")).toBe(true);
    expect(isReadOnlyBashCommand("rg -n foo src/ | head -n 20")).toBe(true);
    expect(isReadOnlyBashCommand("sed -n '1,40p' src/a.ts")).toBe(true);
    expect(isReadOnlyBashCommand("ls -la src 2>&1")).toBe(true);

    expect(isReadOnlyBashCommand("sed -i '' 's/a/b/' src/a.ts")).toBe(false);
    expect(isReadOnlyBashCommand("npm test")).toBe(false);
    expect(isReadOnlyBashCommand("git commit -m 'msg'")).toBe(false);
    expect(isReadOnlyBashCommand("echo hi > out.txt")).toBe(false);
    expect(isReadOnlyBashCommand("cat <<'EOF' > out.txt\nhi\nEOF")).toBe(false);
  });

  it("treats grep/rg exit-1 with empty output as no-match, not failure", () => {
    const res = summarizeToolStep({
      toolName: "bash",
      args: { command: "rg -n nonexistent src/" },
      result: { content: [{ type: "text", text: "Command exited with code 1" }] },
      isError: true,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(res.isFailure).toBe(false);
    expect(res.outcome).toBe("no matches");
    expect(res.category).toBe("explore");
  });

  it("extracts git commits, pushes, test pass counts, and priority error lines", () => {
    const commit = summarizeToolStep({
      toolName: "bash",
      args: { command: "git commit -m 'fix'" },
      result: { content: [{ type: "text", text: "[main a1b2c3d] fix\n 2 files changed" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(commit.gitMilestone).toBe("committed a1b2c3d");

    const push = summarizeToolStep({
      toolName: "bash",
      args: { command: "git push origin main" },
      result: { content: [{ type: "text", text: "abc..def  main -> main" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(push.gitMilestone).toBe("pushed main");

    const vitest = summarizeToolStep({
      toolName: "bash",
      args: { command: "npx vitest run" },
      result: { content: [{ type: "text", text: " Test Files  4 passed (4)\n      Tests  42 passed (42)" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(vitest.outcome).toBe("42 passed");

    const fail = extractErrorLine("running...\nFAIL test/a.test.ts: expected 40 <= 38\nCommand exited with code 1");
    expect(fail).toBe("FAIL test/a.test.ts: expected 40 <= 38");
  });

  it("never counts a failed edit as a mutated file", () => {
    const failedEdit = summarizeToolStep({
      toolName: "edit",
      args: { path: "/repo/src/a.ts", oldText: "x", newText: "y" },
      result: { content: [{ type: "text", text: "Error: oldText not found" }], details: { diff: "+1 y\n-1 x" } },
      isError: true,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(failedEdit.mutatedFile).toBe(false);
    expect(failedEdit.isFailure).toBe(true);
    expect(failedEdit.diffAdded).toBe(0);
    expect(failedEdit.errorLine).toContain("oldText not found");
  });

  it("summarizes write, read (including SKILL.md), grep, find, ls, todo, and MCP tools", () => {
    const streamingWrite = summarizeToolStep({
      toolName: "write",
      args: { path: "/repo/src/big.ts", content: "a\nb\nc" },
      isError: false,
      argsComplete: false,
      cwd: "/repo",
    });
    expect(streamingWrite.activeVerb).toBe("Preparing write");
    expect(streamingWrite.linesWritten).toBe(0);

    const doneWrite = summarizeToolStep({
      toolName: "write",
      args: { path: "/repo/src/big.ts", content: "a\nb\nc\nd" },
      result: { content: [{ type: "text", text: "Wrote 4 lines" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(doneWrite.mutatedFile).toBe(true);
    expect(doneWrite.linesWritten).toBe(4);
    expect(doneWrite.outcome).toBe("4 lines");

    const skillRead = summarizeToolStep({
      toolName: "read",
      args: { path: "/skills/rusty-mirror/SKILL.md", offset: 1, limit: 40 },
      result: { content: [{ type: "text", text: "# Rusty Mirror" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(skillRead.target).toBe("skill rusty-mirror:1-40");

    const todo = summarizeToolStep({
      toolName: "todo",
      args: { op: "done", task: "Build core" },
      result: {
        content: [{ type: "text", text: "updated" }],
        details: {
          state: {
            phases: [
              {
                name: "Phase 1",
                items: [
                  { text: "Build core", status: "done" },
                  { text: "Write tests", status: "in_progress" },
                  { text: "Verify live", status: "pending" },
                ],
              },
            ],
          },
        },
      },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(todo.todo).toEqual({ done: 1, total: 3, blocked: 0, current: "Write tests" });
    expect(todo.target).toContain("1/3");

    const mcp = summarizeToolStep({
      toolName: "mcp__github__get_issue",
      args: { query: "compact tools" },
      result: { content: [{ type: "text", text: "Issue #42 open" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(mcp.category).toBe("mcp");
    expect(mcp.target).toBe("github·get_issue(compact tools)");
    expect(mcp.outcome).toBe("Issue #42 open");
  });

  it("strips ANSI escapes and bidi/control characters from untrusted text", () => {
    const clean = sanitizeInline("\x1b[31mred\x1b[0m\u202eevil\x07\nnext");
    expect(clean).toBe("red evil next");
  });

  it("handles quoted pipes in rg/grep and multiline shell preambles cleanly", () => {
    const multi = unwrapShellCommand("set -euo pipefail\ncd /tmp/work\ngit status -sb && git log -n 5 --oneline");
    expect(multi.head).toBe("git status -sb && git log -n 5 --oneline");
    expect(multi.extraLines).toBe(0);
    expect(isReadOnlyBashCommand("set -euo pipefail\ncd /tmp/work\ngit status -sb")).toBe(true);

    const quotedPipe = summarizeToolStep({
      toolName: "bash",
      args: { command: "rg -n 'TOCTOU|redirect' src/" },
      result: { content: [{ type: "text", text: "Command exited with code 1" }] },
      isError: true,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(quotedPipe.category).toBe("explore");
    expect(quotedPipe.isFailure).toBe(false);
    expect(quotedPipe.outcome).toBe("no matches");

    expect(extractErrorLine("1704\nCommand exited with code 1")).toBe("Command exited with code 1");
    expect(extractErrorLine("A .cargo/config.toml\nM src/app.ts\nmissing expected token\nCommand exited with code 1")).toBe("missing expected token");
    const elided = middleTruncatePath("scripts/ut-coordinator-deferred-review-retention.test.py", 28);
    expect(elided.endsWith(".py")).toBe(true);
    expect(elided).toContain("…");
  });

  it("counts write lines without trailing-newline off-by-one, unwraps cat > file heredocs, and guards mutating find/git remote", () => {
    const written = summarizeToolStep({
      toolName: "write",
      args: { path: "/repo/src/new.ts", content: "// line\n".repeat(600) },
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(written.linesWritten).toBe(600);
    expect(written.outcome).toBe("600 lines");

    const heredoc = unwrapShellCommand("cat > config/settings.json <<'JSON'\n{\"a\": 1}\nJSON");
    expect(heredoc.head).toBe("write config/settings.json");

    expect(isReadOnlyBashCommand("find . -name '*.ts'")).toBe(true);
    expect(isReadOnlyBashCommand("find . -name '*.tmp' -delete")).toBe(false);
    expect(isReadOnlyBashCommand("find . -exec rm {} +")).toBe(false);
    expect(isReadOnlyBashCommand("git remote -v")).toBe(true);
    expect(isReadOnlyBashCommand("git remote add origin https://example.test/repo.git")).toBe(false);
  });

  it("handles H3/H4/M1/M10/L6/L7/L9: path resolution, empty results, notices, pipe grep, noisy bash tails, awk guard", () => {
    // H3: relative and absolute paths resolve to the same canonical filePath
    const relEdit = summarizeToolStep({
      toolName: "edit",
      args: { path: "src/web-fetch.ts" },
      result: { content: [{ type: "text", text: "ok" }], details: { diff: "+1 a\n-1 b" } },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    const absWrite = summarizeToolStep({
      toolName: "write",
      args: { path: "/repo/src/web-fetch.ts", content: "a\nb\n" },
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(relEdit.filePath).toBe("/repo/src/web-fetch.ts");
    expect(absWrite.filePath).toBe("/repo/src/web-fetch.ts");
    expect(relEdit.outcome).toBe("+1 -1");

    // H4: Pi empty markers and trailing limit notices never count as hits
    const emptyGrep = summarizeToolStep({
      toolName: "grep",
      args: { pattern: "missing" },
      result: { content: [{ type: "text", text: "No matches found" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(emptyGrep.outcome).toBe("no matches");

    const noticeGrep = summarizeToolStep({
      toolName: "grep",
      args: { pattern: "foo" },
      result: { content: [{ type: "text", text: "src/a.ts:10: foo()\nsrc/a.ts-11- context\nsrc/b.ts:4: foo\n\n[100 matches limit reached]" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(noticeGrep.outcome).toBe("2 matches");

    const emptyFind = summarizeToolStep({
      toolName: "find",
      args: { pattern: "*.nope" },
      result: { content: [{ type: "text", text: "No files found matching pattern" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(emptyFind.outcome).toBe("no files");

    const emptyLs = summarizeToolStep({
      toolName: "ls",
      args: { path: "empty" },
      result: { content: [{ type: "text", text: "(empty directory)" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(emptyLs.outcome).toBe("empty");

    // M1: double-underscore server names stay intact
    const mcp = summarizeToolStep({
      toolName: "mcp__my_server__create_issue",
      args: { title: "bug" },
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(mcp.target).toBe("my_server·create_issue(bug)");

    // L6: grep/rg piped to head under pipefail exiting 1 is no-match, not failure
    const pipedGrep = summarizeToolStep({
      toolName: "bash",
      args: { command: "set -o pipefail; rg -n missing src/ | head -n 20" },
      result: { content: [{ type: "text", text: "Command exited with code 1" }] },
      isError: true,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(pipedGrep.isFailure).toBe(false);
    expect(pipedGrep.outcome).toBe("no matches");

    // L7 + M10: strip noisy 2>&1 | tail -20, shorten heredoc target against cwd, use "(N more lines)"
    const noisy = summarizeToolStep({
      toolName: "bash",
      args: { command: "npm test 2>&1 | tail -20" },
      result: { content: [{ type: "text", text: "Tests 5 passed" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(noisy.target).toBe("npm test");

    const multiline = summarizeToolStep({
      toolName: "bash",
      args: { command: "npm test\necho done\necho ok" },
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(multiline.target).toContain("(2 more lines)");
    expect(multiline.target).not.toContain("(+2L)");

    const heredocAbs = unwrapShellCommand("cat <<'EOF' > /repo/src/x.ts\nhi\nEOF", "/repo");
    expect(heredocAbs.displayHead).toBe("write src/x.ts");

    // L9: awk with system() or file redirection is NOT read-only, while plain comparisons stay read-only
    expect(isReadOnlyBashCommand("awk '{print $1}' file.txt")).toBe(true);
    expect(isReadOnlyBashCommand("awk '$1 > 5 { print $2 }' file.txt")).toBe(true);
    expect(isReadOnlyBashCommand("awk 'BEGIN{system(\"rm -rf tmp\")}'")).toBe(false);
    expect(isReadOnlyBashCommand("awk '{print > \"out.txt\"}' in.txt")).toBe(false);
    expect(isReadOnlyBashCommand("awk '{print >> \"out.txt\"}' in.txt")).toBe(false);
    expect(isReadOnlyBashCommand("awk '{print | \"sh\"}' in.txt")).toBe(false);
  });
  it("extracts node --test TAP pass summaries (# pass N / # fail 0)", () => {
    const pass = summarizeToolStep({
      toolName: "bash",
      args: { command: "npm test" },
      result: { content: [{ type: "text", text: "TAP version 13\n# tests 4\n# pass 4\n# fail 0" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(pass.outcome).toBe("4 passed");
    expect(pass.isFailure).toBe(false);

    const fail = summarizeToolStep({
      toolName: "bash",
      args: { command: "npm test" },
      result: { content: [{ type: "text", text: "# tests 4\n# pass 3\n# fail 1" }] },
      isError: false,
      argsComplete: true,
      cwd: "/repo",
    });
    expect(fail.outcome).toBeUndefined();
  });


  it("a settled subagent run with a failed worker is a failure carrying the worker's own cause", () => {
    const run = { runId: "r1", state: "failed", tasks: [
      { taskId: "a", label: "Source review", state: "done" },
      { taskId: "b", label: "Verification", state: "failed", error: "Turn budget reached — partial work retained" },
    ] };
    const res = summarizeToolStep({ toolName: "ultraterm_subagents", args: {}, result: { content: [{ type: "text", text: "settled" }], details: { run } }, isError: false, argsComplete: true, cwd: "/repo" });
    expect(res.isFailure).toBe(true);
    expect(res.errorLine).toBe("Turn budget reached — partial work retained");
    expect(res.outcome).toBe("1 done · 1 failed");
    const ok = summarizeToolStep({ toolName: "ultraterm_subagents", args: {}, result: { content: [{ type: "text", text: "settled" }], details: { run: { ...run, state: "done", tasks: [run.tasks[0]] } } }, isError: false, argsComplete: true, cwd: "/repo" });
    expect(ok.isFailure).toBe(false);
  });
});
