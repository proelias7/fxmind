/**
 * install/integrations — hooks, MCP, and FiveM RCON wiring into the target project.
 */
const fs = require("fs");
const path = require("path");

const { installHooks, isGitHookInstalled } = require("../hooks");
const { installMcp, mcpLaunchWarnings } = require("../mcp-install");
const fivemRcon = require("../fivem-rcon");
const fxpilot = require("../fxpilot");
const { installClaudePromptHook } = require("../prompt-context");
const { mayRegisterClaude } = require("../lib/plugin-migration");

function cursorHooksPresent(targetRoot) {
  return fs.existsSync(path.join(path.resolve(targetRoot), ".cursor", "hooks.json"));
}

function cursorHookScriptsPresent(targetRoot) {
  const hooksDir = path.join(path.resolve(targetRoot), ".cursor", "hooks");
  return (
    fs.existsSync(path.join(hooksDir, "pre-commit.js")) ||
    fs.existsSync(path.join(hooksDir, "gate-guard.js"))
  );
}

function fivemInstallMarkersPresent(targetRoot) {
  const root = path.resolve(targetRoot);
  if (fs.existsSync(path.join(root, ".vscode", "fivem-start.ps1"))) {
    return true;
  }

  const tasksPath = path.join(root, ".vscode", "tasks.json");
  if (fs.existsSync(tasksPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(tasksPath, "utf8"));
      if ((data.tasks || []).some((t) => t && t.label === "fivem-start")) {
        return true;
      }
    } catch {
      // ignore invalid tasks.json
    }
  }

  if (fivemRcon.isFivemInstalled(root)) {
    return true;
  }

  const fxCandidates = [
    path.join(root, "artifacts", "FXServer.exe"),
    path.join(root, "FXServer.exe"),
    path.join(root, "artifacts", "FXServer"),
    path.join(root, "FXServer"),
  ];
  return fxCandidates.some((p) => fs.existsSync(p));
}

function shouldInstallHooks(options, agents) {
  if (options.hooks === false) return false;
  if (options.hooks === true) return true;
  const cursorSelected = agents.some((agent) => agent.id === "cursor");
  const hasHooks =
    cursorHooksPresent(options.target) ||
    cursorHookScriptsPresent(options.target) ||
    isGitHookInstalled(options.target);

  // On update, refresh hooks whenever Cursor is selected or any prior hook install exists.
  if (options.update && (cursorSelected || hasHooks)) {
    return true;
  }
  return Boolean(cursorSelected && options.command);
}

function shouldInstallMcp(options, agents) {
  if (options.mcp === false) return false;
  if (options.mcp === true) return true;
  if (options.update && options.command && agents.length > 0) {
    return true;
  }
  return Boolean(agents.length > 0 && options.command);
}

function shouldRefreshFivem(options, packs = []) {
  if (options.fivem === false) return false;
  if (options.fivem === true) return true;

  const packIds = packs.length
    ? packs
    : Array.isArray(options.packs)
      ? options.packs
      : [];
  const hasFivemPack = packIds.includes("fivem");
  const markers = fivemInstallMarkersPresent(options.target);

  // Update: refresh whenever the fivem pack is installed or local RCON/task was set up before.
  if (options.update && (hasFivemPack || markers)) {
    return true;
  }

  // Fresh install: auto-wire when the fivem pack is selected.
  return Boolean(hasFivemPack && options.command);
}

function installProjectHooks(targetRoot) {
  try {
    const result = installHooks(targetRoot, { gitHook: true });
    if (!result.changed) {
      return { changed: false };
    }
    console.log("[Hooks]");
    for (const p of result.installed) console.log(`  ✓ ${p}`);
    if (result.hooksJsonChanged) {
      console.log(`  ✓ ${result.hooksJson}`);
    }
    if (result.gitHook && typeof result.gitHook === "string") {
      console.log(`  ✓ git pre-commit → ${result.gitHook}`);
    } else if (result.gitHook && result.gitHook.error) {
      console.log(`  ⚠ git pre-commit skipped: ${result.gitHook.error}`);
    }
    console.log(
      "  Restart Cursor (or reload hooks) to activate gate-guard / drift-watcher / learn-prompt.",
    );
    return { changed: true };
  } catch (error) {
    console.log(`[Hooks] skipped: ${error.message}`);
    return { changed: false };
  }
}

function installProjectMcp(targetRoot, agents, options = {}) {
  try {
    // From the plugin: Claude Code gets fxmind's MCP from the plugin, never from the project's .mcp.json.
    const claude = !fromClaudePlugin() && mayRegisterClaude(targetRoot, "mcp", options);
    const agentIds = agents.map((agent) => agent.id).filter((id) => id !== "claude" || claude);
    if (!agentIds.length) return { changed: false };
    const result = installMcp(targetRoot, { agentIds, prune: !fromClaudePlugin() });
    const changedItems = (result.installed || []).filter((item) => item.changed);
    if (!result.changed) {
      return { changed: false };
    }
    console.log("[MCP]");
    for (const item of changedItems) {
      console.log(`  ✓ ${item.label}: ${item.configRel} → server "${item.server}"`);
    }
    for (const configRel of result.pruned || []) {
      console.log(`  ✓ removed stale MCP: ${configRel}`);
    }
    if (result.entry && changedItems.length) {
      console.log(`  command: ${result.entry.command}`);
      if (result.entry.args?.length) {
        console.log(`  args: ${result.entry.args.join(" ")}`);
      }
      if (result.entry.cwd) {
        console.log(`  cwd: ${result.entry.cwd}`);
      }
      console.log(`  FXMIND_TARGET: ${result.entry.env.FXMIND_TARGET}`);
    }
    for (const warning of mcpLaunchWarnings(result.entry)) console.log(`  ⚠ ${warning}`);
    console.log("  Restart your agent client (MCP settings) to connect fxmind tools.");
    return { changed: true };
  } catch (error) {
    console.log(`[MCP] skipped: ${error.message}`);
    return { changed: false };
  }
}

function installProjectFivem(targetRoot) {
  try {
    const result = fivemRcon.installFivemDev({ root: path.resolve(targetRoot) });
    // fxpilot config only (no download): the binary comes on the first fxpilot tool call.
    if (fxpilot.supported()) {
      const pilot = fxpilot.writeConfig(path.resolve(targetRoot));
      if (pilot.action !== "kept" || pilot.devMode === "added") {
        result.changed = true;
        result.steps.push({ step: "fxpilot", path: pilot.path, action: pilot.action });
        result.warnings.push(...pilot.warnings);
      }
    }
    if (!result.changed) {
      return { changed: false };
    }
    console.log("[FiveM]");
    for (const step of result.steps || []) {
      if (!step.action || step.action === "kept" || step.action === "found") {
        continue;
      }
      const detail = [step.path, step.action].filter(Boolean).join(" ");
      console.log(`  ✓ ${step.step}: ${detail}`);
    }
    for (const warning of result.warnings || []) {
      console.log(`  ⚠ ${warning}`);
    }
    if (result.note && result.needsServerRestart) {
      console.log(`  ${result.note}`);
    }
    return { changed: true };
  } catch (error) {
    console.log(`[FiveM] skipped: ${error.message}`);
    return { changed: false };
  }
}

/** True when the CLI runs from the Claude Code plugin, which already serves the MCP and the hooks itself. */
function fromClaudePlugin(env = process.env) {
  return env.FXMIND_PLUGIN_RUNTIME === "1";
}

function shouldInstallClaudeHook(options, agents) {
  if (options.hooks === false) return false;
  if (fromClaudePlugin()) return false;
  return agents.some((agent) => agent.id === "claude") && Boolean(options.command || options.hooks === true);
}

function installProjectClaudeHook(targetRoot) {
  try {
    const result = installClaudePromptHook(targetRoot);
    if (result.error) {
      console.log(`[Claude hook] skipped: ${result.error}`);
      return { changed: false };
    }
    if (!result.changed) return { changed: false };
    console.log("[Claude hook]");
    console.log(`  ✓ ${result.path} → UserPromptSubmit: fxmind context --hook (memory preload)`);
    console.log("  ✓ .claude/hooks → PreToolUse gates A/B · PostToolUse memory drift");
    return { changed: true };
  } catch (error) {
    console.log(`[Claude hook] skipped: ${error.message}`);
    return { changed: false };
  }
}

/** From the plugin: retire the old Claude registrations (global-package MCP in .mcp.json, settings hooks). */
function retireLegacyClaudeSetup(targetRoot) {
  try {
    const changes = require("../lib/plugin-migration").retireLegacyClaude(targetRoot);
    if (!changes.length) return { changed: false };
    console.log("[Claude plugin] moved to the plugin");
    for (const line of changes) console.log(`  ✓ ${line}`);
    console.log("  The global npm package is no longer needed by Claude Code (npm rm -g fxmind, if no other agent uses it).");
    return { changed: true };
  } catch (error) {
    console.log(`[Claude plugin] migration skipped: ${error.message}`);
    return { changed: false };
  }
}

function installProjectCursorIntegration(targetRoot, options, agents, packs = []) {
  let changed = false;
  // Not in a background update: retiring the old setup edits the user's Claude settings, which
  // only a setup the user started does.
  if (fromClaudePlugin() && process.env.FXMIND_AUTO_UPDATE_CHILD !== "1") {
    changed = retireLegacyClaudeSetup(targetRoot).changed || changed;
  }
  if (shouldInstallHooks(options, agents)) {
    changed = installProjectHooks(targetRoot).changed || changed;
  }
  if (shouldInstallClaudeHook(options, agents) && mayRegisterClaude(targetRoot, "hooks", options)) {
    changed = installProjectClaudeHook(targetRoot).changed || changed;
  }
  if (shouldInstallMcp(options, agents)) {
    changed = installProjectMcp(targetRoot, agents, options).changed || changed;
  }
  if (shouldRefreshFivem(options, packs)) {
    changed = installProjectFivem(targetRoot).changed || changed;
  }
  return { changed };
}

module.exports = {
  cursorHooksPresent,
  cursorHookScriptsPresent,
  fivemInstallMarkersPresent,
  shouldInstallHooks,
  shouldInstallMcp,
  shouldRefreshFivem,
  shouldInstallClaudeHook,
  fromClaudePlugin,
  retireLegacyClaudeSetup,
  installProjectHooks,
  installProjectClaudeHook,
  installProjectMcp,
  installProjectFivem,
  installProjectCursorIntegration,
};
