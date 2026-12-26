"use strict";

// The chat mod's settings, shared with the web panel through ~/.fxmind/mod-settings.json.
// The mod keeps only everyday choices in its own panel; everything else is edited here,
// and the mod reads this file back (at start, when its panel opens and every few seconds).

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const one = (...values) => (v) => values.includes(v);
const steps = (...values) => (v) => values.map(String).includes(String(v));
const HIDEABLE = ["handoff", "timer", "reason", "progress", "sounds", "swamp", "hot", "cold"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** Every setting, by the mod's own option name, and the values it accepts. */
const FIELDS = {
  judge: one("auto", "haiku", "jev"),
  effortBias: steps(-2, -1, 0, 1, 2),
  effortFloor: one(...EFFORTS),
  effortCeiling: one(...EFFORTS),
  helpers: one("on", "off"),
  modelAuto: one("on", "off"),
  compactWith: one("haiku", "session"),
  refine: one("auto", "command", "off"),
  refineWith: one("haiku", "sonnet", "opus", "session"),
  refineClear: one("on", "off"),
  refineSend: one("send", "fill"),
  handoffSkill: (v) => typeof v === "string" && /^\/?[\w:.-]{0,80}$/.test(v.trim()),
  handoffAfter: one("continue", "confirm", "copy"),
  handoffButton: one("advised", "always"),
  swampAt: steps(10, 20, 30, 40, 50, 60, 70, 80),
  coldPrompt: one("off", "block", "compact"),
  coldAt: steps(50, 100, 150, 200, 300, 400),
  hide: (v) => typeof v === "string" && v.split(",").filter(Boolean).every((p) => HIDEABLE.includes(p.trim())),
  layout: one("default", "minimal"),
  theme: one("mint", "violet", "orange", "rose"),
  appearance: one("auto", "dark", "light"),
  language: one("en", "pt-BR"),
  projectSetup: one("ask", "auto", "off"),
  learnRules: one("auto", "ask"),
  dream: one("on", "script", "off"),
};

const homeDir = (home) => home || process.env.USERPROFILE || process.env.HOME || os.homedir();
const settingsPath = (home) => path.join(homeDir(home), ".fxmind", "mod-settings.json");
const keyPath = (home) => path.join(homeDir(home), ".fxmind", "jev.env");

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function hasJevKey(home) {
  try {
    return /^\s*FXMIND_JEV_API_KEY\s*=\s*"?[^"\s]+/m.test(fs.readFileSync(keyPath(home), "utf8"));
  } catch {
    return false;
  }
}

/** The saved settings (only the known, valid ones) and whether a TypeSafe key is on disk. */
function getModSettings(home) {
  const raw = readJson(settingsPath(home));
  const settings = {};
  for (const [name, valid] of Object.entries(FIELDS)) {
    if (raw[name] !== undefined && valid(raw[name])) settings[name] = String(raw[name]);
  }
  return { settings, hasKey: hasJevKey(home), path: settingsPath(home) };
}

/** Same line format as the mod's withJevKey: replaced where it is, added where it is not. */
function withJevKey(text, key) {
  const line = "FXMIND_JEV_API_KEY=" + JSON.stringify(key);
  const re = /^\s*FXMIND_JEV_API_KEY\s*=.*$/m;
  if (re.test(text)) return text.replace(re, () => line);
  return text + (text && !text.endsWith("\n") ? "\n" : "") + line + "\n";
}

/** Merges valid settings into the file; a key, when given, goes to jev.env and turns the judge to Jev. */
function putModSettings(body = {}, home) {
  const incoming = body && typeof body.settings === "object" && body.settings ? body.settings : {};
  const bad = Object.entries(incoming).filter(([name, value]) => !FIELDS[name] || !FIELDS[name](value));
  if (bad.length) return { ok: false, status: 400, error: "Valor inválido: " + bad.map(([n]) => n).join(", ") };
  const file = settingsPath(home);
  const next = { ...getModSettings(home).settings };
  // Tells the mod a key was saved here (see its keyFromFile), and survives later saves.
  const { keySavedAt } = readJson(file);
  if (typeof keySavedAt === "string") next.keySavedAt = keySavedAt;
  for (const [name, value] of Object.entries(incoming)) {
    next[name] = name === "handoffSkill" ? String(value).trim().replace(/^\//, "") : String(value);
  }
  const key = typeof body.key === "string" ? body.key.trim() : "";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (key) {
    let before = "";
    try { before = fs.readFileSync(keyPath(home), "utf8"); } catch { /* new file */ }
    fs.writeFileSync(keyPath(home), withJevKey(before, key), { mode: 0o600 });
    if (next.judge !== "jev") next.judge = "jev";
    next.keySavedAt = String(Date.now());
  }
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
  return { ok: true, ...getModSettings(home) };
}

module.exports = { FIELDS, getModSettings, putModSettings, settingsPath, withJevKey };
