/**
 * fxpilot (github.com/proelias7/fxpilot) inside the FiveM pack.
 *
 * fxpilot runs the local FiveM environment (database, FXServer, client) and
 * drives the game and the NUIs through game natives and the NUI DevTools, without
 * taking the user's keyboard, mouse or focus. fxmind ships it as part of the
 * `fivem` pack:
 *
 *   - the latest fxpilot release is downloaded on first use into
 *     ~/.fxmind/tools/fxpilot/<version>/, archive, exe and tool-schema SHA-256 checked
 *     against the release's `fxpilot-manifest.json` (like lib/agent-desktop.js). The
 *     manifest is re-checked at most every 6 h and cached; nothing is bumped by hand;
 *   - .fxmind/fxpilot/fxpilot.toml is written from what the project shows (server
 *     folder, FXServer, cfg, FiveM client, MariaDB); unknown values stay `<...>`;
 *   - the fxmind MCP serves fxpilot's tools itself: each call is forwarded to a
 *     long-lived `fxpilot mcp` child, so there is no second MCP to register.
 *
 * The VERSION/BUILD pin below is only the offline fallback (no network, no cached
 * manifest, releases without a manifest). Tool schemas come from the newest verified
 * installed version's fxpilot-tools.json, else from lib/fxpilot-tools.json.
 *
 * Windows only, like fxpilot. FXPILOT_EXE points at a local build (development of
 * fxpilot itself); FXPILOT_VERSION (any value) or FXPILOT_AUTO_UPDATE=0 pin the
 * bundled release and disable update checks.
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");

const VERSION = "0.1.4";
const RELEASE_URL = `https://github.com/proelias7/fxpilot/releases/download/v${VERSION}/`;
const BUILD = {
  archive: `fxpilot-v${VERSION}-windows-x64.zip`,
  archiveSHA: "74df4fdebe4d65499599db7bbdc59eca165dda18e4a5d573970178aa5cdab67f",
  files: {
    "fxpilot.exe": "683c78bdd4fee614623ac8f82217dbb2e28e5e2406d4d298f026db914cd53b30",
    "fxpilot-ui.exe": "b4e91dddee54d4a367573935a254fdc67d8ea0128dd1f2dc8adbf61204c24dbc",
  },
};
const MAX_ARCHIVE_BYTES = 64 << 20;
const MAX_MANIFEST_BYTES = 64 << 10;
const MAX_TOOLS_BYTES = 4 << 20;
const MANIFEST_URL = "https://github.com/proelias7/fxpilot/releases/latest/download/fxpilot-manifest.json";
const RELEASES_URL = "https://github.com/proelias7/fxpilot/releases/download/";
const MANIFEST_TIMEOUT_MS = 8_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const FAILED_CHECK_BACKOFF_MS = 10 * 60_000;
const TOOLS_FILE = "fxpilot-tools.json";
const READY_FILE = "ready";
const CALL_TIMEOUT_MS = 10 * 60_000;
const START_TIMEOUT_MS = 20_000;
const BUNDLED_TOOLS = require("./lib/fxpilot-tools.json");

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

function homeDir(env = process.env) {
  return env.FXMIND_AGENT_DESKTOP_DIR || path.join(os.homedir(), ".fxmind");
}

function toolsRoot(env = process.env) {
  return path.join(homeDir(env), "tools", "fxpilot");
}

function toolsDir(env = process.env, version = VERSION) {
  return path.join(toolsRoot(env), version);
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

// ---- releases ----

function download(url, deadline, maxBytes = MAX_ARCHIVE_BYTES, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new FxpilotError("download: too many redirects"));
    const request = https.get(url, { headers: { "User-Agent": "fxmind" } }, (response) => {
      const { statusCode, headers } = response;
      if (statusCode >= 300 && statusCode < 400 && headers.location) {
        response.resume();
        resolve(download(new URL(headers.location, url).toString(), deadline, maxBytes, redirects + 1));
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
        if (size > maxBytes) {
          request.destroy(new FxpilotError("download: file is too large"));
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

// ---- versions, manifest, installed builds ----

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const ARCHIVE_RE = /^fxpilot-v[\d.]+-windows-x64\.zip$/;
const EXE_NAMES = Object.keys(BUILD.files);

function parseSemver(value) {
  const match = SEMVER_RE.exec(String(value));
  return match ? match.slice(1).map(Number) : null;
}

/** <0, 0, >0 like a - b; NaN when either is not x.y.z. */
function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return NaN;
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** The bundled pin as a build (same shape as a validated manifest). */
function bundledBuild() {
  return { version: VERSION, tag: `v${VERSION}`, archive: BUILD.archive, archiveSHA: BUILD.archiveSHA, files: { ...BUILD.files }, tools: null, toolsSHA: null, bundled: true };
}

/** A release manifest checked for shape and normalized, or null when it is not trustworthy. */
function validateManifest(manifest) {
  if (!manifest || typeof manifest !== "object") return null;
  const { version, tag, archive, archiveSHA, files, tools, toolsSHA } = manifest;
  if (typeof version !== "string" || !parseSemver(version)) return null;
  if (tag !== `v${version}`) return null;
  if (typeof archive !== "string" || !ARCHIVE_RE.test(archive) || archive !== `fxpilot-v${version}-windows-x64.zip`) return null;
  if (!SHA_RE.test(archiveSHA || "")) return null;
  if (!files || typeof files !== "object") return null;
  const checked = {};
  for (const name of EXE_NAMES) {
    if (!SHA_RE.test(files[name] || "")) return null;
    checked[name] = files[name];
  }
  if (tools !== TOOLS_FILE || !SHA_RE.test(toolsSHA || "")) return null;
  return { version, tag, archive, archiveSHA, files: checked, tools, toolsSHA, bundled: false };
}

/** FXPILOT_VERSION (any value) or FXPILOT_AUTO_UPDATE=0 keep the bundled pin and skip every check. */
function autoUpdateDisabled(env = process.env) {
  return Boolean(env.FXPILOT_VERSION) || String(env.FXPILOT_AUTO_UPDATE || "").trim() === "0";
}

function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeFileAtomic(dest, data) {
  const tmp = `${dest}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.rmSync(dest, { force: true });
  fs.renameSync(tmp, dest);
}

const latestFile = (env) => path.join(toolsRoot(env), "latest.json");
const lastFailure = { at: 0 };

/** The cached manifest and when it was fetched, or null. */
function cachedManifest(env = process.env) {
  const cache = readJSON(latestFile(env));
  const manifest = cache && validateManifest(cache.manifest);
  return manifest ? { manifest, checkedAt: Number(cache.checkedAt) || 0 } : null;
}

/**
 * The latest release manifest, or null (use the bundled pin). Fetched at most every
 * 6 h and cached in <home>/tools/fxpilot/latest.json; a failed fetch falls back to the
 * cache. A version lower than the bundled one is never returned.
 * opts: { fetch(url, deadline, maxBytes) -> Buffer, now() -> ms, force }.
 */
async function latestManifest(env = process.env, opts = {}) {
  if (autoUpdateDisabled(env)) return null;
  const now = opts.now ? opts.now() : Date.now();
  const cache = cachedManifest(env);
  const usable = (entry) => (entry && compareSemver(entry.manifest.version, VERSION) > 0 ? entry.manifest : null);
  if (!opts.force && cache && now - cache.checkedAt >= 0 && now - cache.checkedAt < CHECK_INTERVAL_MS) return usable(cache);
  if (!opts.force && !opts.fetch && now - lastFailure.at >= 0 && now - lastFailure.at < FAILED_CHECK_BACKOFF_MS) return usable(cache);
  const fetcher = opts.fetch || download;
  try {
    const body = await fetcher(MANIFEST_URL, now + MANIFEST_TIMEOUT_MS, MAX_MANIFEST_BYTES);
    const manifest = validateManifest(JSON.parse(Buffer.from(body).toString("utf8")));
    if (!manifest) throw new FxpilotError("fxpilot manifest is invalid");
    try {
      fs.mkdirSync(toolsRoot(env), { recursive: true });
      writeFileAtomic(latestFile(env), JSON.stringify({ checkedAt: now, manifest }));
    } catch {
      // Cache is best effort.
    }
    return usable({ manifest });
  } catch {
    lastFailure.at = now;
    return usable(cache);
  }
}

/** The build to run: the latest manifest when newer than the bundled pin, else the bundled pin. */
async function resolveBuild(env = process.env, opts = {}) {
  const manifest = await latestManifest(env, opts);
  return manifest || bundledBuild();
}

function filesMatch(dir, build) {
  return EXE_NAMES.every((name) => fileSHA(path.join(dir, name)) === build.files[name]);
}

/** True when the build is fully in `dir`: exe hashes match and (manifest builds) the ready marker and tool schemas agree. */
function isInstalled(dir, build) {
  if (!filesMatch(dir, build)) return false;
  if (build.bundled) return true;
  const marker = readJSON(path.join(dir, READY_FILE));
  return Boolean(marker && marker.version === build.version && marker.toolsSHA === build.toolsSHA && fileSHA(path.join(dir, TOOLS_FILE)) === build.toolsSHA);
}

/** Versions with a ready marker, newest first: [{ version, dir, marker }] (marker not re-hashed; see isInstalled). */
function listInstalled(env = process.env) {
  let names = [];
  try {
    names = fs.readdirSync(toolsRoot(env));
  } catch {
    return [];
  }
  const out = [];
  for (const version of names) {
    if (!parseSemver(version)) continue;
    const dir = path.join(toolsRoot(env), version);
    const marker = readJSON(path.join(dir, READY_FILE));
    if (marker && marker.version === version && marker.files && SHA_RE.test(marker.toolsSHA || marker.archiveSHA || "")) out.push({ version, dir, marker });
  }
  return out.sort((a, b) => compareSemver(b.version, a.version));
}

/** Installed build as a build object, rebuilt from its ready marker (null if it lacks what isInstalled needs). */
function buildFromMarker(entry) {
  const m = entry.marker;
  const build = validateManifest({ ...m, tools: m.tools || TOOLS_FILE });
  return build && build.version === entry.version ? build : null;
}

/** Tool schemas of the newest installed release newer than the bundled pin (sync, cheap), else null. */
function installedToolDefs(env = process.env) {
  for (const entry of listInstalled(env)) {
    if (!(compareSemver(entry.version, VERSION) > 0)) break;
    const file = path.join(entry.dir, TOOLS_FILE);
    try {
      const text = fs.readFileSync(file);
      if (sha256(text) !== entry.marker.toolsSHA) continue;
      const defs = JSON.parse(text.toString("utf8"));
      if (Array.isArray(defs) && defs.length && defs.every((tool) => tool && typeof tool.name === "string")) return { version: entry.version, defs };
    } catch {
      // Try the next older build.
    }
  }
  return null;
}

/** Tool schemas to serve: the newest verified installed release, else the bundled lib/fxpilot-tools.json. */
function loadToolDefs(env = process.env) {
  if (autoUpdateDisabled(env)) return BUNDLED_TOOLS;
  const installed = installedToolDefs(env);
  return installed ? installed.defs : BUNDLED_TOOLS;
}

// Exported by reference and updated in place (see applyToolDefs).
const TOOL_DEFS = [...loadToolDefs()];
const TOOL_NAMES = new Set(TOOL_DEFS.map((tool) => tool.name));
const toolListeners = new Set();

/** Calls `listener` after the served tool set changed (mid-process update). */
function onToolsChanged(listener) {
  toolListeners.add(listener);
  return () => toolListeners.delete(listener);
}

function applyToolDefs(defs) {
  if (JSON.stringify(defs) === JSON.stringify(TOOL_DEFS)) return false;
  TOOL_DEFS.splice(0, TOOL_DEFS.length, ...defs);
  TOOL_NAMES.clear();
  for (const tool of defs) TOOL_NAMES.add(tool.name);
  for (const listener of toolListeners) {
    try {
      listener();
    } catch {
      // A listener must not break an update.
    }
  }
  return true;
}

/** Version whose exe runs now: the newest ready install, else the bundled pin. */
function installedVersion(env = process.env) {
  if (autoUpdateDisabled(env)) return VERSION;
  const entry = listInstalled(env).find((candidate) => fs.existsSync(path.join(candidate.dir, "fxpilot.exe")));
  return entry && compareSemver(entry.version, VERSION) > 0 ? entry.version : VERSION;
}

/** Path of fxpilot.exe when it is already in place (FXPILOT_EXE or the newest installed build), else null. */
function installedExe(env = process.env) {
  if (env.FXPILOT_EXE) return fs.existsSync(env.FXPILOT_EXE) ? env.FXPILOT_EXE : null;
  const exe = path.join(toolsDir(env, installedVersion(env)), "fxpilot.exe");
  if (fs.existsSync(exe)) return exe;
  const bundled = path.join(toolsDir(env, VERSION), "fxpilot.exe");
  return fs.existsSync(bundled) ? bundled : null;
}

const installing = new Map();

/** Downloads and verifies `build` into its version dir (atomic writes, ready marker last). */
function installBuild(env, build, opts = {}) {
  const key = `${toolsRoot(env)}\n${build.version}`;
  if (!installing.has(key)) {
    installing.set(key, (async () => {
      const fetcher = opts.fetch || download;
      const dir = toolsDir(env, build.version);
      fs.mkdirSync(dir, { recursive: true });
      fs.rmSync(path.join(dir, READY_FILE), { force: true });
      const archive = await fetcher(`${RELEASES_URL}${build.tag}/${build.archive}`, Date.now() + 180_000, MAX_ARCHIVE_BYTES);
      if (sha256(archive) !== build.archiveSHA) throw new FxpilotError("fxpilot archive SHA-256 does not match");
      const files = extractZip(archive, EXE_NAMES);
      for (const name of EXE_NAMES) {
        if (sha256(files[name]) !== build.files[name]) throw new FxpilotError(`${name} SHA-256 does not match`);
      }
      let tools = null;
      if (!build.bundled) {
        tools = await fetcher(`${RELEASES_URL}${build.tag}/${build.tools}`, Date.now() + 60_000, MAX_TOOLS_BYTES);
        if (sha256(tools) !== build.toolsSHA) throw new FxpilotError("fxpilot tools SHA-256 does not match");
        const defs = JSON.parse(Buffer.from(tools).toString("utf8"));
        if (!Array.isArray(defs) || !defs.length) throw new FxpilotError("fxpilot tools list is empty");
      }
      for (const name of EXE_NAMES) writeFileAtomic(path.join(dir, name), files[name]);
      if (tools) writeFileAtomic(path.join(dir, TOOLS_FILE), tools);
      const marker = { version: build.version, tag: build.tag, archive: build.archive, archiveSHA: build.archiveSHA, files: build.files, tools: build.tools || undefined, toolsSHA: build.toolsSHA || undefined };
      writeFileAtomic(path.join(dir, READY_FILE), JSON.stringify(marker));
    })().finally(() => { installing.delete(key); }));
  }
  return installing.get(key);
}

let activeVersion = null;

/** Switches to `version`: serves its tools and stops `fxpilot mcp` children of other builds. */
function activate(env, version, exe) {
  if (activeVersion === version) return;
  activeVersion = version;
  for (const [key, client] of [...clients]) {
    if (client.command !== exe) {
      client.stop();
      clients.delete(key);
    }
  }
  const entry = installedToolDefs(env);
  if (autoUpdateDisabled(env) || !entry || entry.version !== version) applyToolDefs(loadToolDefs(env));
  else applyToolDefs(entry.defs);
}

/** Ensures `build` is installed and returns its fxpilot.exe. */
async function ensureBuild(env, build, opts) {
  const dir = toolsDir(env, build.version);
  if (!isInstalled(dir, build)) await installBuild(env, build, opts);
  return path.join(dir, "fxpilot.exe");
}

/**
 * Ensures the latest fxpilot release (manifest) in ~/.fxmind/tools/fxpilot/<version>/ and
 * returns fxpilot.exe. If that fails: the newest installed verified build, then the bundled pin.
 * opts: { fetch, now } for tests.
 */
async function ensureBinary(env = process.env, opts = {}) {
  if (env.FXPILOT_EXE) {
    if (!fs.existsSync(env.FXPILOT_EXE)) throw new FxpilotError(`FXPILOT_EXE not found: ${env.FXPILOT_EXE}`);
    return env.FXPILOT_EXE;
  }
  const done = (build, exe) => {
    activate(env, build.version, exe);
    return exe;
  };
  const target = await resolveBuild(env, opts);
  try {
    return done(target, await ensureBuild(env, target, opts));
  } catch (error) {
    if (target.bundled) throw error;
    for (const entry of listInstalled(env)) {
      const build = buildFromMarker(entry);
      if (build && compareSemver(build.version, target.version) < 0 && isInstalled(entry.dir, build)) {
        return done(build, path.join(entry.dir, "fxpilot.exe"));
      }
    }
    const bundled = bundledBuild();
    try {
      return done(bundled, await ensureBuild(env, bundled, opts));
    } catch {
      throw error;
    }
  }
}

let lastKick = 0;

/** Starts an update check/download without waiting; errors are swallowed. */
function backgroundUpdate(env = process.env, opts = {}) {
  const now = Date.now();
  if (!supported() || env.FXPILOT_EXE || autoUpdateDisabled(env) || now - lastKick < FAILED_CHECK_BACKOFF_MS) return null;
  lastKick = now;
  return ensureBinary(env, opts).catch(() => null);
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
  if (exists && missing.length === 0) backgroundUpdate(env);
  let next = null;
  if (!supported()) next = "fxpilot runs only on Windows.";
  else if (!exists) next = "Run fxmind_fivem_install (or `fxmind fivem install`) to set fxpilot up.";
  else if (missing.length) next = `Ask the user for ${missing.join(", ")} and write them in ${CONFIG_REL}.`;
  else if (!exe) next = "fxpilot is downloaded on the first game_/nui_/env_ tool call.";
  else next = "Ready: use env_status, then env_control / game_run.";
  return {
    supported: supported(),
    version: installedVersion(env),
    bundledVersion: VERSION,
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
    version: installedVersion(env),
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
  backgroundUpdate(env);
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
  onToolsChanged,
  parseSemver,
  compareSemver,
  validateManifest,
  latestManifest,
  loadToolDefs,
  installedVersion,
  backgroundUpdate,
  autoUpdateDisabled,
  toolsDir,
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

// Maintainer helper: print the tool schemas of a local fxpilot build. Not needed for releases:
// fxpilot publishes fxpilot-manifest.json / fxpilot-tools.json and fxmind picks them up by itself;
// lib/fxpilot-tools.json is only the offline fallback (refresh it occasionally).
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
