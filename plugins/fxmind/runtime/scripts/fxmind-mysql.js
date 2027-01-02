/**
 * fxmind MySQL — read connection from FiveM cfg (oxmysql mysql_connection_string).
 *
 * Destructive SQL (DELETE / DROP / TRUNCATE / ALTER … DROP) requires
 * approvedByUser: true after the agent gets explicit user approval.
 */

const fs = require("fs");
const path = require("path");
const { readProjectEnv } = require("./lib/project-env");

function connectionEnvironment(options = {}) {
  const environment = options.environment ?? "dev";
  if (!["dev", "production"].includes(environment)) throw new Error("environment must be dev or production.");
  return environment;
}

const CFG_CANDIDATES = [
  "dev/dev.cfg",
  "server.cfg",
  "cfg/server.cfg",
  "dev.cfg",
];

let mysql2;
function getMysql2() {
  if (mysql2) return mysql2;
  try {
    mysql2 = require("mysql2/promise");
  } catch (error) {
    const err = new Error(
      'mysql2 is required for DB tools — run: npm install mysql2 (in the fxmind package)',
    );
    err.cause = error;
    throw err;
  }
  return mysql2;
}

function projectRoot(overrides = {}) {
  return path.resolve(
    overrides.root ||
      process.env.FXMIND_TARGET ||
      process.env.CLAUDE_PROJECT_DIR ||
      process.cwd(),
  );
}

function readMysqlConnectionStringFromCfg(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const text = fs.readFileSync(filePath, "utf8");
  const match = text.match(
    /^\s*(?:set\s+)?mysql_connection_string\s+(?:"([^"]*)"|'([^']*)'|(\S+))\s*$/im,
  );
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

function resolveConnectionString(root, environment) {
  const env = readProjectEnv(root);
  const source = (name) => `${process.env[name] ? "env" : ".env"}:${name}`;
  // Production is explicit and never falls back to development cfg/JSON.
  if (environment === "production") {
    const name = "FXMIND_MYSQL_PRODUCTION_URL";
    return { raw: env[name] || null, source: env[name] ? source(name) : null };
  }
  if (env.FXMIND_MYSQL_URL) {
    return { raw: env.FXMIND_MYSQL_URL, source: source("FXMIND_MYSQL_URL") };
  }
  if (env.MYSQL_CONNECTION_STRING) {
    return {
      raw: env.MYSQL_CONNECTION_STRING,
      source: source("MYSQL_CONNECTION_STRING"),
    };
  }
  for (const rel of CFG_CANDIDATES) {
    const abs = path.join(root, rel);
    const raw = readMysqlConnectionStringFromCfg(abs);
    if (raw) return { raw, source: rel };
  }
  const localJson = path.join(root, ".fxmind", "mysql.json");
  if (fs.existsSync(localJson)) {
    try {
      const data = JSON.parse(fs.readFileSync(localJson, "utf8"));
      if (data.url || data.connectionString) {
        return {
          raw: String(data.url || data.connectionString),
          source: ".fxmind/mysql.json",
        };
      }
    } catch {
      // ignore
    }
  }
  return { raw: null, source: null };
}

/**
 * Parse oxmysql semicolon string or mysql:// URI into mysql2 config.
 */
function parseConnectionString(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;

  if (/^mysql:\/\//i.test(text)) {
    const u = new URL(text);
    return {
      host: u.hostname || "127.0.0.1",
      port: Number(u.port || 3306),
      user: decodeURIComponent(u.username || "root"),
      password: decodeURIComponent(u.password || ""),
      database: (u.pathname || "").replace(/^\//, "") || undefined,
      charset: u.searchParams.get("charset") || "utf8mb4",
    };
  }

  const map = {};
  for (const part of text.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    const value = trimmed.slice(eq + 1).trim();
    map[key] = value;
  }

  const host = map.server || map.host || map.hostname || map.ip || "127.0.0.1";
  const user = map.uid || map.user || "root";
  const password = map.password ?? map.pwd ?? map.pass ?? "";
  const database = map.database || map.db || undefined;
  const port = Number(map.port || 3306);
  const charset = map.charset || "utf8mb4";

  return { host, port, user, password, database, charset };
}

function publicMysqlConfig(cfg, meta = {}) {
  return {
    host: cfg?.host || null,
    port: cfg?.port || null,
    user: cfg?.user || null,
    database: cfg?.database || null,
    charset: cfg?.charset || null,
    passwordSet: Boolean(cfg?.password),
    source: meta.source || null,
    root: meta.root || null,
    environment: meta.environment || "dev",
    readOnly: meta.environment === "production" || meta.readOnly === true,
  };
}

function mysqlConfig(overrides = {}) {
  const root = projectRoot(overrides);
  const environment = connectionEnvironment(overrides);
  const meta = { root, environment, readOnly: environment === "production" || overrides.readOnly === true };
  const resolved = resolveConnectionString(root, environment);
  if (overrides.connectionString && environment === "dev") {
    const cfg = parseConnectionString(overrides.connectionString);
    return {
      cfg,
      ...meta,
      source: "override",
      raw: overrides.connectionString,
    };
  }
  if (!resolved.raw) {
    return { cfg: null, ...meta, source: null, raw: null };
  }
  const cfg = parseConnectionString(resolved.raw);
  if (environment === "production" && (!cfg?.host || !cfg.database || !Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535 ||
      !(/^mysql:\/\//i.test(resolved.raw.trim()) || /(?:^|;)\s*(server|host|hostname|ip)\s*=\s*[^;\s]+/i.test(resolved.raw)))) {
    throw new Error("Invalid production MySQL configuration: an explicit host, database and valid port are required.");
  }
  return {
    cfg,
    ...meta,
    source: resolved.source,
    raw: resolved.raw,
  };
}

/**
 * Splits SQL as the server does: comments are dropped, strings become '' and quoted names become `§n`
 * (their text goes to `names`). `backslash: false` reads `\` as an ordinary character, which is what a
 * server in NO_BACKSLASH_ESCAPES mode does. Returns null for what only the server can interpret
 * (executable comments) and for an unclosed comment.
 */
function stripSqlLiterals(sql, { backslash = true } = {}) {
  let code = "";
  const names = [];
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];
    // "--" only starts a comment before a space, a control character or the end: 1--1 is arithmetic.
    if (ch === "#" || (ch === "-" && next === "-" && (i + 2 >= sql.length || sql.charCodeAt(i + 2) <= 32))) {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      code += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      // MySQL runs the text of /*! */, and MariaDB also that of /*M! */.
      if (/^M?!/i.test(sql.slice(i + 2, i + 4))) return null;
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) return null;
      i = end + 1;
      code += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      let text = "";
      i += 1;
      while (i < sql.length) {
        if (backslash && sql[i] === "\\" && ch !== "`") { text += sql[i + 1] || ""; i += 2; continue; }
        if (sql[i] === ch) {
          if (sql[i + 1] !== ch) break;
          i += 1;
        }
        text += sql[i];
        i += 1;
      }
      if (ch === "'") code += " '' ";
      // Double quotes hold a string, or a name when the server is in ANSI_QUOTES mode.
      else { code += ` §${names.length} `; names.push(text); }
      continue;
    }
    code += ch;
  }
  return { code: code.trim().replace(/;\s*$/, "").trim(), names };
}

/** Both readings of a backslash: the server's sql_mode decides, so a statement must be fine in the two. */
function readings(sql) {
  const text = String(sql || "");
  const list = [stripSqlLiterals(text)];
  if (text.includes("\\")) list.push(stripSqlLiterals(text, { backslash: false }));
  return list;
}

/** Name of a file/lock/delay function called through quotes (`load_file`(…)), or null. */
function quotedCall({ code, names }, forbidden) {
  for (const match of code.matchAll(/§(\d+)\s*\(/g)) {
    const name = names[Number(match[1])].trim();
    if (forbidden.test(name)) return name;
  }
  return null;
}

/** The text outside parentheses, so a subquery's WHERE does not count as the statement's. */
function topLevel(code) {
  let depth = 0;
  let out = "";
  for (const ch of code) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return out;
}

const FILE_ACCESS_RE = /\b(OUTFILE|DUMPFILE|LOAD_FILE)\b/i;

/** Whether the statement is one of the few that run without asking. Everything else needs approval. */
function runsWithoutApproval(parsed) {
  if (!parsed) return false;
  const { code } = parsed;
  if (code.includes(";") || FILE_ACCESS_RE.test(code) || quotedCall(parsed, FILE_ACCESS_RE)) return false;
  const outer = topLevel(code);
  if (/^(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|INSERT|\()/i.test(code)) return !/^EXPLAIN\b[\s\S]*\b(DELETE|DROP|TRUNCATE)\b/i.test(code);
  if (/^WITH\b/i.test(code)) {
    if (/\b(DELETE|REPLACE\s+INTO)\b/i.test(outer)) return false;
    return !/\bUPDATE\b/i.test(outer.replace(/\bFOR\s+UPDATE\b/gi, "")) || /\bWHERE\b/i.test(outer);
  }
  if (/^UPDATE\b/i.test(code)) return /\bWHERE\b/i.test(outer);
  if (/^CREATE\b/i.test(code)) {
    return /^CREATE\s+(TEMPORARY\s+)?(TABLE|VIEW|DATABASE|SCHEMA|((UNIQUE|FULLTEXT|SPATIAL)\s+)?INDEX)\b/i.test(code);
  }
  if (/^ALTER\s+TABLE\b/i.test(code)) {
    return /\bADD\b/i.test(outer) &&
      !/\b(DROP|RENAME|MODIFY|CHANGE|CONVERT|TRUNCATE|DISCARD|IMPORT|EXCHANGE|REORGANIZE|COALESCE|REMOVE)\b/i.test(outer);
  }
  return false;
}

function classifySql(sql) {
  const list = readings(sql);
  const destructive = !list.every(runsWithoutApproval);
  const code = list[0]?.code || "";
  const kind = destructive
    ? "destructive"
    : /^(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|WITH|\()/i.test(code) ? "read"
      : /^(INSERT|UPDATE)\b/i.test(code) ? "write" : "other";
  return { destructive, kind };
}

/**
 * Read-only mode (FXMIND_MCP_READONLY, production): only one plain read query passes.
 * Comments and string literals are stripped before the keyword scan so
 * "SELECT 'drop'" is fine but "WITH x AS (…) UPDATE …" or "SELECT … INTO
 * OUTFILE" is not. Executable comments are refused.
 */
const READONLY_FORBIDDEN_RE =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|RENAME|GRANT|REVOKE|LOCK|UNLOCK|CALL|DO|HANDLER|LOAD|SET|INTO|OUTFILE|DUMPFILE|LOAD_FILE|SLEEP|BENCHMARK|GET_LOCK|RELEASE_LOCK|SHUTDOWN|KILL|FLUSH|RESET|PURGE|PREPARE|EXECUTE|DEALLOCATE|INSTALL|UNINSTALL)\b/i;

/** Returns null when the statement is a single read query, else the reason. */
function readOnlyViolation(sql) {
  for (const parsed of readings(sql)) {
    if (!parsed) return "executable (/*! */) or unclosed comments are not allowed in read-only mode";
    const { code } = parsed;
    if (!code) return "empty query";
    if (code.includes(";")) return "single statements only";
    if (!/^(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|WITH)\b/i.test(code)) return "read-only mode: only SELECT/SHOW/DESCRIBE/EXPLAIN";
    const hit = code.match(READONLY_FORBIDDEN_RE)?.[1] || quotedCall(parsed, READONLY_FORBIDDEN_RE);
    if (hit) return `read-only mode: "${hit.toUpperCase()}" is not allowed`;
  }
  return null;
}

function assertSafeIdentifier(name, label = "name") {
  const text = String(name || "").trim();
  if (!/^[a-zA-Z0-9_$.]+$/.test(text) || text.includes("..")) {
    throw new Error(`invalid ${label}: ${name}`);
  }
  return text;
}

function splitDbTable(tableName, defaultDb) {
  const raw = String(tableName || "").trim();
  if (!raw) throw new Error("table_name required");
  if (raw.includes(".")) {
    const [db, table] = raw.split(".", 2);
    return {
      database: assertSafeIdentifier(db, "database"),
      table: assertSafeIdentifier(table, "table"),
    };
  }
  return {
    database: defaultDb ? assertSafeIdentifier(defaultDb, "database") : null,
    table: assertSafeIdentifier(raw, "table"),
  };
}

async function withConnection(overrides, fn) {
  const { cfg, root, source, environment, readOnly } = mysqlConfig(overrides);
  const meta = { root, source, environment, readOnly };
  if (!cfg) {
    return {
      ok: false,
      error:
        environment === "production"
          ? "Production MySQL connection not found — set FXMIND_MYSQL_PRODUCTION_URL in the project .env. No development fallback."
          : "MySQL connection not found — set mysql_connection_string in dev/dev.cfg (or server.cfg), or FXMIND_MYSQL_URL / .fxmind/mysql.json",
      config: publicMysqlConfig(null, meta),
    };
  }
  const driver = getMysql2();
  const conn = await driver.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    charset: cfg.charset,
    multipleStatements: false,
    connectTimeout: Number(process.env.FXMIND_MYSQL_TIMEOUT_MS || 8000),
  });
  let transactionStarted = false;
  try {
    if (readOnly) {
      await conn.query("START TRANSACTION READ ONLY");
      transactionStarted = true;
    }
    const result = await fn(conn, cfg);
    return {
      ok: true,
      ...result,
      config: publicMysqlConfig(cfg, meta),
    };
  } finally {
    if (transactionStarted) await conn.query("ROLLBACK").catch(() => {});
    await conn.end().catch(() => {});
  }
}

function status(overrides = {}) {
  try {
    const { cfg, ...meta } = mysqlConfig(overrides);
    return { ok: true, configured: Boolean(cfg), config: publicMysqlConfig(cfg, meta) };
  } catch {
    return { ok: false, configured: false, error: "Invalid MySQL configuration. Check environment (dev/production) and the project .env connection URL." };
  }
}

/**
 * Execute one SQL statement.
 * Destructive ops need approvedByUser: true (after human approval).
 */
async function executeSql(query, options = {}) {
  let environment;
  try { environment = connectionEnvironment(options); }
  catch (error) { return { ok: false, error: error.message }; }
  options = { ...options, readOnly: environment === "production" || options.readOnly === true };
  const sql = String(query || "").trim();
  if (!sql) {
    return { ok: false, error: "empty query" };
  }
  if (sql.includes(";")) {
    const parts = sql.split(";").map((s) => s.trim()).filter(Boolean);
    if (parts.length > 1) {
      return { ok: false, error: "single statements only — no multi-statement SQL" };
    }
  }

  if (options.readOnly) {
    const violation = readOnlyViolation(sql);
    if (violation) return { ok: false, readOnly: true, error: violation };
  }

  const { destructive, kind } = classifySql(sql);
  if (destructive && options.approvedByUser !== true && !options.readOnly) {
    return {
      ok: false,
      needsApproval: true,
      kind,
      error:
        "destructive SQL blocked (only SELECT/SHOW/DESCRIBE/EXPLAIN, INSERT, UPDATE with WHERE, CREATE and ALTER TABLE … ADD run without approval). Ask the user for approval, then retry with approvedByUser: true.",
      preview: sql.length > 500 ? `${sql.slice(0, 500)}…` : sql,
      config: status(options).config,
    };
  }

  try {
    return await withConnection(options, async (conn) => {
      const [rows, fields] = await conn.query(sql);
      if (Array.isArray(rows)) {
        return {
          kind,
          approved: destructive ? true : undefined,
          rowCount: rows.length,
          columns: (fields || []).map((f) => f.name),
          rows: rows.slice(0, Number(options.limit) || 200),
          truncated: rows.length > (Number(options.limit) || 200),
        };
      }
      return {
        kind,
        approved: destructive ? true : undefined,
        affectedRows: rows.affectedRows,
        insertId: rows.insertId,
        changedRows: rows.changedRows,
        warningStatus: rows.warningStatus,
      };
    });
  } catch (error) {
    return {
      ok: false,
      error: error.message,
      kind,
      config: status(options).config,
    };
  }
}

async function getSchemaInfo(options = {}) {
  try {
    return await withConnection(options, async (conn, cfg) => {
      const tableName = options.table_name || options.tableName;
      if (!tableName) {
        const [tables] = await conn.query(
          `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine,
                  TABLE_ROWS AS approx_rows, TABLE_COMMENT AS comment
           FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = ?
           ORDER BY TABLE_NAME`,
          [cfg.database],
        );
        return { database: cfg.database, tables };
      }

      const { database, table } = splitDbTable(tableName, cfg.database);
      const db = database || cfg.database;
      const [columns] = await conn.query(
        `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
                COLUMN_KEY AS \`key\`, COLUMN_DEFAULT AS \`default\`, EXTRA AS extra,
                COLUMN_COMMENT AS comment
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
         ORDER BY ORDINAL_POSITION`,
        [db, table],
      );
      return { database: db, table, columns };
    });
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function getTableSample(options = {}) {
  const tableName = options.table_name || options.tableName;
  if (!tableName) return { ok: false, error: "table_name required" };
  const limit = Math.min(Math.max(Number(options.limit) || 5, 1), 20);

  try {
    return await withConnection(options, async (conn, cfg) => {
      const { database, table } = splitDbTable(tableName, cfg.database);
      const db = database || cfg.database;
      const qualified = `\`${db}\`.\`${table}\``;
      const [rows, fields] = await conn.query(
        `SELECT * FROM ${qualified} LIMIT ?`,
        [limit],
      );
      return {
        database: db,
        table,
        rowCount: rows.length,
        columns: (fields || []).map((f) => f.name),
        rows,
      };
    });
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function exploreDatabase(options = {}) {
  try {
    return await withConnection(options, async (conn, cfg) => {
      const [tables] = await conn.query(
        `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine,
                TABLE_ROWS AS approx_rows, DATA_LENGTH AS data_length,
                INDEX_LENGTH AS index_length, TABLE_COMMENT AS comment
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = ?
         ORDER BY TABLE_NAME`,
        [cfg.database],
      );
      const [dbRow] = await conn.query(`SELECT DATABASE() AS current_db, VERSION() AS version`);
      return {
        database: cfg.database,
        currentDb: dbRow[0]?.current_db,
        version: dbRow[0]?.version,
        tableCount: tables.length,
        tables,
      };
    });
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function analyzeTable(options = {}) {
  const tableName = options.table_name || options.tableName;
  if (!tableName) return { ok: false, error: "table_name required" };

  try {
    return await withConnection(options, async (conn, cfg) => {
      const { database, table } = splitDbTable(tableName, cfg.database);
      const db = database || cfg.database;
      const [statusRows] = await conn.query(`SHOW TABLE STATUS FROM \`${db}\` LIKE ?`, [
        table,
      ]);
      const [columns] = await conn.query(
        `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
                COLUMN_KEY AS \`key\`, EXTRA AS extra
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
         ORDER BY ORDINAL_POSITION`,
        [db, table],
      );
      const [indexes] = await conn.query(`SHOW INDEX FROM \`${db}\`.\`${table}\``);
      const [countRows] = await conn.query(
        `SELECT COUNT(*) AS exact_rows FROM \`${db}\`.\`${table}\``,
      );
      return {
        database: db,
        table,
        status: statusRows[0] || null,
        exactRows: countRows[0]?.exact_rows ?? null,
        columns,
        indexes,
      };
    });
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

module.exports = {
  CFG_CANDIDATES,
  projectRoot,
  parseConnectionString,
  readMysqlConnectionStringFromCfg,
  mysqlConfig,
  classifySql,
  readOnlyViolation,
  status,
  executeSql,
  getSchemaInfo,
  getTableSample,
  exploreDatabase,
  analyzeTable,
  publicMysqlConfig,
};
