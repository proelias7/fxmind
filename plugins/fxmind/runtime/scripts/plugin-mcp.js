#!/usr/bin/env node
"use strict";

/**
 * Local Agent Plugin entry point. Keep the MCP runtime scoped to an explicitly
 * selected project; plugin managers launch stdio servers from the plugin root.
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const PLUGIN_ROOT = path.resolve(__dirname, "..");
const REQUIRED_MODULES = ["mysql2", "sharp", "@aws-sdk/client-s3", "dotenv"];

const { isProject, projectAbove, projectsBelow, findProject } = require("./lib/plugin-project");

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

function hasRuntimeDependencies(serverPath) {
  if (!fs.existsSync(serverPath)) return false;
  return REQUIRED_MODULES.every((name) => {
    try {
      require.resolve(name, { paths: [path.dirname(serverPath)] });
      return true;
    } catch {
      return false;
    }
  });
}

function runtimeCandidates(env = process.env) {
  const candidates = [path.join(PLUGIN_ROOT, "scripts", "mcp-server.js")];
  if (env.APPDATA) {
    candidates.push(path.join(env.APPDATA, "npm", "node_modules", "fxmind", "scripts", "mcp-server.js"));
  }
  if (env.npm_config_prefix) {
    candidates.push(path.join(env.npm_config_prefix, "node_modules", "fxmind", "scripts", "mcp-server.js"));
    candidates.push(path.join(env.npm_config_prefix, "lib", "node_modules", "fxmind", "scripts", "mcp-server.js"));
  }
  // Global prefix of the node running this launcher (nvm, volta, system node, Windows installer).
  const nodeDir = path.dirname(process.execPath);
  candidates.push(path.join(nodeDir, "node_modules", "fxmind", "scripts", "mcp-server.js"));
  candidates.push(path.join(nodeDir, "..", "lib", "node_modules", "fxmind", "scripts", "mcp-server.js"));
  candidates.push("/usr/local/lib/node_modules/fxmind/scripts/mcp-server.js");
  candidates.push("/opt/homebrew/lib/node_modules/fxmind/scripts/mcp-server.js");
  try {
    const pkg = require.resolve("fxmind/package.json");
    candidates.push(path.join(path.dirname(pkg), "scripts", "mcp-server.js"));
  } catch {
    // Global installs normally do not participate in Node module resolution.
  }
  return [...new Set(candidates)];
}

function runtimeVersion(serverPath) {
  try {
    const pkg = path.join(path.dirname(serverPath), "..", "package.json");
    return JSON.parse(fs.readFileSync(pkg, "utf8")).version || null;
  } catch {
    return null;
  }
}

function expectedRuntimeVersion() {
  for (const pkg of ["package.json", "plugin.json"]) {
    try {
      const version = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, pkg), "utf8")).version;
      if (version) return version;
    } catch {
      // Packaged plugins may contain only plugin.json.
    }
  }
  return null;
}

function selectRuntime(env = process.env) {
  const expected = expectedRuntimeVersion();
  // Never silently substitute a different global version: it changes the
  // MCP tool catalog and makes hosts disagree on the number of tools.
  return runtimeCandidates(env).find((candidate) =>
    hasRuntimeDependencies(candidate) &&
    (!expected || runtimeVersion(candidate) === expected)) || null;
}

/**
 * True when this plugin copy must not serve tools because the project already
 * registers its own fxmind MCP in .mcp.json, which Claude Code loads on local
 * machines (terminal, desktop, Remote Control). Cloud sessions do not load a
 * repository's .mcp.json, so there the plugin serves. FXMIND_PLUGIN_MCP=1 forces it.
 */
function shouldStandDown(target, env = process.env) {
  if (env.FXMIND_PLUGIN_MCP === "1") return false;
  if (env.CLAUDE_CODE_REMOTE === "true") return false;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(target, ".mcp.json"), "utf8"));
    return Boolean(config && config.mcpServers && config.mcpServers.fxmind);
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
    const runtime = selectRuntime(process.env);
    if (!runtime) {
      throw new Error(
        "FXMIND MCP runtime missing, dependencies absent, or version does not match plugin (" +
        (expectedRuntimeVersion() || "unknown") + "). " +
        "Run npm ci in this checkout, or update both the plugin and global FXMIND to the same version.",
      );
    }
    const child = spawn(process.execPath, [runtime], {
      cwd: target,
      env: { ...process.env, FXMIND_TARGET: target },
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
  hasRuntimeDependencies,
  runtimeCandidates,
  selectRuntime,
};
