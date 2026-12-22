/**
 * Self-update global fxmind before `fxmind --update` refreshes a project.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execSync, spawnSync } = require("child_process");

const { GITHUB_PKG } = require("./constants");
const { PACKAGE_ROOT } = require("./resolve-packs");

function isLocalDevelopmentInstall(packageRoot = PACKAGE_ROOT) {
  const root = path.resolve(packageRoot).replace(/\\/g, "/");
  return !root.includes("/node_modules/fxmind");
}

/**
 * Fallback prefix used when the default npm global dir cannot be written
 * (e.g. the npm global fxmind folder is a dead junction that even
 * `npm install -g` cannot replace, or Windows keeps one of its files locked).
 */
function fallbackPrefix() {
  return path.join(os.homedir(), ".fxmind", "npm");
}

function fallbackInstallScript(platform = process.platform) {
  const root = platform === "win32"
    ? path.join(fallbackPrefix(), "node_modules")
    : path.join(fallbackPrefix(), "lib", "node_modules");
  return path.join(root, "fxmind", "scripts", "install.js");
}

/** True when `dir` can be listed (a dead junction throws UNKNOWN here). */
function isReadableDir(dir) {
  try {
    fs.readdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when `packageRoot` is a whole fxmind install: the CLI entry and at least one
 * bundled pack. A failed `npm install -g` on Windows (EBUSY on a locked folder) can
 * leave scripts/ behind with packs/ gone, which then fails as "Unknown pack: fivem".
 */
function isCompleteInstall(packageRoot) {
  if (!packageRoot || !isReadableDir(packageRoot)) return false;
  if (!fs.existsSync(path.join(packageRoot, "scripts", "install.js"))) return false;
  const packsDir = path.join(packageRoot, "packs");
  try {
    return fs.readdirSync(packsDir, { withFileTypes: true })
      .some((entry) => entry.isDirectory() && fs.existsSync(path.join(packsDir, entry.name, "pack.json")));
  } catch {
    return false;
  }
}

function defaultGlobalPackageRoot() {
  try {
    const npmRoot = execSync("npm root -g", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return npmRoot ? path.join(npmRoot, "fxmind") : null;
  } catch {
    return null;
  }
}

/**
 * The install.js to restart with. `preferFallback` is set when this run installed
 * into ~/.fxmind/npm: the default global dir is then the one that just failed.
 */
function resolveGlobalInstallScript(options = {}) {
  const fallback = fallbackInstallScript();
  const fallbackRoot = path.dirname(path.dirname(fallback));
  if (options.preferFallback && isCompleteInstall(fallbackRoot)) return fallback;
  const globalRoot = options.globalRoot !== undefined ? options.globalRoot : defaultGlobalPackageRoot();
  if (isCompleteInstall(globalRoot)) return path.join(globalRoot, "scripts", "install.js");
  if (isCompleteInstall(fallbackRoot)) return fallback;
  return path.join(PACKAGE_ROOT, "scripts", "install.js");
}

/** npm failed because Windows kept a file or folder of the current install open. */
function isLockedFolderError(text) {
  return /\b(EBUSY|EPERM)\b|resource busy or locked/i.test(String(text || ""));
}

function runNpm(command) {
  // stderr is captured to tell a locked folder apart, then echoed so the user still sees it.
  const result = spawnSync(command, { shell: true, stdio: ["inherit", "inherit", "pipe"], encoding: "utf8" });
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) {
    const error = new Error((result.stderr || result.error?.message || `exit ${result.status}`).trim());
    error.stderr = result.stderr || "";
    throw error;
  }
}

function lastLine(text) {
  return String(text || "").trim().split(/\r?\n/).pop().slice(0, 160);
}

function updateGlobalInstall(run = runNpm) {
  try {
    run(`npm install -g ${GITHUB_PKG}`);
    return { prefix: null, locked: false };
  } catch (error) {
    const locked = isLockedFolderError(error.stderr || error.message);
    const reason = locked ? "a file of the current install is locked (EBUSY)" : lastLine(error.message);
    console.log(`[Self-update] default global install failed (${reason}).`);
    // Background auto-update: a busy file (e.g. a running MCP) is retried later,
    // not moved to another prefix the IDE config does not point at.
    if (process.env.FXMIND_SELF_UPDATE_NO_FALLBACK === "1") throw error;
    console.log(`[Self-update] retrying into ${fallbackPrefix()} ...`);
    run(`npm install -g --prefix "${fallbackPrefix()}" ${GITHUB_PKG}`);
    return { prefix: fallbackPrefix(), locked };
  }
}

/** What to tell the user after the update landed in ~/.fxmind/npm instead of the default global dir. */
function fallbackNotice({ locked = false, platform = process.platform } = {}) {
  const bin = platform === "win32"
    ? path.join(fallbackPrefix(), "fxmind.cmd")
    : path.join(fallbackPrefix(), "bin", "fxmind");
  const lines = [
    `[Self-update] fxmind was updated in ${fallbackPrefix()} and this run uses it.`,
    "[Self-update] The `fxmind` command on your PATH still runs the default npm global install, which is old or incomplete.",
  ];
  if (locked) {
    lines.push(
      "[Self-update] Something kept its files open: usually Claude Code, Cursor or another editor running the fxmind MCP, or an antivirus scan.",
      `[Self-update] Close them, then run: npm install -g ${GITHUB_PKG}`,
    );
  } else {
    lines.push(`[Self-update] Fix the npm global dir, then run: npm install -g ${GITHUB_PKG}`);
  }
  lines.push(`[Self-update] Until then, run the updated fxmind with: "${bin}"`);
  return lines.join("\n");
}

/** `npx github:…` runs from the npm cache; MCP and hooks need a stable global runtime. */
function isNpxRun(packageRoot = PACKAGE_ROOT) {
  return path.resolve(packageRoot).replace(/\\/g, "/").includes("/_npx/");
}

function maybeSelfUpdateAndReexec(argv, options = {}) {
  if (!argv.includes("--update") && !isNpxRun()) {
    return false;
  }
  if (options.noSelfUpdate) {
    return false;
  }
  if (process.env.FXMIND_NO_SELF_UPDATE === "1") {
    return false;
  }
  // Run from the Claude Code plugin: the plugin is the install, never touch the global npm package.
  if (process.env.FXMIND_PLUGIN_RUNTIME === "1") {
    return false;
  }
  if (isLocalDevelopmentInstall()) {
    console.log(
      "[Self-update] skipped (local install — run npm install -g . or npm link to refresh global)",
    );
    return false;
  }

  console.log("\n[Self-update] Updating global fxmind from GitHub...");
  let installed;
  try {
    installed = updateGlobalInstall();
  } catch (error) {
    console.log(`[Self-update] skipped: ${lastLine(error.message)}`);
    console.log(`[Self-update] fxmind was not updated. Close editors using fxmind and run: npm install -g ${GITHUB_PKG}`);
    return false;
  }

  const entry = resolveGlobalInstallScript({ preferFallback: Boolean(installed.prefix) });
  if (path.resolve(entry).startsWith(path.resolve(fallbackPrefix()))) {
    console.log(fallbackNotice({ locked: installed.locked }));
  }
  console.log("[Self-update] Restarting with updated fxmind...\n");
  const child = spawnSync(process.execPath, [entry, ...argv], {
    stdio: "inherit",
    env: { ...process.env, FXMIND_NO_SELF_UPDATE: "1" },
    cwd: process.cwd(),
  });
  process.exit(child.status ?? 1);
  return true;
}

module.exports = {
  GITHUB_PKG,
  isLocalDevelopmentInstall,
  isNpxRun,
  isReadableDir,
  isCompleteInstall,
  isLockedFolderError,
  fallbackNotice,
  fallbackPrefix,
  fallbackInstallScript,
  resolveGlobalInstallScript,
  updateGlobalInstall,
  maybeSelfUpdateAndReexec,
};
