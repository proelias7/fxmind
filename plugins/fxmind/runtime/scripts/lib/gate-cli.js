"use strict";
/**
 * `fxmind gate` — record Task gates from the terminal, for sessions where the fxmind MCP server is not connected.
 * Same functions as the MCP tools (scripts/fxmind-tools.js); prints their JSON result.
 */
const path = require("node:path");
const tools = require("../fxmind-tools");
const { isProject, findProject } = require("./plugin-project");
const { safeSessionId } = require("./task-sessions");

const USAGE = `Record fxmind Task gates from the terminal (same state as the MCP tools).

  fxmind gate start [--note <text>] [--kind <kind>] [--trivial] [--ui]
  fxmind gate a|b|c [--note <text>]
  fxmind gate status
  fxmind gate claim <path...>
  fxmind gate release <path...>

  --target <dir>    Project root (default: the fxmind project the current folder is in)
  --session <id>    Task session (default: FXMIND_SESSION_ID; needed with several active tasks)
  -h, --help        Show this help
`;

const COMMANDS = {
  start: ["note", "kind", "trivial", "ui"],
  a: ["note"],
  b: ["note"],
  c: ["note"],
  status: [],
  claim: [],
  release: [],
};
const VALUE_FLAGS = new Set(["note", "kind", "target", "session"]);
const COMMON_FLAGS = ["target", "session"];

function parse(argv) {
  const options = { rest: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (VALUE_FLAGS.has(name)) {
        const value = argv[i + 1];
        if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
        options[name] = value;
        i += 1;
      } else if (name === "trivial" || name === "ui") {
        options[name] = true;
      } else {
        throw new Error(`Unknown flag: ${arg}`);
      }
    } else {
      options.rest.push(arg);
    }
  }
  return options;
}

/** The project to write in. Never a folder without fxmind. */
function targetRoot(target, cwd) {
  if (target) {
    const root = path.resolve(cwd, target);
    if (!isProject(root)) throw new Error(`Not an fxmind project: ${root}`);
    return root;
  }
  const root = findProject(cwd);
  if (!root) throw new Error(`No fxmind project at ${path.resolve(cwd)} (pass --target <dir>)`);
  return root;
}

/** A relative path means relative to the current folder when that folder is inside the project. */
function claimTargets(paths, root, cwd) {
  const rel = path.relative(root, path.resolve(cwd));
  const base = rel.startsWith("..") || path.isAbsolute(rel) ? root : path.resolve(cwd);
  return paths.map((p) => path.resolve(base, p.replace(/\\/g, "/")));
}

function run(command, options, root, cwd, sessionId) {
  const session = sessionId ? { sessionId } : {};
  const note = options.note || "";
  if (command === "start") {
    return {
      ok: true,
      ...tools.startTask(root, { note, kind: options.kind, trivial: Boolean(options.trivial), ui: Boolean(options.ui), ...session }),
    };
  }
  if (command === "status") return tools.gateStatus(root, session);
  if (command === "claim" || command === "release") {
    const fn = command === "claim" ? tools.claimPaths : tools.releasePaths;
    return fn(root, claimTargets(options.rest, root, cwd), session);
  }
  const gate = command.toUpperCase();
  return tools.gateResult(root, gate, tools.recordGate(root, gate, true, { note, ...session }));
}

/** @returns {number} exit code */
function runGateCli(argv, io = {}) {
  const out = io.stdout || ((text) => process.stdout.write(text));
  const err = io.stderr || ((text) => process.stderr.write(text));
  const env = io.env || process.env;
  const cwd = io.cwd || process.cwd();
  try {
    const options = parse(argv);
    const [name, ...rest] = options.rest;
    if (options.help) {
      out(USAGE);
      return 0;
    }
    const command = String(name || "").toLowerCase();
    if (!Object.hasOwn(COMMANDS, command)) {
      throw new Error(name ? `Unknown gate command: ${name} (use start, a, b, c, status, claim or release)` : "Missing gate command (see fxmind gate --help)");
    }
    for (const flag of Object.keys(options)) {
      if (flag === "rest" || COMMON_FLAGS.includes(flag) || COMMANDS[command].includes(flag)) continue;
      throw new Error(`Unknown flag for gate ${command}: --${flag}`);
    }
    const paths = command === "claim" || command === "release";
    if (paths && !rest.length) throw new Error(`gate ${command} needs at least one path`);
    if (!paths && rest.length) throw new Error(`Unexpected argument: ${rest[0]}`);
    if (options.session && !safeSessionId(options.session)) throw new Error(`Invalid session id: ${options.session}`);
    options.rest = rest;
    const root = targetRoot(options.target, cwd);
    const result = run(command, options, root, cwd, options.session || env.FXMIND_SESSION_ID);
    out(`${JSON.stringify(result)}\n`);
    if (result.ok === false || result.error) {
      err(`fxmind gate: ${result.message || result.error || "failed"}\n`);
      return 1;
    }
    return 0;
  } catch (error) {
    err(`fxmind gate: ${String(error.message).split("\n")[0]}\n`);
    return 1;
  }
}

module.exports = { runGateCli };
