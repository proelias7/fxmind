"use strict";
/**
 * Work whose lessons were not saved yet. Every code edit is noted in .fxmind/state/learn-pending.json by the edit
 * hook; `fxmind_learn` clears it. What stays there is brought up at Gate C and, when the task ended without it, once
 * on the next prompt. No git needed: edits committed before the task was closed, and edits inside submodules, count.
 *
 * Copied beside the hooks: no dependencies outside node.
 */
const fs = require("fs");
const path = require("path");

const MAX_FILES = 40;
const REMIND_AFTER_MS = 60 * 60 * 1000;
const FORGET_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
const CODE = /\.(lua|js|jsx|mjs|cjs|ts|tsx|vue|svelte|py|sql|go|rs|php|cs|java|kt|css|scss|html|json|cfg|meta|yml|yaml)$/i;
const NOT_CODE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$|(^|\/)(node_modules|dist|build|coverage)\//;

function pendingPath(root) {
  return path.join(path.resolve(root), ".fxmind", "state", "learn-pending.json");
}

function readPending(root) {
  try {
    const data = JSON.parse(fs.readFileSync(pendingPath(root), "utf8"));
    const fresh = Object.entries(data.files || {}).filter(([, at]) => Date.now() - Date.parse(at) < FORGET_AFTER_MS);
    return { files: Object.fromEntries(fresh), remindedAt: data.remindedAt || null, reminded: data.reminded || [] };
  } catch {
    return { files: {}, remindedAt: null, reminded: [] };
  }
}

function writePending(root, data) {
  const file = pendingPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function countsAsCode(rel) {
  return CODE.test(rel) && !NOT_CODE.test(rel);
}

/** Notes an edited file (project-relative path). Best effort: never throws. */
function notePending(root, rel) {
  try {
    if (!countsAsCode(rel) || !fs.existsSync(path.join(root, ".fxmind"))) return false;
    const data = readPending(root);
    data.files[rel] = new Date().toISOString();
    const newest = Object.entries(data.files).sort((a, b) => b[1].localeCompare(a[1])).slice(0, MAX_FILES);
    writePending(root, { ...data, files: Object.fromEntries(newest) });
    return true;
  } catch {
    return false;
  }
}

function clearPending(root) {
  try { fs.rmSync(pendingPath(root), { force: true }); } catch { /* nothing pending */ }
}

/** Files of the pending work not brought up yet; marks them as brought up. Empty when a reminder is not due. */
function takeReminder(root, now = Date.now()) {
  const data = readPending(root);
  const files = Object.keys(data.files);
  const fresh = files.filter((file) => !data.reminded.includes(file));
  if (!fresh.length || (data.remindedAt && now - Date.parse(data.remindedAt) < REMIND_AFTER_MS)) return [];
  try {
    writePending(root, { ...data, remindedAt: new Date(now).toISOString(), reminded: files });
  } catch {
    return []; // cannot remember it was said: saying it on every prompt would be worse
  }
  return fresh;
}

module.exports = { pendingPath, readPending, notePending, clearPending, takeReminder, countsAsCode };
