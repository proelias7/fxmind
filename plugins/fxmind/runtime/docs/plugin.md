# FXMIND Agent Plugin

This repository packages the existing FXMIND skill and MCP for the portable [Agent Plugins 1.0](https://agent-plugins.org/) format (Codex/Cursor), plus Claude Code compatibility. It does not replace the FXMIND engine or installer.

## Included

- `plugin.json` and `mcp.json` — portable manifest and MCP.
- `skills/fxmind/SKILL.md` — same contract as `templates/skills/fxmind/SKILL.md`.
- `skills/fxmind-setup/SKILL.md` — setup and verification.
- `.claude-plugin/plugin.json` and `.mcp.json` — Claude Code adapter.
- `.cursor-plugin/plugin.json` — Cursor adapter with `${CURSOR_PLUGIN_ROOT}` support (Cursor does not currently expand portable `${PLUGIN_ROOT}`).
- `scripts/plugin-mcp.js` — launcher that refuses to run in the plugin folder.

## Installation (marketplace)

This repository is also a plugin marketplace. `plugins/fxmind/` is the bundle it serves, and for Claude Code it is **the only install needed**: skills, the Claude Code mod, the fxmind MCP server, the `fxmind` CLI and the project hooks. No `npm install -g`, no `fxmind` entry in a project's `.mcp.json`, no hook in `settings.json`.

- `runtime/` — a copy of the fxmind runtime (`scripts/`, `templates/`, `packs/`, `skills/`, `web/`), made by `npm run build:plugin` and checked by `scripts/plugin.test.js`. Rebuild it after any runtime change and before each release.
- `scripts/runtime.js` — on first use copies `runtime/` to `~/.fxmind/plugin-data/runtime/<version>-<hash>` (or `FXMIND_PLUGIN_DATA`) and runs `npm ci` there (needs `registry.npmjs.org`, a few seconds). Later sessions start at once.
- `.mcp.json` + `scripts/plugin-mcp.js` — the MCP server, from that runtime.
- `claude-hooks.json` (named in `.claude-plugin/plugin.json`) + `scripts/plugin-hook.js` — `SessionStart` prepares the runtime; `UserPromptSubmit` preloads memory; `PreToolUse`/`PostToolUse` on edits run the task gates and memory drift.
- `cli/fxmind` — the CLI, put on the Bash tool's PATH by the SessionStart hook (not `bin/`: account plugins refuse it) (`fxmind --project --agent claude -y`, `fxmind context`, `fxmind graph`...). Run from the plugin, the installer writes no Claude MCP entry and no Claude hooks into the project.

Nothing runs twice during a migration: the plugin's MCP stands down (lists no tools) while the project's `.mcp.json` registers `fxmind` on a local machine, and its hooks stand down while the project or `~/.claude/settings.json` still has fxmind's hooks. To move a machine to the plugin only: remove `fxmind` from the project's `.mcp.json`, remove fxmind's hooks from `settings.json`, then `npm rm -g fxmind`. `FXMIND_PLUGIN_MCP=1` / `FXMIND_PLUGIN_HOOKS=1` force the plugin's server / hooks.

The plugin's MCP does serve when that `.mcp.json` entry runs `node` on an absolute script path that no longer exists, after expanding `${VAR}` and `${VAR:-default}` (left after `npm rm -g fxmind`). Opened in a subfolder of a project (`CLAUDE_PROJECT_DIR`), it uses that project; an explicit `FXMIND_TARGET` must name the project itself. If the MCP does not connect at all, gates can still be recorded with `fxmind gate a|b|c`; the edit hook prints the exact command.

- Claude Code: `/plugin install fxmind --marketplace proelias7/fxmind`
- Codex: `codex plugin marketplace add proelias7/fxmind`, then `codex plugin add fxmind@fxmind`

Then ask the agent to "set up fxmind in this project": the `fxmind-setup` skill runs the project installer.

### Claude Projects and cloud sessions

Threads of a Claude Project and other cloud sessions load the plugins on your claude.ai account, but not a repository's `.mcp.json` or hooks, nor anything installed only on your computer. To give them fxmind:

1. **Plugin on your account:** at [claude.ai/customize/plugins](https://claude.ai/customize/plugins), choose **Add**, add the marketplace `proelias7/fxmind` and install `fxmind`. Cloud threads load its skills, MCP, hooks and CLI; the runtime installs itself in the container on the first session (the environment must allow `registry.npmjs.org`, as the default one does). No setup script is needed (`scripts/cloud-setup.sh` is kept only for older plugin versions).
2. **Initialized repository:** the repository must have `.fxmind/` committed (run `/fxmind init` once on any machine). Cloud containers are thrown away, so memory saved in a thread persists only when it is committed and pushed.

A thread that runs on your computer through Remote Control uses that machine's own Claude Code setup instead: install fxmind there as usual and approve the project's `fxmind` MCP once in that folder.

Knowledge packs (domain skills and rules) can come from any repository: `fxmind pack add <owner/repo>`, or `/fxmind pack add` inside an agent. See [Knowledge packs](packs.md) to write and publish one.

## Installation (CLI)

Install Node.js >=20.9 and the FXMIND runtime with:

```sh
npm install -g github:proelias7/fxmind
```

Then use the client you want (repeat for multiple clients):

```sh
fxmind plugin cursor
fxmind plugin claude
fxmind plugin codex
```

- **Cursor:** copies the Agent Plugin manifest + two skills to `~/.cursor/plugins/local/fxmind`. Restart Cursor or use **Developer: Reload Window**; verify in **Customize > Plugins**.
- **Claude Code:** creates a local FXMIND marketplace under `~/.fxmind/plugin-cli/marketplace` and installs the skills-only plugin via `claude plugin marketplace` / `claude plugin install`, with user scope. Requires `claude` on PATH.
- **Codex:** registers the same local marketplace with `codex plugin marketplace add` and installs `fxmind@fxmind-local` using `codex plugin add`. Requires `codex` on PATH. Re-running is idempotent at the installed version; if the installed version differs, the CLI explicitly instructs how to reinstall (to avoid silent deletion).

All three installs intentionally bundle **skills only**, not another MCP server or global gates. They can run without an initialized project. To enable shared memory and MCP in an individual project, run `fxmind --agent cursor,claude,codex -y` from that project (or `fxmind --update -y` for an existing installation). This preserves project memory and hooks. Keep the existing **single project-level MCP registration**.

The full repository also retains the portable plugin MCP for controlled/manual installations. If using that alternative, set `FXMIND_TARGET` explicitly and disable the duplicate project-level MCP; do not commit machine-specific paths. For any client, restart the agent and verify the expected tools with a read-only `fxmind_list_memories` or `fxmind_query` call. Tool counts depend on packs and configuration.

### Explicit project selection

Portable plugin managers launch stdio servers from the plugin directory, which may not be the user's workspace. To avoid putting memory or gate state in the wrong location, the bundled launcher fails closed when it cannot resolve an initialized target project. For hosts without per-project environment injection, use FXMIND's existing project-level MCP configuration.

### Runtime and hooks

The portable/Cursor launcher at the repository root (`scripts/plugin-mcp.js`) uses dependencies from `npm ci` in the checkout or a global FXMIND runtime. The Claude Code bundle (`plugins/fxmind`) installs its own, once, into its data folder.

Cursor hooks and gates remain project-scoped through `fxmind` CLI. Global hooks could activate task gates for unrelated questions; they are intentionally not bundled by this portable plugin.

## Claude Code mod

In Claude Code the bundle also loads a hooks module (`plugins/fxmind/hooks/register.tsx`) with three parts:

- **Gate V asks first** (setting `gateV`, default `ask`): when a task reaches Gate V and needs the independent review, the band above the prompt asks whether to run it and with which installed agent (Codex, Claude Code, OpenCode…), or to skip it. The MCP server waits on that answer only while the mod's marker (`.fxmind/state/gate-v-ask.json`) is fresh and the caller is Claude Code; otherwise, or with `gateV: auto`, the review runs at once as before. A skip is recorded as the person's and still goes stale if the code changes. See `scripts/lib/gate-v-ask.js`.
- **No footer line under the prompt.** The mod once wrote one (memories, stale count, task gates); that now lives in the side panel only. The bar below is the only panel the mod draws above the prompt.
- **Prompt refiner** (`refine.tsx`, `/fxmind-refine`): a demand to build something is held back before it reaches the agent. The refiner's model reads it, asks its doubts above the prompt (answer there or in the prompt box), writes a prompt from the answers (goal, context, requirements, scope, done-when), clears the chat and sends that prompt in the demand's place. Questions, follow-ups and commands pass untouched. `/fxmind-refine <demand>` refines one on request; `/fxmind-refine auto | command | off` sets when it runs. Settings: `refine`, `refineWith` (`haiku` by default, `sonnet`, `opus` or `session`, the chat's model; it reads the demand and writes the prompt), `refineClear`, `refineSend` (send, or fill the prompt box to review first).
- **Effort bar** (`effort.tsx`, `/fxmind-effort`): the reasoning effort picked per prompt by a judge (Haiku, or Jev with the key in `~/.fxmind/jev.env`), the prompt-cache countdown, context use, Compact and Handoff, limit alerts, a progress bar, an agent panel (`/fxmind-effort agents`), settings and stats. Ported from [effortless](https://github.com/HeyCubit/effortless) (MIT, see `plugins/fxmind/LICENSE-effortless`); disable the effortless plugin itself when this one is on, or both judge every prompt. Settings (the gear) opens on cards by name only; its `fxmind` card holds the prompt refiner's options and buttons for `/fxmind init`, `memory health` and `learn`. Settings → Customize picks the language (`language`: `en` by default, or `pt-BR`; the words live in `i18n.ts`) and the theme (`theme`: `mint`, the site's green on its dark ink, by default).

Check it with `claude plugin validate plugins/fxmind` and `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude plugin test plugins/fxmind` (tests sit beside the code as `hooks/*.test.ts`), and try it with `claude --plugin-dir plugins/fxmind`.

## Development

Run `npm ci` then `npm test`. `scripts/plugin.test.js` validates manifests, skill sync, target selection and launcher behavior. Smoke-test a fresh session in Codex, Cursor and Claude before public marketplace publication. Public local-stdio plugin submission can require provider approval.

## On a claude.ai account (chats, threads and every computer you sign in on)

The same plugin can be uploaded to your claude.ai account, so it syncs to Claude Code wherever you sign in, threads
included, with the hooks, the MCP and the mod running on your computer as in the local install.

1. `npm run pack:account` builds `dist/fxmind-<version>.zip` (the plugin folder, `.claude-plugin/plugin.json` at its root).
2. On claude.ai, in the Plugins page of your settings: Add > Upload a plugin. Uploading the same name again saves a new version.
3. Remove the local install (`claude plugin uninstall fxmind@fxmind`), so only one copy loads.

An account plugin does not update from GitHub (sync only reads private repos), and the in-app Update button cannot
replace it: upload the ZIP of each release. The update banner stays away in that copy.
