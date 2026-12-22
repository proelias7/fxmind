"use strict";
/**
 * Automatic fxmind update, in the background, fail-open.
 *
 * Triggered by the MCP server start and the sessionStart hook. Two plans:
 *
 * - "global": the global npm install is older than the latest release, or
 *   incomplete (no packs/). It is backed up, reinstalled with `npm install -g`
 *   into its own prefix and restored if npm leaves it broken. A machine with no
 *   global fxmind never gets one. The project is then refreshed.
 * - "project": the CLI is newer than the fxmind that last refreshed this project.
 *
 * Who refreshes the project: the global CLI (`fxmind --update -y`), except when
 * this runs from the Claude Code plugin (FXMIND_PLUGIN_RUNTIME=1). The plugin is
 * then the install: only its own runtime CLI touches the project, so no Claude
 * MCP or hook registration comes back. Memories and the graph are preserved.
 *
 * Self-contained: this file is also copied next to the Cursor hooks, so it only
 * requires update-check.js (copied with it), and everything is loaded up front
 * because npm may replace the folder this file came from while it runs.
 *
 * Opt out: FXMIND_NO_AUTO_UPDATE=1, or "autoUpdate": false in .fxmind/packs.json.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execSync, spawn, spawnSync } = require("child_process");

const updateCheck = require("./update-check");

/** Same as GITHUB_PKG in ../constants.js, which the hooks copy does not have. */
const GITHUB_PKG = "github:proelias7/fxmind";
const RETRY_AFTER_FAILURE_MS = 6 * 60 * 60 * 1000;
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
// Longer than the two steps of a run (npm, then the project refresh) together.
const LOCK_STALE_MS = 45 * 60 * 1000;
const FORGET_ATTEMPTS_MS = 30 * 24 * 60 * 60 * 1000;
const FORGET_BACKUP_MS = 7 * 24 * 60 * 60 * 1000;

function homeDir() { return path.join(os.homedir(), ".fxmind"); }
function statePath() { return path.join(homeDir(), "auto-update.json"); }
function lockPath() { return path.join(homeDir(), "auto-update.lock"); }
function logPath() { return path.join(homeDir(), "auto-update.log"); }
function backupDir() { return path.join(homeDir(), "auto-update-backup"); }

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
function lstat(file) {
  try { return fs.lstatSync(file); } catch { return null; }
}

function isDisabled(projectRoot) {
  if (process.env.FXMIND_NO_AUTO_UPDATE === "1") return "env";
  if (process.env.FXMIND_AUTO_UPDATE_CHILD === "1") return "child";
  // A query-only host (e.g. a reviewer agent) must not change anything.
  if (/^(1|true|yes|on)$/i.test(String(process.env.FXMIND_MCP_READONLY || "").trim())) return "readonly";
  const manifest = readManifest(projectRoot);
  if (!manifest) return "not-installed";
  if (manifest.autoUpdate === false) return "opt-out";
  return null;
}

function fromPlugin() { return process.env.FXMIND_PLUGIN_RUNTIME === "1"; }

// ── The global install ──────────────────────────────────────────────────────

function versionOf(packageRoot) {
  return readJson(path.join(packageRoot, "package.json"))?.version || null;
}

/** The CLI, the MCP server and at least one pack (same rule as self-update.js, plus package.json). */
function isCompleteGlobal(dir) {
  if (!dir || !versionOf(dir)) return false;
  if (!["install.js", "mcp-server.js"].every((name) => fs.existsSync(path.join(dir, "scripts", name)))) return false;
  try {
    return fs.readdirSync(path.join(dir, "packs"))
      .some((name) => fs.existsSync(path.join(dir, "packs", name, "pack.json")));
  } catch {
    return false;
  }
}

/** A folder npm installed. A link (npm link, npm i -g .) is a development checkout: never touched. */
function isInstalledPackageDir(dir) {
  if (!/[\\/]node_modules[\\/]fxmind$/.test(path.resolve(dir))) return false;
  const stat = lstat(dir);
  return Boolean(stat && stat.isDirectory());
}

function globalCandidates() {
  const candidates = [];
  if (process.env.FXMIND_PACKAGE_ROOT) candidates.push(process.env.FXMIND_PACKAGE_ROOT);
  try {
    const npmRoot = execSync("npm root -g", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000, windowsHide: true }).trim();
    if (npmRoot) candidates.push(path.join(npmRoot, "fxmind"));
  } catch { /* no npm on this PATH */ }
  if (process.platform === "win32" && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, "npm", "node_modules", "fxmind"));
  }
  const fallback = path.join(homeDir(), "npm");
  candidates.push(process.platform === "win32"
    ? path.join(fallback, "node_modules", "fxmind")
    : path.join(fallback, "lib", "node_modules", "fxmind"));
  return candidates;
}

/** The global fxmind folder, complete or not; null when there is none. */
function resolveGlobalDir() {
  // A run that died half way may have left no folder at all: the backup remembers it.
  const interrupted = readJson(path.join(backupDir(), "meta.json"))?.dir;
  if (interrupted && !lstat(interrupted)) return interrupted;
  return globalCandidates().map((dir) => path.resolve(dir)).find(isInstalledPackageDir) || null;
}

/** Global install.js; null when there is no global fxmind with a CLI. */
function resolveInstallScript() {
  const dir = resolveGlobalDir();
  const script = dir && path.join(dir, "scripts", "install.js");
  return script && fs.existsSync(script) ? script : null;
}

/** The npm prefix that owns `dir`, so the update lands where the install already is. */
function prefixOf(dir, platform = process.platform) {
  const parent = path.dirname(path.dirname(dir));
  return platform !== "win32" && path.basename(parent) === "lib" ? path.dirname(parent) : parent;
}

// ── Backup and restore ──────────────────────────────────────────────────────

/** Relative paths of every file and link under `dir`. */
function listTree(dir, rel = "", out = []) {
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const child = path.join(rel, entry.name);
    if (entry.isDirectory()) listTree(dir, child, out);
    else out.push(child);
  }
  return out;
}

function sameEntry(source, dest) {
  const a = lstat(source);
  const b = lstat(dest);
  if (!a || !b || a.isSymbolicLink() !== b.isSymbolicLink()) return false;
  if (a.isSymbolicLink()) return fs.readlinkSync(source) === fs.readlinkSync(dest);
  return b.isFile() && a.size === b.size && fs.readFileSync(source).equals(fs.readFileSync(dest));
}

function copyEntry(source, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (lstat(source).isSymbolicLink()) {
    fs.rmSync(dest, { force: true });
    fs.symlinkSync(fs.readlinkSync(source), dest);
    return;
  }
  if (lstat(dest) && !lstat(dest).isFile()) fs.rmSync(dest, { recursive: true, force: true });
  fs.copyFileSync(source, dest);
}

/** The command shims npm writes for the package, which a failed install may remove. */
function shimPaths(prefix, dir, platform = process.platform) {
  const bin = readJson(path.join(dir, "package.json"))?.bin;
  const names = bin && typeof bin === "object" ? Object.keys(bin) : ["fxmind", "fxmind-mcp"];
  return names.flatMap((name) => platform === "win32"
    ? ["", ".cmd", ".ps1"].map((ext) => path.join(prefix, name + ext))
    : [path.join(prefix, "bin", name)]);
}

function removeBackup() {
  fs.rmSync(backupDir(), { recursive: true, force: true });
}

/** Copies the global package and its shims to ~/.fxmind. Throws if anything cannot be copied. */
function backupGlobal(dir) {
  const root = backupDir();
  removeBackup();
  for (const rel of listTree(dir)) copyEntry(path.join(dir, rel), path.join(root, "package", rel));
  const shims = [];
  shimPaths(prefixOf(dir), dir).forEach((file, index) => {
    if (!lstat(file)) return;
    copyEntry(file, path.join(root, "shims", String(index)));
    shims.push({ file, copy: String(index) });
  });
  // Written last: a backup without it is incomplete and is never restored.
  fs.writeFileSync(path.join(root, "meta.json"), JSON.stringify({ dir, version: versionOf(dir), at: new Date().toISOString(), shims }));
}

/**
 * Puts the backed up install back, file by file. A file the running MCP keeps
 * locked is skipped when it is already right (the usual case); what could not be
 * written is returned in `failed`.
 */
function restoreGlobal() {
  const root = backupDir();
  const meta = readJson(path.join(root, "meta.json"));
  const result = { restored: 0, failed: [] };
  if (!meta) return result;
  const put = (source, dest) => {
    try {
      if (sameEntry(source, dest)) return;
      copyEntry(source, dest);
      result.restored += 1;
    } catch {
      result.failed.push(dest);
    }
  };
  const kept = listTree(path.join(root, "package"));
  for (const rel of kept) put(path.join(root, "package", rel), path.join(meta.dir, rel));
  // Drop what the failed install added.
  try {
    const known = new Set(kept);
    for (const rel of listTree(meta.dir)) {
      if (!known.has(rel)) try { fs.rmSync(path.join(meta.dir, rel), { force: true }); } catch { /* locked */ }
    }
  } catch { /* nothing there */ }
  for (const shim of meta.shims || []) put(path.join(root, "shims", shim.copy), shim.file);
  return result;
}

/**
 * A leftover backup means a run died during npm (IDE closed, machine off).
 * Unless npm had finished a newer complete install, put the old one back.
 */
function recoverInterrupted() {
  const meta = readJson(path.join(backupDir(), "meta.json"));
  if (!meta) return null;
  const finished = isCompleteGlobal(meta.dir) &&
    (!meta.version || updateCheck.compareSemver(versionOf(meta.dir), meta.version) > 0);
  // Gone for a week: most likely uninstalled on purpose since, so it is not brought back.
  const abandoned = !lstat(meta.dir) && Date.now() - Date.parse(meta.at) > FORGET_BACKUP_MS;
  const result = finished || abandoned ? { restored: 0, failed: [] } : restoreGlobal();
  if (!result.failed.length) removeBackup();
  return result;
}

// ── npm ─────────────────────────────────────────────────────────────────────

/** How to run npm with this node: npm-cli.js beside it, else the `npm` command. */
function npmCommand(execPath = process.execPath, platform = process.platform) {
  const nodeDir = path.dirname(execPath);
  for (const cli of [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ]) {
    if (fs.existsSync(cli)) return { command: execPath, prefix: [cli], shell: false };
  }
  return { command: "npm", prefix: [], shell: platform === "win32" };
}

function npmFailure(run) {
  const text = String(run.stderr || run.error?.message || "");
  if (/\b(EBUSY|EPERM)\b|resource busy or locked/i.test(text)) {
    return "a file of the global install is locked (EBUSY/EPERM): an IDE or agent is still running fxmind";
  }
  const line = text.trim().split(/\r?\n/).filter((l) => !/complete log|debug-\d+\.log/i.test(l)).pop();
  return (line || "exit " + run.status).slice(0, 200);
}

/**
 * Reinstalls the global package in place. Never leaves it worse than before:
 * on failure the backup is restored.
 */
function updateGlobalPackage(dir, to, spawner = spawnSync) {
  recoverInterrupted();
  if (!lstat(dir)) return { ok: false, error: "no global fxmind to update" };
  const current = () => isCompleteGlobal(dir) && updateCheck.compareSemver(versionOf(dir), to) >= 0;
  if (current()) return { ok: true, installed: versionOf(dir) };
  try {
    backupGlobal(dir);
  } catch (error) {
    removeBackup();
    return { ok: false, error: "could not back up the global install: " + error.message };
  }
  const npm = npmCommand();
  const args = ["install", "-g", "--prefix", prefixOf(dir), GITHUB_PKG];
  const env = { ...process.env, npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" };
  delete env.FXMIND_PLUGIN_RUNTIME;
  delete env.FXMIND_CLI;
  let run;
  try {
    run = spawner(npm.command, [...npm.prefix, ...(npm.shell ? args.map((a) => `"${a}"`) : args)], {
      cwd: homeDir(), env, shell: npm.shell, encoding: "utf8", windowsHide: true,
      timeout: RUN_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    run = { status: null, error };
  }
  for (const text of [run.stdout, run.stderr]) if (text) process.stdout.write(String(text));

  const failed = run.status !== 0;
  if (!failed && current()) {
    removeBackup();
    return { ok: true, installed: versionOf(dir) };
  }
  const error = failed ? npmFailure(run) : `npm left ${isCompleteGlobal(dir) ? "version " + versionOf(dir) : "an incomplete install"}`;
  // A complete install npm reported as fine (only older than expected) is kept.
  if (!failed && isCompleteGlobal(dir)) {
    removeBackup();
    return { ok: false, error };
  }
  const restore = restoreGlobal();
  if (restore.restored) console.log(`[auto-update] restored ${restore.restored} file(s) of the previous install`);
  if (restore.failed.length) {
    console.log(`[auto-update] could not restore ${restore.failed.length} file(s); backup kept in ${backupDir()}`);
  } else {
    removeBackup();
  }
  return { ok: false, error, restored: restore.restored, unrestored: restore.failed.length };
}

// ── Lock ────────────────────────────────────────────────────────────────────

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** Held by a live run: recent, and its process (when recorded) still exists. */
function lockHeld() {
  const stat = lstat(lockPath());
  if (!stat || Date.now() - stat.mtimeMs >= LOCK_STALE_MS) return false;
  const pid = readJson(lockPath())?.pid;
  return !Number.isInteger(pid) || isAlive(pid);
}

// Single runner per machine; a crashed run does not keep the lock.
function acquireLock() {
  fs.mkdirSync(homeDir(), { recursive: true });
  if (lockHeld()) return false;
  try { fs.unlinkSync(lockPath()); } catch { /* no lock */ }
  try {
    fs.writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: "wx" });
    return true;
  } catch { return false; }
}
function releaseLock() {
  try { if (readJson(lockPath())?.pid === process.pid) fs.unlinkSync(lockPath()); } catch {}
}

// ── Plan and run ────────────────────────────────────────────────────────────

/** The fxmind this file belongs to when it runs from the plugin: its CLI and version. */
function pluginRuntime(options = {}) {
  const root = options.runtimeRoot || path.join(__dirname, "..", "..");
  const script = path.join(root, "scripts", "install.js");
  return fs.existsSync(script) ? { script, version: versionOf(root) } : null;
}

/** True when this project was last refreshed by an fxmind older than `version`. */
function projectIsBehind(projectRoot, version, layoutStale) {
  const stamped = readManifest(projectRoot)?.cliVersion || "0.0.0";
  const order = updateCheck.compareSemver(version, stamped);
  // Never refresh with an older fxmind than the one that last did.
  return order > 0 || (order === 0 && layoutStale);
}

/**
 * What to do for this project: "global" (the global install is old or broken),
 * "project" (only this project is behind) or null. `script` is the CLI involved:
 * the one inside the global folder to update, or the one that refreshes.
 */
async function planUpdate(projectRoot, options = {}) {
  const check = await updateCheck.checkForUpdate({ projectRoot, force: Boolean(options.force) });
  if (check.skipReason === "opt-out") return null;
  const remote = check.remoteVersion;
  const dir = resolveGlobalDir();
  if (!options.skipGlobal && dir && remote) {
    const installed = versionOf(dir);
    if (!isCompleteGlobal(dir) || updateCheck.compareSemver(remote, installed) > 0) {
      return { mode: "global", from: installed || "0.0.0", to: remote, script: path.join(dir, "scripts", "install.js") };
    }
  }
  const cli = fromPlugin()
    ? pluginRuntime(options)
    : isCompleteGlobal(dir) ? { script: path.join(dir, "scripts", "install.js"), version: versionOf(dir) } : null;
  if (!cli?.version || !projectIsBehind(projectRoot, cli.version, check.layoutStale)) return null;
  return { mode: "project", from: readManifest(projectRoot)?.cliVersion || "0.0.0", to: cli.version, script: cli.script };
}

// The global install is one per machine; a project refresh is one per project.
function attemptKey(mode, to, projectRoot) {
  return mode === "global" ? `global:${to}` : `${mode}:${to}:${projectKey(projectRoot)}`;
}

/** Tried in the last 6 h. Also after a success: a plan that comes back would loop on every start. */
function recentlyTried(plan, projectRoot) {
  const last = readState().attempts?.[attemptKey(plan.mode, plan.to, projectRoot)];
  return Boolean(last) && Date.now() - Date.parse(last.at) < RETRY_AFTER_FAILURE_MS;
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
    // Test runs must never reach the network or the machine's global install.
    if (process.env.NODE_TEST_CONTEXT && !options.spawn) return { started: false, reason: "test" };
    if (lockHeld()) return { started: false, reason: "running" };
    // A broken global is repaired from the backup at once, whatever the backoff.
    if (acquireLock()) try { recoverInterrupted(); } finally { releaseLock(); }
    let plan = await planUpdate(projectRoot, options);
    if (plan && recentlyTried(plan, projectRoot)) {
      // A global update waiting to be retried does not hold back the project.
      const other = plan.mode === "global" ? await planUpdate(projectRoot, { ...options, force: false, skipGlobal: true }) : null;
      if (!other || recentlyTried(other, projectRoot)) return { started: false, reason: "backoff", plan };
      plan = other;
    }
    if (!plan) {
      return { started: false, reason: fromPlugin() || resolveGlobalDir() ? "up-to-date" : "no-global-install" };
    }
    const spawner = options.spawn || spawn;
    fs.mkdirSync(homeDir(), { recursive: true });
    const log = fs.openSync(logPath(), "a");
    const child = spawner(process.execPath, [__filename, "--run", projectRoot, plan.mode, plan.from, plan.to, plan.script], {
      cwd: projectRoot,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, FXMIND_AUTO_UPDATE_CHILD: "1" },
    });
    child.on?.("error", () => {});
    child.unref?.();
    try { fs.closeSync(log); } catch {}
    return { started: true, plan: { mode: plan.mode, from: plan.from, to: plan.to } };
  } catch (error) {
    return { started: false, reason: "error", error: String(error.message || error) };
  }
}

function recordAttempt(projectRoot, result, final) {
  try {
    const state = readState();
    const attempts = state.attempts || {};
    for (const [key, value] of Object.entries(attempts)) {
      if (Date.now() - Date.parse(value.at) > FORGET_ATTEMPTS_MS) delete attempts[key];
    }
    attempts[attemptKey(result.mode, result.to, projectRoot)] = result;
    state.attempts = attempts;
    if (final) state.last = { ...result, projectRoot, notified: false };
    writeState(state);
  } catch { /* state is best-effort */ }
}

/** `fxmind --update` on the project with `script`. Returns an error message or null. */
function refreshProject(projectRoot, script, spawner) {
  const env = { ...process.env, FXMIND_AUTO_UPDATE_CHILD: "1", FXMIND_SELF_UPDATE_NO_FALLBACK: "1", FXMIND_NO_SELF_UPDATE: "1" };
  if (env.FXMIND_PLUGIN_RUNTIME === "1") env.FXMIND_CLI = script;
  const run = spawner(process.execPath, [script, "--update", "-y", "--target", projectRoot], {
    cwd: projectRoot, env, stdio: "inherit", windowsHide: true, timeout: RUN_TIMEOUT_MS,
  });
  return run.status === 0 ? null : "project refresh failed: " + String(run.error?.message || "exit " + run.status);
}

/** Detached runner: performs the update and records the outcome. */
function runUpdate(projectRoot, mode, from, to, script, options = {}) {
  if (!acquireLock()) return { ok: false, reason: "running" };
  const spawner = options.spawnSync || spawnSync;
  const result = { ok: false, mode, from, to, at: new Date().toISOString(), error: null };
  try {
    console.log(`[${result.at}] fxmind auto-update ${mode} ${from} -> ${to} (${projectRoot})`);
    // Recorded before it starts: a run killed half way still backs off.
    recordAttempt(projectRoot, { ...result, error: "interrupted" }, false);
    if (mode === "global") {
      const global = updateGlobalPackage(path.dirname(path.dirname(path.resolve(script))), to, spawner);
      result.error = global.ok ? null : global.error;
      if (global.ok) {
        // From the plugin, only the plugin's own CLI may touch the project.
        const cli = fromPlugin() ? pluginRuntime(options) : { script, version: global.installed };
        if (cli && (!fromPlugin() || projectIsBehind(projectRoot, cli.version, updateCheck.isLayoutStale(projectRoot)))) {
          result.error = refreshProject(projectRoot, cli.script, spawner);
        }
      }
    } else {
      result.error = refreshProject(projectRoot, script, spawner);
    }
    result.ok = !result.error;
  } catch (error) {
    result.error = String(error.message || error);
  } finally {
    result.at = new Date().toISOString();
    recordAttempt(projectRoot, result, true);
    releaseLock();
  }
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
    return `A atualização automática do fxmind (${last.from} → ${last.to}) falhou: ${last.error}. Será tentada de novo mais tarde; para forçar, feche os IDEs/agentes que usam o fxmind e rode \`npm install -g ${GITHUB_PKG}\`, depois \`fxmind --update -y\` na raiz do projeto. Log: ${logPath()}.`;
  } catch { return null; }
}

module.exports = {
  GITHUB_PKG, maybeAutoUpdate, planUpdate, runUpdate, takeNotice, resolveGlobalDir, resolveInstallScript,
  isCompleteGlobal, isDisabled, prefixOf, shimPaths, backupGlobal, restoreGlobal, recoverInterrupted,
  updateGlobalPackage, statePath, lockPath, logPath, backupDir, LOCK_STALE_MS,
};

if (require.main === module && process.argv[2] === "--run") {
  const [, , , projectRoot, mode, from, to, script] = process.argv;
  const result = runUpdate(projectRoot, mode, from, to, script);
  process.exit(result.ok ? 0 : 1);
}
