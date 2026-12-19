#!/usr/bin/env node
"use strict";

/**
 * Builds the ZIP to upload as a plugin on a claude.ai account (Plugins settings, Add > Upload a plugin):
 * plugins/fxmind with .claude-plugin/plugin.json at the ZIP's root. Account plugins sync to Claude Code
 * (desktop, CLI, threads) with the hooks, MCP and mod, but never update from GitHub: upload each release.
 *
 *   node scripts/pack-account-plugin.js           → dist/fxmind-<version>.zip
 *   node scripts/pack-account-plugin.js out.zip
 *
 * No zip tool needed (Windows has none on PATH): a plain deflate ZIP written with node:zlib.
 */
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const ROOT = path.join(__dirname, "..");
const PLUGIN = path.join(ROOT, "plugins", "fxmind");
const SKIP = new Set(["node_modules", ".DS_Store", "Thumbs.db"]);
const MAX_BYTES = 200 * 1024 * 1024;

function listFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A ZIP of `files` ([name, Buffer, mode]) as one Buffer. Unix modes are kept, so cli/fxmind stays executable. */
function zip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  const DOS_TIME = 0, DOS_DATE = (1 << 5) | 1; // 1980-01-01: the same bytes for the same files
  for (const [name, data, mode] of files) {
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE((3 << 8) | 20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(((0o100000 | (mode & 0o777)) << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** Why the folder cannot be uploaded to an account, or nothing. */
function accountProblems(files) {
  const problems = [];
  if (!files.includes(".claude-plugin/plugin.json")) problems.push("no .claude-plugin/plugin.json");
  if (files.some(f => f.startsWith("bin/"))) problems.push("a top-level bin/ folder (account plugins refuse it)");
  return problems;
}

function main(argv = process.argv.slice(2)) {
  const version = JSON.parse(fs.readFileSync(path.join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8")).version;
  const out = path.resolve(argv[0] || path.join(ROOT, "dist", `fxmind-${version}.zip`));
  const names = listFiles(PLUGIN);
  const problems = accountProblems(names);
  if (problems.length) {
    process.stderr.write(`plugins/fxmind cannot go to an account: ${problems.join("; ")}\n`);
    return 1;
  }
  const buf = zip(names.map(n => {
    const full = path.join(PLUGIN, n);
    return [n, fs.readFileSync(full), fs.statSync(full).mode];
  }));
  if (buf.length > MAX_BYTES) {
    process.stderr.write(`ZIP is ${(buf.length / 1048576).toFixed(1)} MB, over the 200 MB an upload takes\n`);
    return 1;
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, buf);
  process.stdout.write(`${path.relative(process.cwd(), out)} (fxmind ${version}, ${names.length} files, ${(buf.length / 1048576).toFixed(1)} MB)\n`);
  process.stdout.write("Upload it on claude.ai: the Plugins page of your settings, Add > Upload a plugin (same name: saved as a new version).\n");
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { zip, crc32, listFiles, accountProblems };
