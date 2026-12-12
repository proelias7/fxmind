"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const BUNDLE = path.join(__dirname, "..", "plugins", "fxmind");
const runtime = require(path.join(BUNDLE, "scripts", "runtime.js"));
const hook = require(path.join(BUNDLE, "scripts", "plugin-hook.js"));

test("runtime lives in one fixed data folder per build, never installed from a hook", () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-plugin-data-"));
  try {
    const env = { FXMIND_PLUGIN_DATA: data };
    assert.equal(runtime.dataDir(env), path.resolve(data));
    assert.ok(runtime.runtimeDir(env).startsWith(path.join(path.resolve(data), "runtime", runtime.bundledVersion() + "-")));
    assert.equal(runtime.ensureRuntime({ env, install: false, log: () => {} }), null);
    assert.equal(fs.existsSync(path.join(data, "runtime")), false, "install:false must not touch the data folder");
    const renv = runtime.runtimeEnv("/r", {});
    assert.equal(renv.FXMIND_PLUGIN_RUNTIME, "1");
    assert.equal(renv.FXMIND_CLI, path.join("/r", "scripts", "install.js"));
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test("plugin hooks stand down while project or user settings still run fxmind's own hooks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-plugin-hooks-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-plugin-home-"));
  try {
    assert.equal(hook.hasOwnHooks(root, {}, home), false);
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ command: "fxmind context --hook" }] }] } }));
    assert.equal(hook.hasOwnHooks(root, {}, home), true);
    assert.equal(hook.hasOwnHooks(root, { FXMIND_PLUGIN_HOOKS: "1" }, home), false);
    fs.rmSync(path.join(home, ".claude", "settings.json"));
    fs.mkdirSync(path.join(root, ".claude"));
    fs.writeFileSync(path.join(root, ".claude", "settings.json"), '{"hooks":{"PreToolUse":[{"hooks":[{"command":"node .claude/hooks/claude-adapter.js pre"}]}]}}');
    assert.equal(hook.hasOwnHooks(root, {}, home), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the CLI run from the plugin writes no Claude MCP entry and no Claude hooks", () => {
  const integrations = require("./install/integrations");
  const saved = process.env.FXMIND_PLUGIN_RUNTIME;
  try {
    process.env.FXMIND_PLUGIN_RUNTIME = "1";
    assert.equal(integrations.fromClaudePlugin(), true);
    assert.equal(integrations.shouldInstallClaudeHook({ command: "init", hooks: true }, [{ id: "claude" }]), false);
    delete process.env.FXMIND_PLUGIN_RUNTIME;
    assert.equal(integrations.shouldInstallClaudeHook({ command: "init", hooks: true }, [{ id: "claude" }]), true);
  } finally {
    if (saved === undefined) delete process.env.FXMIND_PLUGIN_RUNTIME; else process.env.FXMIND_PLUGIN_RUNTIME = saved;
  }
});

test("from the plugin, the installer retires the old Claude MCP entry and hooks, keeping everything else", () => {
  const { retireLegacyClaude } = require("./lib/plugin-migration");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-migrate-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-migrate-home-"));
  try {
    fs.writeFileSync(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: {
      fxmind: { command: "node", args: ["C:/Users/x/AppData/Roaming/npm/node_modules/fxmind/scripts/mcp-server.js"] },
      other: { command: "x" },
    } }));
    fs.mkdirSync(path.join(root, ".claude", "hooks", "lib"), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude", "hooks", "claude-adapter.js"), "");
    fs.writeFileSync(path.join(root, ".claude", "hooks", "lib", "layout.js"), "");
    fs.writeFileSync(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Read"] }, hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/claude-adapter.js" prompt' }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "mine.sh" }] }],
    } }));
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "fxmind context --hook" }] }],
    } }));
    const changes = retireLegacyClaude(root, { home, env: {} });
    assert.equal(changes.length, 4);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(root, ".mcp.json"), "utf8")).mcpServers), ["other"]);
    const project = JSON.parse(fs.readFileSync(path.join(root, ".claude", "settings.json"), "utf8"));
    assert.deepEqual(project.permissions, { allow: ["Read"] });
    assert.deepEqual(Object.keys(project.hooks), ["PreToolUse"]);
    assert.equal(fs.existsSync(path.join(root, ".claude", "hooks")), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).hooks, undefined);
    assert.deepEqual(retireLegacyClaude(root, { home, env: {} }), [], "idempotent");
    fs.writeFileSync(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { fxmind: {} } }));
    retireLegacyClaude(root, { home, env: {} });
    assert.equal(fs.existsSync(path.join(root, ".mcp.json")), false, "an .mcp.json left empty is removed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the global self-update never runs from the plugin", () => {
  const { maybeSelfUpdateAndReexec } = require("./self-update");
  const saved = process.env.FXMIND_PLUGIN_RUNTIME;
  process.env.FXMIND_PLUGIN_RUNTIME = "1";
  try {
    assert.equal(maybeSelfUpdateAndReexec(["--update", "-y"]), false);
  } finally {
    if (saved === undefined) delete process.env.FXMIND_PLUGIN_RUNTIME; else process.env.FXMIND_PLUGIN_RUNTIME = saved;
  }
});
