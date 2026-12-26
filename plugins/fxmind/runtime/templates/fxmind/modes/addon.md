# fxmind — Mode: Addon

`/fxmind addon` manages the optional parts of this project; `/fxmind addon new <what it should do>` writes one.

- **See, use, stop using, remove**: `fxmind addon list | add <source> | on <id> | off <id> | remove <id>`, or **Addons** in the web panel (`fxmind painel`). `add` accepts `owner/repo`, a git URL or a folder.
- An addon with an MCP server runs that command on this machine: before `add`, tell the person what it runs (from its `addon.json`) and wait for their yes, unless they already asked for that exact addon.
- Never write a key in a file or in the chat: the person saves it in the panel, or with `fxmind addon set <id> NAME=value` in their own terminal.

## What an addon is

A folder with an `addon.json`, bringing skills, MCP servers, or both:

```
my-addon/
  addon.json
  skills/<skill-name>/SKILL.md     knowledge; may link other .md files in its folder
  server/...                       only when it carries its own MCP server
```

```json
{
  "id": "my-addon",
  "label": "Name shown in the panel",
  "description": "One sentence: what it gives the agent.",
  "mcpServers": {
    "main": { "command": "npx", "args": ["-y", "some-mcp@1.4.2"], "env": { "API_KEY": "${API_KEY}" } }
  },
  "env": [{ "name": "API_KEY", "description": "Where the person gets it", "secret": true }]
}
```

- `id`, skill and server names: lowercase letters, digits and hyphens. A skill's folder is the `name` in its frontmatter.
- `mcpServers`: a local server (`command`, `args`, `env`) or a remote one (`url`, `headers`). Leave it out when skills are enough.
- `${NAME}` is filled in when the server starts. `${ADDON_ROOT}` is the addon's folder and `${PROJECT_ROOT}` the project; any other name must be listed in `env`, and the person types its value in the panel. Add `"optional": true` or a `"default"` when it can be missing.
- The server's tools appear in fxmind's own MCP as `<id>_<tool>`. No agent config is touched.

## Writing one

1. **Find what exists.** For a product or service, look for its official MCP server and documentation first. Write a server only when there is none that does the job.
2. **Decide what goes where.** Something the agent must *do* in a system is a tool (MCP). Something it must *know* (order of steps, limits, traps, house rules) is a skill. Do not write a skill that repeats what the model already knows or what the tool's own description says.
3. **Write the skill.** Frontmatter with `name` and a `description` that says when to use it, in the words a person would type. Body: short, imperative, verified against the source; one topic per file, details in linked `.md` files read on demand. State dangerous steps (delete, restart, deploy) and that they need the person's yes.
4. **Write the server, if one is needed.** Node with no dependencies when possible, under `server/`, started with `"command": "node", "args": ["${ADDON_ROOT}/server/index.js"]`. Speak MCP over stdio (one JSON-RPC message per line; log to stderr). Few tools, clear names, inputs validated, output kept short; errors that say what to do next. Annotate read-only tools with `readOnlyHint` and destructive ones with `destructiveHint`.
5. **Pin versions** (`some-mcp@1.4.2`, never `latest`): an addon must not change by itself.
6. **Never include secrets**, a person's data or a server address that is not public.

## Check and install

```bash
fxmind addon check ./my-addon      # lists every problem at once
fxmind addon add ./my-addon        # installs it on this machine and turns it on in this project
fxmind addon test my-addon         # starts its MCP servers and lists their tools
```

Fix what `check` and `test` report, then tell the person the values it asks for and that a new session loads it. To share it, put the folder in a git repository: others install it with `fxmind addon add owner/repo`, and the project remembers which addons it uses in `.fxmind/project.json`.
