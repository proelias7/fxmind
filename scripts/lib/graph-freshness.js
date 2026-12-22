/**
 * Knowledge graph staleness — compare knowledge-graph.json mtime vs memory sources.
 */
const fs = require("fs");
const path = require("path");

const { resolveDataRoot, resolveMemoryDir } = require("../global-store");
const { resolveLocal, resolveInDataRoot } = require("./layout");

function graphJsonPath(projectRoot) {
  return resolveInDataRoot(resolveDataRoot(projectRoot), "graphJson");
}

function memoryIndexJsonPath(projectRoot) {
  return resolveInDataRoot(resolveDataRoot(projectRoot), "memoryIndexJson");
}

function currentMemorySlugs(projectRoot) {
  const memoryDir = resolveMemoryDir(projectRoot);
  if (!fs.existsSync(memoryDir)) return [];
  return fs
    .readdirSync(memoryDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== "_index.md")
    .map((entry) => entry.name.replace(/\.md$/i, "").toLowerCase())
    .sort();
}

/**
 * Memories added, removed or restored with an old mtime (git checkout, copy,
 * backup) are invisible to an mtime check: compare the set of slugs the
 * memory index lists with the files on disk.
 */
function memorySetChanged(projectRoot) {
  const resolved = path.resolve(projectRoot);
  const indexPath = memoryIndexJsonPath(resolved);
  if (!indexPath || !fs.existsSync(indexPath)) return true;
  try {
    const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const indexed = (Array.isArray(index?.memories) ? index.memories : [])
      .map((memory) => String(memory.slug || "").toLowerCase())
      .sort();
    const current = currentMemorySlugs(resolved);
    return indexed.length !== current.length || indexed.some((slug, i) => slug !== current[i]);
  } catch {
    return true;
  }
}

function isGraphStale(projectRoot) {
  const resolved = path.resolve(projectRoot);
  const jsonPath = graphJsonPath(resolved);
  if (!fs.existsSync(jsonPath)) {
    return true;
  }
  if (memorySetChanged(resolved)) return true;

  const graphMtime = fs.statSync(jsonPath).mtimeMs;
  const atomicPath = path.join(resolveDataRoot(resolved), "graph", "atomic-index.json");
  if (fs.existsSync(atomicPath) && fs.statSync(atomicPath).mtimeMs > graphMtime) return true;
  // Learned facts arrive through git pulls, branch switches and other agents too.
  const atoms = require("./atomic-memory");
  const factsPath = atoms.manualPath(resolved);
  if (fs.existsSync(factsPath) && fs.statSync(factsPath).mtimeMs > graphMtime) return true;
  if (fs.existsSync(path.join(resolveDataRoot(resolved), "graph", "manual-atoms.json"))) return true;
  const memoryDir = resolveMemoryDir(resolved);

  if (fs.existsSync(memoryDir)) {
    for (const entry of fs.readdirSync(memoryDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === "_index.md") {
        continue;
      }
      const filePath = path.join(memoryDir, entry.name);
      // ">=": an edit in the same clock tick as the build may not be in it.
      if (fs.statSync(filePath).mtimeMs >= graphMtime) {
        return true;
      }
    }
  }

  const catalogPath = resolveLocal(resolved, "topicCatalog");
  if (fs.existsSync(catalogPath) && fs.statSync(catalogPath).mtimeMs > graphMtime) {
    return true;
  }

  return false;
}

const DEBOUNCE_MS = 10 * 60 * 1000;

function graphNoAuto() {
  const value = process.env.FXMIND_GRAPH_NO_AUTO;
  return Boolean(value && value !== "0" && String(value).toLowerCase() !== "false");
}

function shouldDebounceRebuild(projectRoot, options = {}) {
  if (options.force) return false;
  if (graphNoAuto()) return true;
  // A memory that appeared or disappeared is never worth waiting 10 min for.
  if (memorySetChanged(projectRoot)) return false;
  const jsonPath = graphJsonPath(projectRoot);
  if (!fs.existsSync(jsonPath)) return false;
  const graphMtime = fs.statSync(jsonPath).mtimeMs;
  return Date.now() - graphMtime < DEBOUNCE_MS;
}

function ensureGraphFresh(projectRoot, options = {}) {
  if (!isGraphStale(projectRoot)) {
    return { stale: false, rebuilt: false };
  }
  if (shouldDebounceRebuild(projectRoot, options)) {
    return { stale: true, rebuilt: false, debounced: true };
  }

  const { buildGraphData, writeGraph } = require("../build-graph");
  require("./atomic-memory").buildAtomic(projectRoot);
  const updateHtml = options.updateHtml === true;
  const useCache = options.useCache !== false;
  const data = buildGraphData(projectRoot, { useCache });
  const paths = writeGraph(projectRoot, data, { updateHtml });

  return { stale: true, rebuilt: true, paths, counts: data.meta?.counts };
}

function scheduleGraphRebuildBackground(projectRoot, options = {}) {
  if (graphNoAuto()) return;
  const resolved = path.resolve(projectRoot);
  setImmediate(() => {
    try {
      // The project may be gone (or never set up) by the time this runs.
      if (!fs.existsSync(path.join(resolved, ".fxmind"))) return;
      if (!isGraphStale(resolved)) return;
      ensureGraphFresh(resolved, {
        updateHtml: false,
        useCache: true,
        ...options,
      });
    } catch {
      /* fail-open */
    }
  });
}

module.exports = {
  graphJsonPath,
  isGraphStale,
  memorySetChanged,
  ensureGraphFresh,
  shouldDebounceRebuild,
  scheduleGraphRebuildBackground,
  DEBOUNCE_MS,
};
