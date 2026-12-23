# Board

The single source of truth for work at Toptepe Labs. Claude, Codex and Antigravity all read and write
these plain files, so this is the shared language between them. Write through `tl`, not by hand, so
every change also lands in `events.jsonl`.

## Files

- `tasks/<id>.md`: one task. Front matter (below) + free Markdown body (notes, findings, result details).
- `events.jsonl`: append-only log, one JSON object per line. Never rewritten.

## Task ids

`T001`, `T002`, ... in creation order. `tl new` picks the next free number and creates the file with
an exclusive open, so two workers can never get the same id. Ids are never reused.

## Front matter

A strict subset of YAML that the standard library can parse: the file starts with `---`, ends the block
with `---`, and between them each line is either `key: value` (a scalar string; empty means unset) or,
under a `key:` with no value, list items written as `  - item`. No nesting, no quotes needed, no
multi-line scalars. Keys appear in the order below.

| Key | Meaning |
|---|---|
| `id` | `T001` style id |
| `parent` | parent task id, empty for a root task |
| `title` | one line, English |
| `department` | a file name in `departments/` without `.md` (e.g. `engineering`) |
| `kind` | work type from the routing table (see below) |
| `worker` | `claude`, `codex`, `agy-gemini`, `agy-claude`, `owner` |
| `model` | exact model, e.g. `claude-opus-5-5`, `gpt-6.3-astra`, `gemini-4-neon` |
| `effort` | `low`, `medium`, `high`, `xhigh` |
| `status` | see Statuses |
| `acceptance` | list: what must be true for the task to count as done |
| `verify` | list: commands or checks that prove it (tests, build, screenshot) |
| `worktree` | path of the git worktree the worker uses, empty if none |
| `reviewer` | who runs the gate; must be a different model family than `worker` |
| `verdict` | `pass`, `fail`, or empty |
| `rounds` | number of fix rounds after a failed gate (max 2, then `escalated`); managed by `tl` |
| `cost` | quota spent, free text, e.g. `codex 3%, claude 1%` |
| `created` | ISO 8601 time with offset |
| `started` | when status first became `running` |
| `finished` | when status became `done`, `failed` or `cancelled` |
| `result` | one line summary of what was delivered |

`kind`, `worker`, `reviewer`, `verdict`, `rounds`, `cost`, `started` and `finished` are the scorecard:
from them the CEO learns which worker is best at which kind of work.

## Kinds

`architecture`, `code-change`, `terminal-automation`, `frontend`, `visual`, `research`,
`writing-tr`, `claude-tools`, `content`, `bulk`, `acceptance`.

## Statuses

```
proposed ──> approved ──> running ──> review ──> done
   │            │            │          │
   └────────────┴────────────┴──> cancelled
                             │          ├──> fix ──> review   (max 2 rounds)
                             │          │      └──> escalated (back to the CEO)
                             │          └──> escalated        (gate failed a third time)
                             └──> failed
```

- `proposed`: written by the CEO, waits for the owner's approval when it is part of a big job.
- `approved`: may be started.
- `running`: a worker is on it.
- `review`: the worker says it is done and its own checks passed; the gate is running.
- `fix`: the gate failed; the worker fixes it and sends it back to `review`.
- `escalated`: two fix rounds failed; the CEO decides (back to `approved`, or `failed`/`cancelled`).
- `done`, `failed`, `cancelled`: final.

## Running work

Work is handed to models with `tl`, never by pasting a prompt into another tool (spec: `docs/tl-spec.md`,
Phase 4). Both commands run in the foreground until the model exits; background them if needed.

```
tl run ID [--allow NAME]... [--timeout MIN] [--prompt-file FILE] [--repo PATH] [--base REF] [--dry-run]
tl review ID --model M --effort E [--reviewer codex|claude] [--allow NAME]... [--timeout MIN] [--dry-run]
```

- No fixed model or effort: the CEO picks both per task. `tl run` refuses (exit 2) a task whose `model` or
  `effort` is empty; `tl review` requires `--model` and `--effort` for the reviewer.
- `tl run` takes a task in `approved`, `running` (retry) or `fix`, makes or reuses the worktree
  `.worktrees/<ID>` on branch `task/<ID>`, sends the worker the task, its events and its department card, and
  moves the task to `review` only when the worker reports `DONE: yes` with a passing `VERIFY:` line for every
  verify item (`skip` only for `gate:` items) and touched nothing on the board.
- `tl review` takes a task in `review`, picks a reviewer of another family, and records its findings
  (`log`), verdict and `reviewer` (`set`). On `fail` the task goes to `fix`, or to `escalated` when `rounds`
  is already 2 (two fix rounds used); on `pass` it stays in `review` until the CEO's final check sets `done`.
  Hand reviews are only for the cases in `departments/qa.md`.
- `--dry-run` prints the prompt and argv and writes nothing. `--allow` adds a named command from the spec's
  allowlist table (`npm-test`, `npm-build`, `npm-lint`, `node-test`).
- Neither command commits or merges. After a pass the CEO commits on `task/<ID>` and merges.
- Each job leaves its prompt, output, final message and metadata in `runs/` (`ID.n.*`, reviews `ID.rn.*`;
  not in git). `runs/ID.active` marks a job in progress; only one job per task runs at a time.
- Claude work that needs its connectors (`kind=claude-tools`) is not dispatched with `tl run`; the CEO
  does it in its own session.

## Events

```json
{"ts": "2030-01-05T09:30:00+00:00", "task": "T001", "actor": "ceo", "type": "created", "msg": "..."}
```

`type` is one of `created`, `set` (field changes; `data` holds `{"field": [old, new]}`), `log` (free note),
`run` (start, end or stale job), `review` (verdict or invalid attempt).
`actor` is who did it: `ceo`, `claude`, `codex`, `agy-gemini`, `agy-claude`, `owner`, `tl`.
Read them with `tl events [--task ID] [--tail N] [--json]`.
