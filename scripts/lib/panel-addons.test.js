"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-panel-addons-"));
process.env.HOME = process.env.USERPROFILE = path.join(base, "home");
process.env.FXMIND_ADDONS_DIR = path.join(base, "addons");
const { handle } = require("./panel-addons");
const { createServer } = require("../serve");

const root = path.join(base, "project");
const demo = path.join(base, "demo");
fs.mkdirSync(path.join(root, ".fxmind"), { recursive: true });
fs.mkdirSync(path.join(demo, "skills", "vm-ops"), { recursive: true });
fs.writeFileSync(path.join(demo, "skills", "vm-ops", "SKILL.md"), "---\nname: vm-ops\ndescription: Use when touching VMs\n---\n");
fs.writeFileSync(path.join(demo, "addon.json"), JSON.stringify({
  id: "demo", label: "Demo", description: "A demo", env: [{ name: "DEMO_KEY" }],
  mcpServers: { main: { command: "node", args: ["x.js"], env: { K: "${DEMO_KEY}" } } },
}));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

test("adding shows what it runs first; values never come back", async () => {
  const seen = await handle(root, "POST", undefined, undefined, { source: demo, preview: true });
  assert.deepEqual(seen.body.preview.servers, [{ name: "main", runs: "node x.js" }]);
  assert.equal(seen.body.preview.installed, false);
  const find = (r) => r.body.addons.find((a) => a.id === "demo");
  assert.equal(find(await handle(root, "GET")), undefined, "a preview installs nothing");

  assert.equal((await handle(root, "POST", undefined, undefined, { source: demo })).status, 201);
  assert.equal((await handle(root, "POST", undefined, undefined, { source: demo })).status, 409);
  const saved = await handle(root, "PUT", "demo", undefined, { env: { DEMO_KEY: "s3cret" } });
  assert.equal(find(saved).env[0].set, true);
  assert.doesNotMatch(JSON.stringify(saved.body), /s3cret/);

  assert.equal(find(await handle(root, "PUT", "demo", undefined, { active: false })).active, false);
  assert.equal(find(await handle(root, "DELETE", "demo")), undefined);
});

test("an addon the project uses but this machine lacks can be dropped", async () => {
  fs.writeFileSync(path.join(root, ".fxmind", "project.json"), JSON.stringify({ addons: [{ id: "ghost", source: "a/b" }] }));
  assert.equal((await handle(root, "GET")).body.addons.find((a) => a.id === "ghost").installed, false);
  assert.equal((await handle(root, "PUT", "ghost", undefined, { active: false })).body.addons.some((a) => a.id === "ghost"), false);
});

test("the API answers the panel only, not other sites open in the browser", async () => {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  const status = (headers) => new Promise((done, fail) => http.get({ port, host: "127.0.0.1", path: "/api/workspace", headers }, (res) => { res.resume(); done(res.statusCode); }).on("error", fail));
  try {
    assert.equal(await status({}), 200);
    assert.equal(await status({ Origin: `http://127.0.0.1:${port}` }), 200);
    assert.equal(await status({ Origin: "https://example.com" }), 403);
    assert.equal(await status({ Origin: "null" }), 403);
    assert.equal(await status({ Origin: "http://localhost:1" }), 403);
    assert.equal(await status({ Host: "example.com" }), 403);
  } finally { server.close(); }
});
