const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const selfUpdate = require("./self-update");

describe("self-update fallback", () => {
  it("treats a missing or unreadable global dir as unusable", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fxself-"));
    assert.equal(selfUpdate.isReadableDir(dir), true);
    assert.equal(selfUpdate.isReadableDir(path.join(dir, "missing")), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("detects npx cache runs so first installs get a global runtime", () => {
    assert.equal(selfUpdate.isNpxRun("C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\1f2e\\node_modules\\fxmind"), true);
    assert.equal(selfUpdate.isNpxRun("/home/a/.npm/_npx/1f2e/node_modules/fxmind"), true);
    assert.equal(selfUpdate.isNpxRun("/usr/local/lib/node_modules/fxmind"), false);
    assert.equal(selfUpdate.isNpxRun(path.resolve(__dirname, "..")), false);
  });

  it("keeps the fallback install under ~/.fxmind/npm", () => {
    const prefix = selfUpdate.fallbackPrefix();
    assert.equal(prefix, path.join(os.homedir(), ".fxmind", "npm"));
    assert.ok(selfUpdate.fallbackInstallScript().startsWith(prefix));
    assert.ok(selfUpdate.fallbackInstallScript().endsWith(path.join("fxmind", "scripts", "install.js")));
  });
});

function fakeInstall(root, { withPacks = true } = {}) {
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(root, "scripts", "install.js"), "");
  if (withPacks) {
    fs.mkdirSync(path.join(root, "packs", "fivem"), { recursive: true });
    fs.writeFileSync(path.join(root, "packs", "fivem", "pack.json"), "{}");
  }
  return root;
}

describe("self-update after EBUSY on Windows", () => {
  let home;
  let savedHome;
  let savedProfile;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "fxhome-"));
    savedHome = process.env.HOME;
    savedProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });
  afterEach(() => {
    process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedProfile;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("recognises npm's locked-folder errors", () => {
    assert.equal(selfUpdate.isLockedFolderError("npm error code EBUSY\nnpm error syscall rename"), true);
    assert.equal(selfUpdate.isLockedFolderError("EPERM: operation not permitted, rename"), true);
    assert.equal(selfUpdate.isLockedFolderError("npm error code E404"), false);
  });

  it("falls back to ~/.fxmind/npm when the default install fails with EBUSY", () => {
    const calls = [];
    const run = (cmd) => {
      calls.push(cmd);
      if (calls.length === 1) {
        const error = new Error("npm error code EBUSY");
        error.stderr = "npm error code EBUSY\nnpm error syscall rename";
        throw error;
      }
    };
    const result = selfUpdate.updateGlobalInstall(run);
    assert.equal(calls.length, 2);
    assert.match(calls[1], /--prefix/);
    assert.deepEqual(result, { prefix: selfUpdate.fallbackPrefix(), locked: true });
  });

  it("keeps a clean default install on the default path", () => {
    const calls = [];
    const result = selfUpdate.updateGlobalInstall((cmd) => calls.push(cmd));
    assert.equal(calls.length, 1);
    assert.deepEqual(result, { prefix: null, locked: false });
  });

  it("treats a global dir left without packs as incomplete", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fxglobal-"));
    fakeInstall(dir, { withPacks: false });
    assert.equal(selfUpdate.isCompleteInstall(dir), false);
    fakeInstall(dir);
    assert.equal(selfUpdate.isCompleteInstall(dir), true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("restarts with the fallback install, not the half-removed default one", () => {
    const globalRoot = fakeInstall(fs.mkdtempSync(path.join(os.tmpdir(), "fxglobal-")), { withPacks: false });
    const fallbackRoot = path.dirname(path.dirname(selfUpdate.fallbackInstallScript()));
    fakeInstall(fallbackRoot);
    assert.equal(selfUpdate.resolveGlobalInstallScript({ globalRoot }), selfUpdate.fallbackInstallScript());
    // Even with a complete default install, a run that just installed into the fallback uses it.
    fakeInstall(globalRoot);
    assert.equal(selfUpdate.resolveGlobalInstallScript({ globalRoot, preferFallback: true }), selfUpdate.fallbackInstallScript());
    assert.equal(selfUpdate.resolveGlobalInstallScript({ globalRoot }), path.join(globalRoot, "scripts", "install.js"));
    fs.rmSync(globalRoot, { recursive: true, force: true });
  });

  it("tells the user the PATH fxmind is still the old one and what to run", () => {
    const text = selfUpdate.fallbackNotice({ locked: true, platform: "win32" });
    assert.match(text, /PATH still runs the default npm global install/);
    assert.match(text, /npm install -g github:proelias7\/fxmind/);
    assert.ok(text.includes(path.join(selfUpdate.fallbackPrefix(), "fxmind.cmd")));
  });
});

describe("unknown pack on an incomplete install", () => {
  it("says the install has no packs instead of an empty list", () => {
    const packsDir = path.join(__dirname, "..", "packs");
    const packs = require("./packs");
    const saved = process.env.FXMIND_PACKS_DIR;
    process.env.FXMIND_PACKS_DIR = path.join(os.tmpdir(), "fx-no-external-packs");
    const original = fs.readdirSync;
    fs.readdirSync = (dir, ...rest) => (path.resolve(String(dir)) === packsDir ? [] : original(dir, ...rest));
    try {
      assert.throws(() => packs.validatePackIds(["fivem"]), /has no packs .*incomplete.*npm install -g/s);
    } finally {
      fs.readdirSync = original;
      if (saved === undefined) delete process.env.FXMIND_PACKS_DIR;
      else process.env.FXMIND_PACKS_DIR = saved;
    }
  });
});
