"use strict";
const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const updateCheck = require("./update-check");
const auto = require("./auto-update");

let tmp, project, home, saved;

function writeManifest(extra = {}) {
  fs.mkdirSync(path.join(project, ".fxmind"), { recursive: true });
  fs.writeFileSync(path.join(project, ".fxmind", "packs.json"), JSON.stringify({ version: 1, cliVersion: "1.2.46", layoutVersion: 99, ...extra }));
}
function mockCheck(t, { local = "1.2.46", remote = "1.2.46", layoutStale = false } = {}) {
  t.mock.method(updateCheck, "checkForUpdate", async () => ({ localVersion: local, remoteVersion: remote, layoutStale }));
}
function fakeSpawn() {
  const calls = [];
  const spawn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {} }; };
  return { calls, spawn };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fxauto-"));
  project = path.join(tmp, "project");
  home = path.join(tmp, "home");
  const pkg = path.join(tmp, "global", "node_modules", "fxmind");
  fs.mkdirSync(path.join(pkg, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "scripts", "install.js"), "");
  fs.mkdirSync(home, { recursive: true });
  saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, root: process.env.FXMIND_PACKAGE_ROOT, no: process.env.FXMIND_NO_AUTO_UPDATE, child: process.env.FXMIND_AUTO_UPDATE_CHILD };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.FXMIND_PACKAGE_ROOT = pkg;
  delete process.env.FXMIND_NO_AUTO_UPDATE;
  delete process.env.FXMIND_AUTO_UPDATE_CHILD;
  writeManifest();
});
afterEach(() => {
  for (const [key, env] of [["HOME", "HOME"], ["USERPROFILE", "USERPROFILE"], ["root", "FXMIND_PACKAGE_ROOT"], ["no", "FXMIND_NO_AUTO_UPDATE"], ["child", "FXMIND_AUTO_UPDATE_CHILD"]]) {
    if (saved[key] === undefined) delete process.env[env]; else process.env[env] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("fxmind auto-update", () => {
  it("starts a detached global update when a newer release is out", async (t) => {
    mockCheck(t, { remote: "1.3.0" });
    const { calls, spawn } = fakeSpawn();
    const result = await auto.maybeAutoUpdate({ projectRoot: project, spawn });
    assert.equal(result.started, true);
    assert.deepEqual(result.plan, { mode: "global", from: "1.2.46", to: "1.3.0" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.env.FXMIND_AUTO_UPDATE_CHILD, "1");
    assert.deepEqual(calls[0].args.slice(1, 6), ["--run", path.resolve(project), "global", "1.2.46", "1.3.0"]);
  });

  it("refreshes a project left on an older fxmind without reinstalling the runtime", async (t) => {
    writeManifest({ cliVersion: "1.2.41" });
    mockCheck(t, { local: "1.3.0", remote: "1.3.0" });
    const { calls, spawn } = fakeSpawn();
    const result = await auto.maybeAutoUpdate({ projectRoot: project, spawn });
    assert.deepEqual(result.plan, { mode: "project", from: "1.2.41", to: "1.3.0" });
    let env;
    const run = auto.runUpdate(project, "project", "1.2.41", "1.3.0", "install.js", {
      spawnSync: (cmd, args, opts) => { env = opts.env; assert.deepEqual(args.slice(1), ["--update", "-y", "--target", project]); return { status: 0 }; },
    });
    assert.equal(run.ok, true);
    assert.equal(env.FXMIND_NO_SELF_UPDATE, "1");
    assert.equal(calls.length, 1);
  });

  it("does nothing when up to date, opted out, or run from a dev checkout", async (t) => {
    mockCheck(t);
    const { calls, spawn } = fakeSpawn();
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).reason, "up-to-date");
    writeManifest({ autoUpdate: false });
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).reason, "opt-out");
    assert.equal(calls.length, 0);
    // A dev checkout is never run as the updater (only an npm-installed fxmind).
    const checkout = path.join(tmp, "checkout");
    fs.mkdirSync(path.join(checkout, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(checkout, "scripts", "install.js"), "");
    process.env.FXMIND_PACKAGE_ROOT = checkout;
    assert.ok(!String(auto.resolveInstallScript()).startsWith(checkout));
  });

  it("records a failure, backs off, and tells the agent once", async (t) => {
    mockCheck(t, { remote: "1.3.0" });
    const run = auto.runUpdate(project, "global", "1.2.46", "1.3.0", "install.js", { spawnSync: () => ({ status: 1 }) });
    assert.equal(run.ok, false);
    assert.equal(fs.existsSync(auto.lockPath()), false, "lock released");
    const { calls, spawn } = fakeSpawn();
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).reason, "backoff");
    assert.equal(calls.length, 0);
    assert.match(auto.takeNotice(), /falhou/);
    assert.equal(auto.takeNotice(), null);

    auto.runUpdate(project, "global", "1.2.46", "1.3.0", "install.js", { spawnSync: () => ({ status: 0 }) });
    assert.match(auto.takeNotice(), /atualizado automaticamente \(1\.2\.46 → 1\.3\.0\)/);
  });

  it("runs one update at a time", async (t) => {
    mockCheck(t, { remote: "1.3.0" });
    fs.mkdirSync(path.dirname(auto.lockPath()), { recursive: true });
    fs.writeFileSync(auto.lockPath(), "{}");
    const { calls, spawn } = fakeSpawn();
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).reason, "running");
    assert.equal(auto.runUpdate(project, "global", "1.2.46", "1.3.0", "install.js", { spawnSync: () => ({ status: 0 }) }).reason, "running");
    assert.equal(calls.length, 0);
  });

  it("never starts from inside an update it launched", async (t) => {
    mockCheck(t, { remote: "1.3.0" });
    process.env.FXMIND_AUTO_UPDATE_CHILD = "1";
    const { calls, spawn } = fakeSpawn();
    assert.equal((await auto.maybeAutoUpdate({ projectRoot: project, spawn })).reason, "child");
    assert.equal(calls.length, 0);
  });
});
