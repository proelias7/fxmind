#!/usr/bin/env node
"use strict";

/**
 * Claude Code hooks of the fxmind plugin (declared in .claude-plugin/plugin.json):
 *
 *   setup   SessionStart       puts cli/ on the Bash tool's PATH, prepares the runtime once (npm deps)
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

const { projectAbove, findProject } = require("../runtime/scripts/lib/plugin-project");

/** The project of the session: where it is working now, else the folder it was opened in (or the only clone in it). */
function findProjectRoot(opened, cwd) {
  return (cwd && projectAbove(cwd)) || findProject(opened || cwd || process.cwd());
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

/** A folder as Git Bash (the Bash tool on Windows) writes it: C:\\a\\b → /c/a/b. Elsewhere as it is. */
function shellPath(dir, platform = process.platform) {
  if (platform !== "win32") return dir;
  return dir.replace(/^([A-Za-z]):/, (_, d) => "/" + d.toLowerCase()).replace(/\\/g, "/");
}

/**
 * Puts the plugin's cli/ (the `fxmind` command) on the Bash tool's PATH through CLAUDE_ENV_FILE. The folder is not
 * named bin/: a plugin uploaded to a claude.ai account may not have a top-level bin/, and this works in both.
 */
function exposeCli(env = process.env, platform = process.platform) {
  const file = env.CLAUDE_ENV_FILE;
  if (!file) return false;
  const line = `export PATH="${shellPath(path.join(__dirname, "..", "cli"), platform)}:$PATH"`;
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { /* new file */ }
  if (text.split(/\r?\n/).includes(line)) return false;
  fs.appendFileSync(file, (text && !text.endsWith("\n") ? "\n" : "") + line + "\n");
  return true;
}

function main(argv = process.argv.slice(2), env = process.env) {
  const event = argv[0];
  if (event === "setup") {
    try { exposeCli(env); } catch { /* fail-open */ }
    const dir = runtime.ensureRuntime({ env, waitMs: 240000 });
    const root = dir && findProjectRoot(env.CLAUDE_PROJECT_DIR);
    // A fresh clone (cloud session, new worktree) has the memories but not the skills, which git does not carry.
    if (root && !fs.existsSync(path.join(root, ".fxmind", "packs.json"))) {
      spawnSync(process.execPath, [path.join(dir, "scripts", "install.js"), "restore", "--quiet", "--target", root], {
        cwd: root, stdio: "ignore", timeout: 100000, windowsHide: true, env: runtime.runtimeEnv(dir, env),
      });
    }
    return;
  }
  if (!EVENTS.has(event) || (env.FXMIND_PRELOAD === "0" && event === "prompt")) return;
  const raw = fs.readFileSync(0, "utf8");
  let input = {};
  try { input = raw ? JSON.parse(raw) : {}; } catch { return; }
  const root = findProjectRoot(env.CLAUDE_PROJECT_DIR, input.cwd);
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

module.exports = { main, hasOwnHooks, findProjectRoot, exposeCli, shellPath };
