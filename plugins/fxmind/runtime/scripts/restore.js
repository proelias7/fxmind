"use strict";
/**
 * Puts back what git does not carry. Memories, corrections and audits come with a clone; skills, modes and policy are
 * installed files, ignored by git, so a fresh clone (a cloud session, a teammate, a new worktree) has none of them.
 * Only files git ignores are written: anything tracked that the install rewrote is returned to how it was committed.
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { isProject } = require("./lib/plugin-project");
const { withFileLock } = require("./lib/fs-lock");

const needsRestore = (root) => isProject(root) && !fs.existsSync(path.join(root, ".fxmind", "packs.json"));

function changedFiles(root) {
  const run = spawnSync("git", ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=no", "--ignore-submodules=all"],
    { cwd: root, encoding: "utf8", windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
  return run.status === 0 ? run.stdout.split("\0").filter(Boolean).map((line) => line.slice(3)) : null;
}

/** Returns { restored, error? }. Safe to call from several processes at once: the second waits and finds it done. */
function restore(root, options = {}) {
  if (!needsRestore(root)) return { restored: false };
  return withFileLock(root, "restore", () => {
    if (!needsRestore(root)) return { restored: false };
    const before = changedFiles(root);
    const run = (options.spawn || spawnSync)(process.execPath, [path.join(__dirname, "install.js"), "--update", "-y", "--target", root], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 90000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, FXMIND_NO_SELF_UPDATE: "1", FXMIND_AUTO_UPDATE_CHILD: "1" },
    });
    if (before) {
      const prefix = spawnSync("git", ["rev-parse", "--show-prefix"], { cwd: root, encoding: "utf8", windowsHide: true }).stdout?.trim() || "";
      const mine = (changedFiles(root) || []).filter((file) => !before.includes(file) && file.startsWith(prefix));
      // Clean before the install, so the committed version is exactly what was there.
      if (mine.length) spawnSync("git", ["checkout", "-q", "HEAD", "--", ...mine.map((file) => `:/${file}`)], { cwd: root, windowsHide: true });
    }
    if (run.status !== 0) return { restored: false, error: String(run.stderr || run.error?.message || `exit ${run.status}`).trim().slice(-400) };
    return { restored: true };
  }, { timeoutMs: 100000 });
}

function runRestoreCli(argv = []) {
  const i = argv.indexOf("--target");
  const root = path.resolve(i >= 0 ? argv[i + 1] : process.cwd());
  const result = restore(root);
  if (result.error) { console.error(`fxmind restore failed: ${result.error}`); return 1; }
  if (!argv.includes("--quiet") || result.restored) {
    console.log(result.restored ? "fxmind: skills and modes of this project were put back (git does not carry them)." : "Nothing to restore.");
  }
  return 0;
}

module.exports = { needsRestore, restore, runRestoreCli };
