#!/usr/bin/env node
"use strict";

/**
 * Claude Code hooks of the fxmind plugin (declared in .claude-plugin/plugin.json):
 *
 *   setup   SessionStart       prepares the runtime once (npm deps), so the MCP and the CLI start at once
 *   prompt  UserPromptSubmit   memory preload (`fxmind context --hook`)
 *   pre     PreToolUse (edits) task gates A/B
 *   post    PostToolUse (edits) memory drift
 *
 * The last three run the same scripts a project install copies into .claude/hooks, from the plugin's
 * runtime. They stand down when the project or the user still registers fxmind's own hooks, so nothing
 * runs twice during a migration. Fail-open: any error → no output, exit 0.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const runtime = require("./runtime");

const EVENTS = new Set(["prompt", "pre", "post"]);

function findProjectRoot(start) {
  let dir = path.resolve(start || process.cwd());
  for (;;) {
    if (fs.existsSync(path.join(dir, ".fxmind"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function settingsHasFxmindHooks(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return /claude-adapter\.js|fxmind context --hook/.test(text);
  } catch {
    return false;
  }
}

/** True when fxmind hooks are still registered outside the plugin (project or user settings). */
function hasOwnHooks(root, env = process.env, home = os.homedir()) {
  if (env.FXMIND_PLUGIN_HOOKS === "1") return false;
  const files = [
    path.join(root, ".claude", "settings.json"),
    path.join(root, ".claude", "settings.local.json"),
    path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "settings.json"),
  ];
  return files.some(settingsHasFxmindHooks);
}

function main(argv = process.argv.slice(2), env = process.env) {
  const event = argv[0];
  if (event === "setup") {
    runtime.ensureRuntime({ env, waitMs: 240000 });
    return;
  }
  if (!EVENTS.has(event) || (env.FXMIND_PRELOAD === "0" && event === "prompt")) return;
  const raw = fs.readFileSync(0, "utf8");
  let input = {};
  try { input = raw ? JSON.parse(raw) : {}; } catch { return; }
  const root = findProjectRoot(env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
  if (!root || hasOwnHooks(root, env)) return;
  // Never install from a hook with a short timeout: SessionStart (setup) does that.
  const dir = runtime.ensureRuntime({ env, install: false });
  if (!dir) return;
  const run = spawnSync(process.execPath, [path.join(runtime.hooksDir(dir), "claude-adapter.js"), event], {
    cwd: root, input: raw, encoding: "utf8", timeout: event === "prompt" ? 9500 : 14000,
    maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    env: { ...runtime.runtimeEnv(dir, env), CLAUDE_PROJECT_DIR: root },
  });
  if (run.status === 0 && run.stdout) process.stdout.write(run.stdout);
}

if (require.main === module) {
  try { main(); } catch { /* fail-open */ }
  process.exitCode = 0;
}

module.exports = { main, hasOwnHooks, findProjectRoot };
