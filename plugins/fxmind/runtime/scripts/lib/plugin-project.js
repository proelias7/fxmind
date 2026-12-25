"use strict";
/**
 * Which project a plugin host means. Shared by the MCP launchers and the hooks; no dependencies, because it runs
 * before the plugin's runtime is ready.
 */
const fs = require("node:fs");
const path = require("node:path");

/** fxmind is installed here, or its shared part came with the clone (the rest is put back by `fxmind restore`). */
const isProject = (dir) => ["packs.json", "project.json", "memory"].some((name) => fs.existsSync(path.join(dir, ".fxmind", name)));

/** The project a folder is in, or null. */
function projectAbove(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (isProject(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Cloud sessions open in the folder that holds the clones: the projects one level below. */
function projectsBelow(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules")
      .map((e) => path.join(path.resolve(dir), e.name)).filter(isProject);
  } catch { return []; }
}

/** The project for `start`: the one it is in, else the only one below it. */
function findProject(start) {
  const above = projectAbove(start);
  if (above) return above;
  const below = projectsBelow(start);
  return below.length === 1 ? below[0] : null;
}

module.exports = { isProject, projectAbove, projectsBelow, findProject };
