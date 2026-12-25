#!/usr/bin/env node
/**
 * Copies the fxmind runtime (MCP server, CLI, hooks, templates, packs, panel) into
 * plugins/fxmind/runtime, so the Claude Code plugin is the only install needed:
 * no `npm i -g`, no fxmind entry in a project's .mcp.json, no hook in settings.json.
 *
 *   node scripts/build-plugin-runtime.js          rewrite plugins/fxmind/runtime
 *   node scripts/build-plugin-runtime.js --check  exit 1 when it is out of date
 *
 * npm dependencies are not copied: the plugin installs them on first use into its
 * data folder (see plugins/fxmind/scripts/runtime.js). Run after every change to
 * the runtime and before each release.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const REPO = path.resolve(__dirname, "..");
const DEST = path.join(REPO, "plugins", "fxmind", "runtime");
// Mirrors package.json "files", minus the plugin adapters (the plugin itself is the adapter).
const ENTRIES = [
  "package.json", "package-lock.json", ".env.example", "plugin.json", "docs/plugin.md",
  "scripts", "templates", "packs", "addons", "skills", "web/dist", "web/dashboard",
];

function skip(rel) {
  const base = path.basename(rel);
  // scripts/ci only runs in this repository's workflows.
  return rel.split(path.sep).join("/") === "scripts/ci" || /\.test\.(c?js|ts)$/.test(base) || base === "node_modules" || base === ".DS_Store" || base === "Thumbs.db";
}

/** Map of relative path → Buffer for every runtime file, read from the repository. */
function collect(repo = REPO) {
  const files = new Map();
  const walk = (rel) => {
    if (skip(rel)) return;
    const abs = path.join(repo, rel);
    if (!fs.existsSync(abs)) return;
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) walk(path.join(rel, name));
    } else {
      files.set(rel.split(path.sep).join("/"), fs.readFileSync(abs));
    }
  };
  for (const entry of ENTRIES) walk(entry);
  // The runtime's package.json is a package of its own: no build or publish scripts.
  const pkg = JSON.parse(files.get("package.json").toString("utf8"));
  delete pkg.scripts;
  delete pkg.files;
  files.set("package.json", Buffer.from(JSON.stringify(pkg, null, 2) + "\n"));
  return files;
}

function listDest(dest = DEST) {
  const out = new Map();
  const walk = (rel) => {
    const abs = path.join(dest, rel);
    if (!fs.existsSync(abs)) return;
    if (fs.statSync(abs).isDirectory()) {
      for (const name of fs.readdirSync(abs)) walk(path.join(rel, name));
    } else {
      out.set(rel.split(path.sep).join("/"), fs.readFileSync(abs));
    }
  };
  walk("");
  return out;
}

/** Differences between the repository and the copy: { missing, stale, extra } relative paths. */
function diff(repo = REPO, dest = DEST) {
  const want = collect(repo);
  const have = listDest(dest);
  const missing = [], stale = [], extra = [];
  for (const [rel, body] of want) {
    if (!have.has(rel)) missing.push(rel);
    else if (!have.get(rel).equals(body)) stale.push(rel);
  }
  for (const rel of have.keys()) if (!want.has(rel)) extra.push(rel);
  return { missing, stale, extra };
}

function build(repo = REPO, dest = DEST) {
  fs.rmSync(dest, { recursive: true, force: true });
  for (const [rel, body] of collect(repo)) {
    const out = path.join(dest, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, body);
  }
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes("--check")) {
    const d = diff();
    const total = d.missing.length + d.stale.length + d.extra.length;
    if (!total) {
      console.log("plugins/fxmind/runtime is up to date.");
      return 0;
    }
    console.error(`plugins/fxmind/runtime is out of date (${total} files). Run: npm run build:plugin`);
    for (const rel of [...d.missing, ...d.stale, ...d.extra].slice(0, 20)) console.error("  " + rel);
    return 1;
  }
  build();
  console.log("plugins/fxmind/runtime rebuilt (" + collect().size + " files).");
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { collect, diff, build, DEST, ENTRIES };
