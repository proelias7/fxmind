"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { getModSettings, putModSettings, settingsPath } = require("./panel-mod-settings");

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-mod-settings-"));

describe("chat mod settings shared with the web panel", () => {
  it("reads nothing from a missing file and keeps only valid values", () => {
    const home = tmpHome();
    assert.deepEqual(getModSettings(home).settings, {});
    fs.mkdirSync(path.join(home, ".fxmind"), { recursive: true });
    fs.writeFileSync(settingsPath(home), JSON.stringify({ theme: "rose", effortFloor: "huge", hide: "timer,cold", junk: "x" }));
    assert.deepEqual(getModSettings(home).settings, { theme: "rose", hide: "timer,cold" });
  });
  it("merges a save into the file and refuses invalid values", () => {
    const home = tmpHome();
    assert.equal(putModSettings({ settings: { theme: "violet", coldAt: "150" } }, home).ok, true);
    assert.equal(putModSettings({ settings: { swampAt: "70", handoffSkill: "/my-handoff" } }, home).ok, true);
    assert.deepEqual(getModSettings(home).settings, { theme: "violet", coldAt: "150", swampAt: "70", handoffSkill: "my-handoff" });
    const bad = putModSettings({ settings: { coldAt: "123" } }, home);
    assert.equal(bad.ok, false);
    assert.equal(getModSettings(home).settings.coldAt, "150");
  });
  it("writes a pasted key to jev.env and turns the judge to Jev", () => {
    const home = tmpHome();
    const result = putModSettings({ settings: {}, key: " tk-123 " }, home);
    assert.equal(result.hasKey, true);
    assert.equal(result.settings.judge, "jev");
    assert.match(fs.readFileSync(path.join(home, ".fxmind", "jev.env"), "utf8"), /FXMIND_JEV_API_KEY="tk-123"/);
    const mark = JSON.parse(fs.readFileSync(settingsPath(home), "utf8")).keySavedAt;
    assert.match(mark, /^\d+$/);
    assert.equal(putModSettings({ settings: { theme: "rose" } }, home).ok, true);
    assert.equal(JSON.parse(fs.readFileSync(settingsPath(home), "utf8")).keySavedAt, mark);
  });
});
