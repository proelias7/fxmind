"use strict";
/**
 * Addons: optional parts of fxmind, turned on per project. An addon can bring skills and MCP servers of its own.
 *
 *   <addon>/addon.json          id, label, description, mcpServers?, env?
 *   <addon>/skills/<name>/      SKILL.md and its .md files, installed into .fxmind/skills/ like a pack's
 *   <addon>/...                 anything its own MCP server needs (referenced with ${ADDON_ROOT})
 *
 * Bundled addons live in addons/; the person's own in ~/.fxmind/addons/<id>/. What a project uses is in
 * .fxmind/project.json, shared through git. A project can only turn on what is installed on this machine: opening
 * someone's repository never downloads an addon nor starts a server the person did not install.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { PACKAGE_ROOT, bundledPackIds } = require("./packs");
const { parseSource, fetchSource, listFiles } = require("./pack-add");

const BUNDLED_DIR = path.join(PACKAGE_ROOT, "addons");
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_RE = /^[A-Z][A-Z0-9_]*$/;
const MAX_BYTES = 30 * 1024 * 1024;

const homeDir = () => process.env.USERPROFILE || process.env.HOME || os.homedir();
const externalDir = () => process.env.FXMIND_ADDONS_DIR || path.join(homeDir(), ".fxmind", "addons");
const envFile = () => path.join(homeDir(), ".fxmind", "addon-env.json");
const projectFile = (root) => path.join(root, ".fxmind", "project.json");

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
function writeJson(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", ...(mode ? { mode } : {}) });
  fs.renameSync(tmp, file);
}

// ── What an addon is ────────────────────────────────────────────────────────

function skillNames(dir) {
  try {
    return fs.readdirSync(path.join(dir, "skills"), { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, "skills", e.name, "SKILL.md"))).map((e) => e.name).sort();
  } catch { return []; }
}

/** Checks an addon folder. Returns { manifest, files } or throws one error with every problem found. */
function validateAddon(dir, { bundled = false } = {}) {
  const problems = [];
  let manifest = null;
  const file = path.join(dir, "addon.json");
  if (!fs.existsSync(file)) problems.push("addon.json is missing at the addon's root");
  else {
    try { manifest = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { problems.push(`addon.json is not valid JSON: ${error.message}`); }
  }
  const files = listFiles(dir).filter((f) => !/(^|\/)node_modules\//.test(f.rel));
  let bytes = 0;
  for (const f of files) {
    if (f.link) problems.push(`${f.rel}: symbolic links are not allowed`);
    else bytes += fs.statSync(path.join(dir, f.rel)).size;
  }
  if (bytes > MAX_BYTES) problems.push(`the addon is ${Math.round(bytes / 1024 / 1024)} MB (limit ${MAX_BYTES / 1024 / 1024})`);
  if (manifest !== null && (typeof manifest !== "object" || Array.isArray(manifest))) problems.push("addon.json must hold an object");
  else if (manifest) {
    const text = (key) => typeof manifest[key] === "string" && manifest[key].trim();
    if (!text("id") || !ID_RE.test(manifest.id)) problems.push('"id" must be lowercase letters, digits and hyphens');
    else if (!bundled && (bundledIds().includes(manifest.id) || bundledPackIds().includes(manifest.id))) problems.push(`"id" ${manifest.id} already belongs to fxmind; pick another`);
    if (!text("label")) problems.push('"label" is required');
    if (!text("description")) problems.push('"description" is required');
    for (const key of ["tools", "page"]) if (!bundled && manifest[key] !== undefined) problems.push(`"${key}" is only for addons shipped with fxmind`);

    const servers = manifest.mcpServers ?? {};
    if (typeof servers !== "object" || Array.isArray(servers)) problems.push('"mcpServers" must be an object of name → server');
    else for (const [name, server] of Object.entries(servers)) {
      if (!ID_RE.test(name)) problems.push(`mcpServers.${name}: the name must be lowercase letters, digits and hyphens`);
      const isText = (v) => typeof v === "string" && v.trim();
      if (!server || (!isText(server.command) && !isText(server.url))) problems.push(`mcpServers.${name}: needs "command" (a local server) or "url" (a remote one)`);
      else if (server.url && !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)([:/]|$)/.test(server.url)) problems.push(`mcpServers.${name}: "url" must be https, or http on this machine`);
      if (server?.args !== undefined && (!Array.isArray(server.args) || server.args.some((a) => typeof a !== "string"))) problems.push(`mcpServers.${name}: "args" must be a list of texts`);
      for (const key of ["env", "headers"]) {
        const map = server?.[key];
        if (map !== undefined && (typeof map !== "object" || Array.isArray(map) || Object.values(map).some((v) => typeof v !== "string"))) problems.push(`mcpServers.${name}: "${key}" must map names to texts`);
      }
    }
    const env = manifest.env ?? [];
    if (!Array.isArray(env)) problems.push('"env" must be a list of { "name", "description" }');
    else for (const entry of env) if (!ENV_RE.test(String(entry?.name || ""))) problems.push(`env: "${entry?.name ?? ""}" must be an UPPER_CASE name`);
    // Asked from the person, so never in the files: only names declared in env (or set on the machine) are filled in.
    const declared = new Set(["ADDON_ROOT", "PROJECT_ROOT", ...(Array.isArray(env) ? env.map((e) => e?.name) : [])]);
    for (const [, name] of JSON.stringify(servers).matchAll(/\$\{([^}]+)\}/g)) if (!declared.has(name)) problems.push(`mcpServers uses \${${name}}: declare it in "env"`);

    const skillsDir = path.join(dir, "skills");
    const names = skillNames(dir);
    if (fs.existsSync(skillsDir)) {
      for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) problems.push(`skills/${entry.name}: each skill is a folder with a SKILL.md`);
        else if (!names.includes(entry.name)) problems.push(`skills/${entry.name}: SKILL.md is missing`);
        else if (!ID_RE.test(entry.name)) problems.push(`skills/${entry.name}: the name must be lowercase letters, digits and hyphens`);
      }
      const { parseFrontmatter } = require("./lib/mcp-skills");
      for (const name of names) {
        const meta = parseFrontmatter(fs.readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf8"));
        if (meta.name !== name || !meta.description) problems.push(`skills/${name}/SKILL.md: needs frontmatter with name: ${name} and a description saying when to use it`);
      }
    }
    if (!names.length && !Object.keys(servers).length && !manifest.tools) problems.push("the addon brings nothing: add skills/<name>/SKILL.md or mcpServers");
  }
  if (problems.length) {
    const error = new Error(`Invalid addon:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    error.problems = problems;
    throw error;
  }
  return { manifest, files: files.map((f) => f.rel) };
}

const runs = (server) => server.url || [server.command, ...(server.args || [])].join(" ");

function idsIn(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && ID_RE.test(e.name) && fs.existsSync(path.join(dir, e.name, "addon.json"))).map((e) => e.name).sort();
  } catch { return []; }
}
const bundledIds = () => idsIn(BUNDLED_DIR);

/** An addon installed on this machine, or null. */
function getAddon(id) {
  if (!ID_RE.test(String(id))) return null;
  for (const [source, base] of [["bundled", BUNDLED_DIR], ["external", externalDir()]]) {
    const dir = path.join(base, id);
    const manifest = readJson(path.join(dir, "addon.json"), null);
    if (manifest) return { ...manifest, id, dir, source, skills: skillNames(dir), mcpServers: manifest.mcpServers || {}, env: manifest.env || [] };
  }
  return null;
}
const listAddons = () => [...new Set([...bundledIds(), ...idsIn(externalDir())])].map(getAddon).filter(Boolean);

const sourcesFile = () => path.join(externalDir(), ".sources.json");

/** What an addon brings and runs, without installing it. */
function previewAddon(input, options = {}) {
  const fetched = fetchSource(parseSource(input, options.cwd), { ref: options.ref, subpath: options.path });
  try {
    const { manifest } = validateAddon(fetched.dir);
    return {
      id: manifest.id, label: manifest.label, description: manifest.description, installed: Boolean(getAddon(manifest.id)), skills: skillNames(fetched.dir),
      servers: Object.entries(manifest.mcpServers || {}).map(([name, s]) => ({ name, runs: runs(s) })),
      env: (manifest.env || []).map((e) => ({ name: e.name, description: e.description || "" })),
    };
  } finally {
    fetched.cleanup();
  }
}

/** Installs an addon on this machine from owner/repo, a git URL or a folder. It stays off until a project uses it. */
function addAddon(input, options = {}) {
  const source = parseSource(input, options.cwd);
  const fetched = fetchSource(source, { ref: options.ref, subpath: options.path });
  try {
    const { manifest, files } = validateAddon(fetched.dir);
    const dest = path.join(externalDir(), manifest.id);
    if (fs.existsSync(dest) && !options.force) {
      const error = new Error(`${manifest.id} is already installed. Install it again with force to replace it.`);
      error.code = "exists";
      throw error;
    }
    const staging = `${dest}.new`;
    fs.rmSync(staging, { recursive: true, force: true });
    for (const rel of files) {
      const to = path.join(staging, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(fetched.dir, rel), to);
    }
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(staging, dest);
    const sources = readJson(sourcesFile(), {});
    sources[manifest.id] = { source: source.label, kind: source.kind, ...(options.ref ? { ref: options.ref } : {}), ...(options.path ? { path: options.path } : {}), installedAt: new Date().toISOString() };
    writeJson(sourcesFile(), sources);
    return getAddon(manifest.id);
  } finally {
    fetched.cleanup();
  }
}

function removeAddon(id) {
  const addon = getAddon(id);
  if (!addon) throw new Error(`No addon ${id} on this machine.`);
  if (addon.source === "bundled") throw new Error(`${id} ships with fxmind: turn it off in the project instead.`);
  fs.rmSync(addon.dir, { recursive: true, force: true });
  const sources = readJson(sourcesFile(), {});
  delete sources[id];
  writeJson(sourcesFile(), sources);
  const values = readJson(envFile(), {});
  if (values[id]) { delete values[id]; writeJson(envFile(), values, 0o600); }
}

// ── What a project uses ─────────────────────────────────────────────────────

/** Ids a project uses, installed here or not. Orchestration stays on where it was in use before addons existed. */
function projectAddons(root) {
  const list = readJson(projectFile(root), {}).addons;
  if (Array.isArray(list)) return list.map((a) => (typeof a === "string" ? { id: a } : a)).filter((a) => ID_RE.test(String(a?.id)));
  const enabled = (config) => config?.enabled === true;
  const used = enabled(readJson(path.join(root, ".fxmind", "orchestration.json"), null)) ||
    enabled(readJson(path.join(homeDir(), ".fxmind", "panel.json"), {}).orchestration);
  return used ? [{ id: "orchestration" }] : [];
}

const activeAddons = (root) => projectAddons(root).map((a) => getAddon(a.id)).filter(Boolean);
const isActive = (root, id) => projectAddons(root).some((a) => a.id === id) && Boolean(getAddon(id));

function skillsRoot(root) {
  return require("./lib/mcp-skills").skillsRoot(root);
}

/** Copies the active addons' skills beside the packs' and lists them in _index.md. Returns the skills written. */
function installAddonSkills(root) {
  const { copyDirIfChanged, writeFileIfChanged } = require("./install/sync-files");
  const base = skillsRoot(root);
  const names = [];
  for (const addon of activeAddons(root)) {
    for (const name of addon.skills) {
      copyDirIfChanged(path.join(addon.dir, "skills", name), path.join(base, name));
      names.push(name);
    }
  }
  const index = path.join(base, "_index.md");
  let text = "";
  try { text = fs.readFileSync(index, "utf8"); } catch { /* written below */ }
  const rows = text.split("\n").filter((line) => !/<!-- addon -->\s*$/.test(line)).join("\n").trimEnd();
  if (!rows && !names.length) return names;
  const head = rows || "# Pack skills (fxmind-managed)\n\n| Skill | Path |\n|-------|------|";
  writeFileIfChanged(index, `${[head, ...names.map((n) => `| ${n} | \`.fxmind/skills/${n}/SKILL.md\` | <!-- addon -->`)].join("\n")}\n`, "utf8");
  return names;
}

/** Turns an addon on or off for a project, with its skills. */
function setAddon(root, id, on) {
  const addon = getAddon(id);
  if (!fs.existsSync(path.join(root, ".fxmind"))) throw new Error("Project not initialized: missing .fxmind/");
  if (on && !addon) throw new Error(`Addon ${id} is not installed on this machine.`);
  const base = skillsRoot(root);
  const list = projectAddons(root).filter((a) => a.id !== id);
  if (on) {
    const packSkills = readJson(path.join(root, ".fxmind", "packs.json"), {}).skills || [];
    const others = new Map(activeAddons(root).filter((a) => a.id !== id).flatMap((a) => a.skills.map((s) => [s, a.id])));
    const taken = addon.skills.find((name) => packSkills.includes(name) || others.has(name));
    if (taken) throw new Error(`Skill ${taken} already exists in this project (${others.get(taken) || "from a pack"}).`);
    const from = readJson(sourcesFile(), {})[id];
    // A local folder means nothing to a teammate.
    list.push({ id, ...(from?.kind === "git" ? { source: from.source, ...(from.ref ? { ref: from.ref } : {}), ...(from.path ? { path: from.path } : {}) } : {}) });
  }
  const project = readJson(projectFile(root), {});
  writeJson(projectFile(root), { ...project, addons: list });
  if (!on) for (const name of addon?.skills || []) fs.rmSync(path.join(base, name), { recursive: true, force: true });
  installAddonSkills(root);
  if (id === "orchestration") {
    const orchestration = require("./lib/panel-orchestration");
    if (orchestration.readOrchestrationConfig(root).enabled !== on) orchestration.writeOrchestrationConfig({ enabled: on }, root, "project");
  }
  return describe(root).find((a) => a.id === id) || null;
}

// ── Values the person fills in (keys, hosts) ────────────────────────────────

function addonEnv(id) {
  return readJson(envFile(), {})[id] || {};
}
/** Saves values for an addon on this machine only. An empty value removes it. */
function setAddonEnv(id, values = {}) {
  const addon = getAddon(id);
  if (!addon) throw new Error(`Addon ${id} is not installed on this machine.`);
  const all = readJson(envFile(), {});
  const mine = { ...(all[id] || {}) };
  for (const [name, value] of Object.entries(values)) {
    if (!addon.env.some((e) => e.name === name)) throw new Error(`${id} has no setting ${name}.`);
    if (String(value ?? "").trim()) mine[name] = String(value).trim();
    else delete mine[name];
  }
  all[id] = mine;
  writeJson(envFile(), all, 0o600);
}

/** A server's definition with ${NAME} filled in, and the names still missing. */
function resolveServer(addon, name, root) {
  const values = { ...Object.fromEntries(addon.env.map((e) => [e.name, process.env[e.name] || e.default || ""])), ...addonEnv(addon.id), ADDON_ROOT: addon.dir, PROJECT_ROOT: root };
  const missing = new Set();
  const fill = (text) => String(text).replace(/\$\{([^}]+)\}/g, (_, key) => {
    if (!values[key] && !addon.env.find((e) => e.name === key)?.optional) missing.add(key);
    return values[key] ?? "";
  });
  const map = (object) => Object.fromEntries(Object.entries(object || {}).map(([k, v]) => [k, fill(v)]));
  const server = addon.mcpServers[name];
  return {
    server: server.url ? { url: fill(server.url), headers: map(server.headers) }
      : { command: fill(server.command), args: (server.args || []).map(fill), env: map(server.env) },
    missing: [...missing],
  };
}

/** Everything a person needs to see about the addons of a project. Never includes a saved value. */
function describe(root) {
  const used = root && fs.existsSync(path.join(root, ".fxmind")) ? projectAddons(root) : [];
  const sources = readJson(sourcesFile(), {});
  const mcp = require("./lib/addon-mcp");
  const installed = listAddons().map((addon) => ({
    id: addon.id, label: addon.label, description: addon.description, source: addon.source, installed: true,
    from: addon.source === "bundled" ? "fxmind" : sources[addon.id]?.source || addon.dir,
    active: used.some((a) => a.id === addon.id), page: addon.page || null, skills: addon.skills,
    servers: Object.entries(addon.mcpServers).map(([name, s]) => ({
      name, runs: runs(s), tools: mcp.cachedTools(addon, name)?.map((t) => t.name) || null,
    })),
    env: addon.env.map((e) => ({ name: e.name, description: e.description || "", secret: e.secret !== false, optional: Boolean(e.optional),
      set: Boolean(addonEnv(addon.id)[e.name] || process.env[e.name] || e.default) })),
  }));
  const absent = used.filter((a) => !installed.some((i) => i.id === a.id)).map((a) => ({
    id: a.id, label: a.id, description: "", source: "external", installed: false, active: true, page: null, from: a.source || "", ref: a.ref, path: a.path,
    skills: [], servers: [], env: [],
  }));
  return [...installed, ...absent];
}

// ── Making one ──────────────────────────────────────────────────────────────

/** The prompt that has an agent build an addon: the request, then the same guide `/fxmind addon` reads. */
function creationPrompt({ name = "", goal = "", mcp = false } = {}) {
  const guide = fs.readFileSync(path.join(PACKAGE_ROOT, "templates", "fxmind", "modes", "addon.md"), "utf8");
  return [
    `Crie um addon do fxmind${name.trim() ? ` chamado "${name.trim()}"` : ""}.`,
    `\nO que ele deve fazer: ${goal.trim() || "(pergunte antes de começar)"}`,
    mcp ? "\nEle precisa de um servidor MCP próprio: use um que já exista, se houver; só escreva um novo se não houver." : "",
    "\nSiga o guia abaixo.\n",
    guide.slice(guide.indexOf("## What an addon is")).trim(),
  ].filter(Boolean).join("\n");
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const HELP = `fxmind addon — optional parts of fxmind (skills and MCP servers), per project.

  fxmind addon list                         Addons on this machine and what this project uses
  fxmind addon add <source> [--ref r] [--path p] [--force]
                                            Install from owner/repo, a git URL or a folder, and use it here
  fxmind addon on <id> | off <id>           Use or stop using it in this project
  fxmind addon remove <id>                  Delete it from this machine
  fxmind addon set <id> NAME=value ...      Save a value it asks for (kept on this machine)
  fxmind addon test <id>                    Start its MCP servers and list their tools
  fxmind addon check <folder>               Check an addon you are writing
  fxmind addon prompt [--name n] [--goal g] [--mcp]
                                            Prompt that has an agent write one

  --target <dir>                            Project (default: current folder)`;

async function runAddonCli(argv = []) {
  const flag = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const taking = new Set(["--ref", "--path", "--target", "--name", "--goal"]);
  const words = argv.filter((a, i) => !a.startsWith("--") && !taking.has(argv[i - 1]));
  const [sub, id, ...rest] = words;
  const root = path.resolve(flag("target") || process.cwd());
  const show = (a) => {
    console.log(`${a.active ? "●" : "○"} ${a.id}  ${a.label}${a.installed ? "" : `  (used here, not installed: fxmind addon add ${a.from || "<source>"})`}`);
    if (a.skills.length) console.log(`    skills: ${a.skills.join(", ")}`);
    for (const s of a.servers) console.log(`    MCP ${s.name}: ${s.runs}${s.tools ? `  (${s.tools.length} tools)` : ""}`);
    const missing = a.env.filter((e) => !e.set && !e.optional).map((e) => e.name);
    if (missing.length) console.log(`    needs: ${missing.map((n) => `fxmind addon set ${a.id} ${n}=...`).join("  ")}`);
  };
  try {
    if (!sub || sub === "help") { console.log(HELP); return 0; }
    if (sub === "list") { describe(root).forEach(show); return 0; }
    if (sub === "prompt") { console.log(creationPrompt({ name: flag("name"), goal: flag("goal"), mcp: argv.includes("--mcp") })); return 0; }
    if (!id) { console.error(HELP); return 1; }
    if (sub === "check") {
      const { manifest } = validateAddon(path.resolve(id));
      console.log(`${manifest.id}: valid`);
      return 0;
    }
    if (sub === "add") {
      const addon = addAddon(id, { ref: flag("ref"), path: flag("path"), force: argv.includes("--force") });
      console.log(`Installed ${addon.id} at ${addon.dir}`);
      if (fs.existsSync(path.join(root, ".fxmind"))) show(setAddon(root, addon.id, true));
      console.log("Open a new session for its skills and tools to load.");
      return 0;
    }
    if (sub === "on" || sub === "off") { show(setAddon(root, id, sub === "on")); return 0; }
    if (sub === "remove") {
      if (isActive(root, id)) setAddon(root, id, false);
      removeAddon(id);
      console.log(`Removed ${id}`);
      return 0;
    }
    if (sub === "set") {
      setAddonEnv(id, Object.fromEntries(rest.map((pair) => [pair.split("=")[0], pair.slice(pair.indexOf("=") + 1)])));
      console.log(`Saved for ${id} on this machine`);
      return 0;
    }
    if (sub === "test") {
      const results = await require("./lib/addon-mcp").testAddon(root, id);
      for (const r of results) console.log(r.ok ? `${r.name}: ${r.tools.length} tools (${r.tools.join(", ")})` : `${r.name}: ${r.error}`);
      if (!results.length) console.log(`${id} has no MCP server`);
      return results.every((r) => r.ok) ? 0 : 1;
    }
    console.error(HELP);
    return 1;
  } catch (error) {
    console.error(`Error: ${error.message}`);
    return 1;
  }
}

module.exports = {
  validateAddon, getAddon, listAddons, addAddon, previewAddon, removeAddon, projectAddons, activeAddons, isActive, installAddonSkills, setAddon,
  setAddonEnv, resolveServer, describe, creationPrompt, runAddonCli, externalDir, projectFile,
};
