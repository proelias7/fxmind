#!/usr/bin/env node
"use strict";
/**
 * End-to-end check of the background auto-update against a real npm, made for Windows:
 * an IDE holds the old global MCP open (with sharp's native DLL loaded) while this
 * checkout's auto-update reinstalls the global package.
 *
 * Everything lives in a temporary HOME and npm prefix, so it can be run anywhere
 * (also Linux) without touching the machine's global install:
 *   node scripts/ci/windows-update-check.js
 * The remote release is GitHub main.
 */
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// fxmind 1.2.56: has global installs, MCP and sharp, and no auto-update of its own.
const OLD_SHA = "54da9a6859f50197e91571787cb1b417cabb594f";
const WIN = process.platform === "win32";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fxupdate-")));
const prefix = path.join(tmp, "prefix");
const globalDir = WIN ? path.join(prefix, "node_modules", "fxmind") : path.join(prefix, "lib", "node_modules", "fxmind");
const home = path.join(tmp, "home");
fs.mkdirSync(home, { recursive: true });
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  APPDATA: path.join(tmp, "appdata"),
  CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
  npm_config_prefix: prefix,
  FXMIND_SKIP_PLUGIN: "1",
});
for (const key of ["FXMIND_PACKAGE_ROOT", "FXMIND_PLUGIN_RUNTIME", "FXMIND_AUTO_UPDATE_CHILD", "FXMIND_NO_AUTO_UPDATE",
  "FXMIND_NO_SELF_UPDATE", "FXMIND_NO_UPDATE_CHECK", "FXMIND_TARGET", "FXMIND_MCP_READONLY"]) delete process.env[key];
// Node's https only goes through a proxy when told to.
if (process.env.HTTPS_PROXY) process.env.NODE_USE_ENV_PROXY = "1";

const auto = require("../lib/auto-update");
const updateCheck = require("../lib/update-check");

const log = (line) => console.log(`\n=== ${line}`);
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const version = () => readJson(path.join(globalDir, "package.json")).version;
const stamped = (project) => readJson(path.join(project, ".fxmind", "packs.json")).cliVersion;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", windowsHide: true, timeout: 10 * 60 * 1000, ...options });
  assert.equal(result.status, 0, `${command} ${args.join(" ")} → ${result.error?.message || result.status}`);
  return result;
}

function installOldGlobal() {
  log(`installing the old global (${OLD_SHA.slice(0, 7)}) in ${prefix}`);
  const args = ["install", "-g", "--prefix", prefix, `github:proelias7/fxmind#${OLD_SHA}`, "--no-audit", "--no-fund"];
  // npm.cmd needs a shell on Windows.
  run("npm", WIN ? args.map((a) => `"${a}"`) : args, { shell: WIN, cwd: tmp });
  assert.equal(version(), "1.2.56");
  assert.ok(auto.isCompleteGlobal(globalDir), "old global is complete");
}

/** A project set up by the old global, with its Claude and Cursor registrations. */
function initProject(name) {
  const project = path.join(tmp, name);
  fs.mkdirSync(project);
  run(process.execPath, [path.join(globalDir, "scripts", "install.js"), "--agent", "claude,cursor", "--pack", "web",
    "--project", "--no-plugin", "-y", "--target", project], { cwd: project, env: { ...process.env, FXMIND_NO_SELF_UPDATE: "1" } });
  assert.equal(stamped(project), "1.2.56");
  return project;
}

/** The old MCP server as an IDE runs it: initialized, with sharp's native library loaded. */
async function openOldMcp(project) {
  const preload = path.join(tmp, "load-sharp.js");
  fs.writeFileSync(preload, `
const sharp = require(require.resolve("sharp", { paths: [${JSON.stringify(globalDir)}] }));
sharp({ create: { width: 2, height: 2, channels: 3, background: "#000" } }).png().toBuffer()
  .then((png) => process.stderr.write("SHARP_LOADED " + png.length + "\\n"));
`);
  const child = spawn(process.execPath, ["-r", preload, path.join(globalDir, "scripts", "mcp-server.js")], {
    cwd: project, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    env: { ...process.env, FXMIND_TARGET: project, FXMIND_NO_AUTO_UPDATE: "1" },
  });
  let out = "", err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ci", version: "1" } } }) + "\n");
  const deadline = Date.now() + 60000;
  while (!(out.includes('"serverInfo"') && err.includes("SHARP_LOADED"))) {
    assert.ok(child.exitCode === null && Date.now() < deadline, "old MCP did not start: " + err);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  log(`old MCP running (pid ${child.pid}), initialized, sharp loaded`);
  return child;
}

async function close(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  await gone;
}

/** maybeAutoUpdate as the MCP calls it, but waiting for the runner instead of detaching it. */
async function autoUpdate(project) {
  let status = null;
  const result = await auto.maybeAutoUpdate({
    projectRoot: project,
    force: true,
    spawn: (command, args, options) => {
      status = spawnSync(command, args, { ...options, detached: false, stdio: "inherit", timeout: 12 * 60 * 1000 }).status;
      return { unref() {} };
    },
  });
  log(`auto-update: ${JSON.stringify(result)}, runner exit ${status}`);
  return { ...result, status };
}

const lastAttempt = () => readJson(auto.statePath()).last;

function fxmindVersionCommand() {
  const shim = WIN ? path.join(prefix, "fxmind.cmd") : path.join(prefix, "bin", "fxmind");
  const result = spawnSync(WIN ? `"${shim}"` : shim, ["--version"], { shell: WIN, encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, "fxmind --version: " + (result.stderr || result.error?.message));
  return result.stdout.trim();
}

function assertUpdated(remote) {
  assert.ok(updateCheck.compareSemver(version(), remote) >= 0, `global is ${version()}, remote is ${remote}`);
  assert.ok(auto.isCompleteGlobal(globalDir), "updated global is complete");
  assert.equal(fxmindVersionCommand(), "fxmind " + version());
  assert.equal(fs.existsSync(auto.backupDir()), false, "no backup left");
}

async function main() {
  let mcp = null;
  try {
    const check = await updateCheck.checkForUpdate({ projectRoot: tmp, force: true });
    const remote = check.remoteVersion;
    assert.ok(remote, "could not read the remote version from GitHub");
    assert.ok(updateCheck.compareSemver(remote, "1.2.56") > 0);
    log(`platform ${process.platform}, node ${process.version}, remote ${remote}`);

    installOldGlobal();
    const project = initProject("project");

    log("1. update while the old MCP is open");
    mcp = await openOldMcp(project);
    const first = await autoUpdate(project);
    assert.equal(first.started, true);
    assert.equal(mcp.exitCode, null, "the old MCP survived the update");
    if (updateCheck.compareSemver(version(), remote) >= 0) {
      log(`BRANCH: updated with the MCP open (global ${version()}; run recorded ${lastAttempt().ok ? "ok" : lastAttempt().error})`);
      assertUpdated(remote);
    } else {
      log(`BRANCH: npm failed with the MCP open and the old global was kept: ${lastAttempt().error}`);
      assert.equal(version(), "1.2.56");
      assert.ok(auto.isCompleteGlobal(globalDir), "old global is intact");
      assert.ok(fs.readdirSync(path.join(globalDir, "packs")).length, "packs/ present");
      assert.equal(fxmindVersionCommand(), "fxmind 1.2.56");
      assert.equal(lastAttempt().ok, false, "the failure is on record");
      assert.equal((await autoUpdate(project)).reason, "backoff");
    }

    log("2. MCP closed, backoff cleared");
    await close(mcp);
    fs.rmSync(auto.statePath(), { force: true });
    const second = await autoUpdate(project);
    if (second.started) assert.equal(second.status, 0, lastAttempt().error);
    assertUpdated(remote);
    assert.equal(stamped(project), version(), "the project was refreshed");

    log("3. from the Claude Code plugin (FXMIND_PLUGIN_RUNTIME=1), old global again");
    fs.rmSync(auto.statePath(), { force: true });
    installOldGlobal();
    const pluginProject = initProject("plugin-project");
    const registrations = [".mcp.json", path.join(".claude", "settings.json")].map((rel) => path.join(pluginProject, rel));
    const before = registrations.map((file) => fs.readFileSync(file, "utf8"));
    process.env.FXMIND_PLUGIN_RUNTIME = "1";
    const third = await autoUpdate(pluginProject);
    assert.equal(third.started, true);
    assert.equal(third.status, 0, lastAttempt().error);
    assertUpdated(remote);
    registrations.forEach((file, i) => assert.equal(fs.readFileSync(file, "utf8"), before[i], file + " changed"));
    log(`global ${version()}; project stamped ${stamped(pluginProject)}; .mcp.json and .claude/settings.json unchanged`);

    log("all scenarios passed");
  } finally {
    await close(mcp);
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch { /* left in the temp folder */ }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
