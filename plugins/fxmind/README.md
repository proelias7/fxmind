# fxmind

One shared memory for every AI agent on your project. fxmind keeps the facts your agents learn in `.fxmind/memory/`, inside your repository, so every agent and teammate reuses them instead of learning the project from scratch. It also brings knowledge packs for your stack (Web and FiveM), short quality gates before a task counts as done, and a Claude Code mod with an automatic reasoning-effort bar, a prompt refiner, a cache countdown and a handoff button.

Website: https://proelias7.github.io/fxmind/ · Source and full docs: https://github.com/proelias7/fxmind

## What is in this plugin

| Part | What it does | Where it works |
|---|---|---|
| Skills `fxmind` and `fxmind-setup` | The fxmind workflow (memory, packs, gates) and the project installer | Chat, Cowork, Claude Code |
| Command `/fxmind:effort` | Settings and actions of the mod (everyday settings in the chat, the rest in the web panel) | Claude Code |
| Mod (`hooks/hooks.json` → `hooks/register.tsx`, `hooks/effort.tsx`) | Effort bar, prompt refiner, cache timer, handoff, agents panel | Claude Code |
| Command hooks (`claude-hooks.json` → `scripts/plugin-hook.js`) | Prepares the runtime, preloads project memory, enforces task gates, flags memory drift | Claude Code |
| MCP server `fxmind` (`scripts/plugin-mcp.js`) | The memory and project tools (`fxmind_query`, `fxmind_list_memories`, …) | Claude Code and Cowork (local, not claude.ai) |
| CLI `cli/fxmind` | The `fxmind` command in Claude Code's shell (`SessionStart` puts `cli/` on PATH through `CLAUDE_ENV_FILE`) | Claude Code |

## Getting started

In Claude Code you can also install it from this repository's marketplace:

```text
/plugin install fxmind --marketplace proelias7/fxmind
```

1. Install the plugin, then ask Claude: *"set up fxmind in this project"*. The `fxmind-setup` skill writes `.fxmind/` in your project (plus project skills and agent files), and retires an older non-plugin Claude Code setup: the `fxmind` server in `.mcp.json` and fxmind's hooks in `.claude/settings*.json`, `.claude/hooks` and `~/.claude/settings.json`. Node.js 20.9 or later is needed.
2. Run `/fxmind init` to let the agent read the main modules and save verified facts.
3. Commit `.fxmind/` so the memory travels with your code.

## Drawings from fxpilot

With fxpilot running for the folder your chat is in, you can draw over the game in its window, type a note and press Enter: the chat you used last gets it as your message, with the path of the image, also in the middle of a turn. Reading that one image asks no permission. If no chat takes it, the drawing stays pending for the `user_drawing` tool.

## What the plugin runs

- **Bundled runtime.** The fxmind runtime ships inside the plugin, in `runtime/`, as readable source. On the first session (`SessionStart` hook) `scripts/runtime.js` copies it into the plugin's data folder (`~/.fxmind/plugin-data`) and runs `npm ci --omit=dev` there (or `npm install --omit=dev` without a lockfile) to fetch its npm dependencies from registry.npmjs.org. The plugin installs nothing globally; it only keeps an existing global fxmind up to date (below).
- **Command hooks**, all `node scripts/plugin-hook.js <step>`:
  - `SessionStart` (`setup`): puts `cli/` on the shell's PATH and prepares the runtime as above.
  - `UserPromptSubmit` (`prompt`): adds a short summary of the project's fxmind memory to the prompt's context.
  - `PreToolUse` / `PostToolUse` on `Edit|Write|MultiEdit|NotebookEdit` (`pre`, `post`): checks the open task's gates and notes when an edited file is described by a memory that may now be stale. They never change an edit, but `pre` refuses one while a required gate is not recorded.
- **MCP server:** `node scripts/plugin-mcp.js`, a local stdio server that serves the runtime's tools for projects that have `.fxmind/`. On Windows these include desktop control tools (screen, mouse, keyboard and accessibility, through `powershell.exe` and agent-desktop) and, with the FiveM pack, fxpilot, which runs the local database, FXServer and FiveM client.
- **Automatic update** (from the MCP server, a few seconds after it starts, in projects with `.fxmind/`): when a newer fxmind is released, or this project was last refreshed by an older one, a detached background process runs.
  - **Programs:** `npm root -g` (to find a global fxmind); only if one exists and is older or incomplete, `npm install -g --prefix <its prefix> github:proelias7/fxmind` (npm uses `git` and the network). Then, if this project is behind the plugin's version, the plugin's own `fxmind --update -y`. It never installs a global fxmind where there is none, never adds an `fxmind` server to `.mcp.json` or hooks to `.claude/settings.json`, and never edits `~/.claude/settings.json`.
  - **Files:** `~/.fxmind/auto-update.json`, `.lock` and `.log`; a copy of the global package in `~/.fxmind/auto-update-backup` while npm runs, used to restore it if npm fails.
  - **Opt out:** `FXMIND_NO_AUTO_UPDATE=1`, or `"autoUpdate": false` in the project's `.fxmind/packs.json`.
- **The mod** (Claude Code only) does the following, and only for the purpose given:
  - **Slash commands it runs:** `/model` (when you accept a model suggestion, or Auto picks a cheaper model with `modelAuto` on, off by default), `/compact` (the Compact button, or a cold chat with `coldPrompt: compact`), `/clear` (after a handoff, and before a refined prompt with `refineClear: on`), the handoff skill you set in `handoffSkill`, and `/reload-plugins` after you press Update or Uninstall.
  - **Prompts it submits:** the refined prompt the refiner wrote from your own answers (setting `refine`), the handoff request and the written handoff, a message it held during a compact or handoff, the approve or cancel request you press in the agents panel, and the request to install fxmind in a repository that has none (when you accept the offer, or at once with `projectSetup: auto`). Each is shown in the chat as your message.
  - **fxpilot drawings:** in a chat that is on screen (never `claude -p`), it reads `~/.fxpilot/daemons/*.json` and, when one of them is for this folder, asks that daemon each second for a drawing, sending the chat's id, a short title and the time of your last message. A drawing you sent is submitted as your message, and `Read` of that image alone is allowed without a prompt (a deny or a rule of yours still applies).
  - **Messages in a cold chat** (`coldPrompt`, default `compact`, for chats over `coldAt` thousand tokens): typed in the prompt box, `compact` compacts and then sends the message, `block` keeps it in the box until you send it again. From a project thread or Remote Control, where there is no box, both hold the message, compact the chat, then send it; from the SDK, or with attachments, it goes through as it is. `off` sends it as is.
  - **Messages during a compact or handoff:** typed ones go back to the prompt box; remote ones are held and sent afterwards, except those with attachments, which go through as they are.
  - **Session start:** it reads the settings and, in a repository without fxmind, offers the install (`projectSetup`). On Claude Code's `SessionStart` it only reads the session's cache figures (for the countdown) and passes the event on unchanged. It takes no permission decision.
  - **Compaction:** with `compactWith: haiku` (the default) it hooks `session.compact` so Haiku writes the summary; otherwise Claude Code's own compaction runs.
  - **Programs it starts:** `git` (to check `github.com/proelias7/fxmind` for a newer version, in `~/.claude/plugins/data/fxmind-effort-release-check`, and to fast-forward a local clone of this repository on `main` when you press Update); `claude plugin ...` (to update or uninstall this plugin when you press the button, and `marketplace update` when the version check cannot use git); `cp` or `robocopy` (after an update, to copy the new version over the running one); `powershell.exe` (to play sounds on Windows); and the bundled `fxmind` CLI, or an installed `fxmind` if that one cannot start (setup, stats, and **More settings**, which starts the web panel on `127.0.0.1` and opens your browser).
  - **Where settings are changed:** the chat panel keeps the everyday ones (effort, model, refiner). The rest are in the web panel (**More settings**). Both share `~/.fxmind/mod-settings.json`, which open chats read every few seconds.
  - **Settings it writes:** its own `fxmind.*` plugin options, through Claude Code's settings call (kept in the mod's own store when that call is refused), and `~/.fxmind/mod-settings.json`. A TypeSafe key you paste in the web panel or the setup guide goes to `~/.fxmind/jev.env`. It never changes the permission mode.
  - **Files it writes:** its state under `~/.fxmind/`, a render log per chat in `~/.claude/fxmind-effort-render-<chat>.log`, the agent orchestration settings in the project's `.fxmind/orchestration.json`, the results of `/fxmind-effort bench` in the current folder and, when `FXMIND_EFFORT_LOG` is set, a debug log at that path.
  - **Environment variables it reads:** `HOME`/`USERPROFILE`/`APPDATA`/`TEMP`/`TMPDIR` (to find these folders), `TYPESAFE_API_KEY` and `JEV_URL` (only for the optional Jev judge below) and `FXMIND_EFFORT_*` debug switches.

## Data and network use

fxmind keeps its data on your machine and in your repository. Below is every place it reaches out, and when.

- **Your files:** memory and task state live in `.fxmind/` in the project, global settings and downloaded tools in `~/.fxmind/`. Outside those, fxmind writes what is listed above, what the installer sets up (see Getting started), and what you ask its tools to change (for example the FiveM setup writes `dev/dev.cfg`).
- **Claude (Haiku by default):** the effort judge, the refiner, the handoff and the compaction ask a Claude model through your own Claude Code login. No other key is used.
- **npm registry:** the first run fetches the runtime's dependencies from registry.npmjs.org; an automatic update of an existing global fxmind fetches its dependencies there too.
- **fxpilot (local):** the drawings feature talks only to the local fxpilot daemon, over `http` on `127.0.0.1`/`localhost`; nothing of it leaves your machine by this route.
- **GitHub:**
  - the mod's update check (at session start and every few hours) reads `plugins/fxmind/.claude-plugin/plugin.json` from `github.com/proelias7/fxmind` with git, or from `api.github.com` if git fails. Updating runs only after you press the button;
  - the automatic update and the MCP tool `fxmind_check_update` read `package.json` from `raw.githubusercontent.com/proelias7/fxmind` (at MCP start at most once every 24 hours, and when the tool is called), and an automatic update of an existing global fxmind downloads the repository from `github.com` through npm (`FXMIND_NO_AUTO_UPDATE=1` stops the download, `FXMIND_NO_UPDATE_CHECK=1` the check too);
  - on Windows, the first use of the desktop tools downloads a pinned agent-desktop release from `github.com/vercel-labs/agent-desktop` (SHA-256 checked);
  - on Windows with the FiveM pack, fxpilot is downloaded from `github.com/proelias7/fxpilot` releases and **updates itself** to the latest release (checked at most every 6 hours, SHA-256 checked against the release manifest). `FXPILOT_AUTO_UPDATE=0` keeps the version pinned in the plugin.
- **Jev on TypeSafe (optional, off by default):** nothing goes to TypeSafe unless `judge` is `auto` (the default) or `jev` and you give a TypeSafe API key (the `typesafeKey` option or `TYPESAFE_API_KEY`; `~/.fxmind/jev.env` when `judge` is `jev` or the key was pasted in the setup guide). Then:
  - the mod sends `https://api.typesafe.ai` (or `JEV_URL` if you set it) the next message (first 4,000 characters), the end of the recent conversation (your last message, up to 400 characters, and the end of Claude's last reply, up to 2,000), and the current model and effort, to pick the effort;
  - the MCP server, only with `FXMIND_JEV_ENABLED` set, sends the task text (up to 900 characters) to classify the task and, with `FXMIND_JEV_MEMORY_ENABLED` also set, up to three memory topic names (never the memory body or source code) to rank them.
- **Services you configure:** MCP tools for MySQL, S3-compatible storage or a local FiveM server's RCON connect only to the hosts you put in your project's configuration. The web panel talks to Trello, PortSpace or the AI providers and CLIs only when you set them up there or run them from it.

No telemetry or analytics is collected or sent anywhere.

## License

MIT. The effort bar started from [effortless](https://github.com/HeyCubit/effortless) by HeyCubit, also MIT (see `LICENSE-effortless`).
