#!/usr/bin/env node
"use strict";

/**
 * `fxmind` from the plugin: runs the CLI the plugin carries (bin/fxmind puts it on the
 * Bash tool's PATH), so `fxmind --agent claude -y`, `fxmind context`, `fxmind graph`...
 * work with no global install.
 */
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const runtime = require("./runtime");

function main(argv = process.argv.slice(2)) {
  const dir = runtime.ensureRuntime({ env: process.env });
  if (!dir) return 1;
  const run = spawnSync(process.execPath, [path.join(dir, "scripts", "install.js"), ...argv], {
    stdio: "inherit", windowsHide: true, env: runtime.runtimeEnv(dir, process.env),
  });
  if (run.error) {
    process.stderr.write("[fxmind] " + run.error.message + "\n");
    return 1;
  }
  return run.status ?? 1;
}

if (require.main === module) process.exitCode = main();

module.exports = { main };
