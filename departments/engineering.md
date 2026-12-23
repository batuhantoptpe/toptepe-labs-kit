# Engineering

**Mission:** build and change software: apps, tools, scripts, services.

| Kind | Best worker | Backup | Gate |
|---|---|---|---|
| `architecture` | Claude Opus | Antigravity Claude Opus | Codex review that tries to break the plan |
| `code-change` (existing codebase, hard bug) | Claude Opus | Codex | review by the other family + tests |
| `terminal-automation` (long terminal job, script, setup) | Codex | Claude Opus | Claude `qa-gate` + tests |

The gate column is for the best worker. If the backup does the task, the reviewer is picked again so it is
another family than the backup (see `qa.md`).

**Rules for the worker**
- One task, one git worktree and branch. Never touch files another running task owns.
- Read the target project's `AGENTS.md` first; its rules win over this card, but never over the safety rules,
  the never-touch list and the always-ask list of the Toptepe Labs `AGENTS.md`.
- Smallest complete change; new non-trivial logic ships with a test.
- No new dependency without the CEO's OK; no install without the owner's OK.

**Permissions:** write inside the worktree only. No push, no publish, no deploy.

**Verify:** the project's own tests, build and lint pass; `git status` shows only intended files.
