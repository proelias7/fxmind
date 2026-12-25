<p align="center">
  <img src="https://i.postimg.cc/x1bsnR29/image.png" alt="fxmind" width="100%" />
</p>

<p align="center"><b>One shared memory for every AI agent on your project.</b><br/>
Cursor · Claude Code · Codex · Gemini CLI · OpenCode · Copilot</p>

<p align="center">
  <a href="https://proelias7.github.io/fxmind/">Website</a> ·
  <a href="docs/reference.md">Full reference</a>
</p>

---

Your agents forget everything between chats, and each one learns the project from scratch. **fxmind** gives them one memory that lives in your repo, plus expert skills for your stack and a quality checklist they must pass before saying "done".

- **Shared memory** — facts learned by any agent are saved in `.fxmind/memory/`, committed with your code and reused by every agent and teammate. The ones that fit your message reach the agent before it starts: in a test with 57 questions about a real project, the right memory arrived in 50.
- **Learns as you work** — each task saves the lesson it left, with the file and the line that proves it. Make the same correction twice and it becomes a rule of the skill. Once a day, a review keeps the memories in step with the code: scripts do nearly all of it, and a measured run used about 9 thousand Haiku tokens (US$ 0.002).
- **Knowledge packs** — best practices for your stack: **Web** (React, Next.js, Vue, Node, APIs, databases, security, accessibility) and **FiveM** (vRP, QBCore, Qbox, ESX, NUI, plus [fxpilot](https://github.com/proelias7/fxpilot) to run the local server and test in the game). The right pack is picked automatically.
- **Verified work** — every change goes through short gates and an independent reviewer before it is accepted.
- **Decisions with Jev AI (optional)** — Jev helps choose the task type, relevant memories, tools and what is worth saving. Off by default; it never sees your code or file paths. See [docs/jev-optional.md](docs/jev-optional.md).
- **Built for parallel agents** — agents claim the files they edit, so two agents don't overwrite each other.
- **FiveM audit scanner** — a script lists every entry point a player can call, what protects it and what to check first, without spending tokens.
- **Addons** — optional parts with their own skills and MCP servers, on per project. Orchestration (share a large task among agents) and Windows control come with fxmind; add others from a repository or have your agent write one.

## Install

Requires [Node.js](https://nodejs.org) 20.9+. Pick one way:

**Ask your agent** (any agent) — paste this in the chat, inside your project:

```text
Install fxmind in this project. Check that Node.js 20.9+ is installed, then run in the project root:
npx --yes github:proelias7/fxmind --claude --project -y
(replace --claude with the flag for the agent you are: --codex, --cursor, --gemini, --opencode or --copilot).
It installs the fxmind runtime globally so its MCP and hooks keep working. Show me the summary and tell me to restart you; then I will run /fxmind init.
```

**Plugin** — Claude Code: `/plugin install fxmind --marketplace proelias7/fxmind` · Codex: `codex plugin marketplace add proelias7/fxmind` then `codex plugin add fxmind@fxmind`. Then ask: *"set up fxmind in this project"*.

**Terminal** — run in your project folder:

```bash
npx --yes github:proelias7/fxmind init
```

Choose packs, agents and skills in the terminal. Setup asks whether to enable Jev; its key is entered through a hidden prompt. Restart your agent, then run `/fxmind init` in chat to read the main modules and learn project facts.

To configure Jev separately later:

```bash
npx --yes github:proelias7/fxmind jev
```

With the CLI installed globally, use `fxmind init` and `fxmind jev`. The key stays in `~/.fxmind/jev.env`; never send it through chat.

**Claude Code plugin = one install** — the plugin carries the MCP server, the `fxmind` CLI and the hooks; no `npm i -g` and no `.mcp.json` entry needed. In Claude Projects / cloud sessions, just install it on your account at [claude.ai/customize/plugins](https://claude.ai/customize/plugins) (marketplace `proelias7/fxmind`); no setup script.

The repository needs `.fxmind/` committed; in a fresh clone, the skills and modes come back when the session starts. Details in [docs/plugin.md](docs/plugin.md#claude-projects-and-cloud-sessions).

## Update

```bash
npx --yes github:proelias7/fxmind --update -y
```

Your memories are kept; only fxmind's own files are refreshed.

## Use

Talk to your agent normally. A few commands help:

| In the agent chat | What it does |
|---|---|
| `/fxmind init` | Read the main modules, learn verified facts and map the project |
| `/fxmind learn <topic>` | Save what the agent verified about a part of the project |
| `/fxmind create <feature>` | Design a new feature, approve it, then build it |
| `/fxmind audit <folder>` | Security and performance report; in FiveM it starts from the scanner |
| `/fxmind addon new <what it should do>` | Write an addon with its own skills and tools |

Codex uses `$fxmind`, Gemini uses `/fxmind:learn`.

## Options

```bash
npx --yes github:proelias7/fxmind --claude -y                  # global only (CLI + mod): no folder is touched
npx --yes github:proelias7/fxmind --claude --project -y        # also this project's .fxmind; agents: --cursor --claude --codex --gemini --opencode --copilot
npx --yes github:proelias7/fxmind --project --pack web -y      # pick the pack: web, fivem (default: detected)
```

Everything else — MCP tools, hooks, web panel, global install, custom packs — is in the [full reference](docs/reference.md).

## License

MIT — [proelias7](https://github.com/proelias7)
