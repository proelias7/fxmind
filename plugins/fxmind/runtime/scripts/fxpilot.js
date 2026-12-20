/**
 * fxpilot (github.com/proelias7/fxpilot) inside the FiveM pack.
 *
 * fxpilot runs the local FiveM environment (database, FXServer, client) and
 * drives the game and the NUIs through game natives and the NUI DevTools, without
 * taking the user's keyboard, mouse or focus. fxmind ships it as part of the
 * `fivem` pack:
 *
 *   - a pinned release is downloaded on first use into ~/.fxmind/tools/fxpilot/<version>/,
 *     archive and exe SHA-256 checked (like lib/agent-desktop.js);
 *   - .fxmind/fxpilot/fxpilot.toml is written from what the project shows (server
 *     folder, FXServer, cfg, FiveM client, MariaDB); unknown values stay `<...>`;
 *   - the fxmind MCP serves fxpilot's tools itself: each call is forwarded to a
 *     long-lived `fxpilot mcp` child, so there is no second MCP to register.
 *
 * Windows only, like fxpilot. FXPILOT_EXE points at a local build instead of the
 * pinned release (development of fxpilot itself).
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");

const VERSION = "0.1.3";
const RELEASE_URL = `https://github.com/proelias7/fxpilot/releases/download/v${VERSION}/`;
const BUILD = {
  archive: `fxpilot-v${VERSION}-windows-x64.zip`,
  archiveSHA: "e0e5701456034359b44831a557475fc3f046a6e416735c650d5624677e02461c",
  files: {
    "fxpilot.exe": "fb1bdbc7b7e702043d7d071c3752ad6782b15ab515560ac066cc74ce09e7d37a",
    "fxpilot-ui.exe": "5577120fe9a95b013836e8df7bebad21ffd47f30fc9fb07f7c7b9e9864a014f0",
  },
};
const MAX_ARCHIVE_BYTES = 64 << 20;
const CALL_TIMEOUT_MS = 10 * 60_000;
const START_TIMEOUT_MS = 20_000;

// Tool schemas of the pinned release, captured from its `tools/list`
// (regenerate with: node scripts/fxpilot.js --dump-tools <fxpilot.exe> <fxpilot.toml>).
const TOOL_DEFS = require("./lib/fxpilot-tools.json");
const TOOL_NAMES = new Set(TOOL_DEFS.map((tool) => tool.name));

/** fxmind tools that fxpilot replaces once it is configured: RCON and the temporary NUI wire. */
const REPLACED_TOOLS = new Set([
  "fxmind_fivem_cmd",
  "fxmind_fivem_console_tail",
  "fxmind_fivem_nui_wire",
  "fxmind_fivem_nui_dump",
  "fxmind_fivem_nui_unwire",
]);

const CONFIG_REL = ".fxmind/fxpilot/fxpilot.toml";
const BRIDGE_DIR = "resources/[fxpilot]";
const DEV_CFG = "dev/dev.cfg";
const PLACEHOLDER_RE = /<[A-Z_]+>/g;

class FxpilotError extends Error {}

function supported(platform = process.platform) {
  return platform === "win32";
}

function toolsDir(env = process.env) {
  const home = env.FXMIND_AGENT_DESKTOP_DIR || path.join(os.homedir(), ".fxmind");
  return path.join(home, "tools", "fxpilot", VERSION);
}

function configPath(root) {
  return path.join(root, ...CONFIG_REL.split("/"));
}

const slash = (p) => String(p).replace(/\\/g, "/");
const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

function fileSHA(file) {
  try {
    return sha256(fs.readFileSync(file));
  } catch {
    return "";
  }
}

// ---- pinned release ----

function download(url, deadline, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new FxpilotError("download: too many redirects"));
    const request = https.get(url, { headers: { "User-Agent": "fxmind" } }, (response) => {
      const { statusCode, headers } = response;
      if (statusCode >= 300 && statusCode < 400 && headers.location) {
        response.resume();
        resolve(download(new URL(headers.location, url).toString(), deadline, redirects + 1));
        return;
      }
      if (statusCode !== 200) {
        response.resume();
        reject(new FxpilotError(`download: HTTP ${statusCode}`));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_ARCHIVE_BYTES) {
          request.destroy(new FxpilotError("download: archive is too large"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve(Buffer.concat(chunks)));
      response.on("error", reject);
    });
    request.setTimeout(Math.max(1000, deadline - Date.now()), () => request.destroy(new FxpilotError("download: timed out")));
    request.on("error", (error) => reject(error instanceof FxpilotError ? error : new FxpilotError(`download: ${error.message}`)));
  });
}

/** Files of a .zip (stored or deflated) whose base name is in `wanted`, read through the central directory. */
function extractZip(archive, wanted) {
  const found = {};
  let eocd = -1;
  for (let i = archive.length - 22; i >= Math.max(0, archive.length - 65_557); i -= 1) {
    if (archive.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new FxpilotError("not a zip archive");
  const count = archive.readUInt16LE(eocd + 10);
  let offset = archive.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n += 1) {
    if (archive.readUInt32LE(offset) !== 0x02014b50) throw new FxpilotError("corrupt zip central directory");
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const base = path.posix.basename(name.replace(/\\/g, "/"));
    if (wanted.includes(base)) {
      const localName = archive.readUInt16LE(localOffset + 26);
      const localExtra = archive.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localName + localExtra;
      const data = archive.subarray(start, start + compressedSize);
      if (method === 0) found[base] = Buffer.from(data);
      else if (method === 8) found[base] = zlib.inflateRawSync(data, { maxOutputLength: MAX_ARCHIVE_BYTES * 2 });
      else throw new FxpilotError(`unsupported zip method ${method} for ${name}`);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  for (const name of wanted) {
    if (!found[name]) throw new FxpilotError(`${name} missing from the fxpilot archive`);
  }
  return found;
}

/** Path of fxpilot.exe when it is already in place (FXPILOT_EXE or the verified pinned build), else null. */
function installedExe(env = process.env) {
  if (env.FXPILOT_EXE) return fs.existsSync(env.FXPILOT_EXE) ? env.FXPILOT_EXE : null;
  const exe = path.join(toolsDir(env), "fxpilot.exe");
  return fs.existsSync(exe) ? exe : null;
}

let installing = null;

/** Ensures the pinned release in ~/.fxmind/tools/fxpilot/<version>/ and returns fxpilot.exe. */
function ensureBinary(env = process.env) {
  if (env.FXPILOT_EXE) {
    return fs.existsSync(env.FXPILOT_EXE)
      ? Promise.resolve(env.FXPILOT_EXE)
      : Promise.reject(new FxpilotError(`FXPILOT_EXE not found: ${env.FXPILOT_EXE}`));
  }
  const dir = toolsDir(env);
  const names = Object.keys(BUILD.files);
  if (names.every((name) => fileSHA(path.join(dir, name)) === BUILD.files[name])) {
    return Promise.resolve(path.join(dir, "fxpilot.exe"));
  }
  if (!installing) {
    installing = (async () => {
      fs.mkdirSync(dir, { recursive: true });
      const archive = await download(RELEASE_URL + BUILD.archive, Date.now() + 180_000);
      if (sha256(archive) !== BUILD.archiveSHA) throw new FxpilotError("fxpilot archive SHA-256 does not match");
      const files = extractZip(archive, names);
      for (const name of names) {
        if (sha256(files[name]) !== BUILD.files[name]) throw new FxpilotError(`${name} SHA-256 does not match`);
        const dest = path.join(dir, name);
        const tmp = `${dest}.tmp`;
        fs.writeFileSync(tmp, files[name]);
        fs.rmSync(dest, { force: true });
        fs.renameSync(tmp, dest);
      }
      return path.join(dir, "fxpilot.exe");
    })().finally(() => { installing = null; });
  }
  return installing;
}

// ---- fxpilot.toml from the project ----

function firstExisting(candidates) {
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

/** Server folder: the project or one of its parents with FXServer, or with server.cfg and resources/. */
function detectServer(root) {
  const dirs = [];
  for (let dir = path.resolve(root), i = 0; i < 4; i += 1) {
    dirs.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const dir of dirs) {
    const exe = firstExisting([path.join(dir, "artifacts", "FXServer.exe"), path.join(dir, "FXServer.exe")]);
    if (exe) return { dir, exe: slash(path.relative(dir, exe)) };
  }
  for (const dir of dirs) {
    if (fs.existsSync(path.join(dir, "resources")) && firstExisting([path.join(dir, DEV_CFG), path.join(dir, "server.cfg")])) {
      return { dir, exe: null };
    }
  }
  return { dir: null, exe: null };
}

/** Lines of a cfg and of the cfgs it includes with `exec`, in the order FXServer reads them. */
function cfgLines(serverDir, rel, seen = new Set()) {
  const abs = path.join(serverDir, rel);
  if (seen.has(abs) || seen.size > 16) return [];
  seen.add(abs);
  let text;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const exec = /^exec\s+"?([^"]+)"?/.exec(line);
    if (exec) out.push(...cfgLines(serverDir, exec[1].trim(), seen));
    else out.push(line);
  }
  return out;
}

function convar(lines, name) {
  const re = new RegExp(`^sets?\\s+${name}\\s+"?([^"]*)"?`);
  let value = null;
  for (const line of lines) {
    const match = re.exec(line);
    if (match) value = match[1].trim();
  }
  return value;
}

function cfgPort(lines) {
  for (const line of lines) {
    const match = /^endpoint_add_tcp\s+"?[^":]*:(\d+)"?/.exec(line);
    if (match) return Number(match[1]);
  }
  return 30120;
}

/** A MariaDB/MySQL already installed (Program Files, XAMPP, Laragon): its bin folder or null. */
function detectDbBin(env = process.env) {
  const bases = [env.ProgramFiles, env["ProgramFiles(x86)"], "C:/Program Files"].filter(Boolean);
  const candidates = [];
  for (const base of bases) {
    for (const vendor of ["MariaDB", "MySQL"]) {
      const scan = vendor === "MySQL" ? path.join(base, "MySQL") : base;
      let names = [];
      try {
        names = fs.readdirSync(scan);
      } catch {
        continue;
      }
      for (const name of names.sort().reverse()) {
        if (name.startsWith(vendor === "MySQL" ? "MySQL Server" : "MariaDB")) candidates.push(path.join(scan, name, "bin"));
      }
    }
  }
  candidates.push("C:/xampp/mysql/bin");
  try {
    for (const name of fs.readdirSync("C:/laragon/bin/mysql").sort().reverse()) candidates.push(path.join("C:/laragon/bin/mysql", name, "bin"));
  } catch {
    // No Laragon.
  }
  return candidates.find((bin) => ["mysqld.exe", "mariadbd.exe"].some((exe) => fs.existsSync(path.join(bin, exe)))) || null;
}

const tomlString = (value) => JSON.stringify(slash(value));

/** Values for fxpilot.toml detected from the project and the machine; `<...>` where unknown. */
function detectConfig(root, env = process.env) {
  const server = detectServer(root);
  const serverDir = server.dir;
  const cfg = serverDir && fs.existsSync(path.join(serverDir, DEV_CFG)) ? DEV_CFG : "server.cfg";
  const lines = serverDir ? cfgLines(serverDir, cfg) : [];
  const client = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "FiveM", "FiveM.exe") : null;
  const dbBin = detectDbBin(env);
  return {
    serverDir: serverDir ? slash(serverDir) : "<PASTA_DO_SERVIDOR>",
    serverExe: server.exe || "artifacts/FXServer.exe",
    cfg,
    port: cfgPort(lines),
    clientExe: client && fs.existsSync(client) ? slash(client) : "<CAMINHO_DO_FIVEM_EXE>",
    dbBin,
    hasRcon: Boolean(convar(lines, "rcon_password")),
    hasMysql: Boolean(convar(lines, "mysql_connection_string")),
    devMode: convar(lines, "server_mode") === "development",
  };
}

function renderConfig(values) {
  const db = values.dbBin
    ? ["embedded = false", `bin_dir = ${tomlString(values.dbBin)}`]
    : ["# No MariaDB/MySQL found on this machine: fxpilot runs a portable MariaDB in mariadb/ next to this file.", "embedded = true"];
  return [
    "# Generated by fxmind (fivem pack). Machine-specific: not committed (.fxmind/fxpilot/ is gitignored).",
    "# Edit freely; fxmind keeps this file. Replace any <...> with the real value.",
    "",
    "[server]",
    `dir = ${tomlString(values.serverDir)}`,
    `exe = ${tomlString(values.serverExe)}`,
    `args = ["+set", "onesync", "on", "+exec", ${tomlString(values.cfg)}]`,
    `cfg = ${tomlString(values.cfg)}`,
    `endpoint = "127.0.0.1:${values.port}"`,
    `bridge_dir = ${tomlString(BRIDGE_DIR)}`,
    "",
    "[db]",
    ...db,
    "args = []",
    "",
    "[client]",
    `exe = ${tomlString(values.clientExe)}`,
    'devtools = "127.0.0.1:13172"',
    "",
    "[daemon]",
    'listen = "127.0.0.1:30125"',
    "",
  ].join("\n");
}

function placeholders(text) {
  return [...new Set(String(text).match(PLACEHOLDER_RE) || [])];
}

/** Adds `set server_mode "development"` to fxmind's dev-only cfg (never to server.cfg). */
function ensureDevMode(serverDir, cfg) {
  if (cfg !== DEV_CFG) return { action: "skipped", reason: `${cfg} is not fxmind's dev-only cfg` };
  const abs = path.join(serverDir, DEV_CFG);
  const text = fs.readFileSync(abs, "utf8");
  if (/^\s*sets?\s+server_mode\s+"?development"?/m.test(text)) return { action: "kept" };
  fs.appendFileSync(abs, `${text.endsWith("\n") ? "" : "\n"}# fxpilot bridge (local development only)\nset server_mode "development"\n`, "utf8");
  return { action: "added" };
}

/**
 * Writes .fxmind/fxpilot/fxpilot.toml when it is missing (an existing one is the
 * user's and is kept unless force) and makes the dev cfg ready for the bridge.
 */
function writeConfig(root, { force = false, env = process.env } = {}) {
  const file = configPath(root);
  const values = detectConfig(root, env);
  const warnings = [];
  let action = "kept";
  if (force || !fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, renderConfig(values), "utf8");
    action = force ? "replaced" : "created";
  }
  let devMode = { action: "skipped" };
  if (values.serverDir && !values.serverDir.startsWith("<")) {
    devMode = values.devMode ? { action: "kept" } : ensureDevMode(values.serverDir, values.cfg);
    if (devMode.action === "skipped") {
      warnings.push(`Add set server_mode "development" to a dev-only cfg loaded by ${values.cfg}: the fxpilot bridge refuses to run without it.`);
    }
    if (!values.hasRcon) warnings.push(`${values.cfg} has no rcon_password: run fxmind fivem install or set one in a dev-only cfg.`);
    if (!values.hasMysql) warnings.push(`${values.cfg} has no mysql_connection_string: fxpilot's database tools need it.`);
  }
  const missing = placeholders(fs.readFileSync(file, "utf8"));
  if (missing.length) warnings.push(`Fill ${missing.join(", ")} in ${CONFIG_REL}.`);
  return { ok: true, path: CONFIG_REL, action, devMode: devMode.action, placeholders: missing, warnings };
}

/** True when fxpilot.toml exists with every value filled: fxpilot then replaces the RCON/NUI-wire tools. */
function isConfigured(root) {
  try {
    return placeholders(fs.readFileSync(configPath(root), "utf8")).length === 0;
  } catch {
    return false;
  }
}

function status(root, env = process.env) {
  const file = configPath(root);
  const exists = fs.existsSync(file);
  const missing = exists ? placeholders(fs.readFileSync(file, "utf8")) : [];
  const exe = installedExe(env);
  let next = null;
  if (!supported()) next = "fxpilot runs only on Windows.";
  else if (!exists) next = "Run fxmind_fivem_install (or `fxmind fivem install`) to set fxpilot up.";
  else if (missing.length) next = `Ask the user for ${missing.join(", ")} and write them in ${CONFIG_REL}.`;
  else if (!exe) next = "fxpilot is downloaded on the first game_/nui_/env_ tool call.";
  else next = "Ready: use env_status, then env_control / game_run.";
  return {
    supported: supported(),
    version: VERSION,
    config: exists ? CONFIG_REL : null,
    configured: exists && missing.length === 0,
    placeholders: missing,
    binary: exe ? slash(exe) : null,
    next,
  };
}

/** Full setup: config, then the binary. Used by `fxmind fivem install` and fxmind_fivem_install. */
async function setup(root, { force = false, download: fetchBinary = true, env = process.env } = {}) {
  if (!supported()) return { ok: true, skipped: true, reason: "fxpilot runs only on Windows" };
  const config = writeConfig(root, { force, env });
  let binary = installedExe(env);
  let downloadError = null;
  if (fetchBinary) {
    try {
      binary = await ensureBinary(env);
    } catch (error) {
      downloadError = error.message;
    }
  }
  return {
    ...config,
    ok: !downloadError,
    binary: binary ? slash(binary) : null,
    version: VERSION,
    error: downloadError || undefined,
  };
}

// ---- MCP client for `fxpilot mcp` ----

/** One `fxpilot mcp` child speaking newline-delimited JSON-RPC over stdio. */
class McpClient {
  constructor(command, args, options = {}) {
    this.command = command;
    this.args = args;
    this.options = options;
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    this.child = null;
    this.ready = null;
  }

  start() {
    if (this.ready) return this.ready;
    const child = spawn(this.command, this.args, {
      cwd: this.options.cwd,
      env: this.options.env || process.env,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) this.onLine(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-4000);
    });
    const fail = (message) => {
      const error = new FxpilotError(message + (this.stderr.trim() ? `: ${this.stderr.trim()}` : ""));
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(error);
      }
      this.pending.clear();
      this.closed = error;
    };
    child.on("error", (error) => fail(`fxpilot failed to start (${error.message})`));
    child.on("close", (code) => fail(`fxpilot exited (code ${code})`));
    this.ready = this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fxmind", version: "1" },
    }, START_TIMEOUT_MS).then((result) => {
      this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      return result;
    });
    return this.ready;
  }

  onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id === undefined || !this.pending.has(message.id)) return;
    const { resolve, reject, timer } = this.pending.get(message.id);
    this.pending.delete(message.id);
    clearTimeout(timer);
    if (message.error) reject(new FxpilotError(message.error.message || "fxpilot error"));
    else resolve(message.result);
  }

  send(message) {
    if (this.child && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params, timeoutMs = CALL_TIMEOUT_MS) {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new FxpilotError(`fxpilot did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  async call(name, args) {
    await this.start();
    return this.request("tools/call", { name, arguments: args || {} });
  }

  async listTools() {
    await this.start();
    return (await this.request("tools/list", {})).tools || [];
  }

  stop() {
    if (this.child && !this.child.killed) this.child.kill();
  }
}

const clients = new Map();

function clientFor(exe, config, env = process.env) {
  const key = `${exe}\n${config}`;
  let client = clients.get(key);
  if (!client || client.closed) {
    client = new McpClient(exe, ["--config", config, "mcp"], { cwd: path.dirname(config), env });
    clients.set(key, client);
  }
  return client;
}

process.on("exit", () => {
  for (const client of clients.values()) client.stop();
});

/** Forwards a tool call to fxpilot; result shaped for runToolCall ({ ok, mcpContent }). */
async function call(root, name, args, env = process.env) {
  if (!supported()) return { ok: false, error: "fxpilot runs only on Windows." };
  const file = configPath(root);
  if (!fs.existsSync(file)) writeConfig(root, { env });
  const missing = placeholders(fs.readFileSync(file, "utf8"));
  if (missing.length) {
    return {
      ok: false,
      error: `fxpilot is not configured: ask the user for ${missing.join(", ")} and write them in ${CONFIG_REL}. Never guess paths.`,
    };
  }
  const exe = await ensureBinary(env);
  const result = await clientFor(exe, file, env).call(name, args);
  return { ok: !result.isError, mcpContent: result.content || [] };
}

/** Opens the fxpilot window for this project (FXPILOT_CONFIG points it at the project's fxpilot.toml). */
async function openUi(root, env = process.env) {
  if (!supported()) return { ok: false, error: "fxpilot runs only on Windows." };
  const file = configPath(root);
  if (!fs.existsSync(file)) writeConfig(root, { env });
  const missing = placeholders(fs.readFileSync(file, "utf8"));
  if (missing.length) return { ok: false, error: `Fill ${missing.join(", ")} in ${CONFIG_REL} first.` };
  const exe = await ensureBinary(env);
  const ui = path.join(path.dirname(exe), "fxpilot-ui.exe");
  if (!fs.existsSync(ui)) return { ok: false, error: `fxpilot-ui.exe not found next to ${exe}` };
  const child = spawn(ui, [], { cwd: path.dirname(file), env: { ...env, FXPILOT_CONFIG: file }, detached: true, stdio: "ignore" });
  child.unref();
  return { ok: true, config: CONFIG_REL };
}

module.exports = {
  openUi,
  VERSION,
  BUILD,
  TOOL_DEFS,
  TOOL_NAMES,
  REPLACED_TOOLS,
  CONFIG_REL,
  FxpilotError,
  McpClient,
  supported,
  configPath,
  extractZip,
  detectServer,
  detectConfig,
  renderConfig,
  cfgLines,
  writeConfig,
  isConfigured,
  installedExe,
  ensureBinary,
  status,
  setup,
  call,
};

// Maintainer helper: print the tool schemas of a fxpilot build, for lib/fxpilot-tools.json.
if (require.main === module && process.argv[2] === "--dump-tools") {
  const [exe, config] = process.argv.slice(3);
  const client = new McpClient(exe, ["--config", config, "mcp"], { cwd: path.dirname(path.resolve(config)) });
  client.listTools().then((tools) => {
    process.stdout.write(`${JSON.stringify(tools, null, 1)}\n`);
    client.stop();
  }, (error) => {
    console.error(error.message);
    client.stop();
    process.exit(1);
  });
}
