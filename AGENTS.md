# Toptepe Labs

An AI company in the terminal. A person, the owner, decides. Jarvis, a Claude Code session in this folder, is the
CEO. Claude, Codex and Antigravity are the workers.

- How the company runs a job: `skills/toptepe-ceo/SKILL.md`.
- The board: `board/README.md`, driven by `./tl` (spec `docs/tl-spec.md`, tests `./tl selftest`).
- Who does which kind of work: `departments/*.md`.
- The terminal HQ: `hq/README.md`. The screens: `command-center/`.

This file is a starting point. Change it to fit your work: your language, your projects, your limits.

## Rules

- Pick the worker by quality first: the model that does this kind of task best. If two are equal, use the one
  with more quota left. Model and effort are chosen for every task; there is no default.
- A worker never reviews its own work, and neither does another model of the same family.
- Every task has acceptance lines and verify lines before it starts. Work without a check is not done.
- Always ask the owner first for: deleting, sending anything outside, spending money, installing, publishing or
  pushing, and system settings.
- Big jobs: show the owner the task tree and wait for approval before starting.
- Never use a flag that switches off permission checks.
- Respect the quota caps in `TL_CAPS` (`./tl quota` shows them as `limited`). Never buy credits.
- Report what really happened. A failed or skipped check is said out loud.

## Never touch

List here the folders and files no worker may open or change, for example:

- your private documents, photos and backups
- files with passwords, tokens or keys
- folders that another program is using
