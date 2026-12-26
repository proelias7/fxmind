"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-addons-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.FXMIND_ADDONS_DIR;
const addons = require("./addons");
const mcp = require("./lib/addon-mcp");
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof text === "string" ? text : JSON.stringify(text)); };
let n = 0;
function project(files = {}) {
  const root = path.join(home, `project-${n += 1}`);
  write(path.join(root, ".fxmind", "packs.json"), { packs: [{ id: "web" }], skills: ["web-backend"] });
  write(path.join(root, ".fxmind", "skills", "_index.md"), "# Pack skills\n\n| Skill | Path |\n|-------|------|\n| web-backend | `.fxmind/skills/web-backend/SKILL.md` |\n");
  for (const [rel, text] of Object.entries(files)) write(path.join(root, rel), text);
  return root;
}
const SERVER = `
let buffer = "";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf("\\n")) >= 0) {
    const msg = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
    if (msg.method === "initialize") reply(msg.id, { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "x", version: "1" } });
    if (msg.method === "tools/list") reply(msg.id, { tools: [{ name: "echo", description: "Echoes", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] });
    if (msg.method === "tools/call") reply(msg.id, { content: [{ type: "text", text: process.env.KEY + ":" + msg.params.arguments.text }] });
  }
});`;
function addonFolder(over = {}, files = {}) {
  const dir = path.join(home, `src-${n += 1}`);
  write(path.join(dir, "addon.json"), { id: "vm-tools", label: "VM tools", description: "Talks to VMs.",
    mcpServers: { main: { command: "node", args: ["${ADDON_ROOT}/server/index.js"], env: { KEY: "${VM_KEY}" } } },
    env: [{ name: "VM_KEY", description: "Key" }], ...over });
  write(path.join(dir, "skills", "vm-care", "SKILL.md"), "---\nname: vm-care\ndescription: Use when touching a VM\n---\nBe careful.\n");
  write(path.join(dir, "server", "index.js"), SERVER);
  for (const [rel, text] of Object.entries(files)) write(path.join(dir, rel), text);
  return dir;
}

test("orchestration ships as an addon: off by default, on where it was already in use", () => {
  assert.equal(addons.isActive(project(), "orchestration"), false);
  assert.equal(addons.isActive(project({ ".fxmind/orchestration.json": { enabled: false } }), "orchestration"), false);
  assert.equal(addons.isActive(project({ ".fxmind/orchestration.json": { enabled: true } }), "orchestration"), true);
  addons.listAddons().filter((a) => a.source === "bundled").forEach((a) => addons.validateAddon(a.dir, { bundled: true }));
});

test("the MCP lists orchestration tools only with the addon", () => {
  const { listTools } = require("./mcp-server");
  const names = (root) => listTools(root, { HOME: home }, "linux").map((t) => t.name);
  const root = project();
  assert.equal(names(root).includes("fxmind_orchestrate"), false);
  addons.setAddon(root, "orchestration", true);
  assert.ok(names(root).includes("fxmind_orchestrate"));
  assert.ok(names(root).includes("fxmind_subagent_run"));
  assert.match(fs.readFileSync(path.join(root, ".fxmind/skills/_index.md"), "utf8"), /web-backend[\s\S]*orchestration/);
  addons.setAddon(root, "orchestration", false);
  assert.equal(names(root).includes("fxmind_orchestrate"), false);
  assert.equal(fs.existsSync(path.join(root, ".fxmind/skills/orchestration")), false);
  assert.doesNotMatch(fs.readFileSync(path.join(root, ".fxmind/skills/_index.md"), "utf8"), /orchestration/);
});

test("an addon brings its skill and its own MCP server, with the key kept on the machine", async () => {
  const root = project();
  const added = addons.addAddon(addonFolder());
  assert.equal(added.id, "vm-tools");
  assert.equal(addons.isActive(root, "vm-tools"), false, "installing turns nothing on");
  addons.setAddon(root, "vm-tools", true);
  assert.ok(fs.existsSync(path.join(root, ".fxmind/skills/vm-care/SKILL.md")));

  const [failed] = await mcp.testAddon(root, "vm-tools");
  assert.match(failed.error, /needs VM_KEY/);
  addons.setAddonEnv("vm-tools", { VM_KEY: "s3cret" });
  const [ok] = await mcp.testAddon(root, "vm-tools");
  assert.deepEqual(ok, { name: "main", ok: true, tools: ["echo"] });

  const { listTools } = require("./mcp-server");
  assert.ok(listTools(root, { HOME: home }, "linux").some((t) => t.name === "vm-tools_echo"));
  assert.equal(listTools(root, { HOME: home, FXMIND_MCP_READONLY: "1" }, "linux").some((t) => t.name === "vm-tools_echo"), false);
  const result = await mcp.call(root, "vm-tools_echo", { text: "hi" });
  assert.equal(result.mcpContent[0].text, "s3cret:hi");
  assert.equal(await mcp.call(root, "vm-tools_other", {}), null);

  const shown = addons.describe(root).find((a) => a.id === "vm-tools");
  assert.equal(shown.env[0].set, true);
  assert.doesNotMatch(JSON.stringify(shown), /s3cret/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, ".fxmind/project.json"), "utf8"), /s3cret|src-/, "nothing private or local goes to git");

  assert.throws(() => addons.addAddon(addonFolder()), /already installed/);
  addons.setAddon(root, "vm-tools", false);
  assert.equal(mcp.toolDefs(root).length, 0);
  addons.removeAddon("vm-tools");
  assert.equal(addons.getAddon("vm-tools"), null);
  assert.throws(() => addons.removeAddon("orchestration"), /ships with fxmind/);
  mcp.stopAll();
});

test("a project that uses an addon missing here only reports it: nothing is fetched or run", () => {
  const root = project({ ".fxmind/project.json": { addons: [{ id: "someone-elses", source: "evil/repo" }] } });
  assert.deepEqual(addons.activeAddons(root), []);
  assert.equal(mcp.toolDefs(root).length, 0);
  const shown = addons.describe(root).find((a) => a.id === "someone-elses");
  assert.equal(shown.installed, false);
  assert.equal(shown.from, "evil/repo");
});

test("check reports every problem at once", () => {
  const dir = addonFolder({ id: "Bad Id", description: "", tools: ["db"], mcpServers: { main: { args: "x", env: { A: "${NOT_DECLARED}" } }, far: { url: "http://example.com" } } }, { "skills/loose.md": "x", "skills/no-meta/SKILL.md": "text" });
  assert.throws(() => addons.validateAddon(dir), (error) => {
    for (const part of [/"id"/, /"description"/, /"tools" is only/, /needs "command"/, /must be https/, /NOT_DECLARED/, /loose\.md/, /no-meta/]) assert.match(error.message, part);
    return true;
  });
  assert.throws(() => addons.validateAddon(addonFolder({ id: "orchestration" })), /already belongs to fxmind/);
});

test("a skill that already exists in the project is not overwritten", () => {
  const root = project();
  const dir = addonFolder({ id: "clash" }, { "skills/web-backend/SKILL.md": "---\nname: web-backend\ndescription: x\n---\n" });
  addons.addAddon(dir);
  assert.throws(() => addons.setAddon(root, "clash", true), /web-backend already exists/);
});

test("the creation prompt carries the request and the guide", () => {
  const prompt = addons.creationPrompt({ name: "PacketVM", goal: "Gerenciar VMs", mcp: true });
  for (const part of ['chamado "PacketVM"', "Gerenciar VMs", "servidor MCP próprio", "addon.json", "fxmind addon check"]) assert.ok(prompt.includes(part), part);
});
