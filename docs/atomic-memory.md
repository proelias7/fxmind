# FXMIND Atomic Memory Graph (v2)

## Purpose

The FXMIND memory layer is no longer limited to a single `garages.md`-style document per system. It indexes source symbols, events, SQL table references, small Markdown statements, and independently verified Gate V/C evidence as individually addressable nodes.

Existing Markdown is **never deleted, renamed or rewritten** during migration. It remains indexed as historical notes. New facts are recorded individually, with verified code evidence, through `/fxmind learn` or `fxmind memory add`.

## Migration

Run from any initialized project:

```powershell
fxmind memory migrate
# or from another directory:
fxmind memory migrate --target "C:\path\to\my-project"
```

The command builds:
- `graph/atomic-index.json`: incremental source and Markdown fragments, metadata, evidence, and typed relationships.
- `memory/atoms.json`: human/agent-learned, source-validated microfacts (created only when learning). This is team knowledge: it sits next to the Markdown memories and is committed with the project, so every agent and teammate shares it. One record per line, sorted by id, so parallel branches merge cleanly; writes are serialized with a file lock. Its topics are listed in a generated **Learned facts** block of `memory/_index.md` (between `<!-- fxmind:learned-facts:start/end -->`) and in `factTopics` of `memory-index.json`, so agents routing through the index see them. A change to `atoms.json` (git pull, branch switch, another agent) marks the atomic index and the graph stale. Legacy `graph/manual-atoms.json`, whatever its store version, is merged in and moved to `atoms.json` on the next index build.
- `graph/knowledge-graph.json`: the existing graph enriched with atomic nodes and links.
- `graph/memory-index.json`: the legacy compatibility index.

In global-store mode these generated records live under `~/.fxmind/projects/<project-id>/graph/`. Only minimal FXMIND configuration is necessary in the project; links/copies depend on the existing global-store installation. When global-store is not enabled, the index remains under `.fxmind/graph/`.

## Retrieval

`fxmind_query` first uses the atomic index. Only the best three relevant snippets fit into the configured token budget; each includes its exact source file, line (when known), resource and source hash. Named-code lookup, PT/EN domain synonyms and one-hop relationships work without opening the entire topic Markdown. Existing section-based retrieval and bounded source search remain fallbacks when the index lacks coverage.

A source's stored timestamp and size are checked periodically on queries; Gate V/C and graph rebuilds refresh affected files incrementally.

Long-lived MCP processes reuse up to two recently queried indexes and prepare each node's search terms once per loaded index. Every query checks the index file's size, modification/change timestamps and file identity; a changed, deleted or invalid index discards its cached snapshot. Local/global storage paths remain separate. The ranking rules, token budget and source-freshness checks are unchanged. The first query after a reload still pays the parsing and preparation cost; separate CLI processes do not share this cache.

## Learning

Every task that changes code ends with `fxmind_learn`: the agent saves the lessons (a cause, a trap, a rule), each with the file and an exact snippet, in `memory/atoms.json`. Edited files are noted by the edit hook in `state/learn-pending.json` until something is saved (or the agent says there is nothing reusable): Gate C asks for it, and when a task ends without it, the next prompt reminds once. Commits made before the task was closed and edits inside submodules count. `/fxmind learn` uses the same tool; the CLI also supports `fxmind memory add --topic garages --text "..." --path "..." --evidence "..."`. All of them require evidence exactly present in an existing source file. Deduplication and source SHA-256 checking keep stale claims out of the active graph: when a file changes, a fact stays active only while its exact evidence still occurs in the current source (its line is recomputed). No broad snapshot is appended to `garages.md`.

A correction recorded a second time becomes a rule of the skill it targets, in a managed block at the end of the installed skill file (`learnRules` in `~/.fxmind/mod-settings.json`: `auto`, the default, or `ask`, which leaves it as a proposal until `fxmind corrections rule <id>`).

## Daily review (`fxmind dream`)

Once a day, when a project is opened, a background process reviews its memory. Scripts do nearly all of it for free: moved files are followed, facts whose evidence moved are re-pointed, repeated facts are joined, facts about deleted code are archived, and names a memory cites that are gone from the code are flagged. Only what a script cannot decide goes to a small model (Claude Code's Haiku), in one call with at most 8 findings and about 7 thousand tokens in, and never twice for the same finding. When nothing changed, nothing is spent. `fxmind dream status` shows the last review and its tokens; every change is backed up in `state/dream/backups/`.

- `dream` in the settings: `on` (default), `script` (never calls a model) or `off`.
- `fxmind dream schedule` also runs it daily at 04:00 through the system's scheduler, for days when no project is opened; `fxmind dream unschedule` removes it.

## Graph and panel

Each node has a stable ID, type, resource, evidence and source link. Relationships include `belongs-to`, `references-file`, `references-symbol` and `same-symbol`, plus directed code-flow edges: `handled-by` (`TriggerServerEvent`/`TriggerClientEvent`/`TriggerEvent` → `RegisterNetEvent`/`AddEventHandler` of the same event), `emits` and `uses-export` (enclosing function → emitter / `exports['res']:fn()` call), `calls-export` (call → `exports("fn", ...)` definition) and `calls` (function or handler body → function definition). A call resolves only to a unique target, preferring the same file, then the same resource; ambiguous names stay unlinked. Cross-file targets are `inferred` with a numeric `score`.

Queries seed from the best-scoring fragments (one extra seed per query term no hit covers), then walk up to two hops weighted by edge type, never through resource hubs. Direct code-flow neighbours (the handler of an emitted event, a called function) are added as evidence with leftover budget and marked `via`; the rest is listed in `related`, ranked, with `hop` and location. The Memories panel shows a condensed overview by default; typing a resource or symbol reveals matching nodes plus nearby connections. Selecting a node shows the exact snippet, provenance and backlinks.

## Limits and safety

The local scanner targets source extensions (Lua, JS/TS, Python, SQL) and skips asset/build/dependency directories, large files, obvious secrets and symlinks. It never executes source code. The source index is bounded to 12,000 files, 350 KB per code file and 160 symbols per file. Index misses must fall back to existing source search, not imply an absence.

Existing Git status, storage mode, manually written notes and MCP tool count are unchanged.
