"use strict";
/**
 * Self-learning: what a task taught goes to memory/atoms.json (in git, shared by the team), and a correction made
 * twice becomes a rule of the installed skill.
 *
 * The agent supplies the knowledge, since only it knows why something was done; fxmind checks the evidence against
 * the source and asks for it at the right moment (Gate C, or the next prompt when the task ended without it).
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const atomic = require("./atomic-memory");
const pending = require("./learn-pending");
const retrieval = require("./memory-retrieval");

const MAX_FACTS = 10;
const HOW = "Save what this task taught with fxmind_learn: 1 to 3 facts someone would need next time (a cause, a " +
  "pitfall, a rule, where something really lives), each with the file and an exact snippet of it. If nothing is " +
  "reusable, call it with { nothing: \"why\" }.";

function gitFiles(root, args) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 5000, maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).split("\0").map((f) => f.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Code files this task touched: noted by the edit hook, else uncommitted, else committed since the task began. */
function taskFiles(root, session) {
  const code = (files) => [...new Set(files.map((f) => f.replace(/\\/g, "/")))]
    .filter((f) => !/^\.(fxmind|claude|cursor|codex|gemini|opencode|agents)\//.test(f) && pending.countsAsCode(f));
  const noted = code(Object.keys(pending.readPending(root).files));
  if (noted.length) return noted;
  const open = code([
    ...gitFiles(root, ["diff", "--relative", "--name-only", "-z", "HEAD", "--"]),
    ...gitFiles(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  const began = session?.startedAt || session?.session;
  if (open.length || !began) return open;
  return code(gitFiles(root, ["log", `--since=${began}`, "--relative", "--name-only", "--format=", "-z"]));
}

/** What Gate C answers about learning: nothing to learn, or a request with the files at hand. */
function afterGate(root, session) {
  if (session?.trivial) return { status: "skipped", reason: "trivial_task" };
  const files = taskFiles(root, session);
  if (!files.length) return { status: "skipped", reason: "no_changed_files" };
  return { status: "needed", files: files.slice(0, 12), next: HOW };
}

/** Text for the next prompt when edited code taught nothing that was saved. "" when no reminder is due. */
function promptReminder(root) {
  const files = pending.takeReminder(root);
  if (!files.length) return "";
  const shown = files.slice(0, 5).map((f) => `\`${f}\``).join(", ");
  return `# fxmind: lessons not saved yet\nEarlier edits (${shown}${files.length > 5 ? ` +${files.length - 5}` : ""}) ` +
    `left no memory. When that work is done, or now if it is: ${HOW}`;
}

/** Saves the facts whose evidence is in the source. One bad fact never loses the others. */
function learn(root, input = {}) {
  const facts = Array.isArray(input.facts) ? input.facts.slice(0, MAX_FACTS) : [];
  if (!facts.length) {
    const reason = String(input.nothing || "").trim();
    if (!reason) throw new Error("fxmind_learn needs facts[], or nothing: \"why there is nothing reusable\".");
    pending.clearPending(root);
    return { ok: true, saved: 0, nothing: reason.slice(0, 300) };
  }
  const saved = [], known = [], refused = [];
  for (const fact of facts) {
    try {
      const result = atomic.addFact(root, fact);
      (result.added ? saved : known).push({ topic: result.topic, id: result.id });
    } catch (error) {
      refused.push({ topic: fact?.topic || "", text: String(fact?.text || "").slice(0, 80), why: error.message });
    }
  }
  if (saved.length) {
    try { atomic.syncFactIndex(root); } catch { /* the index block is rebuilt by the next graph build */ }
  }
  if (saved.length || known.length) pending.clearPending(root);
  return {
    ok: refused.length === 0, saved: saved.length, alreadyKnown: known.length,
    topics: [...new Set([...saved, ...known].map((f) => f.topic))],
    ...(refused.length ? { refused, next: "Fix the refused facts (evidence must be text of the file) and send only those again." } : {}),
    file: ".fxmind/memory/atoms.json",
  };
}

// ── Corrections that become rules ──────────────────────────────────────────

const RULES_START = "<!-- fxmind:learned-rules:start -->";
const RULES_END = "<!-- fxmind:learned-rules:end -->";

/** "auto" (default): a repeated correction becomes a rule at once. "ask": the person approves it first. */
function ruleMode(home = process.env.USERPROFILE || process.env.HOME || os.homedir()) {
  if (process.env.FXMIND_LEARN_RULES) return process.env.FXMIND_LEARN_RULES === "ask" ? "ask" : "auto";
  try {
    return JSON.parse(fs.readFileSync(path.join(home, ".fxmind", "mod-settings.json"), "utf8")).learnRules === "ask" ? "ask" : "auto";
  } catch {
    return "auto";
  }
}

/** How much two corrections say the same thing, 0 to 1 (shared terms over the smaller one, synonyms included). */
function similarity(a, b) {
  const terms = (text) => new Set(retrieval.termsOf(text).map((t) => retrieval.expandTerm(t)[0]));
  const left = terms(a), right = terms(b);
  const small = Math.min(left.size, right.size);
  if (small < 3) return 0;
  return [...left].filter((t) => right.has(t)).length / small;
}

const section = (content, heading) =>
  ((String(content).match(new RegExp(`## ${heading}[^\\n]*\\n([\\s\\S]*?)(?=\\n## |$)`)) || [])[1] || "").trim();

function correctionParts(correction) {
  const clean = (text) => (/^\((not provided|derive a one-line)/.test(text) || text === "—" ? "" : text);
  return {
    rule: clean(section(correction.content, "Rule")),
    good: clean(section(correction.content, "Good")),
    bad: clean(section(correction.content, "Bad")),
  };
}

/** The open or learned correction that already says this, or null. */
function findRepeat(corrections, input) {
  const text = [input.title, input.rule].filter(Boolean).join(" ");
  let best = null;
  for (const correction of corrections) {
    if (!["open", "rule"].includes(correction.status) || correction.category !== input.category) continue;
    const score = similarity(text, [correction.title, correctionParts(correction).rule].join(" "));
    if (score >= 0.6 && (!best || score > best.score)) best = { correction, score };
  }
  return best?.correction || null;
}

/**
 * Writes the learned rules into the installed skill files, one managed block per file. The corrections in git stay
 * the source: an update replaces the skills and this puts the rules back. Global store: the skills are shared by
 * every project there, so nothing is written and the rules reach the agent through retrieval only.
 */
function applyRules(root, corrections) {
  const { isGlobalStore } = require("../global-store");
  if (isGlobalStore(root)) return { files: [], reason: "global_store" };
  const skills = path.join(root, ".fxmind", "skills");
  const byFile = new Map();
  for (const correction of corrections) {
    const { rule } = correctionParts(correction);
    if (correction.status !== "rule" || !rule) continue;
    const file = path.resolve(skills, correction.skill_target);
    if (!file.startsWith(skills + path.sep) || !file.endsWith(".md")) continue;
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(`- ${rule.replace(/\s+/g, " ")} (\`${correction.file}\`)`);
  }
  const files = [];
  for (const file of managedFiles(skills, byFile)) {
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; } // skill not installed here
    const start = text.indexOf(RULES_START), end = text.indexOf(RULES_END);
    const base = (start >= 0 ? text.slice(0, start) + (end > start ? text.slice(end + RULES_END.length) : "") : text).trimEnd();
    const rules = byFile.get(file) || [];
    const next = rules.length
      ? `${base}\n\n${RULES_START}\n## Rules learned in this project\n\n${rules.join("\n")}\n${RULES_END}\n` : `${base}\n`;
    if (next !== text) fs.writeFileSync(file, next, "utf8");
    if (rules.length) files.push(path.relative(root, file).replace(/\\/g, "/"));
  }
  return { files };
}

/** Files that get rules now, plus those still carrying a block whose rules are gone. */
function managedFiles(skills, byFile) {
  const files = new Set(byFile.keys());
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.name.endsWith(".md") && !files.has(abs) && fs.readFileSync(abs, "utf8").includes(RULES_START)) files.add(abs);
    }
  };
  walk(skills);
  return files;
}

module.exports = { taskFiles, afterGate, promptReminder, learn, ruleMode, similarity, correctionParts, findRepeat, applyRules, HOW };
