"use strict";

/**
 * Optional Jev (TypeSafe AI) decision layer.
 * Never called unless explicitly enabled and configured. The existing
 * deterministic FxMind rules always remain the fallback.
 *
 * API key is read server-side from the environment or fxmind/.env.
 * Do not send source code, memory bodies, paths, or credentials to Jev.
 */
const path = require("path");
const { readProjectEnv } = require("./project-env");
const { GLOBAL_ROOT } = require("../global-store");

const PACKAGE_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const KINDS = ["config", "fix", "mechanic", "create"];

function jevConfig(env = process.env, root = PACKAGE_ROOT) {
  // Configuration errors must never break ordinary tasks when Jev is optional.
  let values, local, user = {};
  try { user = readProjectEnv(GLOBAL_ROOT, {}, "jev.env"); } catch { /* optional user config */ }
  try {
    local = readProjectEnv(root, env);
    values = { ...user, ...local };
  } catch { local = env; user = {}; values = env; }
  // jev.env only ever holds a key given to fxmind for Jev, so the key alone turns it on; an explicit flag wins.
  const flag = String(values.FXMIND_JEV_ENABLED || "").trim();
  const enabled = flag ? /^(1|true|yes)$/i.test(flag) : Boolean(user.FXMIND_JEV_API_KEY || user.TYPESAFE_API_KEY);
  const toolRoutingEnabled = /^(1|true|yes)$/i.test(String(values.FXMIND_JEV_TOOL_ROUTING_ENABLED || ""));
  const apiKey = String(env.FXMIND_JEV_API_KEY || env.TYPESAFE_API_KEY
    || local.FXMIND_JEV_API_KEY || local.TYPESAFE_API_KEY
    || user.FXMIND_JEV_API_KEY || user.TYPESAFE_API_KEY || "").trim();
  const parsedConfidence = Number(values.FXMIND_JEV_MIN_CONFIDENCE);
  const minConfidence = Number.isFinite(parsedConfidence) && parsedConfidence >= 0 && parsedConfidence <= 1
    ? parsedConfidence : 0.75;
  const parsedTimeout = Number(values.FXMIND_JEV_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout >= 200 && parsedTimeout <= 10000
    ? parsedTimeout : 2500;
  return { enabled, toolRoutingEnabled, apiKey, minConfidence, timeoutMs, model: "jev-latest" };
}

function jevStatus(env = process.env, root = PACKAGE_ROOT) {
  const { enabled, toolRoutingEnabled, apiKey, minConfidence, timeoutMs, model } = jevConfig(env, root);
  return { enabled, toolRoutingEnabled, configured: Boolean(apiKey), active: enabled && Boolean(apiKey), minConfidence, timeoutMs, model };
}

async function systemOne(state, questions, options = {}) {
  const config = options.config || jevConfig(options.env, options.root);
  if (!config.enabled || !config.apiKey) return null;
  // A short timeout avoids blocking the normal FxMind routing on network issues.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs || 2500);
  try {
    const transport = options.fetch || fetch;
    const response = await transport(DEFAULT_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: config.model || "jev-latest", state, questions }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data && typeof data.answers === "object" ? data.answers : null;
  } catch {
    // Fail open; requests and responses may contain user text, never log them.
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

const INTENT_QUESTION = {
  type: "choice",
  instructions: "Classify the user's primary software-development request. Choose only the closest action type. Do not execute the request. Prefer unknown for pure questions, investigations, reviews or ambiguous requests without an implementation action.",
  criteria: {
    config: "Register or configure an existing item, asset, permission, value or setting; no new behavior.",
    fix: "Repair an existing defect or incorrect behavior.",
    mechanic: "Modify or refactor existing software behavior or a workflow.",
    create: "Create a new application, feature, resource or subsystem.",
    unknown: "Question, analysis-only, research, planning, or insufficient information.",
  },
};

/** Only ambiguous local results are sent to Jev. A high-confidence local
 * classification avoids a remote request and preserves predictable routing. */
async function refineTaskKind(prompt, local, options = {}) {
  const original = local && typeof local === "object" ? local : { kind: null, confidence: "none", scores: {} };
  if (original.confidence === "high" || !String(prompt || "").trim()) return original;
  const config = options.config || jevConfig(options.env, options.root);
  if (!config.enabled || !config.apiKey) return original;
  // Never forward large prompts or file contents. Full project context stays local.
  const request = String(prompt).trim().slice(0, 900);
  const answers = await systemOne({ userRequest: request }, { taskKind: INTENT_QUESTION }, { ...options, config });
  const result = answers?.taskKind;
  if (!result || !Object.hasOwn(result, "choice")) return original;
  const kind = result.choice;
  const confidence = Number(result.confidence);
  if (!Number.isFinite(confidence) || confidence < config.minConfidence || confidence > 1) return original;
  if (kind !== "unknown" && !KINDS.includes(kind)) return original;
  return {
    ...original,
    kind: kind === "unknown" ? null : kind,
    confidence: "high",
    source: "jev",
    jevConfidence: confidence,
  };
}

module.exports = { jevConfig, jevStatus, systemOne, refineTaskKind };
