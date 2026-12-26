"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { restore, needsRestore } = require("./restore");
const { findProject, projectsBelow } = require("./lib/plugin-project");
const pluginMcp = require("../plugins/fxmind/scripts/plugin-mcp");

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-restore-")));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
const write = (root, rel, text) => { const file = path.join(root, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const git = (root, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, encoding: "utf8" });

test("a clone gets its skills back, with learned rules, and git stays clean", () => {
  const root = path.join(base, "clone");
  write(root, "fxmanifest.lua", "fx_version 'cerulean'\ngame 'gta5'\n");
  write(root, ".gitignore", ".fxmind/*\n!.fxmind/memory/\n!.fxmind/corrections/\n.claude/\n");
  write(root, ".fxmind/memory/_index.md", "# Index\n");
  write(root, ".fxmind/memory/garages.md", "# Garages\n");
  write(root, ".mcp.json", '{"mcpServers":{"fxmind":{"command":"npx"}}}');
  write(root, ".fxmind/corrections/c.md", "---\nid: c1\ntitle: Never trust the client\ncategory: security\nstatus: rule\nskill_target: fivem-development/SKILL.md\n---\n\n## Rule\n\nCheck the owner on the server.\n");
  write(root, "notes.txt", "committed\n");
  git(root, "init", "-q"); git(root, "add", "-A"); git(root, "commit", "-qm", "x");
  write(root, "notes.txt", "being edited\n");

  assert.equal(needsRestore(root), true);
  const result = restore(root);
  assert.equal(result.error, undefined);
  assert.equal(result.restored, true);
  const skill = fs.readFileSync(path.join(root, ".fxmind/skills/fivem-development/SKILL.md"), "utf8");
  assert.match(skill, /Rules learned in this project[\s\S]*Check the owner on the server/);
  assert.equal(git(root, "status", "--porcelain", "--untracked-files=no").trim(), "M notes.txt", "only the person's own edit remains");
  assert.equal(fs.readFileSync(path.join(root, "notes.txt"), "utf8"), "being edited\n");
  assert.equal(restore(root).restored, false, "once");
});

test("a folder without fxmind is left alone", () => {
  const root = path.join(base, "plain");
  fs.mkdirSync(root);
  assert.equal(restore(root).restored, false);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("a session opened in the folder of the clones finds the only fxmind project", () => {
  const workspace = path.join(base, "ws");
  write(workspace, "one/.fxmind/memory/_index.md", "");
  write(workspace, "other/readme.md", "");
  const one = path.join(workspace, "one");
  assert.equal(findProject(workspace), one);
  assert.equal(findProject(path.join(one, ".fxmind", "memory")), one);
  assert.equal(pluginMcp.projectRoot({ CLAUDE_PROJECT_DIR: workspace }, base), one);
  write(workspace, "two/.fxmind/memory/_index.md", "");
  assert.equal(projectsBelow(workspace).length, 2);
  assert.equal(findProject(workspace), null, "never guesses between two");
  assert.throws(() => pluginMcp.projectRoot({ CLAUDE_PROJECT_DIR: workspace }, base), /one, two/);
});
