# fxmind

One shared memory for every AI agent on your project. fxmind keeps the facts your agents learn in `.fxmind/memory/`, inside your repository, so every agent and teammate reuses them instead of learning the project from scratch. It also brings knowledge packs for your stack (Web and FiveM), short quality gates before a task counts as done, and a Claude Code mod with an automatic reasoning-effort bar, a prompt refiner, a cache countdown and a handoff button.

Website: https://proelias7.github.io/fxmind/ · Source and full docs: https://github.com/proelias7/fxmind

## What is in this plugin

| Part | What it does | Where it works |
|---|---|---|
| Skills `fxmind` and `fxmind-setup` | The fxmind workflow (memory, packs, gates) and the project installer | Chat, Cowork, Claude Code |
| Command `/fxmind:effort` | Settings and actions of the mod | Claude Code |
| Mod (`hooks/hooks.json` → `hooks/register.tsx`) | Effort bar, prompt refiner, cache timer, handoff, agents panel | Claude Code |
| MCP server `fxmind` (`scripts/plugin-mcp.js`) | The memory and project tools (`fxmind_query`, `fxmind_list_memories`, …) | Claude Code, including cloud sessions and Claude Projects threads |

## Getting started

In Claude Code you can also install it from this repository's marketplace:

```text
/plugin install fxmind --marketplace proelias7/fxmind
```

1. Install the plugin, then ask Claude: *"set up fxmind in this project"*. The `fxmind-setup` skill runs the project installer (`npx --yes github:proelias7/fxmind`), which needs Node.js 20.9 or later and writes `.fxmind/` in your project.
2. Run `/fxmind init` to let the agent read the main modules and save verified facts.
3. Commit `.fxmind/` so the memory travels with your code.

### MCP server requirements

The plugin does not bundle the fxmind runtime. `scripts/plugin-mcp.js` is a small launcher that starts the runtime installed globally with `npm install -g github:proelias7/fxmind` (the project installer above does this), and only for a project that has `.fxmind/packs.json`. It refuses to start when the runtime is missing or its version differs from the plugin's, and it never downloads anything itself. When the project's own `.mcp.json` already registers `fxmind`, the launcher serves no tools, so you never get two copies. For cloud environments, `scripts/cloud-setup.sh` in the repository installs the runtime from the environment's setup script.

## Data and network use

fxmind keeps its data on your machine and in your repository. Below is every place it reaches out, and when.

- **Your project files:** the MCP server and the mod read and write only inside `.fxmind/` in the project, plus `~/.fxmind/` for global settings.
- **Claude (Haiku):** the effort judge, the refiner and the handoff ask a Claude model through your own Claude Code login. No other key is used.
- **Jev on TypeSafe (optional, off by default):** nothing goes to TypeSafe unless you turn Jev on and give a TypeSafe API key. Then:
  - the mod's `jev` judge sends `https://api.typesafe.ai` the next message (first 4,000 characters), the end of the recent conversation (your last message, up to 400 characters, and the end of Claude's last reply, up to 2,000), and the current model and effort, to pick the effort;
  - the MCP server, only with `FXMIND_JEV_ENABLED` set, sends the task text (up to 900 characters) to classify the task and, with `FXMIND_JEV_MEMORY_ENABLED` also set, up to three memory topic names (never the memory body or source code) to rank them.

  The key is stored as a Claude Code secret or in `~/.fxmind/jev.env`.
- **Update check:** the mod reads `plugins/fxmind/.claude-plugin/plugin.json` from `github.com/proelias7/fxmind` (with git or the GitHub API) to tell you when a new version exists. Updating runs `claude plugin` commands only after you press the button.
- **Services you configure:** MCP tools for MySQL, S3-compatible storage or a local FiveM server's RCON connect only to the hosts you put in your project's configuration.

No telemetry or analytics is collected or sent anywhere.

## License

MIT. The effort bar started from [effortless](https://github.com/HeyCubit/effortless) by HeyCubit, also MIT (see `LICENSE-effortless`).
