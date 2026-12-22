# fxmind

One shared memory for every AI agent on your project. fxmind keeps the facts your agents learn in `.fxmind/memory/`, inside your repository, so every agent and teammate reuses them instead of learning the project from scratch. It also brings knowledge packs for your stack (Web and FiveM), short quality gates before a task counts as done, and a Claude Code mod with an automatic reasoning-effort bar, a prompt refiner, a cache countdown and a handoff button.

Website: https://proelias7.github.io/fxmind/ · Source and full docs: https://github.com/proelias7/fxmind

## What is in this plugin

| Part | What it does | Where it works |
|---|---|---|
| Skills `fxmind` and `fxmind-setup` | The fxmind workflow (memory, packs, gates) and the project installer | Chat, Cowork, Claude Code |
| Command `/fxmind:effort` | Settings and actions of the mod | Claude Code |
| Mod (`hooks/hooks.json` → `hooks/register.tsx`, `hooks/effort.tsx`) | Effort bar, prompt refiner, cache timer, handoff, agents panel | Claude Code |
| Command hooks (`claude-hooks.json` → `scripts/plugin-hook.js`) | Prepares the runtime, preloads project memory, enforces task gates, flags memory drift | Claude Code |
| MCP server `fxmind` (`scripts/plugin-mcp.js`) | The memory and project tools (`fxmind_query`, `fxmind_list_memories`, …) | Claude Code and Cowork (local, not claude.ai) |
| CLI `bin/fxmind` | The `fxmind` command in Claude Code's shell | Claude Code |

## Getting started

In Claude Code you can also install it from this repository's marketplace:

```text
/plugin install fxmind --marketplace proelias7/fxmind
```

1. Install the plugin, then ask Claude: *"set up fxmind in this project"*. The `fxmind-setup` skill writes `.fxmind/` in your project. Node.js 20.9 or later is needed.
2. Run `/fxmind init` to let the agent read the main modules and save verified facts.
3. Commit `.fxmind/` so the memory travels with your code.

## What the plugin runs

- **Bundled runtime.** The fxmind runtime ships inside the plugin, in `runtime/`, as readable source. On the first session (`SessionStart` hook) `scripts/runtime.js` copies it into the plugin's data folder (`~/.fxmind/plugin-data`) and runs `npm ci --omit=dev` there (or `npm install --omit=dev` without a lockfile) to fetch its npm dependencies from registry.npmjs.org. Nothing is installed globally.
- **Command hooks**, all `node scripts/plugin-hook.js <step>`:
  - `SessionStart` (`setup`): prepares the runtime as above.
  - `UserPromptSubmit` (`prompt`): adds a short summary of the project's fxmind memory to the prompt's context.
  - `PreToolUse` / `PostToolUse` on `Edit|Write|MultiEdit|NotebookEdit` (`pre`, `post`): checks the open task's gates and notes when an edited file is described by a memory that may now be stale. They never change the edit.
- **MCP server:** `node scripts/plugin-mcp.js`, a local stdio server that serves the runtime's tools for projects that have `.fxmind/`.
- **The mod** (Claude Code only) does the following, and only for the purpose given:
  - **Slash commands it runs:** `/model` (when Auto picks a cheaper model, setting `modelAuto` on, off by default), `/compact` (the Compact button, or a cold-cache prompt with `coldPrompt: compact`), `/clear` (after a handoff, and before a refined prompt with `refineClear: on`), the handoff skill you set in `handoffSkill`, and `/reload-plugins` after you press Update.
  - **Prompts it submits:** the refined prompt the refiner wrote from your own answers (setting `refine`), the handoff text written from the current chat, and with `projectSetup: auto` a one-line request to install fxmind in a repository that has none. Each is shown in the chat as your message.
  - **Session start:** on `SessionStart` it only records when the session started (for the cache countdown) and passes the event on unchanged. It never sets a first message and takes no permission decision.
  - **Compaction:** with `compactWith: haiku` it hooks `session.compact` so Haiku writes the summary; otherwise Claude Code's own compaction runs.
  - **Programs it starts:** `git` (to check `github.com/proelias7/fxmind` for a newer version, in `~/.claude/plugins/data/fxmind-effort-release-check`, and to fast-forward a local clone of this repository on `main` when you press Update), `claude plugin ...` (to update this plugin, only after you press Update) and the bundled `fxmind` CLI (setup and stats).
  - **Settings it writes:** only its own `fxmind.*` plugin options, through Claude Code's settings call, when you change them in `/fxmind:effort`. It never changes the permission mode.
  - **Files it writes:** its state under `~/.fxmind/` and, when `FXMIND_EFFORT_LOG` is set, a debug log at that path.
  - **Environment variables it reads:** `HOME`/`USERPROFILE`/`APPDATA` (to find these folders), `TYPESAFE_API_KEY` and `JEV_URL` (only for the optional Jev judge below) and `FXMIND_EFFORT_*` debug switches.

## Data and network use

fxmind keeps its data on your machine and in your repository. Below is every place it reaches out, and when.

- **Your project files:** the MCP server, the hooks and the mod read and write only inside `.fxmind/` in the project, plus `~/.fxmind/` for global settings.
- **Claude (Haiku):** the effort judge, the refiner and the handoff ask a Claude model through your own Claude Code login. No other key is used.
- **npm registry:** the first run fetches the runtime's dependencies from registry.npmjs.org.
- **GitHub:** the update check reads `plugins/fxmind/.claude-plugin/plugin.json` from `github.com/proelias7/fxmind` with git. Updating runs only after you press the button.
- **Jev on TypeSafe (optional, off by default):** nothing goes to TypeSafe unless you set `judge` to `jev` or `auto` and give a TypeSafe API key (the `typesafeKey` option, `TYPESAFE_API_KEY`, or `~/.fxmind/jev.env`). Then:
  - the mod sends `https://api.typesafe.ai` (or `JEV_URL` if you set it) the next message (first 4,000 characters), the end of the recent conversation (your last message, up to 400 characters, and the end of Claude's last reply, up to 2,000), and the current model and effort, to pick the effort;
  - the MCP server, only with `FXMIND_JEV_ENABLED` set, sends the task text (up to 900 characters) to classify the task and, with `FXMIND_JEV_MEMORY_ENABLED` also set, up to three memory topic names (never the memory body or source code) to rank them.
- **Services you configure:** MCP tools for MySQL, S3-compatible storage or a local FiveM server's RCON connect only to the hosts you put in your project's configuration.

No telemetry or analytics is collected or sent anywhere.

## License

MIT. The effort bar started from [effortless](https://github.com/HeyCubit/effortless) by HeyCubit, also MIT (see `LICENSE-effortless`).
