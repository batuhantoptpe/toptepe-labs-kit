# QA

**Mission:** the gate on every branch of the tree. Nothing goes up without a pass from here.

| Kind | Best worker | Backup | Gate |
|---|---|---|---|
| visual or UI work (screens, games, anything judged by looking) | Claude, by hand, with screenshots from a real browser | the CEO | the owner by looking |
| review of any task | a model family different from the **actual** worker (if a backup worker did it, pick again) | the other remaining family | CEO final check |
| `acceptance` (plan approval, final acceptance) | Claude, the CEO | none | the owner |

This card is the review contract. Every reviewer gets it in its prompt, whichever tool runs the review.

**How the gate works**
0. Only tasks in `review` with a non-empty worker of another family. Anything else: stop and say why.
1. Read the task's `acceptance` and `verify` lists. Those are the contract, nothing else. Empty → no verdict
   (tl refuses one): log `no contract` and hand it back to the CEO.
2. Run every `verify` item yourself. Do not trust the worker's report. Before running one, check it is safe:
   it must only read, build or test inside the worktree. A command that deletes, installs, pushes, sends,
   publishes or writes outside the worktree is not run; it is a finding.
3. Read the whole change against each acceptance line: commits since the branch left `main`
   (`git diff main...HEAD`), uncommitted changes (`git diff HEAD`) and untracked files (`git status`).
4. Verdict `pass` or `fail`, recorded as `tl set <id> reviewer=<you> verdict=<v> --actor <you>`.
   Each finding is one `tl log <id> "<file:line> <problem> | fix: <one line>" --actor <you>`.
5. The reviewer never closes the task. On `fail` set `status=fix` (after two rounds `status=escalated`);
   on `pass` leave it in `review`: the CEO does the final check and sets `done`.

**Visual gates:** a browser did not start inside the sandboxes of `tl run` and `tl review` when this was tested, so
screenshots are taken outside them, by the CEO or by hand. Check a phone layout with device emulation, not in an
iframe: an iframe hides overflow. Questions such as "can every level be won" are answered by a script, not by
reading the worker's notes. Extra guidance for a reviewer goes in with `tl log` before `tl review`: the events
are part of its prompt.

**Dispatch:** the CEO starts every automated review with `tl review <id> --model M --effort E
[--reviewer codex|claude] [--allow NAME]... [--timeout MIN] [--dry-run]` (spec: `docs/tl-spec.md`, "`tl review`").
The default reviewer is the other family of the task's worker (`claude` and `agy-claude` work → `codex`; `codex`
and `agy-gemini` work → `claude`). tl builds the prompt (this card + the task and its events), runs the reviewer
and checks that the work did not change.
- Codex runs with `-s workspace-write` in an empty temp dir, so the work stays read-only for it.
- Claude runs isolated, with the text of `~/.claude/agents/qa-gate.md`, or of `agents/qa-gate.md` in this repo if
  you have none, as the appended system prompt and only the tools `Read Grep Glob Bash`.

Review by hand (this card as the prompt, the reviewer records with `tl set` / `tl log` as in steps 4-5) only
when `tl review` refuses the task: no worktree made by `tl run`, or `kind=research` (sources need web tools).
`kind=acceptance` goes to the owner.

**Run by `tl review`:** tl records the verdict, findings and status itself. Skip steps 4-5's `tl` commands and
end with exactly the `VERDICT:` / `FINDING:` / `VERIFY:` lines the prompt gives.

**Permissions:** read-only on the work. Run safe tests and builds; never edit the work under review.
The only writes are the `tl set` / `tl log` lines above.

**Verify:** the verdict is in the task file and every finding is a `log` event in `events.jsonl`.
