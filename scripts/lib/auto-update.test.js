"use strict";
const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const updateCheck = require("./update-check");
const auto = require("./auto-update");
const migration = require("./plugin-migration");
const { GITHUB_PKG } = require("../constants");
const { isCompleteInstall } = require("../self-update");

const ENV_KEYS = ["HOME", "USERPROFILE", "APPDATA", "npm_config_prefix", "CLAUDE_CONFIG_DIR", "FXMIND_PACKAGE_ROOT",
  "FXMIND_NO_AUTO_UPDATE", "FXMIND_AUTO_UPDATE_CHILD", "FXMIND_PLUGIN_RUNTIME", "FXMIND_MCP_READONLY", "FXMIND_NO_UPDATE_CHECK"];
let tmp, project, home, prefix, globalDir, shim, saved;

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const read = (file) => fs.readFileSync(file, "utf8");
const readJson = (file) => JSON.parse(read(file));

function writeManifest(extra = {}) {
  write(path.join(project, ".fxmind", "packs.json"),
    JSON.stringify({ version: 1, cliVersion: "1.2.46", layoutVersion: 99, ...extra }));
}
/** A fake fxmind package as npm lays it out. */
function writePackage(dir, version) {
  write(path.join(dir, "package.json"), JSON.stringify({ name: "fxmind", version, bin: { fxmind: "./scripts/install.js" } }));
  write(path.join(dir, "scripts", "install.js"), "// cli " + version);
  write(path.join(dir, "scripts", "mcp-server.js"), "// mcp " + version);
  write(path.join(dir, "packs", "web", "pack.json"), "{}");
  write(path.join(dir, "node_modules", "dep", "native.node"), "DLL");
}
function mockCheck(t, { remote = "1.2.46", layoutStale = false, skipReason = null } = {}) {
  t.mock.method(updateCheck, "checkForUpdate", async () => ({ localVersion: "0.0.1", remoteVersion: remote, layoutStale, skipReason }));
}
function fakeSpawn() {
  const calls = [];
  const spawn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {} }; };
  return { calls, spawn };
}
const isNpm = (args) => args.includes("install") && args.includes("-g");
/** spawnSync stand-in: `npm` installs what the test says, the project refresh only gets recorded. */
function fakeRun({ npm = () => writePackage(globalDir, "1.3.0"), npmStatus = 0, stderr = "", refreshStatus = 0 } = {}) {
  const calls = [];
  const spawnSync = (cmd, args, opts) => {
    calls.push({ cmd, args, opts, npm: isNpm(args) });
    if (!isNpm(args)) return { status: refreshStatus };
    npm();
    return { status: npmStatus, stderr };
  };
  return { calls, spawnSync };
}
const script = () => path.join(globalDir, "scripts", "install.js");
const runGlobal = (run, options = {}) =>
  auto.runUpdate(project, "global", "1.2.46", "1.3.0", script(), { ...options, spawnSync: run.spawnSync });

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fxauto-"));
  project = path.join(tmp, "project");
  home = path.join(tmp, "home");
  prefix = path.join(tmp, "global");
  globalDir = process.platform === "win32"
    ? path.join(prefix, "node_modules", "fxmind")
    : path.join(prefix, "lib", "node_modules", "fxmind");
  shim = process.platform === "win32" ? path.join(prefix, "fxmind.cmd") : path.join(prefix, "bin", "fxmind");
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  // Nothing here may see the machine's real global install.
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, APPDATA: path.join(tmp, "appdata"), npm_config_prefix: prefix, FXMIND_PACKAGE_ROOT: globalDir,
  });
  fs.mkdirSync(home, { recursive: true });
  writePackage(globalDir, "1.2.46");
  write(shim, "shim");
  writeManifest();
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("fxmind auto-update", () => {
  it("installs from the same place and judges completeness like self-update", () => {
    assert.equal(auto.GITHUB_PKG, GITHUB_PKG);
    assert.equal(auto.isCompleteGlobal(globalDir), isCompleteInstall(globalDir));
    fs.rmSync(path.join(globalDir, "packs"), { recursive: true });
    assert.equal(auto.isCompleteGlobal(globalDir), false);
    assert.equal(isCompleteInstall(globalDir), false);
    assert.equal(auto.prefixOf(globalDir), prefix);
  });

  // (a) the global plan is about the global install, not whatever copy is running.
  it("starts a detached global update when the global install is behind the release", async (t) => {
    mockCheck(t, { remote: "1.3.0" });
    const { calls, spawn } = fakeSpawn();
    const result = await auto.maybeAutoUpdate({ projectRoot: project, spawn });
    assert.equal(result.started, true);
    assert.deepEqual(result.plan, { mode: "global", from: "1.2.46", to: "1.3.0" });
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.env.FXMIND_AUTO_UPDATE_CHILD, "1");
    assert.deepEqual(calls[0].args.slice(1), ["--run", path.resolve(project), "global", "1.2.46", "1.3.0", script()]);
  });

  it("compares the release with the global version, and repairs an incomplete global", async (t) => {
    // The running copy (localVersion 0.0.1 in the mock) is irrelevant.
    mockCheck(t, { remote: "1.2.46" });
    assert.equal(await auto.planUpdate(project), null);
    fs.rmSync(path.join(globalDir, "packs"), { recursive: true });
    const plan = await auto.planUpdate(project);
    assert.equal(plan.mode, "global");
    fs.rmSync(path.join(globalDir, "scripts", "install.js"));
    assert.equal((await auto.planUpdate(project)).mode, "global");
  });

  it("never installs a global package where there is none", async (t) => {
    mockCheck(t, { remote: "1.3.0" });
    fs.rmSync(globalDir, { recursive: true });
    const { calls, spawn } = fakeSpawn();
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).reason, "no-global-install");
    const run = fakeRun();
    assert.equal(runGlobal(run).ok, false);
    assert.equal(run.calls.length + calls.length, 0);
    assert.equal(fs.existsSync(globalDir), false);
  });

  it("leaves a linked development checkout alone", async (t) => {
    mockCheck(t, { remote: "1.3.0" });
    const checkout = path.join(tmp, "checkout");
    writePackage(checkout, "1.0.0");
    fs.rmSync(globalDir, { recursive: true });
    fs.symlinkSync(checkout, globalDir, process.platform === "win32" ? "junction" : "dir");
    assert.equal(auto.resolveGlobalDir(), null);
    process.env.FXMIND_PACKAGE_ROOT = checkout;
    assert.equal(auto.resolveInstallScript(), null);
  });

  // (b) from the plugin: only the global package itself, and the plugin's own CLI on the project.
  it("from the plugin, updates only the global package and refreshes with the plugin's CLI", (t) => {
    process.env.FXMIND_PLUGIN_RUNTIME = "1";
    const runtimeRoot = path.join(tmp, "runtime");
    writePackage(runtimeRoot, "1.2.46");
    const current = fakeRun();
    assert.equal(runGlobal(current, { runtimeRoot }).ok, true);
    assert.equal(current.calls.length, 1, "project already current: no CLI run at all");
    assert.equal(current.calls[0].npm, true);
    assert.equal(current.calls[0].opts.env.FXMIND_PLUGIN_RUNTIME, undefined);
    assert.equal(current.calls[0].args[current.calls[0].args.indexOf("--prefix") + 1].replace(/"/g, ""), prefix);
    assert.equal(current.calls[0].args.at(-1).replace(/"/g, ""), GITHUB_PKG);

    writePackage(globalDir, "1.2.46");
    writePackage(runtimeRoot, "1.3.0");
    const behind = fakeRun();
    assert.equal(runGlobal(behind, { runtimeRoot }).ok, true);
    const refresh = behind.calls[1];
    assert.equal(refresh.args[0], path.join(runtimeRoot, "scripts", "install.js"));
    assert.equal(refresh.opts.env.FXMIND_PLUGIN_RUNTIME, "1");
    assert.equal(refresh.opts.env.FXMIND_AUTO_UPDATE_CHILD, "1");
    assert.equal(refresh.opts.env.FXMIND_NO_SELF_UPDATE, "1");
  });

  it("from the plugin, a project refresh never goes through the global CLI", async (t) => {
    process.env.FXMIND_PLUGIN_RUNTIME = "1";
    mockCheck(t, { remote: "1.2.46" });
    const runtimeRoot = path.join(tmp, "runtime");
    writePackage(runtimeRoot, "1.3.0");
    const plan = await auto.planUpdate(project, { runtimeRoot });
    assert.deepEqual(plan, { mode: "project", from: "1.2.46", to: "1.3.0", script: path.join(runtimeRoot, "scripts", "install.js") });
    // A plugin older than what last refreshed the project does not downgrade it.
    writeManifest({ cliVersion: "1.4.0", layoutVersion: 1 });
    mockCheck(t, { remote: "1.2.46", layoutStale: true });
    assert.equal(await auto.planUpdate(project, { runtimeRoot }), null);
  });

  // (c) outside the plugin: global update, then the new global CLI refreshes the project.
  it("outside the plugin, updates the global and then refreshes the project with it", () => {
    const run = fakeRun();
    const result = runGlobal(run);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(run.calls.map((call) => call.npm), [true, false]);
    assert.deepEqual(run.calls[1].args, [script(), "--update", "-y", "--target", project]);
    assert.equal(run.calls[1].opts.env.FXMIND_NO_SELF_UPDATE, "1");
    assert.equal(run.calls[1].opts.env.FXMIND_PLUGIN_RUNTIME, undefined);
    assert.equal(fs.existsSync(auto.backupDir()), false, "backup removed");
    assert.match(auto.takeNotice(), /atualizado automaticamente \(1\.2\.46 → 1\.3\.0\)/);
    assert.equal(auto.takeNotice(), null);
  });

  it("refreshes a project left on an older fxmind without reinstalling the runtime", async (t) => {
    writeManifest({ cliVersion: "1.2.41" });
    mockCheck(t);
    const { calls, spawn } = fakeSpawn();
    const result = await auto.maybeAutoUpdate({ projectRoot: project, spawn });
    assert.deepEqual(result.plan, { mode: "project", from: "1.2.41", to: "1.2.46" });
    const run = fakeRun();
    assert.equal(auto.runUpdate(project, "project", "1.2.41", "1.2.46", script(), { spawnSync: run.spawnSync }).ok, true);
    assert.deepEqual(run.calls.map((call) => call.npm), [false]);
    assert.equal(run.calls[0].opts.env.FXMIND_NO_SELF_UPDATE, "1");
    assert.equal(calls.length, 1);
  });

  // (d) a failed npm install never leaves the global broken.
  function halfDoneInstall() {
    fs.rmSync(path.join(globalDir, "packs"), { recursive: true });
    fs.writeFileSync(path.join(globalDir, "package.json"), "{ half written");
    write(path.join(globalDir, "scripts", "added-by-new.js"), "x");
    fs.rmSync(shim);
  }
  function assertOldInstall() {
    assert.equal(auto.isCompleteGlobal(globalDir), true);
    assert.equal(readJson(path.join(globalDir, "package.json")).version, "1.2.46");
    assert.equal(fs.existsSync(path.join(globalDir, "scripts", "added-by-new.js")), false);
    assert.equal(read(shim), "shim");
  }

  it("restores the previous install when npm fails half way, and records why", () => {
    const run = fakeRun({ npm: halfDoneInstall, npmStatus: 1, stderr: "npm error code EBUSY\nnpm error resource busy or locked, rename" });
    const result = runGlobal(run);
    assert.equal(result.ok, false);
    assert.match(result.error, /EBUSY/);
    assert.equal(run.calls.length, 1, "no project refresh after a failed install");
    assertOldInstall();
    assert.equal(fs.existsSync(auto.backupDir()), false);
    assert.equal(fs.existsSync(auto.lockPath()), false);
    assert.match(auto.takeNotice(), /falhou.*EBUSY/);
  });

  it("restores when npm removed the whole folder, or reported success over an incomplete one", () => {
    assert.equal(runGlobal(fakeRun({ npm: () => fs.rmSync(globalDir, { recursive: true }), npmStatus: 1 })).ok, false);
    assertOldInstall();
    assert.equal(runGlobal(fakeRun({ npm: halfDoneInstall })).ok, false);
    assertOldInstall();
  });

  it("restores around a locked file that did not change, and keeps the backup when it cannot", (t) => {
    const dll = path.join(globalDir, "node_modules", "dep", "native.node");
    const copy = fs.copyFileSync;
    let locked = dll;
    t.mock.method(fs, "copyFileSync", (from, to, ...rest) => {
      if (to === locked) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return copy(from, to, ...rest);
    });
    // Untouched locked DLL: nothing to write, the restore is complete.
    assert.equal(runGlobal(fakeRun({ npm: halfDoneInstall, npmStatus: 1 })).ok, false);
    assertOldInstall();
    assert.equal(fs.existsSync(auto.backupDir()), false);
    // A locked file that npm did change stays in the backup for the next run.
    locked = path.join(globalDir, "scripts", "mcp-server.js");
    assert.equal(runGlobal(fakeRun({ npm: () => fs.writeFileSync(locked, "changed"), npmStatus: 1 })).ok, false);
    assert.equal(fs.existsSync(path.join(auto.backupDir(), "meta.json")), true);
    locked = null;
    assert.deepEqual(auto.recoverInterrupted().failed, []);
    assert.equal(read(path.join(globalDir, "scripts", "mcp-server.js")), "// mcp 1.2.46");
  });

  it("does not start npm when the install cannot be backed up", (t) => {
    t.mock.method(fs, "copyFileSync", () => { throw new Error("ENOSPC"); });
    const run = fakeRun();
    const result = runGlobal(run);
    assert.match(result.error, /back up/);
    assert.equal(run.calls.length, 0);
    assert.equal(auto.isCompleteGlobal(globalDir), true);
  });

  it("puts a global broken by a killed run back on the next start, despite the backoff", async (t) => {
    mockCheck(t);
    for (const breakIt of [halfDoneInstall, () => { fs.rmSync(globalDir, { recursive: true }); fs.rmSync(shim); }]) {
      auto.backupGlobal(globalDir);
      breakIt();
      await auto.maybeAutoUpdate({ projectRoot: project, spawn: fakeSpawn().spawn });
      assertOldInstall();
      assert.equal(fs.existsSync(auto.backupDir()), false);
    }
    // A folder missing for over a week was uninstalled, not broken: nothing comes back.
    auto.backupGlobal(globalDir);
    fs.rmSync(globalDir, { recursive: true });
    const meta = path.join(auto.backupDir(), "meta.json");
    fs.writeFileSync(meta, JSON.stringify({ ...readJson(meta), at: new Date(Date.now() - 8 * 86400000).toISOString() }));
    auto.recoverInterrupted();
    assert.equal(fs.existsSync(globalDir), false);
    assert.equal(fs.existsSync(auto.backupDir()), false);
    writePackage(globalDir, "1.2.46");

    // npm had finished a newer complete install: that one stays.
    auto.backupGlobal(globalDir);
    writePackage(globalDir, "1.3.0");
    auto.recoverInterrupted();
    assert.equal(readJson(path.join(globalDir, "package.json")).version, "1.3.0");
  });

  // (e) opt-outs, lock, backoff.
  it("does nothing when up to date, opted out, read-only, nested or under test", async (t) => {
    mockCheck(t);
    const { calls, spawn } = fakeSpawn();
    const reason = async (options = { spawn }) => (await auto.maybeAutoUpdate({ projectRoot: project, ...options })).reason;
    assert.equal(await reason(), "up-to-date");
    mockCheck(t, { remote: "1.3.0" });
    assert.equal(await reason({}), "test");
    mockCheck(t, { remote: "1.3.0", skipReason: "opt-out" });
    assert.equal(await reason(), "up-to-date");
    mockCheck(t, { remote: "1.3.0" });
    writeManifest({ autoUpdate: false });
    assert.equal(await reason(), "opt-out");
    writeManifest();
    for (const [key, expected] of [["FXMIND_NO_AUTO_UPDATE", "env"], ["FXMIND_AUTO_UPDATE_CHILD", "child"], ["FXMIND_MCP_READONLY", "readonly"]]) {
      process.env[key] = "1";
      assert.equal(await reason(), expected);
      delete process.env[key];
    }
    fs.rmSync(path.join(project, ".fxmind"), { recursive: true });
    assert.equal(await reason(), "not-installed");
    assert.equal(calls.length, 0);
  });

  it("backs off a failed global update for every project, without holding back their refresh", async (t) => {
    mockCheck(t, { remote: "1.3.0" });
    assert.equal(runGlobal(fakeRun({ npm: () => {}, npmStatus: 1 })).ok, false);
    const { calls, spawn } = fakeSpawn();
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).reason, "backoff");
    project = path.join(tmp, "other");
    writeManifest();
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).reason, "backoff");
    assert.equal(calls.length, 0);
    writeManifest({ cliVersion: "1.2.40" });
    const result = await auto.maybeAutoUpdate({ projectRoot: project, spawn });
    assert.equal(result.plan.mode, "project");
    // Six hours later the global update is tried again.
    const state = readJson(auto.statePath());
    for (const attempt of Object.values(state.attempts)) attempt.at = new Date(Date.now() - 7 * 3600 * 1000).toISOString();
    fs.writeFileSync(auto.statePath(), JSON.stringify(state));
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).plan.mode, "global");
  });

  it("does not repeat on every start a refresh that left the project behind, or one that was killed", async (t) => {
    writeManifest({ cliVersion: "1.2.41" });
    mockCheck(t);
    const { calls, spawn } = fakeSpawn();
    auto.runUpdate(project, "project", "1.2.41", "1.2.46", script(), { spawnSync: fakeRun().spawnSync });
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).reason, "backoff");
    // Killed during the run: the attempt was already on record.
    fs.rmSync(auto.statePath());
    let recorded;
    auto.runUpdate(project, "project", "1.2.41", "1.2.46", script(), {
      spawnSync: () => { recorded = readJson(auto.statePath()); return { status: 0 }; },
    });
    assert.equal(Object.values(recorded.attempts)[0].error, "interrupted");
    assert.equal(calls.length, 0);
  });

  it("runs one update at a time, and takes over a dead or stale lock", async (t) => {
    mockCheck(t, { remote: "1.3.0" });
    write(auto.lockPath(), JSON.stringify({ pid: process.pid }));
    const { calls, spawn } = fakeSpawn();
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).reason, "running");
    assert.equal(runGlobal(fakeRun()).reason, "running");
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(auto.lockPath()), true, "another run's lock is not released");

    const old = new Date(Date.now() - auto.LOCK_STALE_MS - 1000);
    fs.utimesSync(auto.lockPath(), old, old);
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).started, true);
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    write(auto.lockPath(), JSON.stringify({ pid: dead }));
    assert.equal(runGlobal(fakeRun()).ok, true);
    assert.equal(fs.existsSync(auto.lockPath()), false);
  });

  // (f) the copy installed beside the Cursor hooks has everything it requires.
  it("loads and plans from the hooks copy", () => {
    const { copyHookBundle } = require("../hooks");
    copyHookBundle(project);
    const copy = path.join(project, ".cursor", "hooks", "lib", "auto-update.js");
    const run = spawnSync(process.execPath, ["-e",
      "require(process.argv[1]).planUpdate(process.argv[2]).then((p) => console.log(JSON.stringify(p)))", copy, project],
    { encoding: "utf8", env: { ...process.env, FXMIND_NO_UPDATE_CHECK: "1" } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "null");
    // Its runner works too: a project refresh with a stand-in CLI.
    const done = spawnSync(process.execPath, [copy, "--run", project, "project", "1", "2", script()], { encoding: "utf8", env: process.env });
    assert.equal(done.status, 0, done.stdout + done.stderr);
  });
});

describe("Claude registrations during updates", () => {
  const { installProjectCursorIntegration } = require("../install/integrations");
  const agents = [{ id: "claude" }, { id: "cursor" }];
  const options = () => ({ target: project, update: true, command: true, fivem: false });
  const mcp = () => path.join(project, ".mcp.json");
  const settings = () => path.join(project, ".claude", "settings.json");

  beforeEach(() => {
    write(path.join(project, ".claude", "skills", "fxmind", "SKILL.md"), "x");
    write(path.join(project, ".cursor", "skills", "fxmind", "SKILL.md"), "x");
    process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "claude-home");
  });
  const update = () => installProjectCursorIntegration(project, options(), agents, []);

  it("a background update adds none to a project without them", () => {
    process.env.FXMIND_AUTO_UPDATE_CHILD = "1";
    update();
    assert.equal(fs.existsSync(mcp()), false);
    assert.equal(fs.existsSync(settings()), false);
    assert.equal(fs.existsSync(path.join(project, ".cursor", "mcp.json")), true, "other agents are refreshed");
  });

  it("a user's update adds none while the plugin is enabled, and adds them otherwise", () => {
    write(path.join(tmp, "claude-home", "settings.json"), JSON.stringify({ enabledPlugins: { "fxmind@fxmind": true } }));
    assert.equal(migration.claudePluginServes(project), true);
    update();
    assert.equal(fs.existsSync(mcp()), false);
    assert.equal(fs.existsSync(settings()), false);
    // The skills-only local plugin serves neither MCP nor hooks.
    write(path.join(tmp, "claude-home", "settings.json"), JSON.stringify({ enabledPlugins: { "fxmind@fxmind-local": true } }));
    update();
    assert.equal(migration.claudeRegistrations(project).mcp, true);
    assert.equal(migration.claudeRegistrations(project).hooks, true);
  });

  it("from the plugin in the background, legacy registrations are neither retired nor rewritten", () => {
    write(mcp(), JSON.stringify({ mcpServers: { fxmind: { command: "node", args: ["old"] } } }));
    write(settings(), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "fxmind context --hook" }] }] } }));
    write(path.join(tmp, "claude-home", "settings.json"), read(settings()));
    const before = [mcp(), settings(), path.join(tmp, "claude-home", "settings.json")].map(read);
    process.env.FXMIND_PLUGIN_RUNTIME = "1";
    process.env.FXMIND_AUTO_UPDATE_CHILD = "1";
    update();
    require("./health").runHealth(project, { fix: true, skipVersion: true });
    assert.deepEqual([mcp(), settings(), path.join(tmp, "claude-home", "settings.json")].map(read), before);
    // A setup the user starts still moves the project to the plugin.
    delete process.env.FXMIND_AUTO_UPDATE_CHILD;
    update();
    assert.equal(fs.existsSync(mcp()), false);
  });
});
