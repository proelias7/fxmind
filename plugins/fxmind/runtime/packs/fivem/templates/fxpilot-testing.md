# Testing in the game with fxpilot — FiveM pack

fxpilot is the FiveM pack's runtime: it starts and stops the database, FXServer and the FiveM client, gathers their logs, and drives the game and the NUIs through game natives and the NUI DevTools, without taking the user's keyboard, mouse or window focus. Its tools are served by the fxmind MCP (Windows). Setup: `fxmind_fivem_install` once; `fxmind_fivem_status` → `fxpilot.next` says what is missing.

## Mode: Headless first

Pick the mode from what the check needs, and pass `env` in every call (older fxpilot versions default to the game):

- **Headless** (`env: "sim"`, preferred): a simulated server runs the project's resources with a player inside, in seconds, without FiveM, FXServer or MariaDB. Its database is an in-memory copy of the real one. Use it for logic, events, commands, NUI and database: `game_connect`, then steps 4, 6 and 7 below. Do not start the real server or FiveM for this.
- **Game** (`env: "game"`): the real database, server and FiveM. Use it only when the check depends on physics, vehicles, animations, 3D visuals or the GTA base map, when Headless cannot reproduce the case, or when the user asks for the game or is already in it (`env_status`: client running).

Say in the evidence which mode ran and what only the game would confirm. Tools without an `env` parameter for the simulator (fxpilot 0.1.11 or older) → Game.

## Order

Steps 2, 3 and 5 are for Game; Headless needs only `game_connect` with `env: "sim"`.

1. `env_status`: what is running and whether fxpilot started it (`owned`; full server log only when it did).
2. Bring up only what is missing: `env_control` (`target: db | server | client | all`, `action: start`). Never restart a server the user started unless the task needs it.
3. Before a test that writes data: `db_snapshot` with a name; `db_restore` it afterwards. Restoring overwrites the database: only your own snapshot, never one you did not take.
4. Reload the resource you changed: `server_command` `ensure <resource>` (or `restart`). Read the reply and `logs` for script errors before going on.
5. `game_connect` when the client is not in the server (opens FiveM, connects, installs the bridge). Check `interface` in its result (also returned by `env_control` client start): missing (older fxpilot) or `failed: <reason>` → `ui_open`, so the user sees the game docked in the fxpilot window. Character selection may need `nui_snapshot` + `nui_click`.
6. Exercise the Done flow with **one** `game_run` call: steps `lua`, `command`, `controls`, `go_to`, `wait_until`, `sleep`, `nui_click`, `nui_wait`, `nui_type`, `nui_key`, `nui_eval`. It stops at the first failing step and returns each result, the player's final state and the new errors from the server, client and NUI logs.
7. Evidence: the `game_run` result, `logs` with no new errors, and for visual or NUI changes `game_screenshot` / `nui_screenshot` plus `nui_snapshot` (DOM). Record what you observed, not what should happen.

## Rules

- Open FXServer and FiveM only through fxpilot (`env_control`, `game_connect`): never run FiveM.exe, a `fivem://` link or the server `.bat`. If fxpilot fails, report the error; do not work around it by opening them yourself.
- Local development only: the bridge runs arbitrary Lua and needs `set server_mode "development"`, which fxmind writes only to `dev/dev.cfg`. Never point fxpilot at a production server or cfg.
- Prefer `game_run` to many single calls; prefer reading state (`game_state`, `nui_snapshot`, `nui_eval`) to screenshots when the claim is about data.
- A number from JSON reaches Lua as an integer: add `+ 0.0` before passing it to a native with a float parameter.
- `.fxmind/fxpilot/fxpilot.toml` is machine-specific and gitignored. A `<...>` left in it is a value fxmind could not detect: ask the user, never guess a path.
- fxpilot unavailable (not Windows, not configured, server down and not startable) → fall back to `fxmind_fivem_status` / RCON against a server that is already running, or report the runtime check as UNVERIFIABLE with the reason. Missing MCP tools alone is not unavailability: see below.

## No fxpilot tools (remote access, shell only)

First check which `--config` a running daemon uses (read-only):

```powershell
Get-CimInstance Win32_Process -Filter "Name='fxpilot.exe'" | Select-Object ExecutablePath, CommandLine
```

If a `fxpilot.exe ... daemon` uses a toml other than this project's `.fxmind/fxpilot/fxpilot.toml`, do not go through the fxmind tools: both would fight over the same daemon port, and older versions stop the other daemon together with its hold on the server. Use `call` with the running daemon's config; it drives that config's server, so tell the user.

Otherwise look for the tools before the shell: some remote connectors expose the project's `.mcp.json` servers (Portspace: `project_mcp_servers` with the project dir, then `fxmind__game_connect` or `project_mcp_call`), and fxmind forwards all fxpilot tools there. No such route → `call`, with the running daemon's exe and toml, else `~/.fxmind/tools/fxpilot/<highest version>/fxpilot.exe` and this project's toml:

```powershell
$exe = "<path to fxpilot.exe>"; $toml = "<path to fxpilot.toml>"
& $exe --config $toml call                  # no tool: lists the tools
& $exe --config $toml call env_status
& $exe --config $toml call game_connect
'{"target":"server","action":"start"}' | & $exe --config $toml call env_control -
```

Arguments are inline JSON, `@file` or `-` (stdin); in Windows PowerShell 5.1 pipe to `-`, since it strips the inner quotes from native arguments. Screenshots are saved to a file and the path is printed.

`call` reported as unknown (fxpilot 0.1.7 or older) → open the window with `& $exe --config $toml ui` and speak MCP over stdio to `& $exe --config $toml mcp`.
