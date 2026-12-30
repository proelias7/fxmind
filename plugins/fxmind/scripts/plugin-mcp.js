#!/usr/bin/env node
"use strict";

/**
 * Claude Code plugin MCP entry point. Runs the fxmind MCP server the plugin carries
 * in ./runtime (made ready by ./runtime.js: no global install), scoped to an
 * explicitly selected project; plugin managers launch stdio servers from the plugin root.
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const runtime = require("./runtime");

const PLUGIN_ROOT = runtime.PLUGIN_ROOT;

const { isProject, projectAbove, projectsBelow, findProject } = require("../runtime/scripts/lib/plugin-project");

function projectRoot(env = process.env, cwd = process.cwd()) {
  let selected = env.FXMIND_TARGET || env.CLAUDE_PROJECT_DIR;
  // Hosts that set neither (e.g. some cloud sessions) start the server in the
  // workspace: accept it only when it is an fxmind project, never the plugin.
  if (!selected && cwd && path.resolve(cwd) !== PLUGIN_ROOT) selected = findProject(cwd);
  if (!selected) {
    throw new Error(
      "FXMIND_TARGET is missing. Select a project root in the plugin MCP environment " +
      "(Claude Code also supports CLAUDE_PROJECT_DIR). Never use the plugin directory as memory.",
    );
  }
  const root = path.resolve(selected);
  if (root === PLUGIN_ROOT) {
    throw new Error("FXMIND_TARGET must be the target project, not the plugin installation.");
  }
  if (isProject(root)) return root;
  // The host's folder (not an explicit target) may be a subfolder of the project.
  if (!env.FXMIND_TARGET && env.CLAUDE_PROJECT_DIR) {
    const above = projectAbove(root);
    if (above && above !== PLUGIN_ROOT) return above;
  }
  const below = projectsBelow(root).filter((dir) => dir !== PLUGIN_ROOT);
  if (below.length === 1) return below[0];
  throw new Error(below.length
    ? "Several fxmind projects under " + root + " (" + below.map((dir) => path.basename(dir)).join(", ") + "): set FXMIND_TARGET to one of them."
    : "No fxmind in the selected project. Run fxmind --agent <client> -y in that project before starting the plugin MCP.");
}

function expectedRuntimeVersion() {
  return runtime.bundledVersion() || null;
}

/** `${NAME}` and `${NAME:-default}` as Claude Code expands them in .mcp.json; null when one cannot be resolved. */
function expandVars(value, env) {
  let unset = false;
  const out = value.replace(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g, (all, name, fallback) => {
    if (env[name] !== undefined) return env[name];
    if (fallback !== undefined) return fallback;
    unset = true;
    return all;
  });
  return unset || out.includes("${") ? null : out;
}

/** A `node <absolute script>` entry whose script is gone (what `npm rm -g fxmind` leaves behind). */
function isDeadEntry(entry, env) {
  if (!/^node(\.exe)?$/i.test(path.win32.basename(String(entry.command || "")))) return false;
  const first = Array.isArray(entry.args) ? entry.args[0] : null;
  const script = typeof first === "string" ? expandVars(first, env) : null;
  if (script === null) return false;
  if (!path.isAbsolute(script) && !path.win32.isAbsolute(script)) return false;
  return !fs.existsSync(script);
}

/**
 * True when this plugin copy must not serve tools because the project already
 * registers its own fxmind MCP in .mcp.json, which Claude Code loads on local
 * machines (terminal, desktop, Remote Control). Cloud sessions do not load a
 * repository's .mcp.json, so there the plugin serves. It also serves when that entry
 * is certainly dead. FXMIND_PLUGIN_MCP=1 forces it.
 */
function shouldStandDown(target, env = process.env) {
  if (env.FXMIND_PLUGIN_MCP === "1") return false;
  if (env.CLAUDE_CODE_REMOTE === "true") return false;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(target, ".mcp.json"), "utf8"));
    const entry = config && config.mcpServers && config.mcpServers.fxmind;
    return Boolean(entry) && !isDeadEntry(entry, env);
  } catch {
    return false;
  }
}

/** Minimal stdio MCP with no tools, so the host sees a healthy server instead of a failed one. */
function serveEmpty(input = process.stdin, output = process.stdout) {
  let buffer = "";
  const reply = (id, body) => output.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id === undefined || msg.id === null) continue;
      if (msg.method === "initialize") {
        reply(msg.id, { result: {
          protocolVersion: (msg.params && msg.params.protocolVersion) || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fxmind-plugin", version: expectedRuntimeVersion() || "0.0.0" },
          instructions: "fxmind tools come from this project's own .mcp.json server.",
        } });
      } else if (msg.method === "tools/list") {
        reply(msg.id, { result: { tools: [] } });
      } else if (msg.method === "ping") {
        reply(msg.id, { result: {} });
      } else {
        reply(msg.id, { error: { code: -32601, message: "Method not found" } });
      }
    }
  });
}

function main() {
  try {
    const target = projectRoot(process.env);
    if (shouldStandDown(target, process.env)) {
      process.stderr.write("[fxmind-plugin] project .mcp.json already serves fxmind; plugin MCP stands down.\n");
      serveEmpty();
      return;
    }
    const dir = runtime.ensureRuntime({ env: process.env });
    if (!dir) {
      throw new Error(
        "fxmind " + (expectedRuntimeVersion() || "") + " runtime could not be prepared (npm install failed?). " +
        "Check network access to registry.npmjs.org and restart the session.",
      );
    }
    const child = spawn(process.execPath, [path.join(dir, "scripts", "mcp-server.js")], {
      cwd: target,
      env: { ...runtime.runtimeEnv(dir, process.env), FXMIND_TARGET: target },
      stdio: "inherit",
      windowsHide: true,
    });
    child.on("error", (error) => {
      process.stderr.write("[fxmind-plugin] " + error.message + "\n");
      process.exitCode = 1;
    });
    child.on("exit", (code) => { process.exitCode = code ?? 1; });
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.on(signal, () => { if (!child.killed) child.kill(signal); });
    }
  } catch (error) {
    process.stderr.write("[fxmind-plugin] " + error.message + "\n");
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  projectRoot,
  shouldStandDown,
  serveEmpty,
};
