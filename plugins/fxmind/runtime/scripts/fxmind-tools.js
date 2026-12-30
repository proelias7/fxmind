/**
 * fxmind-tools — reusable logic for the MCP server, the `fxmind hooks` CLI,
 * and external integrations. No external deps; pure Node.
 *
 * Operations:
 *  - listMemories / writeMemoryIndex / validateMemories / findMemoryDuplicates
 *  - driftCheck / buildGraph / queryGraph
 *  - startTask / gateStatus / recordGate / resetGates
 *  - recordCorrection / listCorrections / exportCorrections / promoteCorrection
 *  - appendMetric (local .fxmind/state/metrics.jsonl)
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { SHARED_DIR, resolveDataRoot, resolveMemoryDir } = require("./global-store");
const { installedPacks } = require("./packs");
const {
  resolveLocal,
  writeLocal,
  resolveInDataRoot,
  writeInDataRoot,
  ensureDirFor,
  projectRel,
  REL,
  PROJECT_GITIGNORE_LINES,
} = require("./lib/layout");
const { buildGraphData, writeGraph } = require("./build-graph");
const { isGraphStale, ensureGraphFresh } = require("./lib/graph-freshness");
const { ensureProjectGitignore } = require("./lib/project-gitignore");
const taskSessions = require("./lib/task-sessions");
const { withFileLock } = require("./lib/fs-lock");
const retrieval = require("./lib/memory-retrieval");
const atomic = require("./lib/atomic-memory");

const SCHEMA_VERSION = 1;
const GATES_FILE = "fxmind-gates.json";
const GATES_REL = projectRel(REL.gates);
const LEGACY_GATES_REL = ".fxmind-gates.json";
const MEMORY_INDEX_FILE = REL.memoryIndexJson;
const METRICS_FILE = REL.metrics;
const CORRECTIONS_DIR = "corrections";

const CORRECTION_CATEGORIES = [
  "architecture",
  "communication",
  "security",
  "performance",
  "style",
  "api",
];

// Fallback when no installed pack declares `correctionTargets` in pack.json.
const GENERIC_CORRECTION_TARGET = "corrections/best-practices.md";

/** Skill file a correction should be folded into, chosen by the installed pack. */
function correctionSkillTarget(targetRoot, category) {
  for (const pack of installedPacks(targetRoot)) {
    const targets = pack.correctionTargets || {};
    if (targets[category] || targets.default) return targets[category] || targets.default;
  }
  return GENERIC_CORRECTION_TARGET;
}

const REQUIRED_FRONTMATTER = ["topic", "updated", "lang"];
const RECOMMENDED_ARRAYS = ["paths", "triggers"];

function readJson(filePath, fallback = null) {
  if (!filePath || !fs.existsSync(filePath)) {
    return fallback;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function fxmindDir(targetRoot) {
  return path.join(path.resolve(targetRoot), SHARED_DIR);
}

function memoryDir(targetRoot) {
  return resolveMemoryDir(targetRoot);
}

function memoryIndexPath(targetRoot) {
  return resolveInDataRoot(resolveDataRoot(targetRoot), "memoryIndexJson");
}

function memoryIndexWritePath(targetRoot) {
  return writeInDataRoot(resolveDataRoot(targetRoot), "memoryIndexJson");
}

function metricsPath(targetRoot) {
  return writeLocal(targetRoot, "metrics");
}

function correctionsDir(targetRoot) {
  return path.join(fxmindDir(targetRoot), CORRECTIONS_DIR);
}

function ensureCorrectionsDir(targetRoot) {
  const dir = correctionsDir(targetRoot);
  fs.mkdirSync(dir, { recursive: true });
  const indexPath = path.join(dir, "_index.md");
  if (!fs.existsSync(indexPath)) {
    fs.writeFileSync(
      indexPath,
      `# Corrections index

Skill-improvement backlog — not project memory. See \`README.md\`.

| ID | Title | Category | Status | Created |
|----|-------|----------|--------|---------|
| _(none yet)_ | — | — | — | — |

Commands: \`fxmind corrections list\` · \`fxmind corrections export\` · \`fxmind corrections promote <id>\`
`,
      "utf8",
    );
  }
  const readmePath = path.join(dir, "README.md");
  if (!fs.existsSync(readmePath)) {
    const template = path.join(__dirname, "..", "templates", "fxmind", "corrections", "README.md");
    if (fs.existsSync(template)) {
      fs.copyFileSync(template, readmePath);
    }
  }
  return dir;
}

function slugifyCorrection(title) {
  return String(title || "correction")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || "correction";
}

function newCorrectionId(title) {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const slug = slugifyCorrection(title);
  const short = crypto.randomBytes(2).toString("hex");
  return `${stamp}-${slug}-${short}`;
}

function rebuildCorrectionsIndex(targetRoot) {
  const dir = ensureCorrectionsDir(targetRoot);
  const items = listCorrections(targetRoot);
  const lines = [
    "# Corrections index",
    "",
    "Skill-improvement backlog — not project memory. See `README.md`.",
    "",
    "| ID | Title | Category | Status | Created |",
    "|----|-------|----------|--------|---------|",
  ];
  if (items.length === 0) {
    lines.push("| _(none yet)_ | — | — | — | — |");
  } else {
    for (const item of items) {
      lines.push(
        `| \`${item.id}\` | ${item.title} | ${item.category} | ${item.status} | ${item.created} |`,
      );
    }
  }
  lines.push("");
  lines.push(
    "Commands: `fxmind corrections list` · `fxmind corrections export` · `fxmind corrections promote <id>`",
  );
  lines.push("");
  fs.writeFileSync(path.join(dir, "_index.md"), `${lines.join("\n")}\n`, "utf8");
  return items.length;
}

function listCorrections(targetRoot, options = {}) {
  const dir = correctionsDir(targetRoot);
  if (!fs.existsSync(dir)) {
    return [];
  }
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    if (entry.name === "_index.md" || entry.name === "README.md") continue;
    if (entry.name.includes("template")) continue;
    const content = fs.readFileSync(path.join(dir, entry.name), "utf8");
    const meta = parseFrontmatter(content);
    const id = meta.id || entry.name.replace(/\.md$/i, "");
    const item = {
      id,
      file: path.join(SHARED_DIR, CORRECTIONS_DIR, entry.name).replace(/\\/g, "/"),
      title: meta.title || id,
      category: meta.category || "style",
      status: meta.status || "open",
      severity: meta.severity || "high",
      created: meta.created || "",
      commit: meta.commit || "",
      skill_target: meta.skill_target || correctionSkillTarget(targetRoot, meta.category || "style"),
      promoted_at: meta.promoted_at || "",
      seen: Math.max(1, Number(meta.seen) || 1),
      resources: normalizeArrayField(meta.resources),
      paths: normalizeArrayField(meta.paths),
      content,
    };
    if (options.status && item.status !== options.status) continue;
    if (options.category && item.category !== options.category) continue;
    out.push(item);
  }
  out.sort((a, b) => String(b.created).localeCompare(String(a.created)) || a.id.localeCompare(b.id));
  return out;
}

function recordCorrection(targetRoot, input = {}) {
  const title = String(input.title || "").trim();
  if (!title) {
    throw new Error("correction title is required");
  }
  const category = String(input.category || "style").toLowerCase();
  if (!CORRECTION_CATEGORIES.includes(category)) {
    throw new Error(
      `invalid category "${category}" — use: ${CORRECTION_CATEGORIES.join(", ")}`,
    );
  }
  const dir = ensureCorrectionsDir(targetRoot);
  const learning = require("./lib/learning");
  const repeat = input.id ? null
    : learning.findRepeat(listCorrections(targetRoot), { title, category, rule: input.rule });
  if (repeat) return repeatCorrection(targetRoot, repeat, input);
  const id = input.id || newCorrectionId(title);
  const fileName = `${id}.md`;
  const filePath = path.join(dir, fileName);
  if (fs.existsSync(filePath) && !input.overwrite) {
    throw new Error(`correction already exists: ${id}`);
  }

  const bad = String(input.bad || "").trim() || "(not provided)";
  const good = String(input.good || "").trim() || "(not provided)";
  const rule = String(input.rule || "").trim() || "(derive a one-line rule for best-practices)";
  const notes = String(input.notes || "").trim() || "—";
  const created = input.created || new Date().toISOString().slice(0, 10);
  const paths = normalizeArrayField(input.paths);
  const resources = normalizeArrayField(input.resources);

  const body = `---
id: ${id}
title: "${title.replace(/"/g, '\\"')}"
category: ${category}
status: open
severity: ${input.severity || "high"}
created: ${created}
commit: ${input.commit || ""}
resources: [${resources.join(", ")}]
paths: [${paths.join(", ")}]
skill_target: ${input.skill_target || correctionSkillTarget(targetRoot, category)}
promoted_at: ""
---

# ${title}

## Bad (agent)

${bad}

## Good (human fix)

${good}

## Rule (for skill)

${rule}

## Notes

${notes}
`;

  fs.writeFileSync(filePath, body, "utf8");
  rebuildCorrectionsIndex(targetRoot);
  appendMetric(targetRoot, {
    event: "correction_record",
    id,
    category,
  });
  return {
    ok: true,
    id,
    file: path.join(SHARED_DIR, CORRECTIONS_DIR, fileName).replace(/\\/g, "/"),
    category,
  };
}

/** Sets one frontmatter field, keeping the closing fence. */
function setCorrectionField(content, key, value) {
  // [ \t], not \s: \s can eat the newline and swallow the closing --- fence.
  const line = new RegExp(`^${key}:[ \\t]*.*$`, "m");
  return line.test(content)
    ? content.replace(line, () => `${key}: ${value}`)
    : content.replace(/^---\r?\n/, () => `---\n${key}: ${value}\n`);
}

/**
 * The same correction again: counted on the first one instead of a second file. From the second time on it becomes a
 * rule of the installed skill, at once or after the person's yes (setting `learnRules`: auto | ask).
 */
function repeatCorrection(targetRoot, correction, input = {}) {
  const learning = require("./lib/learning");
  const abs = path.join(path.resolve(targetRoot), correction.file);
  const seen = correction.seen + 1;
  let content = setCorrectionField(correction.content, "seen", seen);
  const rule = String(input.rule || "").trim();
  if (rule && !learning.correctionParts(correction).rule) {
    content = content.replace(/(## Rule[^\n]*\n)[\s\S]*?(?=\n## |$)/, (_, heading) => `${heading}\n${rule}\n`);
  }
  fs.writeFileSync(abs, content, "utf8");
  appendMetric(targetRoot, { event: "correction_repeat", id: correction.id, seen });
  const base = { ok: true, id: correction.id, file: correction.file, category: correction.category, repeated: true, seen };
  const updated = listCorrections(targetRoot).find((c) => c.id === correction.id);
  const text = learning.correctionParts(updated).rule;
  if (updated.status === "rule") return { ...base, status: "rule" };
  if (!text) return { ...base, next: "This keeps happening but has no rule. Record it again with a one-line `rule`." };
  if (learning.ruleMode() === "ask") {
    return { ...base, proposal: { rule: text, skill: updated.skill_target },
      next: "Ask the person whether this becomes a rule of the skill. On a yes: fxmind corrections rule " + correction.id };
  }
  return { ...base, ...makeRule(targetRoot, correction.id) };
}

/** Turns a correction into a rule of the installed skill (kept in git as status: rule, put back after updates). */
function makeRule(targetRoot, id) {
  const learning = require("./lib/learning");
  const item = listCorrections(targetRoot).find((c) => c.id === id);
  if (!item) throw new Error(`correction not found: ${id}`);
  if (!learning.correctionParts(item).rule) throw new Error(`correction ${id} has no rule text yet`);
  const now = new Date().toISOString().slice(0, 10);
  const abs = path.join(path.resolve(targetRoot), item.file);
  fs.writeFileSync(abs, setCorrectionField(setCorrectionField(item.content, "status", "rule"), "promoted_at", now), "utf8");
  rebuildCorrectionsIndex(targetRoot);
  const applied = learning.applyRules(targetRoot, listCorrections(targetRoot));
  appendMetric(targetRoot, { event: "correction_rule", id });
  return { ok: true, id, status: "rule", rule: learning.correctionParts(item).rule, skillFiles: applied.files };
}

function promoteCorrection(targetRoot, id) {
  const items = listCorrections(targetRoot);
  const item = items.find((c) => c.id === id);
  if (!item) {
    throw new Error(`correction not found: ${id}`);
  }
  const abs = path.join(path.resolve(targetRoot), item.file);
  const now = new Date().toISOString().slice(0, 10);
  const content = fs.readFileSync(abs, "utf8");
  fs.writeFileSync(abs, setCorrectionField(setCorrectionField(content, "status", "promoted"), "promoted_at", now), "utf8");
  rebuildCorrectionsIndex(targetRoot);
  appendMetric(targetRoot, { event: "correction_promote", id });
  return { ok: true, id, status: "promoted", promoted_at: now };
}

function exportCorrections(targetRoot, options = {}) {
  const items = listCorrections(targetRoot, {
    status: options.status || "open",
    category: options.category || null,
  });
  if (options.format === "json") {
    return {
      ok: true,
      format: "json",
      schemaVersion: SCHEMA_VERSION,
      count: items.length,
      corrections: items.map(({ content, ...rest }) => rest),
    };
  }

  const lines = [
    `# fxmind corrections export`,
    ``,
    `Generated: ${new Date().toISOString()}`,
    `Filter: status=${options.status || "open"}${options.category ? ` category=${options.category}` : ""}`,
    `Count: ${items.length}`,
    ``,
    `Use this digest to update pack skills (each item's \`skill_target\`, chosen by category): fold each rule into the section it refines as one \`**Rule (ID):**\` line (principle ID from the pack's principles file under \`.fxmind/policy/\`) — never a new "Learned rule" section.`,
    ``,
  ];
  for (const item of items) {
    lines.push(`## ${item.id} — ${item.title}`);
    lines.push(``);
    lines.push(`- category: \`${item.category}\``);
    lines.push(`- severity: \`${item.severity}\``);
    lines.push(`- skill_target: \`${item.skill_target}\``);
    if (item.commit) lines.push(`- commit: \`${item.commit}\``);
    lines.push(``);
    const bad = (item.content.match(/## Bad \(agent\)\s*\n([\s\S]*?)(?=\n## )/m) || [])[1];
    const good = (item.content.match(/## Good \(human fix\)\s*\n([\s\S]*?)(?=\n## )/m) || [])[1];
    const rule = (item.content.match(/## Rule \(for skill\)\s*\n([\s\S]*?)(?=\n## |\n*$)/m) || [])[1];
    lines.push(`### Bad`);
    lines.push((bad || "").trim() || "_(empty)_");
    lines.push(``);
    lines.push(`### Good`);
    lines.push((good || "").trim() || "_(empty)_");
    lines.push(``);
    lines.push(`### Proposed skill rule`);
    lines.push((rule || "").trim() || "_(empty)_");
    lines.push(``);
    lines.push(`---`);
    lines.push(``);
  }
  return {
    ok: true,
    format: "md",
    count: items.length,
    markdown: lines.join("\n"),
  };
}

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    return {};
  }
  const meta = {};
  const body = match[1];
  // YAML block lists ("paths:" then "  - item" lines) count as well as inline [a, b]:
  // memories written that way lost their paths, triggers and resources.
  let listKey = null;
  for (const line of body.split(/\r?\n/)) {
    const itemMatch = line.match(/^\s*-\s*(.*?)\s*$/);
    if (itemMatch && listKey) {
      const value = itemMatch[1].replace(/^["']|["']$/g, "");
      if (value) meta[listKey].push(value);
      continue;
    }
    listKey = null;
    const arrayMatch = line.match(/^([a-zA-Z0-9_]+):\s*\[(.*)\]\s*$/);
    if (arrayMatch) {
      meta[arrayMatch[1]] = arrayMatch[2]
        .split(",")
        .map((item) => item.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
      continue;
    }
    const openList = line.match(/^([a-zA-Z0-9_]+):\s*$/);
    if (openList) {
      listKey = openList[1];
      meta[listKey] = [];
      continue;
    }
    const scalarMatch = line.match(/^([a-zA-Z0-9_]+):\s*(.+?)\s*$/);
    if (scalarMatch) {
      meta[scalarMatch[1]] = scalarMatch[2].replace(/^["']|["']$/g, "");
    }
  }
  return meta;
}

function normalizeArrayField(value) {
  if (Array.isArray(value)) {
    return value.map(String).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    return value.split(/[,;|]/).map((part) => part.trim()).filter(Boolean);
  }
  return [];
}

function listMemories(targetRoot) {
  const dir = memoryDir(targetRoot);
  if (!fs.existsSync(dir)) {
    return [];
  }
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === "_index.md") {
      continue;
    }
    const slug = entry.name.replace(/\.md$/i, "").toLowerCase();
    const content = fs.readFileSync(path.join(dir, entry.name), "utf8");
    const meta = parseFrontmatter(content);
    out.push({
      slug,
      file: path.join(SHARED_DIR, "memory", entry.name).replace(/\\/g, "/"),
      topic: meta.topic || slug,
      framework: meta.framework || "",
      updated: meta.updated || "",
      lang: meta.lang || "",
      confidence: meta.confidence || "",
      resources: normalizeArrayField(meta.resources),
      paths: normalizeArrayField(meta.paths),
      events: normalizeArrayField(meta.events),
      exports: normalizeArrayField(meta.exports),
      symbols: normalizeArrayField(meta.symbols),
      triggers: normalizeArrayField(meta.triggers),
      bytes: Buffer.byteLength(content, "utf8"),
    });
  }
  out.sort((a, b) => a.slug.localeCompare(b.slug));
  return out;
}

/**
 * Validate one memory file (or content). Returns { ok, errors[], warnings[] }.
 */
function validateMemory(targetRoot, options = {}) {
  const errors = [];
  const warnings = [];
  let slug = options.slug || "";
  let content = options.content || "";
  let fileRel = options.file || "";

  if (options.filePath) {
    const abs = path.resolve(options.filePath);
    content = fs.readFileSync(abs, "utf8");
    slug = slug || path.basename(abs, ".md").toLowerCase();
    fileRel = path.relative(path.resolve(targetRoot), abs).replace(/\\/g, "/");
  }

  if (!content.trim()) {
    errors.push("empty file");
    return { ok: false, slug, file: fileRel, errors, warnings };
  }

  if (!/^---\r?\n/.test(content)) {
    errors.push("missing YAML frontmatter");
    return { ok: false, slug, file: fileRel, errors, warnings };
  }

  const meta = parseFrontmatter(content);
  for (const key of REQUIRED_FRONTMATTER) {
    if (!meta[key] || !String(meta[key]).trim()) {
      errors.push(`missing frontmatter field: ${key}`);
    }
  }

  if (meta.lang && meta.lang !== "en-compact") {
    warnings.push(`lang should be en-compact (got: ${meta.lang})`);
  }

  if (!meta.confidence) {
    warnings.push("missing confidence (recommended: extracted)");
  }

  const paths = normalizeArrayField(meta.paths);
  const triggers = normalizeArrayField(meta.triggers);

  if (paths.length === 0 && triggers.length === 0) {
    errors.push("paths[] and triggers[] are both empty — memory cannot be routed");
  } else {
    if (paths.length === 0) warnings.push("paths[] empty");
    if (triggers.length === 0) warnings.push("triggers[] empty");
  }

  if (options.checkPaths !== false && paths.length > 0) {
    const root = path.resolve(targetRoot);
    let missing = 0;
    for (const p of paths) {
      const abs = path.resolve(root, p);
      if (!fs.existsSync(abs)) {
        missing += 1;
        if (missing <= 5) {
          warnings.push(`path not found: ${p}`);
        }
      }
    }
    if (missing > 5) {
      warnings.push(`…and ${missing - 5} more missing paths`);
    }
  }

  const topicSlug = String(meta.topic || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (slug && topicSlug && topicSlug !== slug && !slug.startsWith(topicSlug)) {
    warnings.push(`topic "${meta.topic}" does not match filename slug "${slug}"`);
  }

  return {
    ok: errors.length === 0,
    slug,
    file: fileRel,
    errors,
    warnings,
  };
}

function validateMemories(targetRoot, options = {}) {
  const dir = memoryDir(targetRoot);
  const results = [];
  if (!fs.existsSync(dir)) {
    return { ok: true, schemaVersion: SCHEMA_VERSION, checked: 0, failed: 0, results: [] };
  }

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === "_index.md") {
      continue;
    }
    const filePath = path.join(dir, entry.name);
    results.push(
      validateMemory(targetRoot, {
        filePath,
        slug: entry.name.replace(/\.md$/i, "").toLowerCase(),
        checkPaths: options.checkPaths !== false,
      }),
    );
  }

  const failed = results.filter((r) => !r.ok).length;
  return {
    ok: failed === 0,
    schemaVersion: SCHEMA_VERSION,
    checked: results.length,
    failed,
    warned: results.filter((r) => r.warnings.length > 0).length,
    results,
  };
}

function findMemoryDuplicates(targetRoot) {
  const memories = listMemories(targetRoot);
  const byTrigger = new Map();
  const byPath = new Map();
  const duplicates = [];

  for (const mem of memories) {
    for (const t of mem.triggers) {
      const key = t.toLowerCase();
      if (!byTrigger.has(key)) byTrigger.set(key, []);
      byTrigger.get(key).push(mem.slug);
    }
    for (const p of mem.paths) {
      const key = p.replace(/\\/g, "/").toLowerCase();
      if (!byPath.has(key)) byPath.set(key, []);
      byPath.get(key).push(mem.slug);
    }
  }

  for (const [trigger, slugs] of byTrigger) {
    const unique = [...new Set(slugs)];
    if (unique.length > 1) {
      duplicates.push({ type: "trigger", value: trigger, slugs: unique });
    }
  }
  for (const [p, slugs] of byPath) {
    const unique = [...new Set(slugs)];
    if (unique.length > 1) {
      duplicates.push({ type: "path", value: p, slugs: unique });
    }
  }

  return duplicates;
}

function buildMemoryIndex(targetRoot) {
  const memories = listMemories(targetRoot);
  const validation = validateMemories(targetRoot, { checkPaths: true });
  const duplicates = findMemoryDuplicates(targetRoot);
  const factTopics = atomic.listFactTopics(targetRoot);

  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    count: memories.length,
    memories,
    factCount: factTopics.reduce((sum, item) => sum + item.facts, 0),
    factTopics,
    duplicates,
    validation: {
      ok: validation.ok,
      failed: validation.failed,
      warned: validation.warned,
    },
  };
}

function writeMemoryIndex(targetRoot) {
  return withFileLock(path.resolve(targetRoot), "memory-index", () => {
    const index = buildMemoryIndex(targetRoot);
    const outPath = memoryIndexWritePath(targetRoot);
    writeJson(outPath, index);
    // Learned topics live in atoms.json: list them in _index.md too.
    try { atomic.syncFactIndex(targetRoot); } catch { /* the index stays usable without the block */ }
    return {
      path: path.relative(path.resolve(targetRoot), outPath).replace(/\\/g, "/"),
      count: index.count,
      facts: index.factCount,
      duplicates: index.duplicates.length,
      validation: index.validation,
    };
  });
}

function loadMemoryIndex(targetRoot) {
  return readJson(memoryIndexPath(targetRoot), null);
}

function appendMetric(targetRoot, event) {
  try {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      schemaVersion: SCHEMA_VERSION,
      ...event,
    });
    const file = metricsPath(targetRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${line}\n`, "utf8");
  } catch {
    // metrics are best-effort
  }
}

function normalizeRepoPath(value) {
  return String(value).replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Drift check: given a changed file (relative to project root, or absolute),
 * return memories whose frontmatter paths[] reference it.
 */
function driftCheck(targetRoot, changedFile) {
  const resolved = path.resolve(targetRoot, changedFile);
  const rel = path.relative(path.resolve(targetRoot), resolved).replace(/\\/g, "/");
  const fileExists = fs.existsSync(resolved);
  const memories = listMemories(targetRoot);
  const hits = [];

  for (const mem of memories) {
    for (const p of mem.paths) {
      const normP = normalizeRepoPath(p);
      const matches =
        normP === rel ||
        normP.endsWith(`/${rel}`) ||
        rel.endsWith(`/${normP}`) ||
        (normP && rel.includes(normP)) ||
        (normP && normP.includes(rel));

      if (!matches) {
        continue;
      }

      hits.push({
        slug: mem.slug,
        topic: mem.topic,
        memoryFile: mem.file,
        referencedPath: p,
        changedFile: rel,
        fileExists,
        verdict: fileExists ? "stale-candidate" : "broken",
      });
      break;
    }
  }

  const atomicIndex = atomic.readAtomic(targetRoot);
  const atomicHits = (atomicIndex?.nodes || []).filter((node) =>
    node.file === rel || (node.sourcePaths || []).some((source) => normalizeRepoPath(source) === rel));
  const result = {
    changedFile: rel,
    fileExists,
    memoriesAffected: hits.length,
    atomicAffected: atomicHits.length,
    atomicNodes: atomicHits.slice(0, 30).map((node) => ({ id: node.id, name: node.name,
      kind: node.kind, sourceHash: node.sourceHash })),
    hits,
  };
  appendMetric(targetRoot, {
    event: "drift_check",
    changedFile: rel,
    hits: hits.length,
  });
  return result;
}

function buildGraph(targetRoot, options = {}) {
  return withFileLock(path.resolve(targetRoot), "graph-rebuild", () => {
    const updateHtml = options.updateHtml !== false;
    const atomicIndex = atomic.buildAtomic(targetRoot, { force: options.forceAtomic === true });
    const data = buildGraphData(targetRoot, { useCache: options.useCache !== false });
    if (!data.meta) data.meta = {};
    data.meta.schemaVersion = SCHEMA_VERSION;
    const paths = writeGraph(targetRoot, data, { updateHtml });
    const index = writeMemoryIndex(targetRoot);
    appendMetric(targetRoot, {
      event: "graph_build",
      learned: data.meta?.counts?.learned,
      links: data.meta?.counts?.links,
      updateHtml,
    });
    return { counts: data.meta.counts, paths, memoryIndex: index,
      atomicIndex: { nodes: atomicIndex.nodes.length, links: atomicIndex.links.length,
        scanned: atomicIndex.scanned, reused: atomicIndex.reused } };
  });
}

function loadGraphData(targetRoot) {
  const jsonPath = resolveInDataRoot(resolveDataRoot(targetRoot), "graphJson");
  if (jsonPath && fs.existsSync(jsonPath)) {
    return readJson(jsonPath);
  }
  return null;
}

/** Below this many tokens a code fragment would not fit whole. */
const MIN_CODE_BUDGET = 150;
const ASKS_INVENTORY = /\b(dentro|quais|listar|liste|possui|cont[eé]m|tinha|overview)\b/i;

/**
 * Topic memories ready to rank: every memory/*.md plus the learned facts of memory/atoms.json. Facts of a topic that
 * has a memory join it; the others become one small memory per topic. Only the memory folder is read.
 */
function rankableMemories(targetRoot) {
  const contents = new Map();
  const bySlug = new Map();
  const memories = listMemories(targetRoot).map((memory) => {
    const absFile = path.join(memoryDir(targetRoot), path.basename(memory.file));
    const entry = { ...memory, absFile };
    let text = "";
    try { text = fs.readFileSync(absFile, "utf8"); } catch { /* removed meanwhile */ }
    contents.set(memory.slug, text);
    bySlug.set(memory.slug, entry);
    return entry;
  });
  let facts = [];
  try { facts = atomic.loadManual(targetRoot); } catch { /* unreadable store: memories alone */ }
  const byTopic = new Map();
  for (const fact of facts) {
    const topic = String(fact.topic || "").trim();
    if (!topic || !fact.content) continue;
    if (!byTopic.has(topic)) byTopic.set(topic, []);
    byTopic.get(topic).push(fact);
  }
  for (const [topic, list] of byTopic) {
    const slug = topic.toLowerCase();
    let entry = bySlug.get(slug);
    if (!entry) {
      const all = (key) => [...new Set(list.flatMap((fact) => fact[key] || []))];
      entry = { slug, topic, file: path.join(SHARED_DIR, "memory", "atoms.json").replace(/\\/g, "/"),
        absFile: atomic.manualPath(targetRoot), factsOnly: true, resources: [], triggers: [], exports: [],
        symbols: all("symbols"), events: all("events"), paths: all("paths") };
      contents.set(slug, `# ${topic}\n`);
      bySlug.set(slug, entry);
      memories.push(entry);
    }
    entry.facts = [...(entry.facts || []), ...list];
    entry.note = contents.get(slug);
    contents.set(slug, withFacts(entry.note, entry.facts));
  }
  // What the person corrected before, brought back when the subject returns.
  const learning = require("./lib/learning");
  for (const correction of listCorrections(targetRoot)) {
    if (!["open", "rule"].includes(correction.status)) continue;
    const { rule, good, bad } = learning.correctionParts(correction);
    if (!rule && !good) continue;
    const slug = `correction:${correction.id}`;
    contents.set(slug, [`# Correction: ${correction.title}`, "", rule && `Rule: ${rule}`, good && `Do: ${good}`,
      bad && `Not: ${bad}`].filter((line) => line !== "" && line !== false).join("\n"));
    memories.push({ slug, topic: `Correction: ${correction.title}`, file: correction.file,
      absFile: path.join(path.resolve(targetRoot), correction.file), resources: correction.resources,
      paths: correction.paths, triggers: [correction.title], symbols: [], events: [], exports: [] });
  }
  return { memories, readContent: (memory) => contents.get(memory.slug) || "" };
}

const withFacts = (note, facts) => (facts.length ? `${note.trimEnd()}\n\nLearned facts:\n${facts
  .map((fact) => `- ${fact.content} (\`${fact.file}${fact.line ? `:${fact.line}` : ""}\`)`).join("\n")}\n` : note);

/** A hit ready to load: facts whose evidence left the source are dropped. Null when nothing else is left of it. */
function currentHit(targetRoot, hit) {
  const { memory } = hit.doc;
  if (!memory.facts) return hit;
  const facts = memory.facts.map((fact) => atomic.currentFact(targetRoot, fact)).filter(Boolean);
  if (!facts.length && memory.factsOnly) return null;
  return { ...hit, doc: retrieval.buildDoc(memory, withFacts(memory.note, facts)) };
}

function atomicMemory(targetRoot, { node, score, tokens, via }) {
  return {
    slug: node.slug || node.id,
    id: node.id,
    kind: node.kind,
    resource: node.resource,
    topic: node.name || node.topic,
    file: path.resolve(targetRoot, node.file),
    path: node.file,
    line: node.line,
    sourceHash: node.sourceHash,
    score: Math.round(score * 100) / 100,
    matched: [],
    tokens,
    content: node.content,
    truncated: false,
    omittedSections: [],
    ...(via ? { via } : {}),
  };
}

const atomicRelated = (related) => related.map((r) => ({ slug: r.id, name: r.name, kind: r.kind, type: r.type,
  ...(r.hop ? { hop: r.hop } : {}), ...(r.file ? { path: r.file, line: r.line } : {}) }));

/** The code index's answer, building the index on first use. Null when there is none. */
function queryCode(targetRoot, question, options) {
  if (!fs.existsSync(fxmindDir(targetRoot))) return null;
  try {
    const answer = atomic.queryAtomic(targetRoot, question, options);
    if (answer) return answer;
    atomic.buildAtomic(targetRoot);
    return atomic.queryAtomic(targetRoot, question, options);
  } catch {
    return null; // an index failure never hides the memories
  }
}

/**
 * Query project knowledge for a question. Read-only.
 *
 * Memories first: lib/memory-retrieval ranks memory/*.md and learned facts (PT↔EN, rare terms weigh more) and loads
 * the sections that fit the token budget (chars/4). What is left of the budget brings code symbols of the same
 * resources from the code index. With no matching memory, the code index answers alone. "What is inside X?" is the
 * exception: the index's inventory of the resource comes first.
 *
 * `code: false` reads only the memory folder (tens of milliseconds): the prompt hook uses it, since the code index of
 * a large server takes seconds to load. `dfs: true` also loads related memories with any budget left.
 */
function queryGraph(targetRoot, question, options = {}) {
  const useCode = options.code !== false;
  const rebuild = useCode && options.rebuild !== false;
  const requestedBudget = Number(options.budget);
  const budget = Number.isFinite(requestedBudget) && requestedBudget > 0
    ? Math.max(1, Math.min(8000, Math.floor(requestedBudget))) : 1500;
  const mode = options.dfs ? "dfs" : "bfs";

  let graphStale = false;
  if (useCode) {
    const stale = isGraphStale(targetRoot);
    if (rebuild && stale) ensureGraphFresh(targetRoot, { updateHtml: false, useCache: true });
    graphStale = stale && !rebuild;
  }

  const codeAnswer = (atom) => {
    const found = atom.hits.map((hit) => atomicMemory(targetRoot, hit));
    appendMetric(targetRoot, { event: "atomic_query", mode, tokensUsed: atom.tokensUsed,
      fragments: found.length, fallback: false });
    return { ok: true, graphStale, mode: "atomic", expanded: found.map((m) => m.id),
      startNodes: found.map((m) => m.id), memories: found, fragments: found,
      related: atomicRelated(atom.related), tokensUsed: atom.tokensUsed, budget, indexVersion: atom.index.version };
  };

  if (useCode && ASKS_INVENTORY.test(question)) {
    const atom = queryCode(targetRoot, question, { budget });
    if (atom?.hits?.[0]?.node.kind === "resource-overview") return codeAnswer(atom);
  }

  const { memories, readContent } = rankableMemories(targetRoot);
  const ranking = retrieval.rankMemories(question, memories, readContent);
  const { concepts } = ranking;
  const hits = retrieval.confidentHits(ranking).map((hit) => currentHit(targetRoot, hit)).filter(Boolean);

  if (hits.length === 0) {
    const atom = useCode ? queryCode(targetRoot, question, { budget }) : null;
    if (atom?.hits?.length) return codeAnswer(atom);
    if (memories.length === 0) {
      return { ok: false, error: "No learned topics yet: run /fxmind learn first." };
    }
    return {
      ok: true,
      graphStale,
      mode,
      expanded: [],
      memories: [],
      note: "No memory matched the question vocabulary.",
    };
  }

  const hitIds = new Set(hits.map((hit) => hit.doc.memory.slug));
  const related = [];
  const names = new Map(memories.map((m) => [m.slug, m.topic || m.slug]));
  const relatedSeen = new Set(hitIds);
  for (const link of (useCode && loadGraphData(targetRoot)?.links) || []) {
    for (const [from, to] of [[link.source, link.target], [link.target, link.source]]) {
      if (hitIds.has(from) && names.has(to) && !relatedSeen.has(to)) {
        relatedSeen.add(to);
        related.push({ slug: to, name: names.get(to) });
      }
    }
  }

  const loaded = [];
  let spent = 0;
  const suspects = require("./dream").readReport(targetRoot)?.suspect || {};
  const pushMemory = (doc, cap, score, matched) => {
    const fitted = retrieval.fitMemory(doc, concepts, cap, options.priority);
    const gone = (suspects[doc.memory.slug] || []).filter((name) => fitted.content.includes(name));
    if (gone.length) fitted.content += `\n[No longer in the code: ${gone.slice(0, 5).join(", ")}. Check before relying on those lines, and fix them.]`;
    const tokens = retrieval.estimateTokens(fitted.content);
    loaded.push({
      slug: doc.memory.slug,
      topic: doc.memory.topic,
      file: doc.memory.absFile,
      path: doc.memory.file,
      score: Math.round(score * 100) / 100,
      matched,
      tokens,
      content: fitted.content,
      truncated: fitted.truncated,
      omittedSections: fitted.omittedSections,
    });
    spent += tokens;
  };

  // Budget share follows relevance; unused share flows to the next hit.
  let remainingScore = hits.reduce((sum, hit) => sum + hit.score, 0);
  for (const hit of hits) {
    const remaining = budget - spent;
    if (remaining <= 0) break;
    const cap = Math.max(1, Math.floor((remaining * hit.score) / remainingScore));
    remainingScore -= hit.score;
    pushMemory(hit.doc, cap, hit.score, hit.matched);
  }

  if (mode === "dfs") {
    for (const rel of related) {
      const remaining = budget - spent;
      if (remaining < 40) break;
      const memory = memories.find((m) => m.slug === rel.slug);
      pushMemory(retrieval.buildDoc(memory, readContent(memory)), remaining, 0, []);
    }
  }
  const loadedIds = new Set(loaded.map((m) => m.slug));

  // Leftover budget: the code those memories talk about, never symbols of unrelated resources.
  let fragments = [];
  if (useCode && budget - spent >= MIN_CODE_BUDGET) {
    const about = hits.map((hit) => hit.doc.memory);
    const atom = queryCode(targetRoot, question, { budget: budget - spent, limit: 2, expand: false,
      scope: { resources: about.flatMap((m) => [m.slug, ...m.resources]), paths: about.flatMap((m) => m.paths) } });
    fragments = (atom?.hits || []).map((hit) => atomicMemory(targetRoot, hit));
    spent += atom?.tokensUsed || 0;
  }

  const result = {
    ok: true,
    graphStale,
    mode,
    expanded: [...hitIds, ...related.map((r) => r.slug)],
    startNodes: [...hitIds],
    memories: [...loaded, ...fragments],
    ...(fragments.length ? { fragments } : {}),
    related: related.filter((r) => !loadedIds.has(r.slug)).slice(0, 8),
    tokensUsed: spent,
    budget,
  };
  appendMetric(targetRoot, {
    event: "query",
    mode,
    tokensUsed: spent,
    memories: loaded.length,
    ...(fragments.length ? { fragments: fragments.length } : {}),
  });
  return result;
}

function gatesPath(targetRoot) {
  return writeLocal(targetRoot, "gates");
}

function legacyGatesPath(targetRoot) {
  return path.join(path.resolve(targetRoot), LEGACY_GATES_REL);
}

function migrateLegacyGates(targetRoot) {
  const next = gatesPath(targetRoot);
  const fromRoot = path.join(fxmindDir(targetRoot), GATES_FILE);
  const fromRepo = legacyGatesPath(targetRoot);

  if (fs.existsSync(next)) {
    if (fs.existsSync(fromRepo)) {
      fs.unlinkSync(fromRepo);
    }
    return false;
  }

  const source = fs.existsSync(fromRoot) && fromRoot !== next
    ? fromRoot
    : fs.existsSync(fromRepo)
      ? fromRepo
      : null;
  if (!source) {
    return false;
  }

  fs.mkdirSync(path.dirname(next), { recursive: true });
  fs.copyFileSync(source, next);
  fs.unlinkSync(source);
  if (source !== fromRepo && fs.existsSync(fromRepo)) {
    fs.unlinkSync(fromRepo);
  }
  return true;
}

function gateStatus(targetRoot, extra = {}) {
  migrateLegacyGates(targetRoot);
  return taskSessions.getSessionStatus(targetRoot, extra);
}

const USER_REPLY_STYLE =
  "Reply to the user short and direct. Lead with the outcome. No long explanations, tables, or gate ceremony in chat.";

function withUserReply(data, gate) {
  if (!data || data.error) return data;
  const letter = String(gate || "START").toUpperCase();
  if (letter === "START" || letter === "0" || letter === "A") {
    return { ...data, userReply: USER_REPLY_STYLE };
  }
  return data;
}

function startTask(targetRoot, extra = {}) {
  migrateLegacyGates(targetRoot);
  try {
    ensureProjectGitignore(targetRoot);
  } catch {
    // gitignore heal is best-effort
  }
  const playbooks = require("./lib/playbooks");
  let kind = playbooks.normalizeKind(extra.kind);
  let playbookId = null;
  let playbookAuto = false;
  let playbookWarning = "";
  if (extra.playbook) {
    const playbook = playbooks.getPlaybook(targetRoot, extra.playbook);
    if (!playbook) {
      playbookWarning = `Playbook not found: ${extra.playbook}`;
    } else {
      const resolved = playbooks.resolveSteps(targetRoot, playbook);
      playbookId = playbook.id;
      kind = kind || playbook.kind;
      if (resolved.stale) playbookWarning = `Playbook ${playbook.id} is stale: ${resolved.problems.join("; ")}`;
      else playbookAuto = playbook.status === "verified";
    }
  }
  const data = taskSessions.startSession(targetRoot, {
    note: extra.note || "",
    trivial: Boolean(extra.trivial),
    ui: Boolean(extra.ui),
    autoStarted: Boolean(extra.autoStarted),
    sessionId: extra.sessionId,
    conversationId: extra.conversationId,
    kind,
    playbook: playbookId,
    playbookAuto,
  });
  appendMetric(targetRoot, {
    event: "task_start",
    sessionId: data.sessionId,
    autoStarted: data.autoStarted,
    trivial: data.trivial,
    kind,
    playbook: playbookId,
  });
  return withUserReply(playbookWarning ? { ...data, playbookWarning } : data, "START");
}

function recordGate(targetRoot, gate, value = true, extra = {}) {
  migrateLegacyGates(targetRoot);
  const letter = String(gate || "").toUpperCase();

  if (letter === "START" || letter === "0") {
    return startTask(targetRoot, {
      note: extra.note || "",
      autoStarted: false,
      trivial: Boolean(extra.trivial),
      ui: Boolean(extra.ui),
      kind: extra.kind,
      playbook: extra.playbook,
      sessionId: extra.sessionId,
      conversationId: extra.conversationId,
    });
  }

  if (!["A", "B", "V", "C"].includes(letter)) {
    throw new Error(`Invalid gate: ${gate || "(missing)"} (use START, A, B or C)`);
  }

  const data = taskSessions.recordSessionGate(targetRoot, letter, value, {
    sessionId: extra.sessionId,
    note: extra.note,
    evidence: extra.evidence,
    conversationId: extra.conversationId,
  });
  if (data && data.error === "multiple_active_sessions") {
    return data;
  }
  appendMetric(targetRoot, {
    event: "gate_record",
    gate: letter,
    complete: Boolean(value),
    taskActive: data.taskActive,
    sessionId: data.sessionId,
  });
  if (letter === "C" && value && data.playbook) {
    // Closing C alone proves nothing (there is no review gate any more): a draft
    // is promoted only when the agent states the playbook's Verify checks passed
    // and every file/anchor still resolves after the edit.
    let promoted = false;
    let promotion = "not_requested";
    if (extra.playbookVerified === true) {
      try {
        const playbooks = require("./lib/playbooks");
        const playbook = playbooks.getPlaybook(targetRoot, data.playbook);
        if (!playbook) promotion = "playbook_not_found";
        else if (!playbooks.checkPlaybook(targetRoot, playbook).ok) promotion = "playbook_check_failed";
        else {
          promoted = playbooks.markVerified(targetRoot, data.playbook);
          promotion = promoted ? "promoted" : "already_verified";
        }
      } catch {
        // promotion is best-effort; the task itself is already complete
        promotion = "error";
      }
    }
    appendMetric(targetRoot, { event: "playbook_done", sessionId: data.sessionId, playbook: data.playbook, promoted, promotion });
    return withUserReply({ ...data, playbookPromotion: promotion }, letter);
  }
  return withUserReply(data, letter);
}

/** What a gate caller (MCP or `fxmind gate`) gets back; a completed Gate C also runs the learning check. */
function gateResult(targetRoot, gate, data) {
  if (data?.error === "multiple_active_sessions") {
    return data;
  }
  if (gate === "C" && data?.gates?.C?.complete) {
    let learning;
    try { learning = require("./lib/learning").afterGate(targetRoot, data); }
    catch { learning = { status: "skipped", reason: "learning_check_failed" }; } // never fails a recorded Gate C
    appendMetric(targetRoot, { event: "learning_check", status: learning.status, reason: learning.reason || null });
    return { ok: true, ...data, learning };
  }
  return { ok: true, ...data };
}

function claimPaths(targetRoot, paths, extra = {}) {
  return taskSessions.claimPaths(targetRoot, paths, extra);
}

function releasePaths(targetRoot, paths, extra = {}) {
  return taskSessions.releasePaths(targetRoot, paths, extra);
}

function sessionStatus(targetRoot) {
  return taskSessions.listSessionsStatus(targetRoot);
}

function resetGates(targetRoot) {
  migrateLegacyGates(targetRoot);
  return taskSessions.resetSessions(targetRoot);
}

module.exports = {
  SCHEMA_VERSION,
  GATES_FILE,
  GATES_REL,
  LEGACY_GATES_REL,
  MEMORY_INDEX_FILE,
  METRICS_FILE,
  PROJECT_GITIGNORE_LINES,
  fxmindDir,
  memoryDir,
  parseFrontmatter,
  listMemories,
  validateMemory,
  validateMemories,
  findMemoryDuplicates,
  buildMemoryIndex,
  writeMemoryIndex,
  loadMemoryIndex,
  driftCheck,
  buildGraph,
  queryGraph,
  loadGraphData,
  isGraphStale,
  ensureGraphFresh,
  gateStatus,
  startTask,
  recordGate,
  gateResult,
  USER_REPLY_STYLE,
  claimPaths,
  releasePaths,
  sessionStatus,
  resetGates,
  taskSessions,
  withFileLock,
  withFileLockAsync: require("./lib/fs-lock").withFileLockAsync,
  appendMetric,
  ensureProjectGitignore,
  CORRECTION_CATEGORIES,
  CORRECTIONS_DIR,
  correctionsDir,
  ensureCorrectionsDir,
  listCorrections,
  recordCorrection,
  promoteCorrection,
  makeRule,
  exportCorrections,
  rebuildCorrectionsIndex,
};
