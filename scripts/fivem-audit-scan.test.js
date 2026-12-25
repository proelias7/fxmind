"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const lua = require("./lib/lua-parse");
const { scanResource, formatScan, formatRanking, resolveResource } = require("./fivem-audit-scan");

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
