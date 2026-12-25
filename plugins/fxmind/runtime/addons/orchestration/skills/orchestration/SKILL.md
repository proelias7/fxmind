---
name: orchestration
description: Use when a task splits cleanly into two or more independent parts worth running on other agent CLIs (parallel exploration, disjoint file changes, explore → implement → review pipelines).
---

# Agent orchestration

Use `fxmind_orchestrate` when a task decomposes into 2+ scoped subtasks. Do it yourself for small, single-file or tightly coupled edits: coordinating would cost more than it gains.

- **Dependencies (`dependsOn`)**: give subtasks short stable ids (`st_explore`, `st_impl`, `st_test`) and declare `dependsOn` whenever one needs an earlier one's findings or edits; upstream outputs are passed along automatically.
- **Files**: claim every target file with `fxmind_claim_paths` after Gate B, before dispatching writes. Subtasks that run in parallel must edit disjoint files; when two touch the same file, chain them. Mark `explore`, `review` and `query` subtasks `readOnly: true`.
- **One delegated step**: `fxmind_subagent_run` runs a single role (explore, reader, general, scout, reviewer) and returns its text.
- **Control**: with `mode: "confirm"` (`awaiting_approval: true`) wait for the person, then `fxmind_orchestration_control` (`approve` or `cancel`). `fxmind_orchestration_status` follows an asynchronous run (`wait: false`); `fxmind_orchestration_config` reads or changes routing, `strategy` and `maxConcurrent`.
- The main agent still owns the task steps (A → B → C).
