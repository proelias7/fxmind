"use strict";
/**
 * What the resources of a project offer each other: functions shared through Proxy and Tunnel, exports, and the globals of a
 * file loaded with "@resource/file.lua". With it, a call to something nobody defines is found by reading.
 */
const fs = require("node:fs");
const path = require("node:path");

const KNOWN = {
  lua: `_G _ENV assert collectgarbage dofile error getmetatable ipairs load loadfile loadstring next pairs pcall print rawequal rawget rawlen rawset require select setmetatable tonumber tostring type unpack warn xpcall each joaat
    CreateThread CreateThreadNow Wait SetTimeout ClearTimeout RegisterNetEvent RegisterServerEvent AddEventHandler RemoveEventHandler TriggerEvent TriggerServerEvent TriggerClientEvent TriggerLatentServerEvent TriggerLatentClientEvent
    PerformHttpRequest PerformHttpRequestAwait GetPlayers GetPlayerIdentifiers GetPlayerTokens SendNUIMessage RegisterNUICallback RconPrint RegisterRconCommand NewStateBag Entity Player AddStateBagChangeHandler
    vec vec2 vec3 vec4 vector2 vector3 vector4 quat ivec2 ivec3 ivec4 bvec2 bvec3 bvec4 mat matrix promise exports source`.split(/\s+/),
  js: `emit emitNet on onNet once addEventListener addNetEventListener addRawEventListener removeEventListener setMaxEventListeners setMaxRawEventListeners AddEventHandler RegisterNetEvent RegisterServerEvent TriggerEvent TriggerServerEvent
    TriggerClientEvent TriggerLatentServerEvent TriggerLatentClientEvent getPlayerIdentifiers getPlayerTokens getPlayers setTick clearTick NewStateBag Entity Player SendNUIMessage SendNuiMessage RegisterNuiCallback RegisterNUICallback
    AddStateBagChangeHandler exports source require super this`.split(/\s+/).concat(Object.getOwnPropertyNames(globalThis)),
};
let nativeNames;
const natives = () => (nativeNames ||= new Set(fs.readFileSync(path.join(__dirname, "fivem-natives.txt"), "utf8").replace(/^#.*\n/, "").split(/\s+/).filter(Boolean)));

const onSide = (units, side) => units.filter((u) => u.side === side || u.side === "shared");
const OTHER = { client: "server", server: "client" };
const literal = (unit, arg) => (arg && arg.to - arg.from === 1 && unit.tokens[arg.from].t === "str" ? unit.tokens[arg.from].v : null);
const isSelf = (unit, arg) => arg && arg.to - arg.from === 3 && unit.tokens[arg.from].v === "GetCurrentResourceName";

/** The variable a call is assigned to: { name, local }. */
function assigned(unit, call) {
  const { tokens } = unit;
  if (tokens[call.start - 1]?.v !== "=" || tokens[call.start - 2]?.t !== "id") return null;
  let start = call.start - 2, name = tokens[start].v;
  while (tokens[start - 1]?.v === "." && tokens[start - 2]?.t === "id") { start -= 2; name = `${tokens[start].v}.${name}`; }
  return { name, local: tokens[start - 1]?.v === "local" };
}

/** Everything the table `name` is given: `T.x = `, `function T.x`, `T = { x = ... }`. `open` when some of it is only known at run time. */
function tableKeys(units, name) {
  const keys = new Set();
  let open = false;
  const constructor = (tokens, i) => { // the keys of the { at `i`
    let depth = 0;
    for (let j = i; j < tokens.length; j += 1) {
      const { t, v } = tokens[j];
      if (t === "op" && (v === "{" || v === "(" || v === "[")) depth += 1;
      else if (t === "op" && (v === "}" || v === ")" || v === "]") && (depth -= 1) === 0) return;
      else if (depth === 1 && t === "id" && tokens[j + 1]?.v === "=" && ["{", ",", ";"].includes(tokens[j - 1].v)) keys.add(v);
    }
  };
  for (const { tokens, functions } of units) {
    for (const fn of functions) if (fn.name.startsWith(`${name}.`) || fn.name.startsWith(`${name}:`)) keys.add(fn.name.slice(name.length + 1));
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i].t !== "id" || tokens[i].v !== name || [".", ":"].includes(tokens[i - 1]?.v)) continue;
      const [a, b, c, d] = tokens.slice(i + 1, i + 5);
      if (a?.v === "." && c?.v === "=") keys.add(b.v);
      else if (a?.v === "[" && c?.v === "]" && d?.v === "=") { if (b.t === "str") keys.add(b.v); else open = true; }
      else if (a?.v === "[" && c?.v !== "]") open ||= tokens.slice(i + 1, i + 12).some((t, k, all) => t.v === "]" && all[k + 1]?.v === "=");
      else if (a?.v === "=" && b?.v === "{") constructor(tokens, i + 2);
      else if (a?.v === "=" && b?.t === "id") open = true; // the result of something else
      else if (tokens[i - 1]?.v === "(" && tokens[i - 2]?.v === "setmetatable") open = true;
    }
  }
  return { keys, open };
}

/** What one resource gives to the others, small enough to keep: { interfaces, exports, open, unlisted }. */
function offers(loaded) {
  const out = { name: loaded.name, root: loaded.root, unread: loaded.unread.length > 0, interfaces: [], exports: new Set(loaded.manifest?.exports || []), openExports: false, unlisted: loaded.unlisted };
  for (const side of ["client", "server"]) {
    const units = onSide(loaded.units, side);
    for (const unit of units) {
      for (const call of unit.calls) {
        if (call.name === "exports" && call.args[0]) { const name = literal(unit, call.args[0]); if (name) out.exports.add(name); else out.openExports = true; }
        const kind = /(^|\.)(?:Proxy\.(addInterface)|Tunnel\.(bindInterface))$/.exec(call.name);
        if (!kind || !call.args[1]) continue;
        const name = isSelf(unit, call.args[0]) ? loaded.name : literal(unit, call.args[0]);
        const { from, to } = call.args[1], table = to - from === 1 && unit.tokens[from].t === "id" ? unit.tokens[from].v : "";
        const local = table && unit.tokens.some((t, i) => t.v === "local" && unit.tokens[i + 1]?.v === table);
        const { keys, open } = table ? tableKeys(local ? [unit] : units, table) : { keys: new Set(), open: true };
        out.interfaces.push({ kind: kind[2] ? "proxy" : "tunnel", name, side, table, keys, open });
      }
    }
  }
  return out;
}

/** The resources of a project, read when somebody asks. `load(dir)` reads one, with its scripts. */
function createBase(dirs, load) {
  const given = new Map(), files = new Map();
  let last = null, index = null;
  const read = (dir) => { if (last?.root !== dir) last = load(dir); return last; };
  const offer = (dir) => { if (!given.has(dir)) given.set(dir, offers(read(dir))); return given.get(dir); };
  const named = (name) => { const exact = dirs.filter((d) => path.basename(d) === name); return exact.length ? exact : dirs.filter((d) => path.basename(d).toLowerCase() === name.toLowerCase()); };
  /** Who registers each interface, and who answers for the exports of another resource, found by text. */
  const search = () => {
    if (index) return index;
    index = { interfaces: new Map(), provided: new Set() };
    for (const dir of dirs) {
      const { scripts, manifest } = load.texts(dir);
      const note = (name) => index.interfaces.set(name, new Set([...(index.interfaces.get(name) || []), dir]));
      for (const text of scripts) {
        for (const m of text.matchAll(/(?:addInterface|bindInterface)\s*\(\s*["']([^"']+)["']/g)) note(m[1]);
        for (const m of text.matchAll(/__cfx_export_([\w-]+?)_/g)) index.provided.add(m[1]);
      }
      for (const m of manifest.matchAll(/^\s*provide\s*\(?\s*["']([^"']+)/gm)) index.provided.add(m[1]);
    }
    return index;
  };
  return {
    dirs, named, load: read, offer, search,
    /** A file of another resource ("@vrp/lib/Utils.lua"), read as a script; null when it is not in the project or cannot be read. */
    file(resource, rel) {
      const key = `${resource}/${rel}`.toLowerCase();
      if (!files.has(key)) {
        let unit = null;
        for (const dir of named(resource)) {
          const abs = !unit && onDisk(dir, rel);
          if (abs && fs.statSync(abs).isFile()) unit = load.file(abs, `@${resource}/${rel}`);
        }
        files.set(key, unit);
      }
      return files.get(key);
    },
  };
}

/** The path of a file written with other capitals, as Windows finds it. */
function onDisk(dir, rel) {
  let at = dir;
  for (const part of rel.split("/").filter(Boolean)) {
    if (!fs.existsSync(path.join(at, part))) {
      const found = fs.readdirSync(at).find((name) => name.toLowerCase() === part.toLowerCase());
      if (!found) return "";
      at = path.join(at, found);
    } else at = path.join(at, part);
  }
  return at;
}

function distance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next.push(Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length];
}
/** The name that was probably meant. */
function near(name, names) {
  const lower = name.toLowerCase();
  let best = "", score = name.length > 6 ? 3 : 2;
  for (const other of names) { const d = other.toLowerCase() === lower ? 0 : distance(name, other); if (d < score) { best = other; score = d; } }
  return best;
}

/** Calls to a function of the resource itself, of Proxy/Tunnel or of an export that nobody defines, and what could not be checked. */
function missingCalls(loaded, base) {
  const skipped = new Map(), perSide = { client: new Map(), server: new Map() };
  const skip = (why, what) => skipped.set(why, (skipped.get(why) || new Set()).add(what)); // `why` has a # for the list
  const NOT_HERE = "exports of # (not in this project)", PART = "# (part of it could not be read)", MAY = "functions that # may define (not read)";

  for (const side of ["client", "server"]) {
    const units = onSide(loaded.units, side);
    if (!units.length) continue;
    const report = (unit, call, what, why, hint = "") => perSide[side].set(call, { unit, call: what, why, near: hint });

    // Files of other resources that run here too.
    const outside = [], wanted = loaded.external.filter((e) => e.side === side || e.side === "shared").map((e) => /^@([^/]+)\/(.+)$/.exec(e.file)).filter(Boolean).map((m) => [m[1], m[2]]);
    for (const unit of units) for (const call of unit.calls) if (call.name === "module" && call.args.length) { const [a, b] = call.args.map((arg) => literal(unit, arg)); if (a) wanted.push(b ? [a, `${b}.lua`] : ["vrp", `${a}.lua`]); }
    for (const [resource, rel] of wanted) {
      if (/[*?]/.test(rel)) { skip(MAY, `@${resource}/${rel}`); continue; }
      const unit = base.file(resource, rel);
      if (unit) outside.push(unit); else skip(MAY, `@${resource}/${rel}`);
    }

    // Variables that hold the functions of another script: vRP = Proxy.getInterface("vRP").
    const shared = new Map(), own = new Map();
    for (const unit of [...outside, ...units]) {
      const locals = new Map();
      own.set(unit, locals);
      for (const call of unit.calls) {
        const kind = /(^|\.)(Proxy|Tunnel)\.getInterface$/.exec(call.name)?.[2];
        const to = kind && assigned(unit, call);
        if (!to) continue;
        const name = isSelf(unit, call.args[0]) ? loaded.name : literal(unit, call.args[0]);
        const into = to.local ? locals : shared;
        into.set(to.name, [...(into.get(to.name) || []), { kind: kind.toLowerCase(), name, side: kind === "Proxy" ? side : OTHER[side] }]);
      }
    }
    const mine = base.offer(loaded.root).interfaces.filter((x) => x.side === side && x.table).map((x) => x.table);

    for (const unit of units) {
      for (const call of unit.calls) {
        const outer = /^exports\.([^.:]+)[.:](\w+)$/.exec(call.name);
        if (outer) {
          const [, resource, name] = outer, found = base.named(resource).map(base.offer);
          if (!found.length) { skip(NOT_HERE, resource); continue; }
          if (found.some((o) => o.exports.has(name) || o.openExports)) continue;
          if (found.some((o) => o.unread)) { skip(PART, `exports of ${resource}`); continue; }
          if (base.search().provided.has(resource)) continue;
          report(unit, call, `exports.${resource}:${name}`, `${resource} has no export with this name`, near(name, found.flatMap((o) => [...o.exports])));
          continue;
        }
        const member = unit.lang === "lua" && /^(.+)[.:](\w+)$/.exec(call.name);
        const sources = member && (own.get(unit).get(member[1]) || shared.get(member[1]));
        if (!sources || mine.includes(member[1])) continue;
        // vRP._Name is vRP.Name without waiting for the answer.
        const name = member[2].replace(/^_/, "");
        if (sources.some((x) => !x.name)) continue;
        const who = (dirsOf) => sources.flatMap((x) => dirsOf(x.name).flatMap((dir) => { const from = base.offer(dir); return from.interfaces.filter((i) => i.kind === x.kind && i.side === x.side && (i.name === x.name || i.name === null)).map((i) => ({ ...i, from })); }));
        let found = who(base.named);
        // Another resource may add to the same interface: look everywhere before saying that it does not exist.
        if (!found.some((i) => i.keys.has(name) || i.open)) found = who((of) => [...new Set([...base.named(of), ...(base.search().interfaces.get(of) || [])])]);
        const label = `${sources[0].kind === "proxy" ? "Proxy" : "Tunnel"} "${sources[0].name}"`;
        if (!found.length) { skip(`# (nobody in this project registers it on the ${sources[0].side})`, label); continue; }
        if (found.some((i) => i.keys.has(name) || i.open)) continue;
        if (found.some((i) => i.from.unread)) { skip(PART, label); continue; }
        const asleep = found.flatMap((i) => i.from.unlisted.map((rel) => { const unit = base.file(i.from.name, rel); return { at: `${i.from.name}/${rel}`, table: i.table, name: unit && [...tableKeys([unit], i.table).keys].find((k) => k.toLowerCase() === name.toLowerCase()) }; })).find((f) => f.name);
        const hint = near(name, found.flatMap((i) => [...i.keys]));
        report(unit, call, `${member[1]}.${name}`, `not in the ${sources[0].side} functions of ${label}`, hint || !asleep ? hint : `${asleep.table}.${asleep.name} in ${asleep.at}, a file its manifest does not load`);
      }
    }

    // Functions called by name alone. In the same file, a name that appears without being called counts as defined: a parameter, a loop, `if X then X()`.
    for (const lang of ["lua", "js"]) {
      const callers = units.filter((u) => u.lang === lang);
      if (!callers.length) continue;
      if (callers.some((u) => u.tokens.some((t, i) => t.t === "id" && (t.v === "_G" || t.v === "_ENV") && (u.tokens[i + 1]?.v === "[" || u.tokens[i - 1]?.v === "(")) || u.calls.some((c) => /^(load|loadstring|eval)$/.test(c.name)))) { skip("global functions on the # (some are created at run time)", side); continue; }
      const defined = new Set(KNOWN[lang]), mentioned = new Map();
      if (loaded.external.some((e) => e.file.startsWith("@ox_lib/"))) for (const name of ["locale", "SetInterval", "ClearInterval"]) defined.add(name);
      for (const unit of [...callers, ...outside.filter((u) => u.lang === lang)]) {
        const { tokens } = unit, called = new Set(unit.calls.map((c) => c.at)), here = new Set();
        mentioned.set(unit, here);
        for (const fn of unit.functions) { defined.add(fn.name); for (const p of fn.params) here.add(p); }
        tokens.forEach((t, i) => {
          if (t.t !== "id") return;
          const last = tokens[i - 1]?.v;
          if (last === "." || last === ":") { if (tokens[i + 1]?.v === "=" && ["_G", "global", "globalThis", "window"].includes(tokens[i - 2]?.v)) defined.add(t.v); return; }
          if (called.has(i)) return;
          here.add(t.v);
          let next = i + 1; // a, b = ...
          while (tokens[next]?.v === "," && tokens[next + 1]?.t === "id") next += 2;
          if (last === "local" || last === "class" || last === "function" || tokens[next]?.v === "=") defined.add(t.v);
        });
      }
      for (const unit of callers) {
        for (const call of unit.calls) {
          if (/[.:]/.test(call.name) || (lang === "lua" && [".", ":"].includes(unit.tokens[call.start - 1]?.v))) continue;
          if (defined.has(call.name) || mentioned.get(unit).has(call.name) || natives().has(call.name) || /^N_0x/i.test(call.name)) continue;
          report(unit, call, call.name, "no file loaded here defines it, and it is not a known native", near(call.name, defined) || near(call.name, natives()));
        }
      }
    }
  }

  const grouped = new Map();
  for (const side of ["client", "server"]) {
    for (const [call, m] of perSide[side]) {
      const both = m.unit.side === "shared";
      // A shared file may ask which side it is on first: only what is missing on both is missing.
      if (both && (side === "server" || !perSide.server.has(call))) continue;
      const key = `${both ? "shared" : side} ${m.call}`, known = grouped.get(key);
      const at = `${m.unit.rel}:${call.line}`;
      if (known) { if (!known.at.includes(at)) known.at.push(at); } else grouped.set(key, { call: m.call, side: both ? "shared" : side, why: m.why, near: m.near, at: [at] });
    }
  }
  return { missing: [...grouped.values()].sort((a, b) => b.at.length - a.at.length), unchecked: [...skipped].map(([why, list]) => why.replace("#", [...list].join(", "))) };
}

module.exports = { createBase, missingCalls };
