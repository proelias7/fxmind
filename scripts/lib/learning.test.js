"use strict";
const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const learning = require("./learning");
const pending = require("./learn-pending");
const tools = require("../fxmind-tools");
const promptContext = require("../prompt-context");

let root;
const rel = "resources/[city]/garages/server.lua";
const git = (...args) => execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { cwd: root, stdio: "ignore" });
const fact = { topic: "garages", kind: "pitfall", path: rel, evidence: "if not owner then return false end",
  text: "Storing a vehicle without an owner check let anyone store someone else's car." };
const env = { ...process.env };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "fxlearn-"));
  fs.mkdirSync(path.join(root, ".fxmind", "memory"), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), "local function store(owner)\n  if not owner then\n    return false\n  end\nend\n");
  process.env.FXMIND_LEARN_RULES = "auto";
});
afterEach(() => {
  process.env = { ...env };
  fs.rmSync(root, { recursive: true, force: true });
});

describe("learning at Gate C", () => {
  it("asks for the lesson even when the agent committed before closing the task", () => {
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");
    const session = { session: new Date(Date.now() - 5000).toISOString() };
    git("add", "resources");
    git("commit", "-q", "-m", "fix garages");
    const asked = learning.afterGate(root, session);
    assert.equal(asked.status, "needed");
    assert.deepEqual(asked.files, [rel]);
  });

  it("uses the files noted by the edit hook, with no git at all", () => {
    assert.equal(pending.notePending(root, rel), true);
    assert.equal(learning.afterGate(root, {}).status, "needed");
    assert.equal(learning.afterGate(root, { trivial: true }).status, "skipped");
  });

  it("the edit hook notes code files", () => {
    const { copyHookBundle } = require("../hooks");
    copyHookBundle(root, ".claude/hooks", ["drift-watcher.js"]);
    spawnSync(process.execPath, [path.join(root, ".claude", "hooks", "drift-watcher.js")], {
      cwd: root, input: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: path.join(root, rel) } }) });
    assert.deepEqual(Object.keys(pending.readPending(root).files), [rel]);
  });

  it("saves facts to the shared memory, forgiving spacing, and finds them without a rebuild", () => {
    pending.notePending(root, rel);
    const result = learning.learn(root, { facts: [fact, { ...fact, text: "Invented fact about nothing.", evidence: "does not exist" }] });
    assert.equal(result.saved, 1);
    assert.equal(result.refused.length, 1);
    assert.match(fs.readFileSync(path.join(root, ".fxmind", "memory", "atoms.json"), "utf8"), /owner check/);
    assert.deepEqual(pending.readPending(root).files, {});
    const found = tools.queryGraph(root, "guardar carro na garagem", { code: false });
    assert.match(found.memories[0].content, /owner check/);
  });

  it("accepts that nothing was reusable, but not an empty call", () => {
    pending.notePending(root, rel);
    assert.throws(() => learning.learn(root, {}), /needs facts/);
    assert.equal(learning.learn(root, { nothing: "only a label changed" }).saved, 0);
    assert.deepEqual(pending.readPending(root).files, {});
  });
});

describe("reminder on the next prompt", () => {
  it("comes once per batch of edits, through the prompt hook", () => {
    pending.notePending(root, rel);
    const ask = () => spawnSync(process.execPath, [path.join(__dirname, "..", "install.js"), "context", "--hook"], {
      input: JSON.stringify({ prompt: "agora cria outra coisa", cwd: root }), encoding: "utf8" }).stdout;
    assert.match(ask(), /fxmind_learn/);
    assert.equal(ask(), "");
  });

  it("is silent when nothing is pending", () => {
    assert.equal(learning.promptReminder(root), "");
    assert.equal(promptContext.buildPromptContext(root, "obrigado, pode continuar"), "");
  });
});

describe("corrections", () => {
  const correction = { title: "Client asks the server for its first sync", category: "communication",
    rule: "The server pushes the first sync; the client never requests it.", bad: "TriggerServerEvent on start", good: "push on player join",
    skill_target: "demo-skill/communication.md" };
  const skill = () => fs.readFileSync(path.join(root, ".fxmind", "skills", "demo-skill", "communication.md"), "utf8");
  beforeEach(() => {
    const dir = path.join(root, ".fxmind", "skills", "demo-skill");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "communication.md"), "# Communication\n");
  });
  const again = { ...correction, title: "Client requests its first sync from the server again" };

  it("come back when the subject returns", () => {
    tools.recordCorrection(root, correction);
    const found = tools.queryGraph(root, "why does the client request the first sync", { code: false });
    assert.match(found.memories[0].content, /server pushes the first sync/);
  });

  it("the second time become a rule of the skill, and an update puts it back", () => {
    const first = tools.recordCorrection(root, correction);
    assert.doesNotMatch(skill(), /pushes the first sync/);
    const second = tools.recordCorrection(root, again);
    assert.equal(second.id, first.id);
    assert.equal(second.status, "rule");
    assert.match(skill(), /pushes the first sync/);
    assert.equal(tools.listCorrections(root).length, 1);
    fs.writeFileSync(path.join(root, ".fxmind", "skills", "demo-skill", "communication.md"), "# Communication v2\n");
    learning.applyRules(root, tools.listCorrections(root));
    learning.applyRules(root, tools.listCorrections(root));
    assert.equal(skill().match(/pushes the first sync/g).length, 1);
    assert.match(skill(), /^# Communication v2/);
  });

  it("with learnRules: ask, wait for the person", () => {
    process.env.FXMIND_LEARN_RULES = "ask";
    tools.recordCorrection(root, correction);
    const second = tools.recordCorrection(root, again);
    assert.ok(second.proposal);
    assert.doesNotMatch(skill(), /pushes the first sync/);
    tools.makeRule(root, second.id);
    assert.match(skill(), /pushes the first sync/);
  });

  it("a different correction stays its own", () => {
    tools.recordCorrection(root, correction);
    tools.recordCorrection(root, { ...correction, title: "Broadcast to every player on each tick", rule: "Send only to nearby players, never -1 in a loop." });
    assert.equal(tools.listCorrections(root).length, 2);
  });
});
