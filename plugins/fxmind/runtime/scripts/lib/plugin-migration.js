"use strict";

/**
 * Moves a project (and the user's Claude settings) to the fxmind Claude Code plugin.
 *
 * When the CLI runs from the plugin, Claude Code gets fxmind's MCP and hooks from the plugin itself, so the old
 * registrations are retired: the `fxmind` server in the project's .mcp.json (it pointed at the global npm package),
 * fxmind's hooks in .claude/settings*.json and ~/.claude/settings.json, and the hook copies in .claude/hooks.
 * Other servers, hooks and settings are kept. Configs of other agents (.cursor/mcp.json, .codex/...) are untouched.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FXMIND_HOOK = /claude-adapter\.js|fxmind context --hook/;
const CLAUDE_HOOK_SCRIPTS = ["claude-adapter.js", "gate-guard.js", "drift-watcher.js"];

function readJson(file) {
  try { return { ok: true, data: JSON.parse(fs.readFileSync(file, "utf8")) }; } catch (error) {
    return { ok: false, missing: error.code === "ENOENT" };
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

/** Drops the `fxmind` server from an mcpServers JSON file; deletes the file when nothing else is left in it. */
function retireMcpJson(file) {
  const read = readJson(file);
  if (!read.ok || !read.data?.mcpServers?.fxmind) return false;
  delete read.data.mcpServers.fxmind;
  const otherKeys = Object.keys(read.data).filter((key) => key !== "mcpServers");
  if (!Object.keys(read.data.mcpServers).length && !otherKeys.length) fs.unlinkSync(file);
  else writeJson(file, read.data);
  return true;
}

/** Removes fxmind's hook commands from a Claude settings file, keeping every other hook and setting. */
function retireSettingsHooks(file) {
  const read = readJson(file);
  const hooks = read.ok ? read.data?.hooks : null;
  if (!hooks || typeof hooks !== "object") return false;
  let changed = false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.map((group) => {
      const list = Array.isArray(group?.hooks) ? group.hooks : [];
      const left = list.filter((hook) => !FXMIND_HOOK.test(String(hook?.command || "")));
      if (left.length !== list.length) changed = true;
      return { ...group, hooks: left };
    }).filter((group) => group.hooks.length);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (!changed) return false;
  if (!Object.keys(hooks).length) delete read.data.hooks;
  writeJson(file, read.data);
  return true;
}

function removeHookCopies(root) {
  const dir = path.join(root, ".claude", "hooks");
  const removed = [];
  let libFiles = [];
  try { libFiles = require("../hooks").HOOK_LIB_FILES; } catch { /* keep lib */ }
  for (const rel of [...CLAUDE_HOOK_SCRIPTS, ...libFiles.map((name) => path.join("lib", name))]) {
    const file = path.join(dir, rel);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      removed.push(file);
    }
  }
  for (const sub of [path.join(dir, "lib"), dir]) {
    try { if (!fs.readdirSync(sub).length) fs.rmdirSync(sub); } catch { /* not empty or missing */ }
  }
  return removed.length > 0;
}

/**
 * Retires the pre-plugin registrations. Returns the list of what changed, as relative or ~ paths.
 * `home` is the user's home (for ~/.claude/settings.json); CLAUDE_CONFIG_DIR wins when set.
 */
function retireLegacyClaude(targetRoot, options = {}) {
  const root = path.resolve(targetRoot);
  const env = options.env || process.env;
  const changes = [];
  if (retireMcpJson(path.join(root, ".mcp.json"))) changes.push(".mcp.json: removed the fxmind server (the plugin serves it)");
  for (const name of ["settings.json", "settings.local.json"]) {
    if (retireSettingsHooks(path.join(root, ".claude", name))) changes.push(`.claude/${name}: removed fxmind hooks (the plugin runs them)`);
  }
  if (removeHookCopies(root)) changes.push(".claude/hooks: removed fxmind hook copies");
  if (options.user !== false && retireSettingsHooks(path.join(claudeHome({ ...options, env }), "settings.json"))) {
    changes.push("~/.claude/settings.json: removed fxmind hooks (the plugin runs them)");
  }
  return changes;
}

function claudeHome(options = {}) {
  const env = options.env || process.env;
  return env.CLAUDE_CONFIG_DIR || path.join(options.home || os.homedir(), ".claude");
}

/** True when a Claude Code plugin that carries fxmind's MCP and hooks is enabled for this project. */
function claudePluginServes(targetRoot, options = {}) {
  const root = path.resolve(targetRoot);
  const enabled = {};
  // Later files win, as Claude Code reads them: user, project, local.
  for (const file of [
    path.join(claudeHome(options), "settings.json"),
    path.join(root, ".claude", "settings.json"),
    path.join(root, ".claude", "settings.local.json"),
  ]) Object.assign(enabled, readJson(file).data?.enabledPlugins);
  // fxmind@fxmind-local is `fxmind plugin claude`: skills only, the project keeps its registrations.
  return Object.entries(enabled).some(([id, on]) => on === true && id.startsWith("fxmind@") && id !== "fxmind@fxmind-local");
}

/** Which fxmind registrations for Claude Code the project already has. */
function claudeRegistrations(targetRoot) {
  const root = path.resolve(targetRoot);
  let settings = "";
  try { settings = fs.readFileSync(path.join(root, ".claude", "settings.json"), "utf8"); } catch { /* none */ }
  return {
    mcp: Boolean(readJson(path.join(root, ".mcp.json")).data?.mcpServers?.fxmind),
    hooks: FXMIND_HOOK.test(settings),
  };
}

/**
 * Whether an install or update may write the fxmind MCP ("mcp") or hooks ("hooks") for Claude Code.
 * Refreshing what is there is fine. Adding it is not: in a background update, or in any update while
 * the plugin serves the project.
 */
function mayRegisterClaude(targetRoot, kind, options = {}) {
  const env = options.env || process.env;
  if (claudeRegistrations(targetRoot)[kind]) return true;
  if (env.FXMIND_AUTO_UPDATE_CHILD === "1") return false;
  // --mcp / --hooks asked for by name still wins.
  return !(options.update && options[kind] !== true && claudePluginServes(targetRoot, options));
}

module.exports = {
  retireLegacyClaude, retireMcpJson, retireSettingsHooks, claudePluginServes, claudeRegistrations, mayRegisterClaude,
};
