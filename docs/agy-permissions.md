# How Antigravity's command line handles permissions without a person

Findings from tests with `agy` 1.6.1 on macOS in December 2026. They describe what these tests showed. Newer
versions may behave differently, so test again before you rely on them.

## The default mode is not used for workers

`agy -p` without `--mode` ran commands in its sandbox without asking. A write outside the project was blocked at
first. When the model then asked to bypass the sandbox, that was approved without a question and the write went
through.

## `--mode accept-edits` with a list for the session

- Allowed commands run **outside** the sandbox. With `command(touch)` on the list, a file in the home folder could
  be written. The list itself is the limit. A test command on the list runs whatever code the worker wrote.
- The list given with `--settings '{"permissions":{"allow":[...]}}'` **replaces** the user's saved list for that
  run. It is not added to it.
- A command that is not on the list is denied, the run ends, and the answer can be empty. The denial is in
  `denied_actions`.
- Reading files with agy's own file tool needs its own entry, such as `read_file(<absolute folder>)`.
- A chained command (`a && b`) is split, and every part must be on the list.

## A prefix allows every argument after it

`command(git branch)` also allows `git branch -D`. Only allow a prefix that cannot delete, install, push or send,
whatever follows it. Some that look harmless and are not:

- `rg`: `--pre` runs a program
- `pytest`: `--basetemp` deletes the given folder
- `tree`: `-o` writes a file
- `npx tsc`: can download a package

`git diff`, `git log` and `git show` can write a file with `--output=`. That risk is accepted here.

## What `tl` does

`tl run` starts agy with `--mode accept-edits`, a session list with only `git status`, `git diff`, `git log` and
`git show`, and a time limit. It refuses `--allow` for agy. Work that needs tests or builds goes to Claude or Codex,
and the review runs the tests. The flag that skips all permission checks is never used.
