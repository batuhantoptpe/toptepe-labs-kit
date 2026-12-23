# `tl` specification (Phases 3-6)

`tl` is the Toptepe Labs command line: the board, the event log and the quota reader. Claude, Codex and
Antigravity all drive work through it, so it must behave the same no matter who calls it.

Board format: `board/README.md` is the contract. Read it first; this spec does not repeat it.

## Ground rules

- One file, `tl`, at the repo root. Python 3.11+, **standard library only**, executable, `#!/usr/bin/env python3`.
- Repo root = directory of `os.path.realpath(__file__)`, so a symlink in `~/.local/bin` works.
  Env `TL_HOME` overrides the root (tests use it). Board = `$TL_HOME/board`, departments = `$TL_HOME/departments`.
- All output and messages in English. Human output is plain text; every read command also takes `--json`.
- Exit codes: `0` ok, `1` runtime failure (e.g. a quota source could not be read by `tl quota --strict`),
  `2` usage or validation error. Errors go to stderr as `tl: <message>`.
- Times: local time with offset, `datetime.now().astimezone().isoformat(timespec="seconds")`.
- Every write: take an exclusive `fcntl.flock` on `board/.lock` (create it if missing), write the task file
  atomically (temp file in the same dir, `os.link` for creation or `os.replace` for updates), append exactly one line per event to
  `board/events.jsonl` with a single `write` on a file opened in append mode. Never rewrite events.
- Task body (everything after the closing `---`) is preserved untouched by every command.
- `--actor` on every write command, default from env `TL_ACTOR`, else `tl`. Allowed:
  `ceo claude codex agy-gemini agy-claude owner tl`.
- `up` arrived in Phase 5, `notify` in Phase 6 (see their sections). Nothing else is stubbed.
- **Settings** of an installation: the `DEFAULTS` block at the top of `tl`, each one overridden by the environment
  variable of the same name. `command-center/server.py` loads them from `tl`. An invalid value is exit 2.
  - `TL_OWNER`: id of the human who decides (worker, reviewer and actor). `TL_OWNER_NAME`: the name on the
    screens, by default the id with a capital first letter.
  - `TL_ZONE`: the name of the time zone on the TV. Only a label: times always follow the computer's clock.
  - `TL_CAPS`: highest use in percent, `worker=weekly` or `worker=weekly/five-hours`, separated by spaces.
    A worker that is not named may use 100.
  - `TL_HOME`: the folder that holds `board/` and `departments/` (above).

## Enums

`board/README.md` is the source of truth for these lists; they are repeated here only for convenience.

- `status`: `proposed approved running review fix escalated done failed cancelled`
- `worker` and `reviewer`: `claude codex agy-gemini agy-claude owner`
- `effort`: `low medium high xhigh`
- `kind`: `architecture code-change terminal-automation frontend visual research writing-tr claude-tools content bulk acceptance`
- `verdict`: `pass fail`
- `department`: any `departments/<name>.md` that exists.
- Model families (for the gate rule): `claude`, `agy-claude` → anthropic; `codex` → openai;
  `agy-gemini` → google; `owner` → human.

## Status transitions

```
proposed  -> approved, cancelled
approved  -> running, cancelled
running   -> review, failed, cancelled
review    -> done, fix, escalated, cancelled
fix       -> review, escalated, cancelled
escalated -> approved, failed, cancelled
```

Final: `done failed cancelled` (no way out). Any other move is a validation error naming the allowed moves.
Side effects, applied by `tl` itself:
- First time status becomes `running`: set `started` (if empty).
- Becoming `done`, `failed` or `cancelled`: set `finished`.
- Becoming `fix`: `rounds` += 1 (empty counts as 0). If `rounds` is already 2, refuse with
  `tl: 2 fix rounds used; set status=escalated`.
- `review -> escalated` is only allowed when `rounds` is 2 (the third gate failed).
- Becoming `done`: requires `verdict=pass`, non-empty `worker`, `acceptance` and `verify`, and a `reviewer`
  whose family differs from `worker`'s (or `reviewer=owner`). The verdict may be set in the same call.
- Setting `verdict` (pass or fail): requires non-empty `worker`, `acceptance`, `verify` and `reviewer`;
  `reviewer` must be another family than `worker` (or `owner`); and the call's `--actor` must equal
  `reviewer` (so a worker cannot record a verdict in someone else's name by accident).
  shortcut: `--actor` is self-declared, not authenticated; every change is in `events.jsonl` for audit,
  upgrade to signed actors if an untrusted caller ever gets board access.
- Changing `worker`, `acceptance`, `verify` or `worktree` clears `verdict` (the reviewed contract changed).
- Final tasks (`done failed cancelled`) accept only `result` and `cost` changes; anything else is refused.
- `parent`: must exist, must not be the task itself, and must not create a cycle.

## Commands

### `tl new`

```
tl new --title TEXT [--parent ID] [--dept NAME] [--kind K] [--worker W] [--model M] [--effort E]
       [--accept TEXT]... [--verify TEXT]... [--status proposed|approved] [--actor A] [--json]
```

- Next id: highest existing `T<n>` in `board/tasks/` + 1, zero-padded to 3 digits (`T001`, ..., `T999`,
  then `T1000`). Link the completed temporary file to the new task name with `os.link`. On
  `FileExistsError`, try the next id.
- `--parent` must exist. Default status `proposed`. `created` set now. All other keys present but empty.
- Event: `{"type": "created", "data": {<the non-empty fields>}}`.
- Prints the id (or the task as JSON with `--json`).

### `tl set`

```
tl set ID FIELD=VALUE... [--actor A] [--json]
```

- Scalar fields: any key from the board README except `id`, `created`, `started`, `finished`, `rounds`
  (those are managed by `tl`). `FIELD=` (empty) clears it. `acceptance+=TEXT` and `verify+=TEXT` append a list item;
  `acceptance=` and `verify=` clear the list.
- All assignments are validated before anything is written; one bad assignment means nothing changes.
- Values must be one line; leading/trailing spaces are stripped.
- One `set` event for the whole call: `data` = `{"field": [old, new], ...}` including side-effect fields.
- No-op assignments (same value) are dropped; if nothing changes, print `no change` and write no event.

### `tl log`

```
tl log ID MESSAGE [--actor A]
```

Appends a `log` event. Does not touch the task file.

### `tl list`

```
tl list [--status S]... [--dept NAME] [--worker W] [--parent ID] [--tree] [--json]
```

- Default: one line per task, sorted by id: `ID  STATUS  WORKER  DEPT  TITLE`, columns aligned.
- `--tree`: roots first, children indented two spaces per level under their parent, sorted by id.
  A child whose parent is filtered out is shown as a root.
- `--json`: list of task objects (lists as JSON arrays, empty scalars as `null`).
- Empty board: print `no tasks` (JSON: `[]`).

### `tl show`

```
tl show ID [--events] [--json]
```

Prints the front matter as `key: value` lines, then the body. `--events` adds that task's events, oldest first.

### `tl events`

```
tl events [--task ID] [--tail N] [--json]
```

- Prints the lines of `board/events.jsonl` verbatim, oldest first. Lines are split on `\n` only.
- `--task ID` keeps only that task's events (the id must look like `T001`; it need not exist).
- `--tail N` (N >= 1) keeps the last N lines after filtering.
- `--json`: the kept events as a JSON array. Nothing kept: print `no events` (JSON: `[]`).
- A line that is not a JSON object is a runtime error (exit 1).

### `tl scorecard`

```
tl scorecard [--json]
```

Only `done` tasks count. Each row summarizes one `worker` and `kind`, sorted by those fields with
unset values first. An empty report prints `no done tasks` or an empty JSON array.

The JSON array contains the two grouping fields and these metrics per row.

- `done` counts completed tasks. `pass_rate` is the fraction with a final pass, normally 1 because
  completion requires a pass. `first_pass_rate` is the fraction that passed with zero fix rounds.
- `fix_rounds` sums all rounds, counting an empty field as zero.
- `avg_duration_s` averages elapsed seconds from `started` to `finished`, including review time.
  Tasks missing either timestamp are omitted from this average. With no durations it is `null`.
- `costs` maps each task ID to its original cost text or `null`. Entries can mix units and providers.

### `tl quota`

```
tl quota [--json] [--no-claude] [--strict]
```

Reads three sources independently; one failing never hides the others.

| Source | How | Windows |
|---|---|---|
| Claude | run `claude -p /usage --output-format stream-json --verbose` (makes no model call), timeout 60 s, stdin closed, cwd = board dir. Find the line with `type == "assistant"` and a top-level `usage_report` (or `message.usage_report`). Read `usage_report.rate_limits.limits[]`: `kind` `session` → `5h`, `weekly_all` → `weekly`, `weekly_scoped` → `weekly:<scope display_name>`; `percent` = used %, `resets_at` ISO time. | used % |
| Codex | newest `rollout-*.jsonl` (by mtime) under `$CODEX_HOME/sessions/YYYY/MM/DD/` (default `~/.codex`), looking back 14 day folders; in it, the last line containing `"rate_limits"` that parses and has `payload.rate_limits`. `primary` → `5h`, `secondary` → `weekly`; `used_percent`, `resets_at` epoch seconds. The line's `timestamp` is the data time. | used % |
| Antigravity | run `agy usage --json`, timeout 30 s. `command.data.groups[]` → provider `agy-gemini` for group name starting `Gemini`, `agy-claude` for the group containing Claude; buckets with `window` `5h`/`weekly`; used % = `(1 - remaining_fraction) * 100`; `reset_time` ISO, may be missing. | used % |

- When Claude reports `limits: null`, read the usage text in `message.content[0].text`. Missing or malformed
  content makes only Claude's status `unknown`.
- Window whose reset time is in the past: `used_percent` is `null` with note `reset since data was read`
  (the window refreshed after the snapshot; real usage since then is unknown). Such a window never counts
  toward a limit. If no window hits a limit but one is stale, the provider status is `stale` (it wins over
  `warning`; the windows still show the numbers).
- Limits are checked on the raw (unrounded) values; only the display is rounded.
- Each provider line also shows the data age (`now`, `12m`, `13h`).
- Limits (status per provider, worst window wins), from the caps in `TL_CAPS`:
  - any window ≥ 100 → `limited`.
  - weekly ≥ its cap → `limited` (`agy-gemini`: only above its cap); 5h ≥ its cap → `limited`.
  - weekly ≥ its cap - 10 → `warning` (not for `agy-gemini`).
  - Otherwise `ok` (or `stale`, see above). A source that could not be read → `unknown` with the reason.
- Human output: one block per provider: `claude  ok  5h 25% (resets 12:00)  weekly 45% (resets Tue 09:00)  age now`.
- `--json`: `{"claude": {"status", "windows": [{"name", "used_percent", "resets_at", "note"}], "data_time", "source", "error"}, ...}`.
- `--strict`: exit 1 if any provider is `unknown`.
- Testability: the three readers are pure functions over input (`parse_claude_usage(lines)`,
  `read_codex_quota(codex_home, now)`, `parse_agy_usage(obj)`) plus a `limits(provider, windows)` function;
  the subprocess calls are thin wrappers. Env `TL_CLAUDE_USAGE_FILE` / `TL_AGY_USAGE_FILE`, when set, are read
  instead of running the command (used by tests and `selftest`).

### `tl selftest`

Runs `python3 -m unittest discover -s <root>/tests` and returns its exit code (`-t <root>` fails without `tests/__init__.py`).

## Tests (`tests/test_tl.py`, unittest, standard library)

Every test runs against a temp `TL_HOME` with a copy of `departments/` and an empty board, by invoking the
script as a subprocess (`sys.executable <root>/tl ...`) so the CLI is what gets tested. Must cover at least:

1. `new` gives `T001`, `T002`; files match the board README format exactly; `created` events written.
2. Concurrent `new` from 8 processes gives 8 distinct ids and 8 events.
3. `set` happy path through `approved → running → review → done` with started/finished set, one event per call.
4. Illegal transition, unknown field, bad enum, unknown department, missing parent: exit 2, file unchanged, no event.
5. Gate: `verdict=pass` with same-family reviewer (`claude` worker, `agy-claude` reviewer) refused;
   verdict with `--actor` other than the reviewer refused; verdict or `done` with empty acceptance/verify refused;
   `done` without pass refused; `owner` reviewer allowed; changing `acceptance` after a pass clears the verdict.
6. Fix rounds: two `fix` cycles OK, third refused with the escalate message; `review -> escalated` then allowed;
   `rounds=` by hand refused.
6b. Final task: `title=` refused, `result=` allowed. `parent` self-reference and cycle refused.
7. List appends (`acceptance+=`) and clearing; body text preserved across `set`.
8. `list` (filters, `--tree`, `--json`, empty board) and `show --events`.
9. Quota parsers on `tests/fixtures/` (`claude-usage.jsonl`, `agy-usage.json`, `codex-home/`): values,
   window names, stale-window rule (null + `stale`) with an injected `now`, each limit threshold with caps set by the
   test, including agy-gemini exactly at its cap (`ok`) and just above it (`limited`).
10. `tl quota --json --no-claude` with `CODEX_HOME` and `TL_AGY_USAGE_FILE` pointing at fixtures; a broken
    agy file gives `agy-gemini: unknown` while codex still reads.
11. (Replaced in Phase 6 by tests 25-30.)
11b. `events`: verbatim lines, `--task` filter, `--tail` after the filter, `--json`, empty log, bad
     `--tail`/`--task` exit 2, a non-object line exit 1.
12-21: see "Tests for run and review" below.

## Phase 4: `tl run` and `tl review`

`tl run` hands one task to its worker; `tl review` hands it to a reviewer of another family. Both run **in the
foreground** and return when the model process ends; the caller backgrounds them (Claude's background Bash,
`nohup ... &`, later the gateway). No daemon. Tested facts about headless agy: `docs/agy-permissions.md`.

**Threat model.** Workers and reviewers are trusted but fallible models, not attackers. The hard limits are the
providers' own limits: Codex `workspace-write` (applies to every command), Claude `dontAsk` plus its tool
list (commands aimed outside the working dir are denied even when allowlisted, tested), and for agy the
session allowlist itself: agy runs allowlisted commands outside its sandbox (tested 2026-12-20,
`docs/agy-permissions.md`), so agy runs get only four `git` prefixes and refuse `--allow` (decided 2026-12-20): work that needs tests or builds goes to claude or codex, and the gate runs the tests. tl's own checks catch mistakes (wrong file, stale contract, edited work after a run); they
are not meant to stop a model that deliberately attacks tl through project code. Out of scope until a model
we do not trust gets a worktree.

### Shared rules

- **Events:** two new types, `run` and `review` (add them to `board/README.md`); `data` as listed below.
- **Actor:** `--actor`, else `TL_ACTOR`, else `tl` (same as every command). Every board write of the job uses
  it, except the reviewer's own records (finding logs, the joined verify log and the verdict `set`), which use
  the reviewer as actor.
- **Contract first:** both commands refuse (exit 2) a task with empty `worker`, `acceptance` or `verify`.
- **One job per task:** check `board/runs/ID.active` under the board lock before setup. Keep the lock
  through setup, then create the file with `O_CREAT|O_EXCL` holding
  `{"pid": <tl's pid>, "pgid": null, "token", "role", "attempt"}` (`token` = `secrets.token_hex(8)`); right after
  `Popen` rewrite it with `pgid` = the child's pid. If it exists: when `pid` is alive or `killpg(pgid, 0)`
  succeeds, refuse (exit 2); when `pgid` is null and `pid` is dead (tl died between the two writes), refuse
  with `tl: incomplete ID.active, check for a leftover model process and remove it by hand` (exit 2);
  otherwise log a `run` event `{"phase": "stale", ...}`, replace it and continue. Before writing results and
  before removing it, check the file still holds this job's `token` (else write nothing more, exit 1).
  Remove it in a `finally` on every exit path.
- **Snapshot:** at start keep `worker model effort acceptance verify worktree status` of the task. Before
  writing results, under the board lock, reread the task; if any of those changed (other than what this job
  set itself), write only the end event with `"stale_contract": true`, change nothing else, exit 1.
- **Work state:** `state(worktree)` hashes length-prefixed records with SHA-256. Start with `git rev-parse HEAD`
  and `git diff --binary HEAD` (tracked content and mode changes). Include `git diff --cached --binary HEAD`
  when nonempty to cover the index while preserving existing hashes for a clean index. Then for every untracked path
  (`git ls-files --others --exclude-standard -z`, sorted) by `os.lstat` without following links: regular file →
  `F`, path, executable bit, size, bytes; symlink → `L`, path, raw `os.readlink` target; any other type →
  error `unsupported file type: <path>` (a run with it is not successful, a review with it is invalid).
  A successful run stores the hash in its end event as `state`; a valid review stores the hash it reviewed.
  Review checks it before dispatch (mismatch → exit 2) and again before writing the verdict (mismatch →
  invalid review, `reason: "work changed"`, exit 1). This also catches a reviewer whose tests edit the worktree.
- **Run files** in `board/runs/` (add `board/runs/` to `.gitignore`), attempt `n` = 1 + highest existing:
  `ID.n.prompt.txt`, `ID.n.out` (stdout), `ID.n.err` (stderr), `ID.n.last.txt` (final message), `ID.n.json`
  (metadata). Reviews use `ID.rn.*`. Metadata, written at start and rewritten atomically at the end:
  `{"task", "attempt", "role", "who", "model", "pid", "argv", "cwd", "repo", "base", "started", "ended",
  "exit", "timed_out", "denied", "state"}`; `argv` shows the prompt as `@<prompt file>`. Screens (Phase 5) read these.
- **Process:** `start_new_session=True`, stdin `/dev/null`, stdout and stderr to their own files (JSON is
  parsed from stdout only). The child env drops `TL_HOME`. `--timeout MIN` (default 60, fractions allowed)
  → `SIGTERM` to the group, `SIGKILL` 5 s later. On **every** exit path (normal end, timeout, error,
  `KeyboardInterrupt`/`SIGTERM` to `tl`): `killpg(SIGTERM)`, wait up to 5 s, then `killpg(SIGKILL)`; ignore
  `ProcessLookupError`. Nothing the model started outlives the job.
  agy runs with `--no-server` (embedded server, so it lives inside the owned process group).
  shortcut: no watching for "agy printed its result but did not exit"; agy exited promptly in all 16 headless
  tests (2026-12-19) and `--print-timeout` bounds it. Add output watching if a hang is ever seen.
- **Binaries:** env `TL_CLAUDE_BIN`, `TL_CODEX_BIN`, `TL_AGY_BIN` (defaults `claude`, `codex`, `agy`).
- **`--dry-run`:** validate, print prompt and argv, write and run nothing (no `.active`, no worktree).
- **Never in any argv:** `--dangerously-skip-permissions`, `bypassPermissions`, Claude `--channels`.
  agy always gets `--mode accept-edits` (its default mode can approve a sandbox bypass by itself).
- **Claude isolation:** every Claude run (worker and reviewer) gets `--setting-sources project` (user
  settings are not inherited), `--tools <list>` (the only tools that
  exist in the run: worker `Read,Grep,Glob,Edit,Write,Bash`, reviewer `Read,Grep,Glob,Bash`),
  `--strict-mcp-config` with no `--mcp-config` (no plugin or user MCP servers) and
  `--settings '{"enabledPlugins":{"telegram@claude-plugins-official":false},"sandbox":{"enabled":true}}'`.
  The Telegram channel only starts with `--channels`, which is never passed. Work that needs Claude's
  connectors (kind `claude-tools`) is not dispatched with `tl run`; the CEO does it in its own session.
- **Denials:** claude → stdout JSON `permission_denials`; agy → `denied_actions` (absent on a normal success,
  see the evidence file). For both: missing, `null` or `[]` = none; a non-empty list = denied.
  agy also needs stdout JSON `status == "SUCCESS"`; claude needs `is_error` false (missing = false).
  shortcut: codex has no denial field; its sandbox turns a blocked action into a failed command, and the
  reviewer reruns every verify item itself. Read `codex exec --json` events if that ever proves not enough.
- **Models never write the board state.** The live board is outside every worktree, so Codex's and agy's
  sandboxes block it; Claude is limited by `dontAsk` + its tool list. tl also checks: at the end the task file
  must equal what tl last wrote, and `git -C <worktree> status --porcelain -- board/tasks board/events.jsonl`
  must be empty (documentation such as `board/README.md` may change). Either failing → end event with
  `"board_touched": true`, no status move, exit 1.

### Workers, models, families

| worker | model must match | model id passed |
|---|---|---|
| `claude` | `claude-*` | `--model M --effort E` |
| `codex` | `gpt-*` | `-m M -c model_reasoning_effort=E` |
| `agy-gemini` | `gemini-*` | `--model M-E` |
| `agy-claude` | `claude-*` | `--model M-E` (effort `low medium high` only) |

- **No default model or effort** (decided 2026-12-20): the CEO picks both per task, for the worker (task
  `model` and `effort`) and the reviewer (`tl review --model --effort`). An empty model or effort is exit 2,
  never filled in.
- `model` must match `^[a-z0-9][a-z0-9.-]*$` and the worker's prefix; `owner` and empty worker refused.
- agy: if `model` already ends in `-low|-medium|-high|-xhigh`, that suffix is the effort (so `effort` may be
  empty) and a different `effort` is refused. Exit 2 for every mismatch.

### Allowlists

A prefix allows every argument after it (`git branch` would allow `git branch -D`), so prefixes come only from
this reviewed table; there is no free-form prefix.
- Always: `git status`, `git diff`, `git log`, `git show`, `python3 -m unittest`, `python3 ./tl selftest`, `./tl selftest`.
- `--allow NAME` (repeatable) adds one entry by name, anything else is exit 2:
  `npm-test` → `npm test`, `npm run test`; `npm-build` → `npm run build`;
  `npm-lint` → `npm run lint`; `node-test` → `node --test`.
  Adding an entry means editing this table (and the code's copy of it), which goes through review.
  (`pytest` is left out on purpose: `--basetemp` makes it delete the given directory.)
- Claude: `--permission-mode dontAsk --allowedTools <tools> Bash(<prefix>:*)...`; worker tools
  `Read Grep Glob Edit Write`, reviewer tools `Read Grep Glob` (no Edit or Write).
- agy: `--settings '{"permissions":{"allow":["command(<prefix>)", ...]}}'`. This session list **replaces**
  any global list of the user for the run (tested, `docs/agy-permissions.md`), so the global list does not apply.
- agy runs get only `git status`, `git diff`, `git log`, `git show`; `--allow` with an agy worker is exit 2
  (agy runs allowlisted commands outside its sandbox).
- Codex: no list; `-s workspace-write` is the limit.

### `tl run`

```
tl run ID [--allow NAME]... [--timeout MIN] [--prompt-file FILE] [--repo PATH] [--base REF] [--dry-run] [--actor A]
```

- Start status `approved`, `running` (retry after an unsuccessful attempt) or `fix`; anything else exit 2.
  `kind=claude-tools` refused (see Claude isolation). The task's `model` and `effort` must be set and valid
  for its worker (Workers table); empty → exit 2, no fallback.
- **Worktree:** the only accepted path is `<TL root>/.worktrees/<ID>` on branch `task/<ID>`.
  `realpath(<TL root>/.worktrees)` must be inside `realpath(<TL root>)` (refuse a redirected parent).
  New: `git -C <repo> worktree add <path> -b task/<ID>` (`--repo` default TL root; branch from the repo's
  current `HEAD`; if the branch exists, attach it without `-b`). Before creating the worktree, the first attempt records
  `repo` (realpath of `git -C <repo> rev-parse --show-toplevel`), `base_ref` (`--base`, default `main`) and
  `base` (`git -C <repo> merge-base <base_ref> HEAD`, so commits the branch inherits from a non-main checkout
  stay in the review diff). Later attempts and reviews reuse these values. If setup stopped before the
  first `run` start event, a retry with matching first-attempt metadata can create the missing worktree or
  validate and reuse it before recording its path. A worktree without that first metadata is refused.
  Before every dispatch, in `run` and `review`: the task's `worktree` equals the path, `git -C <path>
  rev-parse --show-toplevel` is the path, `--abbrev-ref HEAD` is `task/<ID>`, and `git -C <path> rev-parse
  --git-common-dir` resolves to the recorded repo's git dir; else exit 2.
- **Start writes** (one `set`): `status=running` only when coming from `approved`; `model`, `effort`, `worktree`
  when they change; `verdict=` (new work voids any earlier verdict). Then a `run` event `{"phase": "start", "attempt", "who", "model", "worktree"}`.
- **Prompt** (saved to the prompt file):
  ```
  You are a Toptepe Labs worker: <worker>, model <model>, task <ID>.
  Work only inside <worktree> (git worktree, branch task/<ID>). Read its AGENTS.md (or CLAUDE.md) first.
  Do not commit, push, install, or write outside the worktree. Do not edit board/tasks or board/events.jsonl
  and do not run tl set/log/new/run/review: tl records your result. Do not ask questions: if blocked, stop and say why.
  Run every verify item; fix your work until they pass. Items starting with `gate:` are for the reviewer:
  write `skip` for those, and only for those.
  <shell rules>
  If this is a fix round, the findings to fix are the latest log events below.
  End your reply with these lines:
  DONE: yes|no
  CHANGED: <path>                   (one line per changed file)
  VERIFY: <verify item> -> pass|fail|skip <one line>   (one line per verify item, same order)
  NOTE: <what the CEO must know>    (optional)
  --- task and events ---
  <output of `tl show ID --events`>
  --- department card ---
  <departments/<department>.md verbatim; omitted when the task has no department>
  --- extra ---                     (only with --prompt-file)
  <file content>
  ```
- `<shell rules>` (same in run and review) for claude and agy, with `<prefixes>` = the exact list of this
  run (defaults, then each `--allow` entry; agy: the four `git` prefixes only), each in backticks, joined by `, `:
  ```
  Shell: the ONLY shell commands allowed in this run start with: <prefixes>.
  Pipes, ;, &&, redirection and every other program are denied. A denied call ends the run or makes it
  count as failed, even if you recover. Read and search with <file tools>, never the shell.
  ```
  `<file tools>` = `the Read, Grep and Glob tools` for claude, `your file tools` for agy. For codex instead:
  `Shell: there is no command list in this run; the Codex sandbox (-s workspace-write) is the limit.`
- **Command,** cwd = worktree:
  - claude: `claude -p <prompt> --model M --effort E --permission-mode dontAsk --allowedTools ...
    --output-format json --no-session-persistence <Claude isolation flags>`.
    Final message = stdout JSON `result`; denials = `permission_denials`.
  - codex: `codex exec -m M -c model_reasoning_effort=E -s workspace-write -C <worktree> -o <last file> <prompt>`.
    Final message = the `-o` file.
  - agy: `agy -p <prompt> --model <id> --mode accept-edits --no-server --settings <allowlist> --output-format json
    --print-timeout <timeout>m`. Final message = stdout JSON `response`; `denied_actions` → `denied`.
  - Tested with the real program: with these flags the init event lists only the given tools, no MCP
    servers and no telegram plugin; an off-list `touch` and `find -delete` are denied and land in
    `permission_denials`; read-only forms such as `find . -name x` are allowed by Claude's built-in read-only
    rule even when not listed.
- **Success** = exit 0, not timed out, no denials, last `DONE:` line is `yes`, a `VERIFY:` line for every
  verify item, none says `fail`, `skip` only on `gate:` items, board checks clean. The end event then stores `state(worktree)`. Then `set status=review` (from `running` or `fix`).
  Otherwise the status stays; the CEO reruns (`tl run` again), or sets `failed` (from `running`) or
  `escalated` (from `fix`).
- End event `{"phase": "end", "attempt", "who", "model", "exit", "timed_out", "duration_s", "done", "changed",
  "denied", "verify_ok", "success", "state"}`.
- **Exit code:** 0 success; 124 timeout; else the model's non-zero code; else 1.
- Never commits, merges or removes a worktree. After the gate passes the CEO commits on `task/<ID>` and merges.

### `tl review`

```
tl review ID --model M --effort E [--reviewer codex|claude] [--allow NAME]... [--timeout MIN] [--dry-run] [--actor A]
```

- `--model` and `--effort` are required: the reviewer's model and effort, chosen by the CEO for this review.
  They are checked with the Workers table rules for the reviewer (`codex` → `gpt-*`, `claude` → `claude-*`;
  effort `low medium high xhigh`); missing or invalid → exit 2 before dispatch. There is no built-in reviewer
  model or effort.

- Status must be `review` and the task must have a valid worktree (rules as in `run`); tasks without one are
  reviewed by hand per `departments/qa.md`. `kind=acceptance` is refused (the owner is that gate) and so is
  `kind=research` (source checks need web tools neither automated reviewer has; the CEO or another-family
  reviewer checks sources by hand).
- The reviewed work is the task's **last successful `run` end event**: its worker (`who`) must equal the task's
  `worker` and its `state` must equal `state(worktree)` now; no such event, or any mismatch → exit 2 (before dispatch).
- Reviewer: `--reviewer`, else that worker's family anthropic → `codex`, openai or google → `claude`. Only
  `codex` and `claude` run here; it must be another family than that worker (exit 2 otherwise). agy reviewers are not
  automated: agy cannot run commands without also being able to edit the work. If Claude is at its cap for
  Codex work, the CEO gets an agy-claude review by hand.
- Prompt: `departments/qa.md` verbatim, then:
  ```
  RUN BY tl review: tl records everything. Do not run tl set, log, new, run or review; ignore those steps
  above. Safe verify commands such as `python3 ./tl selftest` are fine. The task and its events are below,
  so you need no `tl show`.
  Work to review: <worktree>, branch task/<ID>, base <base> (this is the QA card's `main`).
  Review all of: <diff commands>. Do not edit anything.
  <shell rules>                     (see tl run)
  End with exactly these lines:
  VERDICT: pass|fail
  FINDING: <file:line> <problem> | fix: <one line>      (zero or more)
  VERIFY: <verify item> -> pass|fail <one line>         (one per verify item, same order)
  --- task and events ---
  <output of `tl show ID --events`>
  ```
- `<diff commands>`: for codex (cwd elsewhere) `git -C <worktree> diff <base>...HEAD`, `git -C <worktree> diff HEAD`,
  `git -C <worktree> diff --cached HEAD`, `git -C <worktree> status --porcelain`. Claude uses the same commands
  without `-C <worktree>` from the worktree.
- Command:
  - codex: `codex exec -m M -c model_reasoning_effort=E -s workspace-write -C <fresh temp dir>
    --skip-git-repo-check -o <last file> <prompt>` (empty cwd keeps the work read-only for Codex; not
    `-s read-only`, which blocks the temp dirs tests need).
  - claude: `claude -p <prompt> --model M --effort E --append-system-prompt <qa-gate body> --permission-mode dontAsk --allowedTools <reviewer tools>
    --output-format json --no-session-persistence <Claude isolation flags>`, cwd = worktree.
    `<qa-gate body>` = `~/.claude/agents/qa-gate.md` (if missing: `agents/qa-gate.md` beside the `tl` script, wherever `TL_HOME` points) without its front matter. Not `--agent qa-gate`: with
    `--setting-sources project` user agents are not loaded (`--agent 'qa-gate' not found`, tested 2026-12-19).
- A verdict is **valid** only if: exit 0, not timed out, no denials, `state(worktree)` unchanged, the last
  `VERDICT:` line is `pass` or `fail` (case-insensitive), and there is a `VERIFY:` line for every verify item.
  A `pass` whose `VERIFY:` lines are not all `pass` is invalid. Invalid → `review` event `{"attempt", "who", "valid": false,
  "reason"}`, nothing else written, exit 1 (124 on timeout).
- Valid → under the lock, after the snapshot check: one `log` event per `FINDING:` line and one joining the
  `VERIFY:` lines, all with `--actor <reviewer>`; then one `set` with `--actor <reviewer>`:
  `reviewer=<R> verdict=<v>` and, on `fail`, `status=fix` (or `status=escalated` if `rounds` is 2). `reviewer`
  is set only here, never before the verdict. On `pass` the status stays `review` (CEO final check). Then
  a `review` event `{"attempt", "who", "valid": true, "verdict", "findings", "state"}`. Exit 0.

### Changes to existing `tl set` rules

- Becoming `fix` or `running` clears `verdict` unless the same call sets it (a fail verdict + `status=fix`
  keeps the fail). New work never inherits an old pass.
- Becoming `done` requires the task's `worker` and `state(worktree)` to match `who` and `state` from the last
  successful `run` end event, if any. The other-family rule therefore applies to the worker who ran the task,
  including for a hand review recorded with `tl set`. If a valid `review` event exists after that run, it must
  be a `pass` with the same `state`. Otherwise exit 2 with the reason. Tasks without runs keep today's rule.
- `kind=acceptance`: a verdict needs `reviewer=owner` (and so does `done`). Changing `kind` clears `verdict`.

### Tests for run and review (`tests/test_tl.py`)

No real model is called. Fakes are Python scripts in a temp dir (`TL_*_BIN`) that record argv, cwd and env to
a file and answer in their tool's real contract: claude and agy print JSON on stdout (plus noise on stderr),
codex writes the `-o` file. The test env `PATH` holds the directories of `git` and `sys.executable`.

12. `--dry-run` for all four workers: required flags present (claude `dontAsk`, telegram off; codex
    `-s workspace-write -C <worktree>`; agy `--mode accept-edits` + allowlist JSON); forbidden strings in no
    argv; nothing written, no worktree. The claude and agy prompts hold `<shell rules>` with the exact
    prefix list (defaults plus the `--allow` entries); the codex prompt holds the sandbox line and no list.
13. Happy path on a temp git repo: worktree `.worktrees/ID` on `task/ID`, `approved → running → review`,
    start and end events, metadata complete, last-message file, child cwd = worktree, `TL_HOME` not in child env.
14. Unsuccessful: `DONE: no`; non-zero exit; a missing or `fail` `VERIFY:` line; `skip` on a non-`gate:` item;
    agy `denied_actions` non-empty (absent, `null` or `[]` is fine); agy `status` other than `SUCCESS`;
    claude `is_error: true`; an untracked FIFO in the worktree;
    timeout (exit 124). Status stays; a second `tl run` on the `running` task works (attempt 2).
    The fake spawns a child that ignores `SIGTERM`; after every case that child is gone.
15. Refused with exit 2 and nothing written: status `proposed`/`review`/`done`; worker `owner`/empty;
    empty acceptance; empty `model`; empty `effort` (no default fills either);
    model of another family (`agy-gemini` + `claude-opus-5-5`); conflicting agy effort
    suffix; `--allow` with anything but a table name (`*`, `/bin/sh`, `python3`, `git branch`, `npm-test; rm x`);
    kind `claude-tools`; `worktree` pointing at the TL root or another task's worktree; a hand-made worktree
    without first-attempt metadata; `.worktrees` as a symlink out of the TL root; a live `.active` file
    (live pid, and dead pid with a live process group), and an incomplete one (null pgid, dead pid).
    Claude argv has `--setting-sources project`, the exact `--tools` list per role and `--strict-mcp-config`;
    agy argv has `--no-server`; `base` is the merge-base with `--base` when the repo is on another branch.
16. Stale `.active` (dead pid, dead group) is cleared with a `stale` event; a foreign token at the end → no
    result written. A contract change during the run (fake edits the task's acceptance via a direct file write)
    → `stale_contract`, no status move. A fake that writes `board/tasks/` in the worktree or the live task file
    → `board_touched`, no status move; one that edits `board/README.md` in the worktree is fine. Claude fake JSON
    with `permission_denials` → not successful. A `skip` VERIFY line still allows success; `fail` does not.
    Start clears an existing verdict.
17. `fix` task: worktree reused, status stays `fix` until success, then `review`; prompt holds the findings.
18. `review` defaults (claude worker → codex; codex and agy-gemini workers → claude), same-family and agy
    `--reviewer` refused, no worktree refused, `kind=acceptance` refused, no successful run refused, task
    `worker` changed after the run refused, worktree edited after the run refused (state mismatch, exit 2),
    `kind=research` refused; the end event's `who` alone decides the default reviewer.
    State: an executable-bit change and a symlink retarget each change `state(worktree)`.
    The claude reviewer prompt uses `git diff` without `-C`, the codex one with `-C`; the claude one lists the
    shell prefixes, the codex one has the sandbox line.
    The claude reviewer argv has `--append-system-prompt` with the qa-gate body and no `--agent`.
    Reviewer `--model`/`--effort`: missing either, empty model, effort outside the enum, a model of the wrong
    prefix for the reviewer, or an invalid model id → exit 2, nothing written; given values reach the argv
    (codex `-m`/`-c model_reasoning_effort=`, claude `--model`/`--effort`) and the run metadata.
19. `review` valid pass: findings logged with actor = reviewer, verdict set in the same call as `reviewer`,
    status stays `review`. Valid fail: `fix`, `rounds` 1; with `rounds` 2: `escalated`.
20. `review` invalid: no `VERDICT:`; non-zero exit with a `pass` line; missing `VERIFY:` line; pass with a
    failing `VERIFY:`; the fake edits the worktree during review; exit 1, verdict and status unchanged,
    one `valid: false` event.
21. `tl set` changes: `review → fix` by hand clears a pass; `done` refused when the passing review's state does
    not match the run's or the worktree's; a hand-reviewed task (no review event) reaches `done` with a
    `tl set` pass when the worktree still matches the run's state, and is refused when it does not; `kind=acceptance` verdict refused unless `reviewer=owner`;
    changing `kind` clears `verdict`.

## Phase 5: `tl up`

```
tl up [--no-attach] [--dry-run]
```

Opens the terminal HQ: one tmux session that outlives the terminal window. Run it from Ghostty.
- Session `toptepe` (env `TL_TMUX_SESSION` overrides, for tests); tmux binary from `TL_TMUX_BIN` (default `tmux`).
  tmux not found → exit 2 `tl: tmux not found`.
- Session exists (`has-session -t =toptepe`, exact match) → only attach: `switch-client -t =toptepe` when `$TMUX` is
  set, else `attach-session -t =toptepe`. Nothing else is changed.
- Otherwise create it, all with `-t` targets inside this session:
  1. `new-session -d -s toptepe -n hq -c <repo root> -x 240 -y 60 claude --plugin-dir <repo root>/hq/panel`
     (left pane: Jarvis, the CEO, with the HQ pane mod from `hq/panel`).
  2. `split-window -h -l 40% -t toptepe:hq -c <repo root> env PIXTUOID_NO_TRUECOLOR_WARN=1 pixtuoid`
     (right pane: the pixel office).
  3. `set-option -w -t toptepe:hq allow-passthrough on` (Kitty graphics reach Ghostty; `on`, never `all`).
  4. `set-option -t toptepe mouse on`.
  5. `select-pane -t toptepe:hq.0`, then attach as above unless `--no-attach`.
- Never touches other sessions (other tools run their own): no `-g`, no `kill-*`, no `source-file`.
- `--no-attach`: create (or find) the session, print `tl: session toptepe ready (tmux attach -t toptepe)`.
- `--dry-run`: print each tmux argv as one JSON line, run nothing (the `has-session` check still runs).
- Exit code: tmux's, or 0 with `--no-attach`/`--dry-run`.

Tests (fake tmux from `TL_TMUX_BIN` that records argv and answers `has-session` from an env var):
22. New session: the exact command sequence above; no argv contains `-g`, `kill-`, `source-file` or `all`.
23. Existing session: only `has-session` and `attach-session` (or `switch-client` with `TMUX` set).
24. `--dry-run` runs nothing but `has-session`; `--no-attach` skips the attach; missing tmux binary → exit 2.

## Phase 6: `tl notify` and changes to `tl set`


### `tl` changes

- `tl set ... --from STATUS`: under the board lock, refuse (exit 2, `tl: <id> is <status>, not <STATUS>`)
  when the current status differs. No other effect.
- `TL_DENY_ACTORS` (comma list): any write command whose effective actor is in it → exit 2
  `tl: actor <name> not allowed here`. The gateway sets it for the CEO process; the CEO's commands must start
  with `./tl`, so it cannot drop the variable. While it names the owner, no actor can move a task from
  `proposed` to `approved`.

### `tl notify`

```
tl notify [--level important|info] [--task ID] [--dry-run] TEXT
```

- Sends TEXT (prefixed `[Txxx] ` with `--task`) to `allowFrom[0]` via `sendMessage`, split at 3900 chars.
  Token and chat from `TL_TG_DIR`, API from `TL_TG_API`; missing → exit 1 `tl: telegram not configured`.
- Level: default `important`. `info` is sent only when `TL_NOTIFY_LEVEL=info`, else exit 0 `tl: info notification skipped`.
- Rate limit: under `fcntl.flock` on `board/runs/notify.lock`, count entries of the last hour in
  `board/runs/notify.jsonl` (one entry `{"at", "level", "task"}` per message part); if count + parts > 20, send
  nothing, exit 1 `tl: notify rate limit (20/h)`; else append the entries, then send (still under the lock).
- `--dry-run`: print the payload JSON (chat id, text parts) without the token; send and record nothing.
- `TL_NOTIFY=0` disables sending (exit 0, `tl: notify disabled`); the test suite sets it except in tests 25-30.
- **Automatic, important level**, after any tl write (in `tl set`, `tl run` or `tl review`) that moves a task
  to `escalated` or `failed`, or moves a `kind=acceptance` task to `review`. Text `<id> <status>: <title>`.
  Each is a status move, so it fires once. Approval requests are sent by the CEO itself (`tl notify`, skill
  steps 5 and 10, also for a finished big job); routine moves and finished small jobs send nothing. A failed notify prints `tl: notify failed:
  <reason>` to stderr and never changes the command's exit code or its board write.


### Tests for `tl notify`

`tl` (`tests/test_tl.py`, with the fake Telegram of `tests/fake_telegram.py`):
25. `notify` sends one `sendMessage` to `allowFrom[0]` with the `[Txxx] ` prefix; over 3900 chars → two messages.
26. `--dry-run` prints chat id and text, never the token, sends nothing; missing `.env` → exit 1.
27. `info` skipped by default, sent with `TL_NOTIFY_LEVEL=info`; `TL_NOTIFY=0` sends nothing.
28. Rate limit: 19 recent entries + a two-part message → exit 1, nothing sent; entries older than an hour do not
    count; 4 concurrent callers at 18 entries → at most 2 sent in total.
29. Automatic notify on each trigger above (incl. `tl review` reaching `escalated`); none on other moves (root
    `done`, `tl new --status proposed` included); with the
    fake server down, `tl set` still exits 0, writes the board and prints `tl: notify failed`.
30. `--from`: matching status applies, other status → exit 2 and no change. `TL_DENY_ACTORS=owner` with
    `--actor owner` → exit 2; with `--actor ceo` → allowed.
