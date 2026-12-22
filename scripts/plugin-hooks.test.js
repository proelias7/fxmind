"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const hooks = path.join(__dirname, "..", "plugins", "fxmind", "hooks");
const read = (name) => fs.readFileSync(path.join(hooks, name), "utf8");

test("Claude mod registers unfiltered lifecycle hooks only once", () => {
  const sources = ["effort.tsx", "refine.tsx", "orchestration.tsx"].map(read);
  for (const event of ["session.start", "tool.call", "turn.complete"]) {
    const escaped = event.replace(".", "\\.");
    const regex = new RegExp("on\\(['\"]" + escaped + "['\"]\\s*,", "g");
    const count = sources.reduce((sum, source) => sum + [...source.matchAll(regex)].length, 0);
    assert.equal(count, 1, event + " should have exactly one registering module");
  }
  const registration = read("register.tsx");
  assert.match(registration, /registerEffort\(on, options\)/);
  assert.doesNotMatch(registration, /registerOrchestration\(/);
});

test("Orchestration does not access unsupported Claude host APIs directly", () => {
  const source = read("orchestration.tsx");
  assert.doesNotMatch(source, /(?:const|let)\s+\w+\s*=\s*\$\.fs(?:\s|;|as)/);
  assert.doesNotMatch(source, /\$\.fs\.stat\(/);
});

test("Settings opens first, then takes in what the web panel saved", () => {
  const source = read("effort.tsx");
  const settings = source.slice(source.indexOf("async function openPluginSettings("));
  assert.ok(settings.indexOf("await update($, settingsOpen, () => true)") <
            settings.indexOf("void pullWebSettings($)"));
});

test("Claude plugin never renders or submits Gate V again", () => {
  const source=read("effort.tsx");
  for(const forbidden of ["settings-gate-v","gatev-title","gatev-review","gatev-skip","markGateV(","readGateVAsk(","answerGateV(","gate-v-choice.json","gate-v-pending.json"]){
    assert.equal(source.includes(forbidden),false,forbidden);
  }
  const config=read("refine.tsx");
  assert.doesNotMatch(config,/verify and review \(Gate V\)/);
});

test("The settings panel is one flat surface: nothing drawn behind its rows", () => {
  const ui = read("effort.tsx");
  const art = read("brand-mark.ts");
  const panel = ui.slice(ui.indexOf('<Box key="settings" position="relative"'), ui.indexOf("// A repository with no .fxmind: the band offers"));
  assert.ok(panel.length > 0);
  for (const layer of ["textureLayer(", "introLayer(", "PANEL_GLOW_SVG", "position=\"absolute\""]) assert.ok(!panel.includes(layer), layer);
  // The shared texture is a faint wash only: no dots, circuit lines or mark behind labels.
  const texture = art.slice(art.indexOf("export function textureSvg("));
  assert.doesNotMatch(texture, /fxdots|<circle|<path|MARK/);
});
test("Primary actions are light and readable on hover; choices are one click", () => {
  const ui = read("effort.tsx");
  const action = ui.slice(ui.indexOf('const panelAction ='), ui.indexOf('const checking = await read($, updateCheck)'));
  // Primary: white with dark ink. Quiet (secondary): an outline with light ink.
  assert.match(action, /backgroundColor=\{quiet \? '#ffffff0a' : '#f5f8f5'\}/);
  assert.match(action, /color=\{quiet \? DASH_TEXT : '#0b1610'\} bold=\{!quiet\}/);
  assert.match(action, /hover=\{\{ backgroundColor: "#00000000" \}\}/);
  // Looking for updates is secondary: a white "Updates" read as "an update is waiting".
  assert.match(ui, /panelAction\("settings-check-update", "Check for updates", \(\) => checkUpdateNow\(\$\), undefined, true\)/);
  assert.match(ui, /panelAction\("settings-update", "Update " \+ checking\.slice\(6\)/);
  assert.match(ui, /panelAction\("settings-save", "Save"/);
  // A short choice is a row of buttons, the one in force boxed.
  assert.match(ui, /<Button key=\{`\$\{key\}-\$\{o.value\}`\} variant="secondary"/);
});

test("Handoff CTA stays white and text stays dark, while Compact remains secondary", () => {
  const ui = read("effort.tsx");
  assert.match(ui, /handoffPillSvg\(handoffLevel\(\), false, handoffSlot\(\)\)/);
  assert.match(ui, /handoffPillSvg\(handoffLevel\(\), true, handoffSlot\(\)\)/);
  assert.match(ui, /handoffSlot\(\) \? '#111715' : handoffLook\(handoffLevel\(\)\)\.label/);
  assert.match(ui, /fill: hovered \? '#e5ece7' : '#f5f8f5'/);
});


test("Chat panel keeps only everyday settings and opens the web panel for the rest", () => {
  const source = read("effort.tsx");
  const panel = source.slice(source.indexOf('<Box key="settings" position="relative"'), source.indexOf("// A repository with no .fxmind: the band offers"));
  for (const row of ["settings-row-effort", "settings-row-model", "settings-row-refine", "settings-web", "settings-close"]) assert.ok(panel.includes(row), row);
  // Moved to the web panel.
  for (const gone of ["settings-floor", "settings-judge", "settings-skill", "settings-theme", "settings-cold", "settings-orch", "settings-card-"]) assert.ok(!panel.includes(gone), gone);
  assert.match(source, /\['panel-open', '--cwd', dir, '--page', 'settings'\]/);
  // The CLI is found without PATH too (npm's global bin is often off PATH on Windows).
  assert.match(source, /export function fxmindCandidates\(/);
  assert.match(source, /label="Report"/);
  // Web and chat share ~/.fxmind/mod-settings.json.
  assert.match(source, /\.fxmind\/mod-settings\.json/);
  assert.match(source, /await pushWebSettings\(\$\)/);
});

test("Every Svg in the mod has a non-empty alt: the desktop app draws nothing for alt=\"\"", () => {
  const dir = path.join(__dirname, "..", "plugins", "fxmind", "hooks");
  for (const file of fs.readdirSync(dir).filter((f) => /\.tsx$/.test(f) && !/\.test\./.test(f))) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    assert.doesNotMatch(source, /<(?:\w+\.)?Svg\b[^>\n]*\balt=""/, `${file}: an Svg with alt="" is never drawn on desktop`);
  }
});
