"use strict";
/**
 * First pass of a FiveM audit, by script: every entry point a player can call, what it touches and what protects it,
 * plus the patterns a machine finds better than a reader. Signals, not verdicts: the audit reads each cited line.
 */
const fs = require("node:fs");
const path = require("node:path");
const lua = require("./lib/lua-parse");
const js = require("./lib/js-parse");
const { createBase, missingCalls } = require("./lib/fivem-base");

const MAX_FILE = 2 * 1024 * 1024;
const SKIP_DIRS = new Set(["node_modules", ".git", "stream", "cache", ".fxmind"]);

// ── What a resource loads ───────────────────────────────────────────────────

function walk(dir, visit, rel = "", skip = SKIP_DIRS) {
  let entries;
  try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!skip.has(e.name)) walk(dir, visit, child, skip); }
    else if (e.isFile()) visit(child);
  }
}
const globRegex = (glob) => new RegExp(`^${glob.replace(/^\.\//, "").replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\0").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")
  .replace(/\0/g, "(?:.*/)?").replace(/\{([^}]*)\}/g, (_, list) => `(?:${list.split(",").join("|")})`)}$`, "i");

function readManifest(root) {
  const file = ["fxmanifest.lua", "__resource.lua"].find((name) => fs.existsSync(path.join(root, name)));
  if (!file) return null;
  const tokens = lua.tokenize(fs.readFileSync(path.join(root, file), "utf8"));
  const out = { file, client: [], server: [], shared: [], exports: [], ui: false };
  for (const call of lua.calls(tokens)) {
    const side = /^(client|server|shared)_scripts?$/.exec(call.name)?.[1];
    if (side) for (const arg of call.args) for (const t of tokens.slice(arg.from, arg.to)) if (t.t === "str") out[side].push(t.v);
    if (/^(server_)?exports?$/.test(call.name)) for (const arg of call.args) for (const t of tokens.slice(arg.from, arg.to)) if (t.t === "str") out.exports.push(t.v);
    if (call.name === "ui_page") out.ui = true;
  }
  return out;
}

const SCRIPT = /\.(lua|js)$/i, MANIFEST = /^(fxmanifest|__resource)\.lua$/i;
const WHY = [[/\.[mc]?tsx?$/i, "TypeScript: read the source by hand"], [/\.dll$/i, "compiled C#"], [/\.(mjs|cjs|jsx|wasm)$/i, "not read by this script"]];
const NUI_DIR = /(^|\/)(web|html|nui|ui|dist|build|node_modules)\//i;

/** The scripts a resource loads, and the ones of its manifest that this scan does not read: `unread` [{ file, why }]. */
function resourceFiles(root) {
  const all = [], rest = [];
  walk(root, (rel) => { if (!MANIFEST.test(rel)) (SCRIPT.test(rel) ? all : rest).push(rel); });
  const manifest = readManifest(root);
  const files = [], unread = [], external = [];
  const add = (rel, side) => { const known = files.find((f) => f.rel === rel); if (!known) files.push({ rel, side }); else if (known.side !== side) known.side = "shared"; };
  const miss = (file, why) => { if (!unread.some((u) => u.file === file)) unread.push({ file, why }); };
  if (manifest && (manifest.client.length || manifest.server.length || manifest.shared.length)) {
    let everything;
    for (const side of ["shared", "client", "server"]) {
      for (const glob of manifest[side]) {
        if (!glob.trim()) continue;
        if (glob.startsWith("@")) { external.push({ file: glob, side }); continue; }
        const match = globRegex(glob), exact = !/[*?{]/.test(glob);
        let found = all.filter((rel) => match.test(rel));
        const others = rest.filter((rel) => match.test(rel));
        if (!found.length && !others.length) { // in a folder that is skipped (cache, node_modules)
          if (!everything) { everything = []; walk(root, (rel) => everything.push(rel), "", new Set([".git"])); }
          found = everything.filter((rel) => match.test(rel) && SCRIPT.test(rel) && !MANIFEST.test(rel));
          if (!found.length && exact && !everything.some((rel) => match.test(rel))) miss(glob, "in the manifest, but the file does not exist");
        }
        for (const rel of found) add(rel, side);
        for (const rel of others) { const why = WHY.find(([ext]) => ext.test(rel))?.[1] || (exact && "not a script this scan reads"); if (why) miss(rel, why); }
      }
    }
  } else {
    for (const rel of all) {
      const side = /(^|[/_.-])(server|sv)/i.test(rel) ? "server" : /(^|[/_.-])(client|cl)/i.test(rel) ? "client" : "";
      if (/\.lua$/i.test(rel)) add(rel, side || "shared"); else if (side && !NUI_DIR.test(rel)) add(rel, side);
    }
  }
  return { manifest, files, unread, external, unlisted: all.filter((rel) => /\.lua$/i.test(rel) && !files.some((f) => f.rel === rel)) };
}

function parseUnit(text, rel, side) {
  const lang = /\.js$/i.test(rel) ? "js" : "lua", parse = lang === "js" ? js : lua, tokens = parse.tokenize(text);
  return { rel, side, lang, text, tokens, calls: parse.calls(tokens), functions: parse.functions(tokens) };
}

/** Reads the scripts of a resource: units ready to search, and everything that could not be read. */
function loadResource(root) {
  const { manifest, files, unread, external, unlisted } = resourceFiles(root);
  const units = [], locked = [];
  for (let i = 0; i < files.length; i += 1) {
    const { rel, side } = files[i], abs = path.join(root, rel);
    const buffer = fs.statSync(abs).size <= MAX_FILE ? fs.readFileSync(abs) : null;
    if (!buffer || buffer.subarray(0, 4).toString("latin1") === "FXAP") { locked.push(rel); unread.push({ file: rel, why: buffer ? "escrow (encrypted)" : "over 2 MB" }); continue; }
    const unit = parseUnit(buffer.toString("utf8"), rel, side), { lang, tokens } = unit;
    if (tokens.broken) unread.push({ file: rel, why: "read only in part: this script lost track of its brackets" });
    units.push(unit);
    // A server script in JS can load its own modules.
    if (lang === "js") {
      for (const call of unit.calls) {
        const target = call.name === "require" && call.args.length === 1 && tokens[call.args[0].from];
        if (!target || target.t !== "str" || !target.v.startsWith(".")) continue;
        const wanted = path.join(path.dirname(rel), target.v).replace(/\\/g, "/");
        if (wanted.startsWith("..") || /\.json$/i.test(wanted)) continue;
        const module = [wanted, `${wanted}.js`, `${wanted}/index.js`].find((f) => SCRIPT.test(f) && fs.existsSync(path.join(root, f)));
        if (!module) { if (!fs.existsSync(path.join(root, `${wanted}.json`))) unread.push({ file: wanted, why: `loaded by ${rel}:${call.line}, not found` }); } else if (!files.some((f) => f.rel === module)) files.push({ rel: module, side });
      }
    }
  }
  return { root, name: path.basename(root), manifest, units, locked, unread, external, unlisted, total: files.length + unread.filter((u) => !files.some((f) => f.rel === u.file)).length };
}

/** Only the text of what a resource loads, for a search that needs no more. */
loadResource.texts = (root) => {
  const { manifest, files } = resourceFiles(root), read = (rel) => { const abs = path.join(root, rel); return fs.statSync(abs).size <= MAX_FILE ? fs.readFileSync(abs, "utf8") : ""; };
  return { scripts: files.map((f) => read(f.rel)), manifest: manifest ? read(manifest.file) : "" };
};
/** One file of another resource, or null when it cannot be read. */
loadResource.file = (abs, rel) => {
  const buffer = fs.statSync(abs).size <= MAX_FILE ? fs.readFileSync(abs) : null;
  return buffer && buffer.subarray(0, 4).toString("latin1") !== "FXAP" ? parseUnit(buffer.toString("utf8"), rel, "shared") : null;
};

// ── What a function does ────────────────────────────────────────────────────

const AUTH = /(^|[.:])(has_?(any_?)?(group|permission|perm|role|job|service)s?|is_?(player_?)?(ace_?allowed|admin|staff)|check_?(group|permission|perm)|can_?(use|manage|access|edit)\w*permission|\w*(allowed|authorized|permitted)|get_?group)$/i;
const AUTH_FIELD = /^(job|gang|group)$/i;
const BRAKE = /(^|[.:])(SafeEvent|SetCooldown)$/i;
const DB = /^(MySQL[.:]|exports\.(oxmysql|ghmattimysql|mysql-async)[.:]|oxmysql[.:]|vRP\.(Query|query|execute|Execute)$|exports\.vrp[.:](Query|query))/;
const DB_JS = /\.(query|execute|scalar|single|insert|update)(Async|Sync)?$/, SQL = /^\s*(select|insert|update|delete|replace|with|call)\b/i;
const DB_WRITE = /\b(insert|update|delete|replace|upsert|truncate|alter)\b|(^|[/_.])(add|set|save|remove|create|give|upd|del|ins)|(insert|update|delete)/i;
const VALUE = /(^|[.:])(Give(Item|Bank|Money|Inventory\w*)|Generate(Item|Money)|AddItem|AddMoney|addMoney|addAccountMoney|addInventoryItem|giveInventoryItem|giveMoney|giveBankMoney|addItem|Upgrade(Gems|Diamonds|Coins)|AddVehicle|SetMoney|setMoney)$/;
// Takes something before giving: a sale, a bet, a craft.
const CHARGE = /(^|[.:])(\w*(Remove|Take|Payment|Withdraw|Charge)\w*|remove(Item|Money|AccountMoney|InventoryItem)\w*|try\w*Payment)$/;
const NUMERIC = /^(tonumber|parseInt|parseFloat|math\.\w+|Number|Number\.parse\w+|Math\.\w+)$/;
const CLOCK = /^(os\.time|GetGameTimer|Date\.now|performance\.now)$/;
const CLIENT_ONLY = /^(PlayerPedId|PlayerId|SendNUIMessage|SetNuiFocus|TriggerServerEvent|GetPlayerServerId)$/;
const ADMINISH = /(^|[:._])(manager?|admin|staff|painel_?admin)([:._]|$)|\b(ban|unban|kick|noclip|god|setgroup|addgroup|remgroup)\b|teleport/i;

/** An event sent to every player: TriggerClientEvent(name, -1), or emitNet in JavaScript. */
const toEveryone = ({ tokens, side }, { name, args }) => (/^Trigger(Latent)?ClientEvent$/.test(name) || (name === "emitNet" && side !== "client")) && args[1] && tokens[args[1].from].v === "-" && tokens[args[1].from + 1]?.v === "1";

/** Facts about a range of tokens, following calls to functions of the same resource. */
function factsOf(unit, range, params, lookup, seen = new Set(), depth = 0) {
  const { tokens } = unit;
  const facts = { auth: false, brake: "", db: "", value: [], broadcast: [], sql: [], code: [], distance: false, charged: false, checked: new Set(), allowed: new Set() };
  const names = new Set(params);
  // A local made straight from a parameter carries what the player sent.
  for (let i = range.from; i < range.to; i += 1) {
    const t = tokens[i];
    if (t.t === "key" && t.v === "local" && tokens[i + 1]?.t === "id" && tokens[i + 2]?.v === "=" && names.has(tokens[i + 3]?.v) && ![":", "("].includes(tokens[i + 4]?.v)) names.add(tokens[i + 1].v);
    if (unit.lang === "js") {
      if (t.t === "key" && t.v === "local" && ["{", "["].includes(tokens[i + 1]?.v)) { // const { a, b } = sent
        const end = js.closeOf(tokens, i + 1);
        if (["=", "of"].includes(tokens[end + 1]?.v) && names.has(tokens[end + 2]?.v)) for (let k = i + 2; k < end; k += 1) if (tokens[k].t === "id") names.add(tokens[k].v);
      }
      if (t.t === "key" && t.v === "local" && tokens[i + 2]?.v === "of" && names.has(tokens[i + 3]?.v)) names.add(tokens[i + 1].v);
      if (t.t === "key" && t.v === "typeof" && names.has(tokens[i + 1]?.v)) facts.checked.add(tokens[i + 1].v);
    }
    if (t.t === "id" && AUTH_FIELD.test(t.v) && tokens[i - 1]?.v === "." && tokens.slice(i, i + 6).some((x) => x.v === "==" || x.v === "~=")) facts.auth = true;
    if (t.t === "op" && t.v === "#" && tokens[i + 1]?.v === "(") facts.distance = true;
    if (t.t === "id" && (tokens[i + 1]?.v === "==" || tokens[i + 1]?.v === "~=" || tokens[i + 1]?.v === "<" || tokens[i + 1]?.v === ">" || tokens[i + 1]?.v === "<=" || tokens[i + 1]?.v === ">=") && names.has(t.v) && tokens[i + 2]?.v !== "nil") {
      facts.checked.add(t.v);
      if (tokens[i + 2]?.t === "str") facts.allowed.add(t.v);
    }
    // Compared with something the server knows (`entry.item == item`).
    if (t.t === "id" && names.has(t.v) && tokens[i - 1]?.v === "==" && tokens[i - 2]?.t === "id") { facts.checked.add(t.v); facts.allowed.add(t.v); }
    if (t.v === "[" && names.has(tokens[i + 1]?.v) && tokens[i + 2]?.v === "]") { facts.checked.add(tokens[i + 1].v); facts.allowed.add(tokens[i + 1].v); } // found in a table of the server
  }
  const fromPlayer = (arg) => { for (let i = arg.from; i < arg.to; i += 1) if (tokens[i].t === "id" && names.has(tokens[i].v) && tokens[i - 1]?.v !== "." && tokens[i].v !== "source") return tokens[i].v; return ""; };
  const numeric = unit.calls.filter((c) => c.at >= range.from && c.at < range.to && NUMERIC.test(c.name)).flatMap((c) => c.args);
  const numbers = new Set();
  for (const arg of numeric) { const p = fromPlayer(arg); if (p && [arg.from - 3, arg.from - 5].some((i) => tokens[i]?.v === "=" && tokens[i - 1]?.v === p)) numbers.add(p); }
  const rawText = (arg) => { for (let i = arg.from; i < arg.to; i += 1) if (!numeric.some((n) => i >= n.from && i < n.to)) { const p = fromPlayer({ from: i, to: i + 1 }); if (p && !numbers.has(p)) return p; } return ""; };
  for (const call of unit.calls) {
    if (call.at < range.from || call.at >= range.to) continue;
    const { name, args } = call, where = `${unit.rel}:${call.line}`;
    if (AUTH.test(name)) facts.auth = true;
    if (BRAKE.test(name)) facts.brake = "cerberus";
    if (!facts.brake && (CLOCK.test(name) || lookup.clock(unit, name))) {
      const near = (at) => tokens.slice(Math.max(range.from, at - 12), at + 14).some((t) => t.t === "op" && /^[<>]=?$/.test(t.v));
      const kept = unit.lang === "js" && tokens[call.start - 1]?.v === "=" && tokens[call.start - 2]?.t === "id" ? tokens[call.start - 2].v : ""; // const now = Date.now(), compared later
      if (near(call.at) || (kept && tokens.some((t, i) => i > call.at && i < range.to && t.t === "id" && t.v === kept && [tokens[i - 1], tokens[i + 1]].some((x) => x?.t === "op" && /^[<>]=?$/.test(x.v))))) facts.brake = "manual";
    }
    if (unit.lang === "js" && /\.(has|get|includes|indexOf)$/.test(name) && args[0] && !names.has(name.split(".")[0])) { const p = fromPlayer(args[0]); if (p) { facts.checked.add(p); facts.allowed.add(p); } }
    if (/^(type|tonumber|math\.type|parseInt|tostring|Number(\.is\w+)?|isNaN|Array\.isArray)$/.test(name) && args[0]) { const p = fromPlayer(args[0]); if (p && name !== "tostring") facts.checked.add(p); }
    const sqlText = unit.lang === "js" && DB_JS.test(name) && args[0] && SQL.test(tokens[args[0].from].t === "str" ? tokens[args[0].from].v : "");
    if ((DB.test(name) || sqlText) && !/\.(ready|Prepare)$/i.test(name)) {
      const sql = args[0] ? tokens.slice(args[0].from, args[0].to) : [];
      const text = sql.filter((t) => t.t === "str").map((t) => t.v).join(" ");
      const query = lookup.prepared.get(text) || text;
      facts.db = facts.db === "write" || DB_WRITE.test(query) || /(insert|update|execute)/i.test(name.split(/[.:]/).slice(1).join(".")) && !/select/i.test(query) ? "write" : "read";
      const raw = sql.some((t) => t.v === "..") && rawText(args[0]);
      if (raw) facts.sql.push({ where, allowed: facts.allowed.has(raw) });
    }
    if (VALUE.test(name)) facts.value.push({ call: name.split(/[.:]/).pop(), where, from: args.slice(1).map(fromPlayer).find((p) => p && !facts.allowed.has(p)) || "", charged: facts.charged });
    else if (CHARGE.test(name)) facts.charged = true;
    if (toEveryone(unit, call)) facts.broadcast.push(where);
    if (/^(load|loadstring|assert\.load|os\.execute|io\.popen|eval|Function|exec|execSync|(child_process|vm)\.\w+)$/.test(name) && args[0] && fromPlayer(args[0])) facts.code.push(where);
    const target = depth < 3 && !seen.has(name) && !names.has(name) && lookup.fn(unit, name);
    if (target) {
      const inner = factsOf(target.unit, target.fn, args.map((a, i) => (fromPlayer(a) ? target.fn.params[i] : "")).filter(Boolean), lookup, new Set([...seen, name]), depth + 1);
      facts.auth ||= inner.auth; facts.distance ||= inner.distance; facts.brake ||= inner.brake;
      if (inner.db === "write" || !facts.db) facts.db = inner.db || facts.db;
      facts.value.push(...inner.value.map((v) => ({ ...v, charged: v.charged || facts.charged })));
      facts.charged ||= inner.charged;
      for (const key of ["broadcast", "sql", "code"]) facts[key].push(...inner[key]);
      args.forEach((a, i) => { // checks made by the helper count for what was passed to it
        const p = fromPlayer(a);
        if (p && inner.checked.has(target.fn.params[i])) facts.checked.add(p);
        if (p && inner.allowed.has(target.fn.params[i])) facts.allowed.add(p);
      });
    }
  }
  return facts;
}

const REGISTER = {
  RegisterNetEvent: "event", RegisterServerEvent: "event", "lib.callback.register": "callback", "QBCore.Functions.CreateCallback": "callback",
  "ESX.RegisterServerCallback": "callback", RegisterCommand: "command", onNet: "event", addNetEventListener: "event",
};
const LISTEN = /^(AddEventHandler|on|addEventListener)$/;
const JS_METHOD = /\.(get|set|has|add|delete|clear|push|pop|shift|map|filter|find|some|every|forEach|includes|slice|splice|join|keys|values|entries|then|catch|call|apply|bind|concat|sort|test|exec|replace|split|toString)$/;

/**
 * The resource's own shortcuts to register an event: `function net(name, ms, fn) { onNet(name, (...args) => { ...; fn(id, ...args) }) }`,
 * and the ones that keep handlers in a table read by a net event. Each { unit, fn, name, handler (positions of its arguments), inner, first }:
 * `inner` is the function around the handler, where the shared checks are; the player's values start at the handler's argument `first`.
 */
function shortcuts(units, text) {
  const out = [];
  const passed = (unit, body, name) => { // how `body` calls the handler `name`
    const call = unit.calls.find((c) => c.name === name && c.at >= body.from && c.at < body.to);
    if (!call) return null;
    const sent = new Set(body.params.filter((p) => p !== "source"));
    for (let i = body.from; i < body.to; i += 1) if (unit.tokens[i].v === "local" && unit.tokens[i + 2]?.v === "of" && sent.has(unit.tokens[i + 3]?.v)) sent.add(unit.tokens[i + 1].v);
    const first = call.args.findIndex((arg) => unit.tokens.slice(arg.from, arg.to).some((t) => (t.t === "id" && sent.has(t.v)) || t.v === "..."));
    return first < 0 ? call.args.length : first;
  };
  for (const unit of units) {
    for (const fn of unit.functions) {
      if (!fn.name || fn.params.length < 2) continue;
      const inside = unit.calls.filter((c) => c.at >= fn.from && c.at < fn.to);
      const register = inside.find((c) => REGISTER[c.name] === "event" && fn.params.includes(text(unit, c.args[0])));
      if (register) {
        const event = text(unit, register.args[0]);
        const arg = register.args[1] || inside.find((c) => LISTEN.test(c.name) && text(unit, c.args[0]) === event)?.args[1];
        if (!arg) continue;
        const direct = fn.params.indexOf(text(unit, arg));
        if (direct >= 0) { out.push({ unit, fn, name: fn.params.indexOf(event), handler: direct, inner: null, first: 0 }); continue; }
        const inner = unit.functions.find((f) => f.at === arg.from);
        const handler = inner ? fn.params.findIndex((p) => p && p !== event && passed(unit, inner, p) !== null) : -1;
        if (handler >= 0) out.push({ unit, fn, name: fn.params.indexOf(event), handler, inner, first: passed(unit, inner, fn.params[handler]) });
        continue;
      }
      // routes.set(name, fn) or routes[name] = fn, with routes read inside a net event of the same file.
      const { tokens } = unit;
      for (let i = fn.from; i < fn.to; i += 1) {
        const map = tokens[i].t === "id" && !fn.params.includes(tokens[i].v) ? tokens[i].v : "";
        if (!map) continue;
        const [event, handler] = tokens[i + 1]?.v === "." && tokens[i + 2]?.v === "set" && tokens[i + 5]?.v === "," && tokens[i + 7]?.v === ")" ? [tokens[i + 4].v, tokens[i + 6].v]
          : tokens[i + 1]?.v === "[" && tokens[i + 3]?.v === "]" && tokens[i + 4]?.v === "=" ? [tokens[i + 2].v, tokens[i + 5]?.v] : [];
        if (!fn.params.includes(event) || !fn.params.includes(handler)) continue;
        const net = unit.calls.filter((c) => (REGISTER[c.name] === "event" || LISTEN.test(c.name)) && c.args[1]).map((c) => ({ c, inner: unit.functions.find((f) => f.at === c.args[1].from) }))
          .find(({ inner }) => inner && tokens.slice(inner.from, inner.to).some((t, k, body) => t.t === "id" && t.v === map && (body[k + 1]?.v === "[" || body[k + 2]?.v === "get")));
        if (net) out.push({ unit, fn, name: fn.params.indexOf(event), handler: fn.params.indexOf(handler), inner: net.inner, first: 0, through: text(unit, net.c.args[0]) });
        break;
      }
    }
  }
  return out;
}

function scanResource(root, { base } = {}) {
  const loaded = base ? base.load(root) : loadResource(root);
  const { manifest, units, locked, unread, external, unlisted } = loaded;
  const text = (unit, arg) => (arg ? unit.tokens.slice(arg.from, arg.to).map((t) => (t.t === "str" ? (arg.to - arg.from === 1 ? t.v : JSON.stringify(t.v)) : t.v)).join("") : "");
  const server = units.filter((u) => u.side !== "client");

  const prepared = new Map();
  const byName = new Map();
  for (const unit of server) {
    for (const call of unit.calls) if (/^vRP\.prepare$/i.test(call.name) && call.args[1]) prepared.set(text(unit, call.args[0]), text(unit, call.args[1]));
    for (const fn of unit.functions) if (fn.name) byName.set(fn.name, [...(byName.get(fn.name) || []), { unit, fn }]);
  }
  const lookup = {
    prepared,
    fn: (unit, name) => {
      const list = byName.get(name) || (unit.lang === "js" && name.includes(".") && !JS_METHOD.test(name) ? byName.get(name.split(".").pop()) : null);
      return list && (list.find((x) => x.unit === unit) || (list.length === 1 ? list[0] : null));
    },
    // const clock = () => Date.now()
    clock: (unit, name) => {
      const own = unit.lang === "js" && !name.includes(".") && lookup.fn(unit, name);
      return Boolean(own) && own.fn.to - own.fn.from < 12 && own.unit.calls.some((c) => c.at >= own.fn.from && c.at < own.fn.to && CLOCK.test(c.name));
    },
  };

  const endpoints = [], netNames = new Set();
  const handler = (unit, arg) => {
    if (!arg) return null;
    const inline = unit.functions.find((f) => f.at === arg.from);
    if (inline) return { unit, fn: inline };
    return lookup.fn(unit, text(unit, arg));
  };
  const add = (type, name, line, unit, target, extra = {}) => {
    if (!target?.fn) { endpoints.push({ type, name, file: unit.rel, line, handler: false, ...extra }); return; }
    const { unit: at, fn } = target;
    // A shared helper file can define functions that only run on the client.
    if (at.side === "shared" && at.calls.some((c) => c.at >= fn.from && c.at < fn.to && CLIENT_ONLY.test(c.name))) return;
    const params = fn.params.filter((p, i) => p !== "source" && !(["command", "callback"].includes(type) && i === 0));
    endpoints.push({ type, name, file: at.rel, line: fn.line, handler: true, params, ...factsOf(at, fn, params, lookup), ...extra });
  };
  const own = shortcuts(server, text), used = new Set();
  for (const unit of server) {
    for (const call of unit.calls) {
      const cut = own.find((o) => o.fn.name.split(/[.:]/).pop() === call.name.split(/[.:]/).pop() && !(o.unit === unit && call.at >= o.fn.at && call.at < o.fn.to));
      const arg = cut && call.args[cut.name], target = cut && handler(unit, call.args[cut.handler]);
      if (!target?.fn || unit.tokens[arg.from].t !== "str") continue;
      used.add(cut);
      const params = target.fn.params.slice(cut.first), name = text(unit, arg);
      const around = cut.inner ? factsOf(cut.unit, cut.inner, cut.inner.params.filter((p) => p !== "source"), lookup) : {};
      const facts = factsOf(target.unit, target.fn, params.filter((p) => p && p !== "source"), lookup);
      netNames.add(name);
      endpoints.push({ type: "event", name, file: target.unit.rel, line: call.line, handler: true, params: params.filter((p) => p && p !== "source"), ...facts, auth: facts.auth || Boolean(around.auth), brake: facts.brake || around.brake || "", via: cut.through ? `${cut.fn.name}, inside ${cut.through}` : cut.fn.name });
    }
  }
  const inShortcut = (unit, call) => [...used].some((o) => o.unit === unit && !o.through && call.at >= o.fn.from && call.at < o.fn.to);
  for (const unit of server) {
    for (const call of unit.calls) {
      const type = REGISTER[call.name];
      if (!type || !call.args[0] || inShortcut(unit, call)) continue;
      const name = text(unit, call.args[0]);
      if (type === "event") netNames.add(name);
      if (type === "event" && !call.args[1]) continue;
      // Shared files run on both sides: a net event there is only a server endpoint when its handler acts on the server.
      add(type, name, call.line, unit, handler(unit, call.args[1]), type === "command" && text(unit, call.args[2]) === "true" ? { auth: true } : {});
    }
  }
  for (const unit of server) {
    for (const call of unit.calls) {
      if (LISTEN.test(call.name) && netNames.has(text(unit, call.args[0])) && !inShortcut(unit, call)) add("event", text(unit, call.args[0]), call.line, unit, handler(unit, call.args[1]));
      if (call.name === "Tunnel.bindInterface" && call.args[1]) {
        const table = text(unit, call.args[1]);
        for (const other of server) {
          for (const fn of other.functions) if (fn.name.startsWith(`${table}.`) || fn.name.startsWith(`${table}:`)) add("tunnel", fn.name.slice(table.length + 1), fn.line, other, { unit: other, fn });
        }
      }
    }
  }
  const unique = [...new Map(endpoints.map((e) => [`${e.type} ${e.name} ${e.file}:${e.line}`, e])).values()];
  for (const e of unique) Object.assign(e, judge(e));
  const calls = base ? missingCalls(loaded, base) : { missing: [], unchecked: [] };
  unique.sort((a, b) => a.rank - b.rank || a.file.localeCompare(b.file) || a.line - b.line);
  return {
    resource: path.basename(root), root, manifest: manifest?.file || null, ui: Boolean(manifest?.ui),
    files: units.map((u) => ({ file: u.rel, side: u.side, lang: u.lang, lines: u.text.split("\n").length })), locked, unlisted, unread, external: external.map((e) => e.file), scripts: loaded.total,
    missing: calls.missing, unchecked: calls.unchecked,
    endpoints: unique, patterns: patterns(units), nui: manifest?.ui ? nui(root, units) : null,
  };
}

const LEVELS = ["critical", "high", "medium", "ok"];
/** What to check in an endpoint, worst first. The words name the signal; the reader confirms it in the code. */
function judge(e) {
  const signals = [];
  const add = (level, text) => signals.push({ level, text });
  if (!e.handler) add("medium", "handler not found: read it");
  else {
    if (e.code.length) add("critical", `runs code sent by the player (${e.code[0]})`);
    const sql = e.sql.find((q) => !q.allowed) || e.sql[0];
    if (sql) add(sql.allowed ? "medium" : e.auth ? "high" : "critical", `SQL built from a parameter${sql.allowed ? " that is checked first" : ""} (${sql.where})`);
    if (!e.auth && ADMINISH.test(e.name)) add("critical", "admin-like name, no permission check");
    const free = !e.auth && e.value.find((v) => v.from && !v.charged);
    if (free) add("critical", `${free.call} with "${free.from}" from the player, nothing charged before (${free.where})`);
    else if (!e.auth && e.value.length && !e.brake) add("high", `${e.value[0].call} with no cooldown (${e.value[0].where})`);
    if (!e.brake) {
      if (e.db) add("high", e.db === "write" ? "database write, no cooldown" : "database read, no cooldown");
      if (e.broadcast.length) add("high", `sends to everyone (-1), no cooldown (${e.broadcast[0]})`);
    } else if (e.brake === "manual" && (e.db === "write" || e.value.length)) add("medium", "hand-made cooldown");
    const loose = e.params.filter((p) => !e.checked.has(p));
    if (loose.length && (e.db === "write" || e.value.length)) add("medium", `not checked: ${loose.join(", ")}`);
  }
  const level = LEVELS.find((l) => signals.some((s) => s.level === l)) || "ok";
  return { level, rank: LEVELS.indexOf(level), signals: signals.map((s) => s.text) };
}

const SECRET = /https?:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]{20,}|\b(?:sk|ghp|xox[bap])[-_][A-Za-z0-9-_]{20,}/;
function patterns(units) {
  const found = [];
  const add = (level, id, unit, line, note) => found.push({ level, id, at: `${unit.rel}:${line}`, note });
  for (const unit of units) {
    const { tokens } = unit;
    for (const t of tokens) {
      if (t.t !== "str") continue;
      // The value never leaves this file.
      if (SECRET.test(t.v)) add(unit.side === "server" ? "medium" : "critical", "secret", unit, t.line, unit.side === "server" ? "webhook or key in the code (move to a convar)" : "webhook or key the player can read");
      if (/(\\x[0-9a-f]{2}){12,}/i.test(t.v)) add("critical", "hidden", unit, t.line, "text hidden in hex: read what it does");
    }
    for (const call of unit.calls) {
      if ((unit.lang === "js" ? /^(eval|Function)$/ : /^(load|loadstring)$/).test(call.name) && call.args[0] && !tokens.slice(call.args[0].from, call.args[0].to).some((t) => t.v === "LoadResourceFile")) add("high", "load", unit, call.line, "runs code from a text: where does it come from?");
      if (toEveryone(unit, call)) {
        const name = tokens[call.args[0].from].v;
        const admin = ADMINISH.test(name);
        add(admin ? "high" : "medium", "broadcast", unit, call.line, `${name} to everyone${admin ? ": is it only for the staff?" : ": how big is it?"}`);
      }
    }
    if (unit.lang === "js") { jsLoops(unit, (level, line, note) => add(level, "loop", unit, line, note)); if (tokens.filter((t) => t.t === "id" && /^_0x[\da-f]{4,}$/i.test(t.v)).length > 20) add("critical", "hidden", unit, 1, "obfuscated code: find out what it does"); continue; }
    // Loops that never rest: Wait(0) is the only wait in the loop.
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i].t !== "key" || tokens[i].v !== "while") continue;
      let open = i; while (open < tokens.length && !(tokens[open].t === "key" && tokens[open].v === "do")) open += 1;
      const end = lua.closeBlock(tokens, open);
      const waits = unit.calls.filter((c) => c.at > open && c.at < end && /^(Citizen\.)?Wait$/.test(c.name)).map((c) => (c.args[0] ? tokens.slice(c.args[0].from, c.args[0].to).map((t) => t.v).join("") : "0"));
      const forever = tokens[i + 1]?.v === "true";
      if (forever && !waits.length && !unit.calls.some((c) => c.at > open && c.at < end && /Await|\.await$/i.test(c.name)) && !tokens.slice(open, end).some((t) => t.v === "break" || t.v === "return")) add("high", "loop", unit, tokens[i].line, "while true with no Wait");
      else if (forever && waits.length && waits.every((w) => /^[0-5]$/.test(w))) add("medium", "loop", unit, tokens[i].line, "runs every frame, never slows down");
    }
  }
  // The same problem many times in a file is one line.
  const grouped = new Map();
  for (const p of found) {
    const [file, line] = [p.at.slice(0, p.at.lastIndexOf(":")), p.at.slice(p.at.lastIndexOf(":") + 1)];
    const key = `${p.level} ${p.id} ${file}`, known = grouped.get(key);
    if (!known) grouped.set(key, { level: p.level, id: p.id, file, lines: [line], notes: [p.note] });
    else { known.lines.push(line); if (!known.notes.includes(p.note)) known.notes.push(p.note); }
  }
  return [...grouped.values()].map((g) => ({ level: g.level, id: g.id, at: `${g.file}:${g.lines.join(",")}`, note: g.notes.slice(0, 6).join("; ") + (g.notes.length > 6 ? `; +${g.notes.length - 6}` : "") })).sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level));
}

/** The loops of a script in JavaScript: setTick and setInterval, and while (true) without an await. */
function jsLoops({ tokens, calls, functions }, add) {
  const rests = (from, to) => tokens.slice(from, to).some((t) => t.t === "key" && t.v === "await");
  for (const call of calls) {
    const fn = call.args[0] && functions.find((f) => f.at === call.args[0].from);
    if (call.name === "setTick" && fn && !rests(fn.from, fn.to)) add("medium", call.line, "setTick runs every frame, never slows down");
    if (call.name === "setInterval" && (!call.args[1] || (call.args[1].to - call.args[1].from === 1 && /^[0-5]$/.test(tokens[call.args[1].from].v)))) add("medium", call.line, "setInterval with no pause: runs every frame");
  }
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].t !== "key" || tokens[i].v !== "while" || !["true", "1"].includes(tokens[i + 2]?.v) || tokens[i + 3]?.v !== ")" || tokens[i + 4]?.v !== "{") continue;
    const end = js.closeOf(tokens, i + 4);
    if (!rests(i, end) && !tokens.slice(i, end).some((t) => t.t === "key" && ["break", "return", "throw", "yield"].includes(t.v))) add("high", tokens[i].line, "while (true) with no await: freezes the server or the game");
  }
}

/** The interface: callbacks that never answer, and the known CEF problems (N-a, N-c, N-d of the procedure). */
function nui(root, units) {
  const out = { callbacks: 0, silent: [], noHash: [], fades: [], oklch: [] };
  for (const unit of units.filter((u) => u.side !== "server")) {
    for (const call of unit.calls) {
      if (!call.args[1] || !(/^RegisterN(UI|ui)Callback(Type)?$/.test(call.name) || (LISTEN.test(call.name) && /^__cfx_nui:/.test(unit.tokens[call.args[0].from].v)))) continue;
      out.callbacks += 1;
      const fn = unit.functions.find((f) => f.at === call.args[1].from);
      const cb = fn?.params[1];
      if (fn && (!cb || !unit.tokens.slice(fn.from, fn.to).some((t) => t.v === cb))) out.silent.push(`${unit.rel}:${call.line} ${unit.tokens[call.args[0].from].v}`);
    }
  }
  walk(root, (rel) => {
    if (!/\.(css|js|jsx|ts|tsx|mts|html)$/i.test(rel) || fs.statSync(path.join(root, rel)).size > MAX_FILE) return;
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    if (/vite\.config\.\w+$/.test(rel)) for (const m of text.matchAll(/(entry|asset|chunk)FileNames\s*:\s*(["'`])([^"'`]*)\2/g)) if (!m[3].includes("[hash")) out.noHash.push(`${rel} ${m[1]}FileNames`);
    if (/\.css$/i.test(rel) && text.includes("oklch(")) out.oklch.push(rel);
    if (!/jquery|\.min\./i.test(rel) && /\.fade(In|Out|To)\s*\(/.test(text)) out.fades.push(rel);
  });
  return out;
}

// ── Reading it ──────────────────────────────────────────────────────────────

const count = (scan, level) => scan.endpoints.filter((e) => e.level === level).length;
function formatScan(scan, { limit = 60 } = {}) {
  const lines = [`# Scan: ${scan.resource}`, ""];
  const lineCount = scan.files.reduce((n, f) => n + f.lines, 0);
  const jsCount = scan.files.filter((f) => f.lang === "js").length;
  if (scan.unread.length) {
    lines.push(`**INCOMPLETE AUDIT: ${scan.unread.length} of the ${scan.scripts} scripts this resource loads were not read.** Nothing below speaks for them. Read them by hand, or put this list at the top of the report:`);
    for (const u of scan.unread.slice(0, 20)) lines.push(`- ${u.file}: ${u.why}`);
    if (scan.unread.length > 20) lines.push(`- ${scan.unread.length - 20} more`);
    lines.push("");
  }
  lines.push(`${scan.files.length - jsCount} Lua and ${jsCount} JavaScript files, ${lineCount} lines${scan.manifest ? "" : " (no fxmanifest.lua: sides guessed from the paths)"}. ${scan.endpoints.length} endpoints a player can call: `
    + `${count(scan, "critical")} critical, ${count(scan, "high")} high and ${count(scan, "medium")} medium to check, ${count(scan, "ok")} without a signal.`);
  if (scan.external.length) lines.push(`Loaded from other resources, not part of this scan: ${[...new Set(scan.external)].join(", ")}`);
  if (scan.unlisted.length) lines.push(`Not in the manifest, not scanned: ${scan.unlisted.slice(0, 10).join(", ")}${scan.unlisted.length > 10 ? ` and ${scan.unlisted.length - 10} more` : ""}`);
  lines.push("", "Signals come from a script: read each line before calling it a finding. A check made in another resource (an export) is not seen.");
  if (scan.endpoints.length) {
    lines.push("", "## Endpoints", "", "| Check | Type | Name | Where | Permission | Cooldown | DB | What to confirm |", "|---|---|---|---|---|---|---|---|");
    for (const e of scan.endpoints.slice(0, limit)) {
      lines.push(`| ${e.level} | ${e.type} | ${e.name.replace(/\|/g, "\\|")}${e.params?.length ? `(${e.params.join(", ")})` : ""} | ${e.file}:${e.line}${e.via ? ` (via ${e.via})` : ""} | ${e.auth ? "yes" : "no"} | ${e.brake || "no"} | ${e.db || "-"} | ${e.signals.join("; ").replace(/\|/g, "\\|") || "-"} |`);
    }
    if (scan.endpoints.length > limit) lines.push(`${scan.endpoints.length - limit} more, all of a lower level: ask with a higher limit.`);
  }
  if (scan.patterns.length) {
    lines.push("", "## Patterns", "");
    for (const p of scan.patterns.slice(0, limit)) lines.push(`- ${p.level}: ${p.at} ${p.note}`);
    if (scan.patterns.length > limit) lines.push(`- ${scan.patterns.length - limit} more`);
  }
  if (scan.missing.length) {
    lines.push("", "## Calls to something that does not exist", "", "No definition in the files that could be read. Confirm before calling it a finding: the call fails only when that line runs.", "");
    for (const m of scan.missing.slice(0, limit)) lines.push(`- ${m.call} (${m.side}): ${m.why}${m.near ? `; there is ${m.near}` : ""}. ${m.at.slice(0, 6).join(", ")}${m.at.length > 6 ? ` and ${m.at.length - 6} more` : ""}`);
    if (scan.missing.length > limit) lines.push(`- ${scan.missing.length - limit} more`);
  }
  if (scan.unchecked.length) lines.push("", `Calls not checked: ${scan.unchecked.join("; ")}. Items are not checked: many servers keep them in the database.`);
  if (scan.nui) {
    const { callbacks, silent, noHash, fades, oklch } = scan.nui;
    lines.push("", "## Interface", "", `${callbacks} NUI callbacks${silent.length ? `; never answer (cb not called): ${silent.join(", ")}` : ", all answer"}.`);
    lines.push(`N-a build without [hash]: ${noHash.join(", ") || "N/A"}. N-c fadeIn/fadeOut: ${fades.join(", ") || "N/A"}. N-d oklch: ${oklch.join(", ") || "N/A"}.`);
  }
  return lines.join("\n");
}

const isResource = (dir) => fs.existsSync(path.join(dir, "fxmanifest.lua")) || fs.existsSync(path.join(dir, "__resource.lua"));
function findResources(root) {
  const out = [];
  const visit = (dir, depth) => {
    if (isResource(dir)) { out.push(dir); return; }
    if (depth > 8) return;
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) if (e.isDirectory() && !SKIP_DIRS.has(e.name)) visit(path.join(dir, e.name), depth + 1);
  };
  visit(root, 0);
  return out;
}

/** The resource a person means: a path, or a resource's folder name anywhere in the project. */
function resolveResource(root, target) {
  const direct = path.resolve(root, target);
  const inside = path.relative(path.resolve(root), direct);
  if (!inside.startsWith("..") && !path.isAbsolute(inside) && fs.existsSync(direct) && fs.statSync(direct).isDirectory()) return direct;
  const matches = findResources(root).filter((dir) => path.basename(dir).toLowerCase() === String(target).toLowerCase());
  if (matches.length === 1) return matches[0];
  throw new Error(matches.length ? `Several resources called ${target}: ${matches.map((m) => path.relative(root, m).replace(/\\/g, "/")).join(", ")}` : `Resource not found: ${target}`);
}

/** Every resource of the server, the ones with more to check first: where to start auditing. */
function formatRanking(root, { limit = 25 } = {}) {
  const base = openBase(root);
  const scans = base.dirs.map((dir) => { const s = scanResource(dir, { base }); return { s, rel: path.relative(root, dir).replace(/\\/g, "/"), c: count(s, "critical"), h: count(s, "high"), p: s.patterns.filter((x) => x.level === "critical").length, m: s.missing.length, u: s.unread.length }; });
  scans.sort((a, b) => (b.c + b.p) - (a.c + a.p) || b.h - a.h || b.m - a.m);
  const total = (key) => scans.reduce((n, x) => n + x[key], 0);
  const partial = scans.filter((x) => x.u).sort((a, b) => b.u - a.u);
  return [`# Scan of ${scans.length} resources`, "", `${scans.reduce((n, x) => n + x.s.endpoints.length, 0)} endpoints: ${total("c")} critical and ${total("h")} high to check; ${total("p")} critical patterns; ${total("m")} calls to something that does not exist. Signals, not findings.`,
    ...(partial.length ? [`**${partial.length} resources have scripts that were not read** (listed at the end): a low number there is not a good sign.`] : []), "",
    "| Resource | Endpoints | Critical | High | Critical patterns | Missing functions | Not read |", "|---|---|---|---|---|---|---|",
    ...scans.filter((x) => x.c || x.h || x.p || x.m).slice(0, limit).map((x) => `| ${x.rel} | ${x.s.endpoints.length} | ${x.c} | ${x.h} | ${x.p} | ${x.m || "-"} | ${x.u ? `${x.u} of ${x.s.scripts}` : "-"} |`),
    ...(partial.length ? ["", "## Incomplete", "", ...partial.slice(0, limit).map((x) => `- ${x.rel}: ${x.u} of ${x.s.scripts} scripts not read (${[...new Set(x.s.unread.map((u) => u.why.split(":")[0]))].slice(0, 3).join(", ")})`), ...(partial.length > limit ? [`- ${partial.length - limit} more`] : [])] : [])].join("\n");
}

const openBase = (root) => createBase(findResources(root), loadResource);

/** The report of one resource, checked against the rest of the project. */
const auditResource = (root, target) => scanResource(resolveResource(root, target), { base: openBase(root) });

function runAuditCli(argv = []) {
  const flag = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const words = argv.filter((a, i) => !a.startsWith("--") && !["--target", "--limit"].includes(argv[i - 1]));
  const root = path.resolve(flag("target") || process.cwd());
  const target = words[0] === "scan" ? words[1] : words[0];
  try {
    const options = { ...(flag("limit") ? { limit: Number(flag("limit")) } : {}) };
    if (argv.includes("--all")) console.log(formatRanking(root, options));
    else if (!target) { console.log("fxmind audit scan <resource> [--json] [--limit n]   entry points and risky patterns of a FiveM resource\nfxmind audit scan --all                             every resource, the ones to audit first on top"); return 1; }
    else { const scan = auditResource(root, target); console.log(argv.includes("--json") ? JSON.stringify(scan, (k, v) => (v instanceof Set ? [...v] : v), 1) : formatScan(scan, options)); }
    return 0;
  } catch (error) { console.error(`Error: ${error.message}`); return 1; }
}

module.exports = { scanResource, auditResource, openBase, formatScan, formatRanking, resolveResource, findResources, runAuditCli };
