"use strict";
/**
 * Automatic fxmind update, in the background, fail-open.
 *
 * Triggered by the MCP server start and the sessionStart hook. When the remote
 * version is newer (or this project was refreshed by an older fxmind), it runs
 * `fxmind --update -y --target <project>` in a detached process: that command
 * updates the global runtime, then refreshes the project's skills, templates
 * and hooks. Memories and the knowledge graph are preserved by the updater.
 *
 * Self-contained: this file is also copied next to the Cursor hooks, so it only
 * requires update-check.js (copied with it).
 *
 * Opt out: FXMIND_NO_AUTO_UPDATE=1, or "autoUpdate": false in .fxmind/packs.json.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execSync, spawn, spawnSync } = require("child_process");

const updateCheck = require("./update-check");

const LOCK_STALE_MS = 30 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 6 * 60 * 60 * 1000;
const RUN_TIMEOUT_MS = 15 * 60 * 1000;

function homeDir() { return path.join(os.homedir(), ".fxmind"); }
function statePath() { return path.join(homeDir(), "auto-update.json"); }
function lockPath() { return path.join(homeDir(), "auto-update.lock"); }
function logPath() { return path.join(homeDir(), "auto-update.log"); }

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
function readState() { return readJson(statePath()) || {}; }
function writeState(state) {
  fs.mkdirSync(homeDir(), { recursive: true });
  const tmp = statePath() + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, statePath());
}
function readManifest(projectRoot) {
  return readJson(path.join(path.resolve(projectRoot), ".fxmind", "packs.json"));
}
function projectKey(projectRoot) {
  return path.resolve(projectRoot).replace(/\\/g, "/").toLowerCase();
}

function isDisabled(projectRoot) {
  if (process.env.FXMIND_NO_AUTO_UPDATE === "1") return "env";
  if (process.env.FXMIND_AUTO_UPDATE_CHILD === "1") return "child";
  const manifest = readManifest(projectRoot);
  if (!manifest) return "not-installed";
  if (manifest.autoUpdate === false) return "opt-out";
  return null;
}

/** Global install.js to run; null when fxmind runs from a dev checkout. */
function resolveInstallScript() {
  const candidates = [];
  if (process.env.FXMIND_PACKAGE_ROOT) candidates.push(process.env.FXMIND_PACKAGE_ROOT);
  try {
    const npmRoot = execSync("npm root -g", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 }).trim();
    if (npmRoot) candidates.push(path.join(npmRoot, "fxmind"));
  } catch { /* no npm */ }
  const fallback = path.join(homeDir(), "npm");
  candidates.push(process.platform === "win32"
    ? path.join(fallback, "node_modules", "fxmind")
    : path.join(fallback, "lib", "node_modules", "fxmind"));
  for (const dir of candidates) {
    const script = path.join(dir, "scripts", "install.js");
    if (/[\\/]node_modules[\\/]fxmind$/.test(path.resolve(dir)) && fs.existsSync(script)) return script;
  }
  return null;
}

// Single runner per machine; a crashed run frees the lock after LOCK_STALE_MS.
function acquireLock() {
  fs.mkdirSync(homeDir(), { recursive: true });
  try {
    const stat = fs.statSync(lockPath());
    if (Date.now() - stat.mtimeMs < LOCK_STALE_MS) return false;
    fs.unlinkSync(lockPath());
  } catch { /* no lock */ }
  try {
    fs.writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: "wx" });
    return true;
  } catch { return false; }
}
function releaseLock() { try { fs.unlinkSync(lockPath()); } catch {} }

/**
 * What to do for this project: "global" (new fxmind release: update runtime +
 * project), "project" (runtime already updated elsewhere: refresh this project)
 * or null.
 */
async function planUpdate(projectRoot, options = {}) {
  const check = await updateCheck.checkForUpdate({ projectRoot, force: Boolean(options.force) });
  const localVersion = check.localVersion;
  const remote = check.remoteVersion;
  if (remote && updateCheck.compareSemver(remote, localVersion) > 0) {
    return { mode: "global", from: localVersion, to: remote };
  }
  const manifest = readManifest(projectRoot) || {};
  const projectVersion = manifest.cliVersion || "0.0.0";
  if (check.layoutStale || updateCheck.compareSemver(localVersion, projectVersion) > 0) {
    return { mode: "project", from: projectVersion, to: localVersion };
  }
  return null;
}

/**
 * Check and, when due, start the update in a detached background process.
 * Never throws and never blocks the caller on the update itself.
 */
async function maybeAutoUpdate(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || process.cwd());
  try {
    const disabled = isDisabled(projectRoot);
    if (disabled) return { started: false, reason: disabled };
    const plan = await planUpdate(projectRoot, options);
    if (!plan) return { started: false, reason: "up-to-date" };
    const state = readState();
    const key = plan.mode + ":" + plan.to + ":" + projectKey(projectRoot);
    const last = state.attempts?.[key];
    if (last && !last.ok && Date.now() - Date.parse(last.at) < RETRY_AFTER_FAILURE_MS) {
      return { started: false, reason: "backoff", plan };
    }
    const script = resolveInstallScript();
    if (!script) return { started: false, reason: "no-global-install", plan };
    if (fs.existsSync(lockPath()) && Date.now() - fs.statSync(lockPath()).mtimeMs < LOCK_STALE_MS) {
      return { started: false, reason: "running", plan };
    }
    const spawner = options.spawn || spawn;
    fs.mkdirSync(homeDir(), { recursive: true });
    const log = fs.openSync(logPath(), "a");
    const child = spawner(process.execPath, [__filename, "--run", projectRoot, plan.mode, plan.from, plan.to, script], {
      cwd: projectRoot,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, FXMIND_AUTO_UPDATE_CHILD: "1" },
    });
    child.unref?.();
    try { fs.closeSync(log); } catch {}
    return { started: true, plan };
  } catch (error) {
    return { started: false, reason: "error", error: String(error.message || error) };
  }
}

/** Detached runner: performs the update and records the outcome. */
function runUpdate(projectRoot, mode, from, to, script, options = {}) {
  if (!acquireLock()) return { ok: false, reason: "running" };
  const started = new Date().toISOString();
  let result;
  try {
    console.log(`[${started}] fxmind auto-update ${mode} ${from} -> ${to} (${projectRoot})`);
    const env = { ...process.env, FXMIND_AUTO_UPDATE_CHILD: "1", FXMIND_SELF_UPDATE_NO_FALLBACK: "1" };
    // The runtime is already current: only refresh this project.
    if (mode === "project") env.FXMIND_NO_SELF_UPDATE = "1";
    const run = (options.spawnSync || spawnSync)(process.execPath, [script, "--update", "-y", "--target", projectRoot], {
      cwd: projectRoot, env, stdio: "inherit", windowsHide: true, timeout: RUN_TIMEOUT_MS,
    });
    const ok = run.status === 0;
    result = { ok, mode, from, to, at: new Date().toISOString(), status: run.status, error: ok ? null : String(run.error?.message || "exit " + run.status) };
  } catch (error) {
    result = { ok: false, mode, from, to, at: new Date().toISOString(), error: String(error.message || error) };
  } finally {
    releaseLock();
  }
  try {
    const state = readState();
    state.attempts = state.attempts || {};
    state.attempts[mode + ":" + to + ":" + projectKey(projectRoot)] = result;
    state.last = { ...result, projectRoot, notified: false };
    writeState(state);
  } catch { /* state is best-effort */ }
  console.log(`[${result.at}] fxmind auto-update ${result.ok ? "ok" : "failed: " + result.error}`);
  return result;
}

/** One-time message about the last automatic update, for the agent. */
function takeNotice() {
  try {
    const state = readState();
    const last = state.last;
    if (!last || last.notified) return null;
    state.last = { ...last, notified: true };
    writeState(state);
    if (last.ok) {
      return `fxmind foi atualizado automaticamente (${last.from} → ${last.to}). Avise o usuário em uma linha e peça para reiniciar o IDE/CLI para carregar o MCP e os hooks novos.`;
    }
    return `A atualização automática do fxmind (${last.from} → ${last.to}) falhou: ${last.error}. Será tentada de novo mais tarde; para forçar, rode \`fxmind --update -y\` na raiz do projeto. Log: ${logPath()}.`;
  } catch { return null; }
}

module.exports = { maybeAutoUpdate, planUpdate, runUpdate, takeNotice, resolveInstallScript, isDisabled, statePath, lockPath, logPath };

if (require.main === module && process.argv[2] === "--run") {
  const [, , , projectRoot, mode, from, to, script] = process.argv;
  const result = runUpdate(projectRoot, mode, from, to, script);
  process.exit(result.ok ? 0 : 1);
}
