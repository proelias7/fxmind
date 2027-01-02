"use strict";
const { it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");
const mysql = require("./fxmind-mysql");
const { searchSource } = require("./lib/source-search");
const { cmdShimArgs } = require("./lib/cmd-shim");

const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fxmind-sec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

for (const git of [true, false]) {
  it(`search never returns credentials (${git ? "git" : "no git"})`, (t) => {
    const root = temp(t);
    const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
    write("server.cfg", 'set rcon_password "S3NHA-CFG"\nset mysql_connection_string "mysql://root:S3NHA-CFG@h/d"\n');
    write(".env", "API_PASSWORD=S3NHA-ENV\n");
    write(".fxmind/mysql.json", '{"password":"S3NHA-JSON"}');
    write("res/a.lua", 'local password = "S3NHA-LUA"\nlocal t = { ["password"] = "S3NHA-KEY" }\nlocal db = "mysql://u:S3NHA-URL@h/password"\nfunction checkPassword() end\n');
    if (git) execFileSync("git", ["init", "-q"], { cwd: root });
    for (const directory of [".", ".fxmind"]) {
      const text = JSON.stringify(searchSource(root, { query: "password", directory }));
      assert.doesNotMatch(text, /S3NHA/, directory);
    }
    const found = searchSource(root, { query: "password" });
    assert.deepEqual(found.matches.map((m) => m.line), [1, 2, 3, 4]);
    // Guessing the secret must not be confirmed by a hit or by the total.
    const guess = searchSource(root, { query: "S3NHA-LUA" });
    assert.equal(guess.matches.length, 0);
    assert.ok(!guess.total);
  });
}

it("read-only SQL refuses what the server would read differently", () => {
  for (const sql of [
    "SELECT 'x' /*M! INTO OUTFILE '/tmp/a' */",
    "SELECT 1 /*!50000 INTO OUTFILE '/tmp/a' */",
    "SELECT 1--1 INTO OUTFILE '/tmp/a'",
    "SELECT `load_file`('/etc/passwd')",
    "SELECT `load_file`/**/('/etc/passwd')",
    "SELECT \"load_file\"('/etc/passwd')",
    "SELECT '\\' INTO OUTFILE '/tmp/a' -- '",
    "SELECT 1 /* open",
  ]) assert.notEqual(mysql.readOnlyViolation(sql), null, sql);
  for (const sql of ["SELECT 1 -- drop it", "SELECT `update` FROM t", "SELECT 'it\\'s' AS x", "SELECT 5-1", "SELECT 1 /* drop */;"]) {
    assert.equal(mysql.readOnlyViolation(sql), null, sql);
  }
});

it("dev SQL asks for approval unless the statement is a known safe one", () => {
  for (const sql of [
    "/*!50000DROP*/ TABLE v", "EXECUTE IMMEDIATE CONCAT('DR','OP TABLE v')", "RENAME TABLE a TO b",
    "CREATE OR REPLACE TABLE t (id INT)", "UPDATE users SET n='x'", "UPDATE users SET n=(SELECT a FROM b WHERE c=1)",
    "UPDATE users SET n='WHERE'", "REPLACE INTO t VALUES (1)", "CALL wipe()", "ALTER TABLE t DROP COLUMN a",
    "ALTER TABLE t RENAME TO x", "GRANT ALL ON *.* TO a", "SELECT 1 INTO OUTFILE '/tmp/a'", "ANALYZE DELETE FROM t",
    "WITH x AS (SELECT 1) DELETE FROM t", "WITH x AS (SELECT 1 WHERE 1) UPDATE t SET a=1", "SET GLOBAL x=1",
  ]) assert.equal(mysql.classifySql(sql).destructive, true, sql);
  for (const [sql, kind] of [
    ["SELECT 'drop' FROM t", "read"], ["SELECT * FROM t FOR UPDATE", "read"], ["(SELECT 1) UNION (SELECT 2)", "read"],
    ["INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a=1", "write"], ["UPDATE t SET a=1 WHERE id=2", "write"],
    ["CREATE TABLE IF NOT EXISTS t (id INT)", "other"], ["ALTER TABLE t ADD COLUMN a INT", "other"], ["SHOW TABLES", "read"],
  ]) assert.deepEqual(mysql.classifySql(sql), { destructive: false, kind }, sql);
});

it("arguments to a Windows shim stay inside quotes", () => {
  const line = cmdShimArgs("C:\\a b\\claude.cmd", ["--model", "x&calc", 'a" & calc & "b', "%CMDCMDLINE:~-1%", "C:\\dir\\"])[3];
  assert.equal(line, `""C:\\a b\\claude.cmd" "--model" "x&calc" "a' & calc & 'b" "%%cd:~,%CMDCMDLINE:~-1%%cd:~,%" "C:\\dir\\\\""`);
});

it("the panel file with keys is private to the user", { skip: process.platform === "win32" }, (t) => {
  const home = temp(t);
  const file = path.join(home, ".fxmind", "panel.json");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, "{}", { mode: 0o644 });
  const run = spawnSync(process.execPath, ["-e", "require('./scripts/lib/panel-api').writePanelConfig({a:1})"], {
    cwd: path.join(__dirname, ".."), env: { ...process.env, HOME: home } });
  assert.equal(run.status, 0, String(run.stderr));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

it("the panel survives a malformed URL, refuses other hosts and cannot be framed", async (t) => {
  const http = require("node:http");
  const server = require("./serve").createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const get = (url, headers = {}) => new Promise((resolve, reject) => http.get(
    { port: server.address().port, host: "127.0.0.1", path: url, headers, agent: false }, (res) => { res.resume(); resolve(res); }).on("error", reject));
  assert.equal((await get("/%")).statusCode, 400);
  const home = await get("/");
  assert.equal(home.statusCode, 200);
  assert.equal(home.headers["x-frame-options"], "DENY");
  assert.equal((await get("/", { Host: "evil.com" })).statusCode, 403);
});

it("OpenCode gets a multi-line request through stdin, which a Windows shim does not cut", () => {
  const { buildJudgeArgs } = require("./lib/panel-cli");
  const body = "first line\nsecond line";
  const { args, stdinPrompt } = buildJudgeArgs("opencode", { root: "/p", body, accessArgs: [], execOpts: { model: "a/b" } });
  assert.deepEqual(args, ["run", "--format", "json", "--model", "a/b"]);
  assert.equal(stdinPrompt, body);
});
