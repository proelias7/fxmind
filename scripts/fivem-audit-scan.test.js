"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const lua = require("./lib/lua-parse");
const js = require("./lib/js-parse");
const { scanResource, auditResource, formatScan, formatRanking, resolveResource } = require("./fivem-audit-scan");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-scan-"));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
function resource(name, files) {
  for (const [rel, text] of Object.entries(files)) { const f = path.join(base, name, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); }
  return scanResource(path.join(base, name));
}
const MANIFEST = `fx_version 'cerulean'
client_scripts { 'client/*.lua' }
server_scripts { '@oxmysql/lib/MySQL.lua', 'server/**/*.lua' }
shared_script 'config.lua'
`;
const find = (scan, name) => scan.endpoints.find((e) => e.name === name);

test("Lua reader: comments, long strings and nested blocks do not confuse where a function ends", () => {
  const tokens = lua.tokenize(`--[[ function x() ]] local a = [==[ end ]] end ]==]
function A.b(c, d) -- end
  for i = 1, 2 do if c then repeat d() until true elseif "end" then end end
  while true do Wait(0) end
end
function after() end`);
  const [first, second] = lua.functions(tokens);
  assert.deepEqual([first.name, first.params, first.line], ["A.b", ["c", "d"], 2]);
  assert.equal(tokens[first.to].line, 5);
  assert.equal(second.name, "after");
  const call = lua.calls(lua.tokenize(`exports["x"]:give(source, function(a, b) return a, b end, { 1, 2 })`)).find((c) => c.name.endsWith("give"));
  assert.equal(call.name, "exports.x:give");
  assert.equal(call.args.length, 3);
});

test("finds every way in and what protects it, through helper functions", () => {
  const scan = resource("shop", {
    "fxmanifest.lua": MANIFEST,
    "server/main.lua": `
local Shop = {}
Tunnel.bindInterface("shop", Shop)
local function allowed(src) return vRP.HasGroup(vRP.Passport(src), "Admin") end
local function save(id, price) MySQL.update("UPDATE shops SET price = ? WHERE id = ?", { price, id }) end
RegisterNetEvent("shop:free", function(amount) AddMoney(source, amount) end)
RegisterNetEvent("shop:sell", function(item, amount) if vRP.RemoveItem(source, item, amount) then vRP.GiveBank(source, amount) end end)
RegisterNetEvent("shop:pick", function(item) if Catalog[item] then vRP.GiveItem(source, item, 1) end end)
RegisterNetEvent("manager:price") AddEventHandler("manager:price", function(id, price) if not allowed(source) then return end save(id, price) end)
RegisterNetEvent("manager:open", function(id) save(id, 0) end)
AddEventHandler("shop:internal", function(amount) AddMoney(1, amount) end)
function Shop.List() return MySQL.query.await("SELECT * FROM shops") end
function Shop.Find(name) return MySQL.query.await("SELECT * FROM shops WHERE name = '" .. name .. "'") end
function Shop.ById(id) return MySQL.query.await("SELECT * FROM shops WHERE id = " .. tonumber(id)) end
RegisterNetEvent("shop:safe", function(id) if exports["cerberus"]:SafeEvent(source, "shop:safe", { time = 2 }) then save(id, 1) end end)
RegisterCommand("setprice", function(src, args) save(args[1], args[2]) end, true)
`,
    "client/main.lua": `RegisterNetEvent("shop:client", function() end)
RegisterNUICallback("close", function(data, cb) SetNuiFocus(false) end)`,
    "config.lua": "Config = {}",
  });
  assert.equal(find(scan, "shop:free").level, "critical");
  assert.match(find(scan, "shop:free").signals[0], /AddMoney with "amount" from the player/);
  assert.notEqual(find(scan, "shop:sell").level, "critical", "takes the item before paying");
  assert.notEqual(find(scan, "shop:pick").level, "critical", "looked up in a server table");
  assert.equal(find(scan, "manager:price").auth, true, "permission checked in a helper");
  assert.equal(find(scan, "manager:price").db, "write", "write done in a helper");
  assert.equal(find(scan, "manager:open").level, "critical");
  assert.equal(find(scan, "shop:internal"), undefined, "never registered for the network");
  assert.equal(find(scan, "shop:client"), undefined, "client side");
  assert.equal(find(scan, "List").type, "tunnel");
  assert.match(find(scan, "Find").signals[0], /SQL built from a parameter/);
  assert.doesNotMatch(find(scan, "ById").signals.join(), /SQL built/);
  assert.equal(find(scan, "shop:safe").brake, "cerberus");
  assert.equal(find(scan, "setprice").auth, true, "restricted command");
  const text = formatScan(scan);
  assert.ok(text.indexOf("shop:free") < text.indexOf("shop:safe"), "worst first");
});

test("patterns: keys are located but never printed; escrowed files are declared", () => {
  const url = "https://discord.com/api/webhooks/123456789/abcdefghijklmnopqrstuvwxyz0123456789";
  const scan = resource("risky", {
    "fxmanifest.lua": `${MANIFEST}ui_page 'web/index.html'\n`,
    "config.lua": `Config = { Webhook = "${url}" }`,
    "client/main.lua": "CreateThread(function() while true do Wait(0) DrawMarker() end end)\nCreateThread(function() while true do local s = 1000 if near then s = 0 end Wait(s) end end)\nRegisterNUICallback('close', function(data, cb) SetNuiFocus(false) end)",
    "server/main.lua": "RegisterNetEvent('risky:x', function(code) load(code)() end)",
    "server/locked.lua": "FXAPxxxx",
    "web/vite.config.ts": "export default { build: { rollupOptions: { output: { entryFileNames: 'app.js' } } } }",
  });
  const text = formatScan(scan);
  assert.match(text, /critical: config\.lua:1 webhook or key the player can read/);
  assert.doesNotMatch(JSON.stringify(scan) + text, /abcdefghijkl/);
  assert.equal(scan.patterns.filter((p) => p.id === "loop").length, 1, "a loop that can slow down is fine");
  assert.match(find(scan, "risky:x").signals[0], /runs code sent by the player/);
  assert.deepEqual(scan.locked, ["server/locked.lua"]);
  assert.match(text, /never answer \(cb not called\): client\/main\.lua:3 close/);
  assert.match(text, /N-a build without \[hash\]: web\/vite\.config\.ts entryFileNames/);
});

test("ranks a server and finds a resource by name, inside the project only", () => {
  const text = formatRanking(base);
  assert.ok(text.includes("| shop |") && text.includes("| risky |"));
  assert.equal(resolveResource(base, "SHOP"), path.join(base, "shop"));
  assert.throws(() => resolveResource(base, "nope"), /not found/);
  assert.throws(() => resolveResource(path.join(base, "shop"), "../risky"), /not found/);
});

test("JavaScript reader: templates, regular expressions and arrows end where they should", () => {
  const tokens = js.tokenize("const a = x / 2, r = /[/'\"`]}/g, s = `one ${fn({ a: `two ${b}` })} }`; // }\nconst short = (id, { m, n: deep }, ...rest) => id + 1\nconst next = async v => { if (v) /}/.test(v); return v?.go?.(1) }\nclass A { save(x = f(1), y) { this.db.save(x) } }");
  assert.equal(tokens.broken, 0);
  assert.deepEqual(js.functions(tokens).map((f) => [f.name, f.params, f.line]), [["short", ["id", "m", "rest", "deep"], 2], ["next", ["v"], 3], ["save", ["x", "y"], 4]]);
  assert.deepEqual(js.calls(tokens).map((c) => c.name), ["fn", ".test", "v.go", "f", "this.db.save"]);
  assert.equal(js.tokenize("function x() { (").broken, 2);
});

test("JavaScript: finds the events, through shortcuts too, and what protects them", () => {
  const scan = resource("robots", {
    "fxmanifest.lua": "shared_script 'config.js'\nclient_script 'client.js'\nserver_scripts { 'server.js', 'control.js' }",
    "config.js": "globalThis.Config = { limit: 10 };",
    "client.js": "onNet('robots:client', () => {});\nsetTick(() => DrawMarker(1));\nsetTick(async () => { await Delay(500); });\nfunction Delay(ms) { return new Promise((ok) => setTimeout(ok, ms)); }",
    "server.js": `const { save } = require('./lib/store');
const use = new Map(), clock = () => Date.now();
function net(name, ms, fn) {
  onNet(name, (...args) => {
    const id = Number(global.source), now = clock();
    if ((use.get(id) || 0) > now) return;
    use.set(id, now + ms);
    fn(id, people.get(id), ...args);
  });
}
const people = new Map();
net('robots:prize', 500, (id, person, amount) => { exports.vrp.AddMoney(id, amount); });
onNet('robots:find', async (name) => { await exports.oxmysql.query(\`SELECT * FROM robots WHERE name = '\${name}'\`); });
onNet('robots:save', (row) => save(row));
on('robots:internal', () => {});
RegisterCommand('robots', (src, args) => { if (!IsPlayerAceAllowed(src, 'robots')) return; emitNet('robots:all', -1, args); }, false);
Hub.batched('robots:wall', (id, uid) => { exports.oxmysql.update('UPDATE robots SET wall = 1 WHERE id = ?', [id]); });`,
    "control.js": `const routes = new Map(), batched = (name, fn) => routes.set(name, fn);
onNet('robots:batch', (rows) => { for (const row of rows) { const fn = routes.get(row[0]); if (fn) fn(...row.slice(1)); } });
globalThis.Hub = { batched };`,
    "lib/store.js": "exports.save = 1; function save(row) { exports.oxmysql.insert('INSERT INTO robots VALUES (?)', [row]); }\nmodule.exports = { save };",
  });
  assert.deepEqual(scan.unread, []);
  assert.deepEqual(scan.endpoints.map((e) => e.name).sort(), ["robots", "robots:batch", "robots:find", "robots:prize", "robots:save", "robots:wall"]);
  const prize = find(scan, "robots:prize");
  assert.deepEqual([prize.level, prize.brake, prize.params, prize.via], ["critical", "manual", ["amount"], "net"]);
  assert.match(find(scan, "robots:find").signals.join(), /SQL built from a parameter/);
  assert.equal(find(scan, "robots:save").db, "write", "written in a file loaded with require");
  assert.equal(find(scan, "robots:wall").db, "write");
  assert.match(formatScan(scan), /robots:wall\(id, uid\) \| server\.js:\d+ \(via batched, inside robots:batch\)/);
  assert.equal(find(scan, "robots").auth, true);
  assert.equal(scan.patterns.filter((p) => p.id === "loop").length, 1, "a tick that waits is fine");
});

test("a script that was not read is said first, never skipped", () => {
  const scan = resource("partial", {
    "fxmanifest.lua": "server_scripts { '@vrp/lib/Utils.lua', 'main.ts', 'gone.lua', 'locked.js', 'cache/kept.lua', 'broken.js', '' }",
    "main.ts": "onNet('x', () => {})", "locked.js": "FXAPxxxx", "cache/kept.lua": "RegisterCommand('kept', function() end)", "broken.js": "function x() { (",
  });
  assert.deepEqual(scan.unread.map((u) => u.file).sort(), ["broken.js", "gone.lua", "locked.js", "main.ts"]);
  assert.ok(find(scan, "kept"), "a folder that is usually skipped, but in the manifest");
  const text = formatScan(scan);
  assert.ok(text.indexOf("INCOMPLETE AUDIT: 4 of the 5 scripts") > 0 && text.indexOf("INCOMPLETE AUDIT") < text.indexOf("## Endpoints"));
  assert.match(text, /Loaded from other resources, not part of this scan: @vrp\/lib\/Utils\.lua/);
  assert.match(formatRanking(base), /## Incomplete\n\n(- .*\n)*- partial: 4 of 5 scripts not read/);
});

test("calls to something nobody defines: Proxy, Tunnel, exports and globals", () => {
  resource("server/vrp", {
    "fxmanifest.lua": "server_scripts { 'lib/Utils.lua', 'main.lua' }\nclient_script 'client.lua'",
    "lib/Utils.lua": "function module(a, b) end\nfunction parseInt(v) return v end",
    "main.lua": "vRP = {}\nProxy.addInterface('vRP', vRP)\nfunction vRP.Passport(src) end\nvRP.ChestWeight = function() end",
    "client.lua": "tvRP = {}\nTunnel.bindInterface('vRP', tvRP)\nfunction tvRP.SetHealth() end",
    "old.lua": "function vRP.downgradeStress() end",
  });
  resource("server/bank", { "fxmanifest.lua": "server_script 'main.lua'\nserver_exports { 'Balance' }", "main.lua": "exports('Pay', function() end)" });
  resource("server/open", { "fxmanifest.lua": "server_script 'main.lua'", "main.lua": "for name, fn in pairs(api) do exports(name, fn) end" });
  resource("server/tower", {
    "fxmanifest.lua": "server_scripts { '@vrp/lib/Utils.lua', 'main.lua', 'guard.lua', 'tower.js' }\nclient_script 'client.lua'\nshared_script 'shared.lua'",
    "main.lua": `local Proxy = module('vrp', 'lib/Proxy')
local vRP = Proxy.getInterface('vRP')
vRPC = Tunnel.getInterface('vRP')
local function pay(src, done)
  vRP.Passport(src) vRP._Passport(src) done(parseInt(1)) GetPlayerPed(src) Config.vRP.Anything()
  vRP.CheckWeight(src) vRP._DowngradeStress(src) vRPC.SetHealth(src) vRPC.setHealth(src)
  exports.bank:Pay(1) exports['bank']:Balance() exports.bank:Payy(1) exports.open:Whatever() exports.nowhere:Call()
  if not ItemExist('dollar') then return end
  if Optional then Optional() end
end`,
    "guard.lua": "if ItemExist then print(1) end",
    "tower.js": "const later = () => soon(); later(); missing(); setTimeout(later, 10); exports.bank.Pay(1); exports.bank.Gone(1);\nfunction soon() {}",
    "client.lua": "OnlyClient = function() end",
    "shared.lua": "if not IsDuplicityVersion() then OnlyClient() end Nobody()",
  });
  const scan = auditResource(path.join(base, "server"), "tower");
  assert.deepEqual(scan.missing.map((m) => `${m.side} ${m.call}${m.near ? ` > ${m.near}` : ""}`).sort(), [
    "server ItemExist", "server exports.bank:Gone", "server exports.bank:Payy > Pay", "server missing",
    "server vRP.CheckWeight > ChestWeight", "server vRP.DowngradeStress > vRP.downgradeStress in vrp/old.lua, a file its manifest does not load", "server vRPC.setHealth > SetHealth", "shared Nobody",
  ]);
  const text = formatScan(scan);
  assert.match(text, /## Calls to something that does not exist/);
  assert.match(text, /exports of nowhere \(not in this project\)/);
  assert.match(formatRanking(path.join(base, "server")), /\| tower \| 0 \| 0 \| 0 \| 0 \| 8 \| - \|/);
});
