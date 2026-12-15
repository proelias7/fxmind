# Testing in the game with fxpilot — FiveM pack

fxpilot is the FiveM pack's runtime: it starts and stops the database, FXServer and the FiveM client, gathers their logs, and drives the game and the NUIs through game natives and the NUI DevTools, without taking the user's keyboard, mouse or window focus. Its tools are served by the fxmind MCP (Windows). Setup: `fxmind_fivem_install` once; `fxmind_fivem_status` → `fxpilot.next` says what is missing.

## Order

1. `env_status`: what is running and whether fxpilot started it (`owned`; full server log only when it did).
2. Bring up only what is missing: `env_control` (`target: db | server | client | all`, `action: start`). Never restart a server the user started unless the task needs it.
3. Before a test that writes data: `db_snapshot` with a name; `db_restore` it afterwards. Restoring overwrites the database: only your own snapshot, never one you did not take.
4. Reload the resource you changed: `server_command` `ensure <resource>` (or `restart`). Read the reply and `logs` for script errors before going on.
5. `game_connect` when the client is not in the server (opens FiveM, connects, installs the bridge). Character selection may need `nui_snapshot` + `nui_click`.
6. Exercise the Done flow with **one** `game_run` call: steps `lua`, `command`, `controls`, `go_to`, `wait_until`, `sleep`, `nui_click`, `nui_wait`, `nui_type`, `nui_key`, `nui_eval`. It stops at the first failing step and returns each result, the player's final state and the new errors from the server, client and NUI logs.
7. Evidence: the `game_run` result, `logs` with no new errors, and for visual or NUI changes `game_screenshot` / `nui_screenshot` plus `nui_snapshot` (DOM). Record what you observed, not what should happen.

## Rules

- Local development only: the bridge runs arbitrary Lua and needs `set server_mode "development"`, which fxmind writes only to `dev/dev.cfg`. Never point fxpilot at a production server or cfg.
- Prefer `game_run` to many single calls; prefer reading state (`game_state`, `nui_snapshot`, `nui_eval`) to screenshots when the claim is about data.
- A number from JSON reaches Lua as an integer: add `+ 0.0` before passing it to a native with a float parameter.
- `.fxmind/fxpilot/fxpilot.toml` is machine-specific and gitignored. A `<...>` left in it is a value fxmind could not detect: ask the user, never guess a path.
- fxpilot unavailable (not Windows, not configured, server down and not startable) → fall back to `fxmind_fivem_status` / RCON, or report the runtime check as UNVERIFIABLE with the reason.
