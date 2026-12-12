"use strict";

/**
 * The fxmind runtime the plugin carries in ./runtime (MCP server, CLI, hooks), made
 * ready to run: copied once per build into the plugin's data folder, where npm
 * installs its dependencies. Nothing global is needed: no `npm i -g fxmind`.
 *
 * Data folder: FXMIND_PLUGIN_DATA, else ~/.fxmind/plugin-data. One fixed place on purpose: hooks, the MCP
 * and the CLI must agree on it, and not every host passes CLAUDE_PLUGIN_DATA to all three.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const PLUGIN_ROOT = path.resolve(__dirname, "..");
const BUNDLED = path.join(PLUGIN_ROOT, "runtime");
const READY = ".fxmind-ready";
const LOCK_STALE_MS = 10 * 60 * 1000;

function dataDir(env = process.env) {
  return path.resolve(env.FXMIND_PLUGIN_DATA || path.join(os.homedir(), ".fxmind", "plugin-data"));
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function bundledVersion(bundled = BUNDLED) {
  return (readJson(path.join(bundled, "package.json")) || {}).version || null;
}

/** Content hash of the bundled runtime's package.json and lock: a new build with new deps gets a new folder. */
function fingerprint(bundled = BUNDLED) {
  const hash = crypto.createHash("sha256");
  for (const name of ["package.json", "package-lock.json"]) {
    try { hash.update(fs.readFileSync(path.join(bundled, name))); } catch { /* lock is optional */ }
  }
  // Same version and deps but other code: the copy is refreshed (cheap, no npm).
  hash.update(String(treeStamp(bundled)));
  return hash.digest("hex").slice(0, 12);
}

/** Total size and file count of the bundled tree: changes whenever a file does (good enough, no reads). */
function treeStamp(dir) {
  let size = 0, count = 0;
  const walk = (abs) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = path.join(abs, entry.name);
      if (entry.isDirectory()) walk(child);
      else { size += fs.statSync(child).size; count += 1; }
    }
  };
  try { walk(dir); } catch { return 0; }
  return size + ":" + count;
}

function runtimeDir(env = process.env, bundled = BUNDLED) {
  return path.join(dataDir(env), "runtime", (bundledVersion(bundled) || "dev") + "-" + fingerprint(bundled));
}

function isReady(dir) {
  return fs.existsSync(path.join(dir, READY)) && fs.existsSync(path.join(dir, "scripts", "mcp-server.js"));
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** How to run npm with this node: npm-cli.js beside it, else the `npm` command. */
function npmCommand(execPath = process.execPath, platform = process.platform) {
  const nodeDir = path.dirname(execPath);
  for (const cli of [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ]) {
    if (fs.existsSync(cli)) return { command: execPath, prefix: [cli], shell: false };
  }
  return { command: platform === "win32" ? "npm.cmd" : "npm", prefix: [], shell: platform === "win32" };
}

function npm(args, cwd, log) {
  const cmd = npmCommand();
  const run = spawnSync(cmd.command, [...cmd.prefix, ...args], {
    cwd, encoding: "utf8", shell: cmd.shell, windowsHide: true, timeout: 5 * 60 * 1000,
    env: { ...process.env, npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" },
  });
  if (run.status !== 0) log("[fxmind-plugin] npm " + args[0] + " failed: " + String(run.stderr || run.error || "").trim().slice(-400));
  return run.status === 0;
}

function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, force: true, dereference: true });
}

/** Removes older runtime builds; the one in use and any being installed stay. */
function pruneOld(parent, keep) {
  try {
    for (const name of fs.readdirSync(parent)) {
      const abs = path.join(parent, name);
      if (abs === keep || name.endsWith(".lock") || fs.existsSync(abs + ".lock")) continue;
      fs.rmSync(abs, { recursive: true, force: true });
    }
  } catch { /* best effort */ }
}

/**
 * Path of a ready runtime (scripts/mcp-server.js, scripts/install.js, node_modules), installing it if needed.
 * When another process is installing, waits up to `waitMs`. Returns null when it could not be made ready.
 */
function ensureRuntime(options = {}) {
  const env = options.env || process.env;
  const log = options.log || ((line) => process.stderr.write(line + "\n"));
  const waitMs = options.waitMs ?? 120000;
  const bundled = options.bundled || BUNDLED;
  if (!fs.existsSync(path.join(bundled, "scripts", "mcp-server.js"))) {
    log("[fxmind-plugin] runtime missing from the plugin (" + bundled + "). Reinstall or update the plugin.");
    return null;
  }
  const dir = runtimeDir(env, bundled);
  if (isReady(dir)) return dir;
  if (options.install === false) return null;

  const lock = dir + ".lock";
  const deadline = Date.now() + waitMs;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      if (isReady(dir)) return dir;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.rmSync(lock, { recursive: true, force: true }); continue; }
      } catch { continue; }
      if (Date.now() > deadline) { log("[fxmind-plugin] runtime install still running elsewhere; try again shortly."); return null; }
      sleep(500);
    }
  }
  try {
    if (isReady(dir)) return dir;
    log("[fxmind-plugin] preparing fxmind " + (bundledVersion(bundled) || "") + " (first run, installs npm dependencies)...");
    const staging = dir + ".tmp";
    fs.rmSync(staging, { recursive: true, force: true });
    copyTree(bundled, staging);
    const lockFile = path.join(staging, "package-lock.json");
    const hasLock = fs.existsSync(lockFile);
    const ok = (hasLock && npm(["ci", "--omit=dev", "--no-audit", "--no-fund"], staging, log)) ||
      npm(["install", "--omit=dev", "--no-audit", "--no-fund", "--no-package-lock"], staging, log);
    if (!ok) {
      fs.rmSync(staging, { recursive: true, force: true });
      return null;
    }
    buildHooksDir(staging);
    fs.writeFileSync(path.join(staging, READY), new Date().toISOString() + "\n");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(staging, dir);
    pruneOld(path.dirname(dir), dir);
    return dir;
  } catch (error) {
    log("[fxmind-plugin] runtime install failed: " + error.message);
    return null;
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * <runtime>/plugin-hooks: the Claude hook scripts with the lib/ files they load, laid out as an install
 * puts them in a project's .claude/hooks, so the plugin's hooks run them without touching the project.
 */
function buildHooksDir(dir) {
  const out = path.join(dir, "plugin-hooks");
  const lib = path.join(out, "lib");
  fs.mkdirSync(lib, { recursive: true });
  const templates = path.join(dir, "templates", "hooks");
  for (const name of fs.readdirSync(templates)) {
    if (name.endsWith(".js")) fs.copyFileSync(path.join(templates, name), path.join(out, name));
  }
  const { HOOK_LIB_FILES } = require(path.join(dir, "scripts", "hooks.js"));
  for (const name of HOOK_LIB_FILES) {
    const src = path.join(dir, "scripts", "lib", name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(lib, name));
  }
}

function hooksDir(dir) {
  return path.join(dir, "plugin-hooks");
}

/** Environment for anything run from the runtime: hooks and the CLI find it without PATH or a global install. */
function runtimeEnv(dir, env = process.env) {
  return {
    ...env,
    FXMIND_PLUGIN_RUNTIME: "1",
    FXMIND_CLI: path.join(dir, "scripts", "install.js"),
  };
}

module.exports = {
  PLUGIN_ROOT, BUNDLED, dataDir, runtimeDir, bundledVersion, fingerprint, ensureRuntime, runtimeEnv, hooksDir, npmCommand, isReady,
};
