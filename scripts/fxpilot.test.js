"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const fxpilot = require("./fxpilot");

/** Minimal zip writer (one entry stored, the others deflated). */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  entries.forEach(([name, content], i) => {
    const method = i === 0 ? 0 : 8;
    const data = method === 0 ? content : zlib.deflateRawSync(content);
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  });
  const dir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(dir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, eocd]);
}

describe("fxpilot release archive", () => {
  it("extracts the wanted files from a stored/deflated zip", () => {
    const zip = makeZip([
      ["fxpilot-v1-windows-x64/README.md", Buffer.from("readme")],
      ["fxpilot-v1-windows-x64/fxpilot.exe", Buffer.from("exe ".repeat(500))],
      ["fxpilot-v1-windows-x64/fxpilot-ui.exe", Buffer.from("ui")],
    ]);
    const files = fxpilot.extractZip(zip, ["fxpilot.exe", "fxpilot-ui.exe"]);
    assert.equal(files["fxpilot.exe"].toString(), "exe ".repeat(500));
    assert.equal(files["fxpilot-ui.exe"].toString(), "ui");
    assert.throws(() => fxpilot.extractZip(zip, ["missing.exe"]), /missing\.exe missing/);
  });

  it("pins a release with archive and exe hashes", () => {
    assert.match(fxpilot.BUILD.archive, new RegExp(`^fxpilot-v${fxpilot.VERSION.replace(/\./g, "\\.")}-windows-x64\\.zip$`));
    assert.match(fxpilot.BUILD.archiveSHA, /^[0-9a-f]{64}$/);
    for (const sha of Object.values(fxpilot.BUILD.files)) assert.match(sha, /^[0-9a-f]{64}$/);
  });

  it("ships fxpilot's tool schemas with names that do not collide with fxmind's", () => {
    assert.ok(fxpilot.TOOL_NAMES.has("game_run"));
    assert.ok(fxpilot.TOOL_NAMES.has("env_control"));
    for (const tool of fxpilot.TOOL_DEFS) {
      assert.ok(!tool.name.startsWith("fxmind_"), tool.name);
      assert.equal(tool.inputSchema.type, "object", tool.name);
    }
  });
});

describe("fxpilot.toml from the project", () => {
  let base;
  let env;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "fxpilot-"));
    env = { LOCALAPPDATA: path.join(base, "appdata"), ProgramFiles: path.join(base, "pf") };
  });

  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  it("detects the server, follows exec, enables dev mode in dev/dev.cfg and leaves unknowns as placeholders", () => {
    const server = path.join(base, "server");
    fs.mkdirSync(path.join(server, "artifacts"), { recursive: true });
    fs.mkdirSync(path.join(server, "dev"));
    fs.mkdirSync(path.join(server, "resources"));
    fs.writeFileSync(path.join(server, "artifacts", "FXServer.exe"), "");
    fs.writeFileSync(path.join(server, "dev", "dev.cfg"), 'endpoint_add_tcp "0.0.0.0:30130"\nset rcon_password "x"\nexec server.cfg\n');
    fs.writeFileSync(path.join(server, "server.cfg"), 'set mysql_connection_string "server=127.0.0.1;database=fx"\n');

    const result = fxpilot.writeConfig(server, { env });
    assert.equal(result.action, "created");
    assert.equal(result.devMode, "added");
    assert.deepEqual(result.placeholders, ["<CAMINHO_DO_FIVEM_EXE>"]);
    const toml = fs.readFileSync(fxpilot.configPath(server), "utf8");
    assert.match(toml, new RegExp(`dir = "${server.replace(/\\/g, "/")}"`));
    assert.match(toml, /exe = "artifacts\/FXServer.exe"/);
    assert.match(toml, /cfg = "dev\/dev.cfg"/);
    assert.match(toml, /endpoint = "127.0.0.1:30130"/);
    assert.match(toml, /bridge_dir = "resources\/\[fxpilot\]"/);
    assert.match(toml, /embedded = true/);
    assert.match(fs.readFileSync(path.join(server, "dev", "dev.cfg"), "utf8"), /set server_mode "development"/);
    assert.equal(fxpilot.isConfigured(server), false);

    // A second run keeps the user's file and does not duplicate the cfg line.
    fs.mkdirSync(path.join(env.LOCALAPPDATA, "FiveM"), { recursive: true });
    fs.writeFileSync(path.join(env.LOCALAPPDATA, "FiveM", "FiveM.exe"), "");
    const again = fxpilot.writeConfig(server, { env });
    assert.equal(again.action, "kept");
    assert.equal(again.devMode, "kept");
    assert.equal(fs.readFileSync(path.join(server, "dev", "dev.cfg"), "utf8").match(/server_mode/g).length, 1);

    // force rewrites it with what is detectable now.
    assert.equal(fxpilot.writeConfig(server, { env, force: true }).placeholders.length, 0);
    assert.equal(fxpilot.isConfigured(server), true);
  });

  it("uses an installed MariaDB and never touches server.cfg", () => {
    const server = path.join(base, "server");
    fs.mkdirSync(path.join(server, "resources"), { recursive: true });
    fs.writeFileSync(path.join(server, "server.cfg"), 'set rcon_password "x"\n');
    const bin = path.join(env.ProgramFiles, "MariaDB 11.4", "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "mysqld.exe"), "");

    const result = fxpilot.writeConfig(server, { env });
    const toml = fs.readFileSync(fxpilot.configPath(server), "utf8");
    assert.match(toml, /embedded = false/);
    assert.match(toml, /bin_dir = ".*MariaDB 11\.4\/bin"/);
    assert.equal(result.devMode, "skipped");
    assert.ok(result.warnings.some((w) => /server_mode/.test(w)));
    assert.ok(result.warnings.some((w) => /mysql_connection_string/.test(w)));
    assert.doesNotMatch(fs.readFileSync(path.join(server, "server.cfg"), "utf8"), /server_mode/);
  });

  it("finds the server in a parent folder (project = a resource folder)", () => {
    const server = path.join(base, "server");
    const project = path.join(server, "resources", "[local]", "my_resource");
    fs.mkdirSync(path.join(server, "artifacts"), { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(server, "artifacts", "FXServer.exe"), "");
    assert.equal(fxpilot.detectServer(project).dir, server);
    assert.equal(fxpilot.detectServer(base).dir, null);
  });
});

describe("fxpilot MCP client", () => {
  it("initializes and forwards tools/list and tools/call to the child", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fxpilot-mcp-"));
    const fake = path.join(dir, "fake.js");
    fs.writeFileSync(fake, `
      let buf = "";
      process.stdin.on("data", (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf("\\n")) >= 0) {
          const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
          const out = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
          if (m.method === "initialize") out({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
          if (m.method === "tools/list") out({ tools: [{ name: "game_state", inputSchema: { type: "object" } }] });
          if (m.method === "tools/call") out({ content: [{ type: "text", text: m.params.name + ":" + JSON.stringify(m.params.arguments) }], isError: false });
        }
      });`);
    const client = new fxpilot.McpClient(process.execPath, [fake], { cwd: dir });
    try {
      assert.deepEqual((await client.listTools()).map((t) => t.name), ["game_state"]);
      const result = await client.call("game_lua", { code: "return 1" });
      assert.equal(result.content[0].text, 'game_lua:{"code":"return 1"}');
    } finally {
      client.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports the child's stderr when it exits", async () => {
    const client = new fxpilot.McpClient(process.execPath, ["-e", "console.error('não li server.cfg'); process.exit(1)"]);
    await assert.rejects(client.listTools(), /não li server\.cfg/);
  });
});
