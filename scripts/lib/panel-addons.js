"use strict";
/** The panel's Addons page: list, add (seeing first what it brings and runs), turn on, fill in, test, remove, create. */
const fs = require("node:fs");
const path = require("node:path");
const addons = require("../addons");

const listing = (root) => ({ ok: true, ready: fs.existsSync(path.join(root, ".fxmind")), addons: addons.describe(root) });

/** Answers { status, body } for /api/projects/<id>/addons[/<addon>[/test]]. */
async function handle(root, method, id, action, body = {}) {
  try {
    if (!id && method === "GET") return { status: 200, body: listing(root) };
    if (!id && method === "POST") {
      const source = String(body.source || "").trim();
      if (!source) return { status: 400, body: { error: "Informe owner/repo, um endereço git ou uma pasta." } };
      const options = { cwd: root, ref: body.ref || undefined, path: body.path || undefined };
      if (body.preview) return { status: 200, body: { ok: true, preview: addons.previewAddon(source, options) } };
      const addon = addons.addAddon(source, { ...options, force: body.force === true });
      if (fs.existsSync(path.join(root, ".fxmind"))) addons.setAddon(root, addon.id, true);
      return { status: 201, body: { ...listing(root), id: addon.id } };
    }
    if (id && action === "test" && method === "POST") {
      return { status: 200, body: { ok: true, results: await require("./addon-mcp").testAddon(root, id) } };
    }
    if (id && !action && method === "PUT") {
      if (body.env && typeof body.env === "object") addons.setAddonEnv(id, body.env);
      if (typeof body.active === "boolean") addons.setAddon(root, id, body.active);
      return { status: 200, body: listing(root) };
    }
    if (id && !action && method === "DELETE") {
      if (addons.projectAddons(root).some((a) => a.id === id)) addons.setAddon(root, id, false);
      if (addons.getAddon(id)) addons.removeAddon(id);
      return { status: 200, body: listing(root) };
    }
    return { status: 405, body: { error: "method not allowed" } };
  } catch (error) {
    return { status: error.code === "exists" ? 409 : 400, body: { error: error.message, ...(error.code ? { code: error.code } : {}) } };
  }
}

module.exports = { handle };
