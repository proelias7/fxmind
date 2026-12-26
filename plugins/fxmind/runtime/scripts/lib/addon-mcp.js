"use strict";
/**
 * The MCP servers addons bring, served through fxmind's own: their tools appear as <addon>_<tool> and each call is
 * forwarded to a child started on first use. Nothing is written to the agents' MCP configs, so an addon works the
 * same in every client and in cloud sessions, and turning it off removes its tools.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { McpClient, HttpMcpClient } = require("./mcp-client");

const cacheFile = (id) => path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), ".fxmind", "addon-tools", `${id}.json`);
const stamp = (addon, name) => crypto.createHash("sha256").update(JSON.stringify([addon.mcpServers[name], addon.version || ""])).digest("hex").slice(0, 12);

function readCache(id) {
  try { return JSON.parse(fs.readFileSync(cacheFile(id), "utf8")); } catch { return {}; }
}
/** The tools a server listed last time, or null when it was never reached (or its definition changed). */
function cachedTools(addon, name) {
  const entry = readCache(addon.id)[name];
  return entry && entry.stamp === stamp(addon, name) ? entry.tools : null;
}
function saveTools(addon, name, tools) {
  const file = cacheFile(addon.id);
  const next = { ...readCache(addon.id), [name]: { stamp: stamp(addon, name), tools } };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next), "utf8");
}

const clients = new Map();
function stopAll() {
  for (const client of clients.values()) client.stop();
  clients.clear();
}
process.on("exit", stopAll);

function clientFor(root, addon, name) {
  const { server, missing } = require("../addons").resolveServer(addon, name, root);
  if (missing.length) throw new Error(`${addon.label} needs ${missing.join(", ")}: set it in the fxmind panel (Addons) or with fxmind addon set ${addon.id} ${missing[0]}=...`);
  const key = JSON.stringify([root, addon.id, name, server]);
  let client = clients.get(key);
  if (!client || client.closed) {
    const label = `${addon.id}/${name}`;
    client = server.url ? new HttpMcpClient(server.url, server.headers, { label, startMs: 60000 })
      // npx may download the server the first time.
      : new McpClient(server.command === "node" ? process.execPath : server.command, server.args, { cwd: root, env: { ...process.env, ...server.env }, label, startMs: 120000 });
    clients.set(key, client);
    client.start().catch(() => { client.stop(); clients.delete(key); });
  }
  return client;
}

/** Name an agent sees: letters, digits, _ and -, at most 64 (what every client accepts). */
function exposedName(addon, server, tool) {
  const clean = (text) => String(text).replace(/[^A-Za-z0-9_-]+/g, "_");
  const servers = Object.keys(addon.mcpServers);
  const prefix = servers.length > 1 ? `${addon.id}_${server}` : addon.id;
  const name = clean(tool).startsWith(`${clean(prefix)}_`) ? clean(tool) : `${clean(prefix)}_${clean(tool)}`;
  return name.length <= 64 ? name : `${name.slice(0, 55)}_${crypto.createHash("sha1").update(name).digest("hex").slice(0, 8)}`;
}

/** { exposed name → { addon, server, tool } } of the project's active addons, from what each server listed last. */
function toolMap(root) {
  const map = new Map();
  for (const addon of require("../addons").activeAddons(root)) {
    for (const server of Object.keys(addon.mcpServers)) {
      for (const tool of cachedTools(addon, server) || []) {
        const name = exposedName(addon, server, tool.name);
        if (!map.has(name)) map.set(name, { addon, server, tool });
      }
    }
  }
  return map;
}

const toolDefs = (root) => [...toolMap(root)].map(([name, { addon, tool }]) => ({
  name, description: `[${addon.label}] ${tool.description || tool.title || tool.name}`.slice(0, 2000),
  inputSchema: tool.inputSchema || { type: "object", properties: {} },
  ...(tool.annotations ? { annotations: tool.annotations } : {}),
}));

async function call(root, name, args) {
  const target = toolMap(root).get(name);
  if (!target) return null;
  const result = await clientFor(root, target.addon, target.server).call(target.tool.name, args);
  return { ok: !result.isError, mcpContent: result.content || [] };
}

async function discover(root, addon, name) {
  const tools = await clientFor(root, addon, name).listTools();
  saveTools(addon, name, tools);
  return tools;
}

/**
 * Asks the active servers for their tools when that was not done in the last day (the others start on first use);
 * resolves to whether the set changed. Failures keep what was known.
 */
async function refresh(root) {
  const before = JSON.stringify(toolDefs(root));
  const recent = (id) => { try { return Date.now() - fs.statSync(cacheFile(id)).mtimeMs < 24 * 60 * 60 * 1000; } catch { return false; } };
  await Promise.all(require("../addons").activeAddons(root).flatMap((addon) =>
    Object.keys(addon.mcpServers).filter((name) => !cachedTools(addon, name) || !recent(addon.id))
      .map((name) => Promise.resolve().then(() => discover(root, addon, name))
      .catch((error) => process.stderr.write(`[fxmind] addon ${addon.id}/${name}: ${error.message}\n`)))));
  return JSON.stringify(toolDefs(root)) !== before;
}

/** Starts an addon's servers and lists their tools, for the panel and the CLI. The servers are stopped after. */
async function testAddon(root, id) {
  const addon = require("../addons").getAddon(id);
  if (!addon) throw new Error(`Addon ${id} is not installed on this machine.`);
  const before = new Set(clients.keys());
  const results = await Promise.all(Object.keys(addon.mcpServers).map(async (name) => {
    try { return { name, ok: true, tools: (await discover(root, addon, name)).map((t) => t.name) }; }
    catch (error) { return { name, ok: false, error: error.message }; }
  }));
  for (const [key, client] of clients) if (!before.has(key)) { client.stop(); clients.delete(key); }
  return results;
}

module.exports = { cachedTools, toolDefs, call, refresh, testAddon, exposedName, stopAll };
