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
