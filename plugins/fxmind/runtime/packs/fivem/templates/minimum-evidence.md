# Minimum evidence set — FiveM pack

Binding for agents when the task is FiveM resource work. **Open these before editing behavior** (Gate B / Implement). Changes nouns only; Task loop stays the same.

## Must open (every non-trivial FiveM task)

1. **`.fxmind/policy/fivem-principles.md`** — binding rules (network scope, payload, chunks, statebags, anti-flood, DB, threads, minimal code).
2. Target resource **`fxmanifest.lua`** (full file list + deps).
3. **`.fxmind/reference.md`** if present (project map / anti-bug notes).
4. Matching **`.fxmind/memory/<topic>.md`** via `fxmind_query` or index (3–5 max) — or state none matched.
5. Framework skill for the detected stack (`vrp` / `qb-core` / `qbx_core` / `es_extended`) when calling framework APIs.

## Must open when the topic matches

| Topic | Open |
|-------|------|
| Broadcast / TriggerClientEvent(-1) / manager:* | `fivem-development/performance.md` (§ broadcast) + memory if any |
| View cache / NUI / React | `fivem-react-nui/SKILL.md` + performance view-cache rows |
| Security / money / inventory / admin | `fivem-development/security.md` |
| Audit request | `.fxmind/audits/procedure.md` (not this file) |
| New resource | `.fxmind/modes/create.md` + `.fxmind/templates/resource-design.md` |
| Large rewrite | `.fxmind/modes/refactor.md` (+ `.fxmind/audits/<resource>.md` if present) |

## Authority order (FiveM)

Explicit user statement > `.fxmind/memory/*` + `reference.md` > pack skill docs > framework upstream docs > current code behavior.

## Verify by observation

- Resource touched → fxpilot (`.fxmind/policy/fxpilot-testing.md`), Headless (`env: "sim"`) unless the check needs the real game: `server_command` `ensure <resource>` + `logs` with no new errors, then the Done flow with `game_run`. Without fxpilot: `fxmind_fivem_status`; when `available: true` → `fxmind_fivem_cmd` (`ensure`/`restart`) + `fxmind_fivem_console_tail`. When neither runs → UNVERIFIABLE; ask user to run ensure manually.
- NUI change → `nui_snapshot` / `nui_screenshot` in Headless or in game when fxpilot runs; otherwise confirm UI path/build artifact exists or page renders when runnable.
- Cannot verify → UNVERIFIABLE, never "should work".

## Fraud table (Judge hunts these)

- Fake "ensure clean" without `logs` / console_tail output
- `TriggerClientEvent("manager:*", -1, ...)` or equivalent broadcast of privileged events
- Weakened permission/job checks to "make it work"
- Client-trusted money/inventory mutations
- Debug `print`s left behind
- Scope creep across unrelated resources

## Sources

- Pack skills under `.fxmind/skills/`
- Project memories under `.fxmind/memory/`
- FiveM natives: https://docs.fivem.net/natives/
