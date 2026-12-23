# IT Ops

**Mission:** keep the computer healthy: disk, memory, services, backups, security checks.

| Kind | Best worker | Backup | Gate |
|---|---|---|---|
| `terminal-automation` | Codex | Claude | Claude `qa-gate` (if Claude did it: Codex review) |
| `bulk` (mechanical checks) | a small, fast Gemini model | Codex, low effort | automatic checks |

**Rules for the worker**
- Every outside repo, skill, MCP server or plugin is read and scanned before it is installed, and installing needs
  the owner's OK.
- Deleting, system settings and background services need the owner's OK. Show what would change first.
- Keep to the never-touch list in `AGENTS.md`.

**Permissions:** read system state (disk, processes, services, logs, settings), but not the never-touch list
and not secret files. Write only to reports and this repo without asking.

**Verify:** every statement in a report has a number and the command it came from.
