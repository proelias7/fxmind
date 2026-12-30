"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { runGateCli } = require("./gate-cli");
const promptContext = require("../prompt-context");

const CLI = path.join(__dirname, "..", "install.js");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-gate-")));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

function project(name) {
  const root = path.join(base, name);
  fs.mkdirSync(path.join(root, ".fxmind", "memory"), { recursive: true });
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, ".fxmind", "packs.json"), '{"packs":[]}');
  return root;
}

const cleanEnv = { ...process.env, FXMIND_SESSION_ID: "", FXMIND_GATE_WARN: "", FXMIND_AUTO_TASK: "", FXMIND_CLI: CLI };

function gate(cwd, ...args) {
  let stdout = "";
  let stderr = "";
  const code = runGateCli(args, { cwd, env: cleanEnv, stdout: (t) => { stdout += t; }, stderr: (t) => { stderr += t; } });
  return { code, stderr, json: stdout ? JSON.parse(stdout) : null };
}

/** The installed Claude hook's answer for an edit: the deny reason, or "" when allowed. */
function edit(root, file) {
  const run = spawnSync(process.execPath, [path.join(root, ".claude", "hooks", "claude-adapter.js"), "pre"], {
    cwd: root, encoding: "utf8", env: { ...cleanEnv, CLAUDE_PROJECT_DIR: root },
    input: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: path.join(root, file) }, session_id: "s1" }),
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout ? JSON.parse(run.stdout).hookSpecificOutput.permissionDecisionReason : "";
}

test("gates recorded in the terminal let the hook allow the edit, and C closes the task", () => {
  const root = project("flow");
  promptContext.installClaudePromptHook(root);
  assert.match(edit(root, "src/a.js"), /no fxmind MCP tools/);
  assert.equal(gate(root, "a", "--note", "scope").code, 0);
  assert.equal(gate(path.join(root, "src"), "b", "--note", "read").code, 0, "found from a subfolder");
  assert.equal(edit(root, "src/a.js"), "");
  const done = gate(root, "c", "--note", "checked");
  assert.equal(done.code, 0, done.stderr);
  assert.equal(done.json.gates.C.complete, true);
  assert.ok(done.json.learning.status);
});

test("the deny message carries a command that runs as written", () => {
  const root = project("message dir");
  promptContext.installClaudePromptHook(root);
  const reason = edit(root, "src/a.js");
  const command = /`(node "[^`]*" gate a --target "[^`]*" --note "[^`]*")`/.exec(reason);
  assert.ok(command, reason);
  assert.ok(!command[1].includes("\\"), "forward slashes only");
  const run = spawnSync(command[1].replace("<scope, done, checks>", "scope done checks"), { cwd: base, shell: true, encoding: "utf8", env: cleanEnv });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).gates.A.complete, true);
});

test("errors exit 1 with one line on stderr", () => {
  const root = project("errors");
  const cases = [
    [["b"], /requires Gate A/],
    [["v"], /Unknown gate command/],
    [["a", "--note"], /Missing value for --note/],
    [["a", "--nope"], /Unknown flag/],
    [["a", "--trivial"], /Unknown flag for gate a/],
    [["a", "--session", "abc"], /Invalid session id/],
    [["claim"], /at least one path/],
    [[], /Missing gate command/],
  ];
  gate(root, "start");
  for (const [args, message] of cases) {
    const run = gate(root, ...args);
    assert.equal(run.code, 1, args.join(" "));
    assert.match(run.stderr, message);
    assert.equal(run.stderr.trim().split("\n").length, 1);
  }
  assert.equal(runGateCli(["--help"], { cwd: root, stdout: () => {} }), 0);
});

test("a folder without fxmind is never written", () => {
  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);
  for (const args of [["a"], ["start", "--target", plain]]) {
    const run = gate(plain, ...args);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /[Nn]o(t an)? fxmind project/);
  }
  assert.deepEqual(fs.readdirSync(plain), []);
});

test("with two sessions the gates need --session, and claim frees the edit", () => {
  const root = project("parallel");
  promptContext.installClaudePromptHook(root);
  const one = gate(root, "start", "--note", "one").json.sessionId;
  const two = gate(root, "start", "--note", "two").json.sessionId;

  const unnamed = gate(root, "a");
  assert.equal(unnamed.code, 1);
  assert.equal(unnamed.json.error, "multiple_active_sessions");
  assert.deepEqual(unnamed.json.activeSessions.map((s) => s.sessionId).sort(), [one, two].sort());

  assert.equal(gate(root, "a", "--session", one).code, 0);
  assert.equal(gate(root, "b", "--session", one).code, 0);
  assert.match(edit(root, "src/a.js"), /gate claim/);
  const claimed = gate(path.join(root, "src"), "claim", "a.js", "--session", one);
  assert.deepEqual(claimed.json.claimed, ["src/a.js"]);
  assert.equal(edit(root, "src/a.js"), "");
  assert.equal(gate(root, "claim", "src/a.js", "--session", two).json.error, "path_conflict");
  assert.deepEqual(gate(root, "release", "src/a.js", "--session", one).json.claimedPaths, []);
  assert.equal(gate(root, "status", "--session", one).json.sessionId, one);
});

test("`fxmind gate` is routed by the CLI", () => {
  const root = project("routed");
  const run = spawnSync(process.execPath, [CLI, "gate", "start", "--target", root], { cwd: base, encoding: "utf8", env: cleanEnv });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(JSON.parse(run.stdout).sessionId);
});
