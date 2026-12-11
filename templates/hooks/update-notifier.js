#!/usr/bin/env node
/**
 * fxmind update-notifier — Cursor sessionStart hook.
 * Starts the automatic update in the background when a newer fxmind is out,
 * and tells the agent the outcome of the last automatic update once.
 * With auto-update off ("autoUpdate": false / FXMIND_NO_AUTO_UPDATE=1) it only
 * suggests updating, as before. Fail-open: any error → empty JSON.
 */
const { checkForUpdate, buildAgentContext } = require("./lib/update-check.js");

function respond(payload) {
  process.stdout.write(JSON.stringify(payload));
  process.exit(0);
}

async function main() {
  try {
    const projectRoot = process.env.CURSOR_PROJECT_DIR || process.cwd();
    const lines = [];
    try {
      const auto = require("./lib/auto-update.js");
      const notice = auto.takeNotice();
      if (notice) lines.push("fxmind: " + notice);
      const started = await auto.maybeAutoUpdate({ projectRoot });
      if (started.started) {
        lines.push(`fxmind: atualizando automaticamente em segundo plano (${started.plan.from} → ${started.plan.to}). Não precisa perguntar ao usuário; só avise em uma linha se for relevante.`);
        respond({ additional_context: lines.join("\n") });
      }
      if (started.reason !== "opt-out" && started.reason !== "env" && started.reason !== "no-global-install") {
        // Auto-update owns this case (up to date, running or retrying later).
        respond(lines.length ? { additional_context: lines.join("\n") } : {});
      }
    } catch { /* fall back to the plain notifier */ }
    const result = await checkForUpdate({ projectRoot, markNotified: true });
    const context = buildAgentContext(result);
    if (context) lines.push(context);
    respond(lines.length ? { additional_context: lines.join("\n") } : {});
  } catch {
    respond({});
  }
}

main();
