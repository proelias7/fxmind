"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { spawn, spawnSync } = require("node:child_process");
const launcher = require("./plugin-mcp");
const ROOT = path.resolve(__dirname, "..");
const json = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));

test("portable and Claude manifests reference the same plugin/runtime", () => {
  const pkg = json("package.json");
  const plugin = json("plugin.json");
  const portable = json("mcp.json");
  const claude = json(".claude-plugin/plugin.json");
  const claudeMcp = json(".mcp.json");
  const cursor = json(".cursor-plugin/plugin.json");
  assert.equal(plugin.name, "fxmind");
  assert.equal(plugin.version, pkg.version);
  assert.equal(claude.version, pkg.version);
  assert.equal(cursor.version, pkg.version);
  assert.deepEqual(cursor.mcpServers.fxmind.args, ["${CURSOR_PLUGIN_ROOT}/scripts/plugin-mcp.js"]);
  assert.match(plugin.$schema, /agent-plugins\.org/);
  assert.match(portable.$schema, /mcp\.schema\.json/);
  assert.equal(portable.mcpServers.fxmind.type, "stdio");
  assert.equal(portable.mcpServers.fxmind.command, "node");
  assert.deepEqual(portable.mcpServers.fxmind.args, ["${PLUGIN_ROOT}/scripts/plugin-mcp.js"]);
  assert.deepEqual(claudeMcp.mcpServers.fxmind.args, ["${CLAUDE_PLUGIN_ROOT}/scripts/plugin-mcp.js"]);
  assert.equal(plugin.extensions["com.openai"].onboardingSkill, "./skills/fxmind-setup/SKILL.md");
  for (const item of ["plugin.json", "mcp.json", ".mcp.json", ".claude-plugin", ".cursor-plugin", "skills"]) {
    assert.ok(pkg.files.includes(item), item + " must be packed");
  }
});

test("packed skill stays identical to FXMIND source template", () => {
  const source = fs.readFileSync(path.join(ROOT, "templates", "skills", "fxmind", "SKILL.md"), "utf8");
  const packed = fs.readFileSync(path.join(ROOT, "skills", "fxmind", "SKILL.md"), "utf8");
  assert.equal(packed, source);
  assert.match(fs.readFileSync(path.join(ROOT, "skills", "fxmind-setup", "SKILL.md"), "utf8"), /FXMIND_TARGET/);
});

test("marketplace plugin bundle carries the whole runtime and is in sync", () => {
  const pkg = json("package.json");
  const bundle = "plugins/fxmind";
  assert.equal(json(".claude-plugin/marketplace.json").plugins[0].source, "./" + bundle);
  assert.equal(json(".agents/plugins/marketplace.json").plugins[0].source.path, "./" + bundle);
  assert.equal(json(bundle + "/plugin.json").version, pkg.version);
  assert.equal(json(bundle + "/.claude-plugin/plugin.json").version, pkg.version);
  for (const skill of ["fxmind", "fxmind-setup"]) {
    const rel = path.join("skills", skill, "SKILL.md");
    assert.equal(fs.readFileSync(path.join(ROOT, bundle, rel), "utf8"), fs.readFileSync(path.join(ROOT, rel), "utf8"), rel);
  }
  // One install: MCP server, CLI and hooks all come from the plugin (no npm i -g, no project .mcp.json entry).
  assert.deepEqual(json(bundle + "/.mcp.json").mcpServers.fxmind.args, ["${CLAUDE_PLUGIN_ROOT}/scripts/plugin-mcp.js"]);
  const d = require("./build-plugin-runtime").diff();
  assert.deepEqual([...d.missing, ...d.stale, ...d.extra], [], "plugins/fxmind/runtime out of date: npm run build:plugin");
  assert.equal(json(bundle + "/runtime/package.json").version, pkg.version);
  const manifest = json(bundle + "/.claude-plugin/plugin.json");
  const hooks = json(bundle + "/" + manifest.hooks.replace(/^\.\//, "")).hooks;
  for (const [event, arg] of [["SessionStart", "setup"], ["UserPromptSubmit", "prompt"], ["PreToolUse", "pre"], ["PostToolUse", "post"]]) {
    assert.match(hooks[event][0].hooks[0].command, new RegExp("plugin-hook\\.js\" " + arg + "$"), event);
  }
  for (const bin of ["cli/fxmind", "cli/fxmind.cmd"]) {
    assert.match(fs.readFileSync(path.join(ROOT, bundle, bin), "utf8"), /scripts[\\/]fxmind-cli\.js/, bin);
  }
  // A plugin uploaded to a claude.ai account may not have a top-level bin/.
  assert.equal(fs.existsSync(path.join(ROOT, bundle, "bin")), false, "bin/ is refused by account plugins: use cli/");
  for (const mcp of ["mcp.json", ".cursor-plugin"]) {
    assert.equal(fs.existsSync(path.join(ROOT, bundle, mcp)), false, mcp + " would register a second MCP");
  }
});

test("launcher stands down locally when the project registers its own MCP", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-plugin-standdown-"));
  try {
    assert.equal(launcher.shouldStandDown(temp, {}), false);
    fs.writeFileSync(path.join(temp, ".mcp.json"), JSON.stringify({ mcpServers: { fxmind: { command: "node" } } }));
    assert.equal(launcher.shouldStandDown(temp, {}), true);
    assert.equal(launcher.shouldStandDown(temp, { CLAUDE_CODE_REMOTE: "true" }), false, "cloud ignores repo .mcp.json");
    assert.equal(launcher.shouldStandDown(temp, { FXMIND_PLUGIN_MCP: "1" }), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("stand-down server answers initialize and lists no tools", async () => {
  const { PassThrough } = require("node:stream");
  const input = new PassThrough();
  const output = new PassThrough();
  launcher.serveEmpty(input, output);
  const lines = [];
  output.setEncoding("utf8");
  output.on("data", (chunk) => lines.push(...chunk.split("\n").filter(Boolean)));
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  await new Promise((resolve) => setImmediate(resolve));
  const [init, list] = lines.map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(list.result.tools, []);
});

test("launcher refuses unknown, uninitialized, or self-owned target", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-plugin-target-"));
  try {
    assert.throws(() => launcher.projectRoot({}), /FXMIND_TARGET/);
    assert.throws(() => launcher.projectRoot({ FXMIND_TARGET: ROOT }), /not the plugin/);
    assert.throws(() => launcher.projectRoot({ FXMIND_TARGET: temp }), /No fxmind in the selected project/);
    fs.mkdirSync(path.join(temp, ".fxmind"));
    fs.writeFileSync(path.join(temp, ".fxmind", "packs.json"), '{"packs":[]}');
    assert.equal(launcher.projectRoot({ FXMIND_TARGET: temp }), path.resolve(temp));
    assert.equal(launcher.projectRoot({ CLAUDE_PROJECT_DIR: temp }), path.resolve(temp));
    assert.equal(launcher.projectRoot({}, temp), path.resolve(temp), "initialized cwd is accepted");
    assert.throws(() => launcher.projectRoot({}, ROOT), /FXMIND_TARGET/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("launcher exits cleanly without a project, never emitting MCP JSON", () => {
  const cp = spawnSync(process.execPath, [path.join(__dirname, "plugin-mcp.js")], {
    cwd: ROOT, env: { ...process.env, FXMIND_TARGET: "", CLAUDE_PROJECT_DIR: "" },
    encoding: "utf8", timeout: 10000,
  });
  assert.equal(cp.status, 1);
  assert.match(cp.stderr, /FXMIND_TARGET/);
  assert.equal(cp.stdout, "");
});

test("stdio adapter lists MCP tools for the selected project", async (t) => {
  if (!launcher.selectRuntime()) return t.skip("MCP runtime dependencies are not installed");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-plugin-mcp-"));
  fs.mkdirSync(path.join(temp, ".fxmind"));
  fs.writeFileSync(path.join(temp, ".fxmind", "packs.json"), '{"packs":[]}');
  const cp = spawn(process.execPath, [path.join(__dirname, "plugin-mcp.js")], {
    cwd: ROOT,
    env: { ...process.env, FXMIND_TARGET: temp, CLAUDE_PROJECT_DIR: "", FXMIND_MCP_TOOLS: "all", FXMIND_MCP_READONLY: "1" },
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  const reader = readline.createInterface({ input: cp.stdout });
  try {
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("MCP tools/list timeout")), 12000);
      cp.on("error", reject);
      reader.on("line", (line) => {
        try {
          const item = JSON.parse(line);
          if (item.id !== 7) return;
          clearTimeout(timer);
          resolve(item);
        } catch (error) { clearTimeout(timer); reject(error); }
      });
      cp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }) + "\n");
    });
    const names = response.result.tools.map((tool) => tool.name);
    assert.ok(names.includes("fxmind_query"));
    assert.ok(names.includes("fxmind_search"));
    assert.ok(!names.includes("fxmind_record_gate"));
    const directNames = require("./mcp-server").listTools(temp, {
      ...process.env, FXMIND_MCP_TOOLS: "all", FXMIND_MCP_READONLY: "1",
    }).map((tool) => tool.name);
    assert.deepEqual(names.sort(), directNames.sort(), "plugin and direct MCP must expose identical tools");
  } finally {
    reader.close();
    cp.stdin.end();
    if (cp.exitCode === null) {
      await Promise.race([
        new Promise((resolve) => cp.once("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }
    if (cp.exitCode === null) cp.kill();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("SessionStart puts cli/ on the Bash tool's PATH once", () => {
  const hook = require("../plugins/fxmind/scripts/plugin-hook.js");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-envfile-"));
  try {
    const file = path.join(temp, "env.sh");
    assert.equal(hook.exposeCli({}), false, "no CLAUDE_ENV_FILE: nothing");
    assert.equal(hook.exposeCli({ CLAUDE_ENV_FILE: file }, "linux"), true);
    assert.equal(hook.exposeCli({ CLAUDE_ENV_FILE: file }, "linux"), false, "not twice");
    assert.match(fs.readFileSync(file, "utf8"), /^export PATH=".*[\/]cli:\$PATH"\n$/);
    assert.equal(hook.shellPath("C:\\Users\\a\\cli", "win32"), "/c/Users/a/cli");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("the account ZIP has the plugin at its root and no bin/", () => {
  const pack = require("./pack-account-plugin");
  assert.deepEqual(pack.accountProblems(pack.listFiles(path.join(ROOT, "plugins", "fxmind"))), []);
  assert.deepEqual(pack.accountProblems(["bin/x"]), ["no .claude-plugin/plugin.json", "a top-level bin/ folder (account plugins refuse it)"]);
  assert.equal(pack.crc32(Buffer.from("123456789")), 0xcbf43926);
  const zlib = require("node:zlib");
  const buf = pack.zip([["a.txt", Buffer.from("hi"), 0o755]]);
  assert.equal(buf.readUInt32LE(0), 0x04034b50);
  assert.equal(zlib.inflateRawSync(buf.subarray(30 + 5, 30 + 5 + buf.readUInt32LE(18))).toString(), "hi");
});

test("launchers accept a subfolder of the project from CLAUDE_PROJECT_DIR, not from FXMIND_TARGET", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-plugin-sub-"));
  try {
    const sub = path.join(temp, "resources", "garage");
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(path.join(temp, ".fxmind"));
    fs.writeFileSync(path.join(temp, ".fxmind", "packs.json"), '{"packs":[]}');
    for (const mod of [launcher, require("../plugins/fxmind/scripts/plugin-mcp")]) {
      assert.equal(mod.projectRoot({ CLAUDE_PROJECT_DIR: sub }), path.resolve(temp));
      assert.throws(() => mod.projectRoot({ FXMIND_TARGET: sub }), /No fxmind in the selected project/);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("the bundled launcher does not stand down for a dead project entry", () => {
  const bundled = require("../plugins/fxmind/scripts/plugin-mcp");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-plugin-dead-"));
  try {
    const gone = path.join(temp, "gone", "mcp-server.js");
    const alive = path.join(temp, "mcp-server.js");
    fs.writeFileSync(alive, "");
    const standsDown = (fxmind, env = {}) => {
      fs.writeFileSync(path.join(temp, ".mcp.json"), JSON.stringify({ mcpServers: { fxmind } }));
      return bundled.shouldStandDown(temp, env);
    };
    assert.equal(standsDown({ command: "node", args: [gone] }), false);
    assert.equal(standsDown({ command: "C:\\nodejs\\NODE.EXE", args: ["C:\\gone\\fxmind\\mcp-server.js"] }), false);
    assert.equal(standsDown({ command: "node", args: [alive] }), true);
    const installed = { command: "node", args: ["${APPDATA}/npm/node_modules/fxmind/scripts/mcp-server.js"] };
    assert.equal(standsDown(installed, { APPDATA: temp }), false, "Windows entry left after npm rm -g");
    fs.mkdirSync(path.join(temp, "npm", "node_modules", "fxmind", "scripts"), { recursive: true });
    fs.writeFileSync(path.join(temp, "npm", "node_modules", "fxmind", "scripts", "mcp-server.js"), "");
    assert.equal(standsDown(installed, { APPDATA: temp }), true);
    assert.equal(standsDown(installed), true, "unset variable");
    const fallback = { command: "node", args: ["${FXMIND_DIR:-" + path.join(temp, "gone") + "}/mcp-server.js"] };
    assert.equal(standsDown(fallback), false);
    assert.equal(standsDown(fallback, { FXMIND_DIR: temp }), true);
    assert.equal(standsDown({ command: "node", args: ["scripts/mcp-server.js"] }), true);
    assert.equal(standsDown({ command: "npx", args: [gone] }), true);
    assert.equal(standsDown({ command: "fxmind-mcp" }), true);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
