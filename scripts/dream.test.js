"use strict";
const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dreams = require("./dream");
const atomic = require("./lib/atomic-memory");
const tools = require("./fxmind-tools");

let root, home;
const env = { ...process.env };
const file = "resources/[city]/garages/server.lua";
const abs = (rel) => path.join(root, rel);
const write = (rel, text) => { fs.mkdirSync(path.dirname(abs(rel)), { recursive: true }); fs.writeFileSync(abs(rel), text); };
const git = (...args) => execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { cwd: root, stdio: "ignore" });
const commit = () => { git("add", "-A"); git("commit", "-q", "-m", "x"); };
const learn = (text, evidence, extra = {}) => atomic.addFact(root, { topic: "garages", text, evidence, path: file, ...extra });
const facts = () => atomic.loadManual(root);
const never = () => { throw new Error("no model call expected"); };
const answers = (...decisions) => () => ({ text: JSON.stringify({ decisions }), tokens: { input: 900, output: 50 }, costUsd: 0.001 });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "fxdream-"));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "fxdreamhome-"));
  process.env.HOME = home;
  delete process.env.USERPROFILE;
  delete process.env.CLAUDE_CODE_REMOTE;
  delete process.env.CI;
  git("init", "-q");
  write(".fxmind/memory/garages.md", "---\ntopic: garages\npaths: [resources/[city]/garages/server.lua]\n---\n# garages\nUse `storeVehicle` and `oldStoreName`.\n");
  write(file, "function storeVehicle(owner)\n  if not owner then return false end\n  return saveVehicle(owner)\nend\n");
  commit();
});
afterEach(() => {
  process.env = { ...env };
  for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
});

describe("dream: the part done by scripts", () => {
  it("spends nothing when nothing changed", () => {
    learn("Storing checks the owner first.", "if not owner then return false end");
    const report = dreams.dream(root, { ask: never });
    assert.deepEqual(report.tokens, { input: 0, output: 0 });
    assert.equal(facts().length, 1);
  });

  it("follows evidence that moved to another file", () => {
    learn("Storing checks the owner first.", "if not owner then return false end");
    write("resources/[city]/garages/store.lua", fs.readFileSync(abs(file), "utf8"));
    fs.rmSync(abs(file));
    commit();
    dreams.dream(root, { ask: never });
    assert.equal(facts()[0].file, "resources/[city]/garages/store.lua");
  });

  it("archives a fact whose code git shows deleted, never one that is merely absent here", () => {
    learn("Storing checks the owner first.", "if not owner then return false end");
    write("private/config.lua", "Config.HiddenLimit = 40 -- per player\n");
    learn("The hidden limit is forty per player.", "Config.HiddenLimit = 40", { path: "private/config.lua" });
    write(".gitignore", "private/\n");
    fs.rmSync(abs("private"), { recursive: true });
    fs.rmSync(abs(file));
    commit();
    const report = dreams.dream(root, { ask: never });
    assert.equal(report.archived, 1);
    assert.deepEqual(facts().map((f) => f.file), ["private/config.lua"]);
    assert.match(fs.readFileSync(abs(".fxmind/state/dream/archive.json"), "utf8"), /checks the owner/);
  });

  it("flags names a memory cites that left the code, and warns whoever loads it", () => {
    const report = dreams.dream(root, { ask: never });
    assert.deepEqual(report.suspect, { garages: ["oldStoreName"] });
    const found = tools.queryGraph(root, "garagem", { code: false });
    assert.match(found.memories[0].content, /No longer in the code: oldStoreName/);
  });

  it("a dry run changes nothing", () => {
    learn("Storing checks the owner first.", "if not owner then return false end");
    const before = fs.readFileSync(abs(".fxmind/memory/atoms.json"), "utf8");
    write(file, "-- rewritten\n");
    dreams.dream(root, { dryRun: true, ask: never });
    assert.equal(fs.readFileSync(abs(".fxmind/memory/atoms.json"), "utf8"), before);
    assert.equal(fs.existsSync(abs(".fxmind/state/dream")), false);
  });
});

describe("dream: the part that asks a model", () => {
  const outdated = () => {
    learn("Storing checks the owner first.", "if not owner then return false end");
    write(file, "function storeVehicle(owner, plate)\n  if not owner or not plate then return false end\nend\n");
  };

  it("corrects a fact only with evidence that is in the source", () => {
    outdated();
    dreams.dream(root, { ask: answers({ n: 1, action: "update", text: "Storing checks owner and plate.", evidence: "invented line of code" }) });
    assert.match(facts()[0].content, /owner first/);
    fs.appendFileSync(abs(file), "-- edited\n");
    const report = dreams.dream(root, { ask: answers({ n: 1, action: "update", text: "Storing checks owner and plate.", evidence: "if not owner or not plate then return false end" }) });
    assert.match(facts()[0].content, /owner and plate/);
    assert.equal(report.tokens.input, 900);
    assert.ok(atomic.currentFact(root, facts()[0]));
  });

  it("asks about the same finding once", () => {
    outdated();
    dreams.dream(root, { ask: answers({ n: 1, action: "keep" }) });
    assert.equal(dreams.dream(root, { ask: never }).tokens.input, 0);
    assert.equal(facts().length, 1);
  });

  it("merges two facts that say the same", () => {
    learn("The server validates the vehicle owner before storing in the garage.", "if not owner then return false end");
    learn("Before storing in the garage the server validates the vehicle owner and calls saveVehicle.", "return saveVehicle(owner)");
    dreams.dream(root, { ask: answers({ n: 1, action: "merge", text: "Before storing, the server validates the owner, then calls saveVehicle." }) });
    assert.equal(facts().length, 1);
    assert.match(facts()[0].content, /then calls saveVehicle/);
  });

  it("keeps everything when the answer is unusable or the call fails, and tries a failed call again", () => {
    outdated();
    assert.equal(dreams.dream(root, { ask: () => ({ error: "the model call failed" }) }).waiting, 1);
    dreams.dream(root, { ask: () => ({ text: "no idea", tokens: { input: 1, output: 1 } }) });
    assert.equal(facts().length, 1);
  });

  it("never puts more than the ceiling in one call, nor secret lines", () => {
    write(file, `Config.ApiToken = "abc123secret"\n${"local value = doSomething(argument)\n".repeat(3000)}`);
    const fact = (i) => ({ type: "outdated", key: String(i), facts: [{ topic: "t", file, content: "ApiToken doSomething value", evidence: "x", symbols: [] }] });
    const { picked, text } = dreams.buildQuestion(root, Array.from({ length: 30 }, (_, i) => fact(i)));
    assert.ok(picked.length <= 8 && text.length <= 24500);
    assert.doesNotMatch(text, /abc123secret/);
  });
});

describe("dream: when it runs", () => {
  it("is off in cloud sessions and when switched off", () => {
    process.env.CLAUDE_CODE_REMOTE = "true";
    assert.equal(dreams.dreamInBackground(root), false);
    delete process.env.CLAUDE_CODE_REMOTE;
    process.env.FXMIND_DREAM = "off";
    assert.equal(dreams.dreamInBackground(root), false);
  });

  it("schedules a hidden daily task on each system, and catches up on Windows", () => {
    const at = { at: "04:30", home: "/h", node: "/n/node", launcher: "/h/.fxmind/dream-run.js" };
    const win = dreams.schedulePlan("win32", at);
    assert.match(Object.values(win.files)[0], /T04:30:00[\s\S]*StartWhenAvailable>true[\s\S]*--headless/);
    assert.deepEqual(win.run[1].slice(0, 3), ["/Create", "/TN", "fxmind-dream"]);
    assert.match(Object.values(dreams.schedulePlan("darwin", at).files)[0], /<integer>4<\/integer>[\s\S]*<integer>30<\/integer>/);
    assert.match(dreams.schedulePlan("linux", at).cron, /^30 4 \* \* \* /);
  });
});
