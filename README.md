# Toptepe Labs

A small company of AI workers that runs in your terminal. You are the owner. One Claude Code session is the
CEO: it splits a job into tasks, hands each task to a coding agent (Claude Code, Codex or Antigravity), has the
result checked by a model of another family, and reports to you.

It is a set of plain files and scripts:

- `tl`: one Python script. The task board, the dispatch of workers and reviewers, and the quota reader.
- `board/`: the tasks as Markdown files and an append-only event log.
- `departments/`: one card per kind of work, with the preferred worker, the backup and the checks.
- `command-center/`: a read-only web page for your own computer that shows the board, the workers and their
  quotas. `/tv` is a version for a large screen.
- `mac/notch/`: a small Mac program that makes the notch of a MacBook say which chat or task finished.
- `hq/`: a tmux and Ghostty setup, and a Claude Code pane that shows the board.
- `skills/toptepe-ceo/` and `agents/qa-gate.md`: the instructions for the CEO and for Claude as a reviewer.

![The office scene of the Command Center: each worker at a desk with its current task, and one task waiting for the owner](docs/images/office.jpg)

The office scene on the TV page. Workers sit down when a task starts, finished work goes to the review gate, and
a light over the owner's desk means that a decision is waiting. Your own open Claude Code chats are there too: a
working chat puts Claude at the desk, and a finished one waits on the owner's desk for ten minutes.

![The overview page of the Command Center: weekly quotas against the caps, the board and the event feed](docs/images/overview.jpg)

The overview page. All pictures here show invented tasks, chats and numbers.

![The notch of a MacBook grown into a dark glass panel that says: Landing page copy, finished, your turn](docs/images/notch-news.jpg)

![The same panel with the pointer on it: a list of four chats, one finished, two working and one idle](docs/images/notch-list.jpg)

The notch. It grows for six seconds when a chat finishes, or a task finishes, fails or needs you. Move the pointer
onto it for the list, and click a chat to bring its Terminal tab to the front.

## What you need

- macOS. Linux may work but was not tested.
- Python 3.11 or newer. The `python3` that comes with macOS is 3.9 and is too old. There are no packages to
  install.
- git.
- To run tasks: at least **two** of these command line tools, from different model families, installed and
  logged in with your own accounts: `claude` (Claude Code), `codex` (Codex), `agy` (Antigravity). With only one
  family there is no automatic review, because a worker's own family may not review it; you would have to check
  every task yourself. Automatic reviews are done by `claude` or `codex`.
- For the notch: a MacBook with a notch, macOS 26 or newer and Apple's command line tools
  (`xcode-select --install`).
- Optional: Node.js 22 or newer for the tests of the screens; Google Chrome for the browser test; `tmux`,
  Ghostty and `pixtuoid` for the terminal HQ.

The tools use your subscriptions or credits. Toptepe Labs does not add a cost, but every task uses some of them.

## Quick start

Get the files into a folder, by cloning or downloading, and open a terminal in it.

```
python3 --version          # must be 3.11 or newer
./tl selftest              # about a minute; uses fake programs, calls no model
./tl list --tree           # the invented sample board
./tl quota                 # what is left of each tool; "unknown" for tools you do not have
sh command-center/run.sh   # then open http://127.0.0.1:8765/ and http://127.0.0.1:8765/tv
```

`tl run` works in git worktrees, so the folder must be a git repository with a `main` branch and at least one
commit. If you downloaded the files without git:

```
git init -b main
git add -A
git commit -m "Start"
```

Start with your own empty board:

```
rm board/tasks/T*.md board/events.jsonl
```

Give Claude Code the CEO skill, and put `tl` on your `PATH` (the HQ pane needs that):

```
mkdir -p ~/.claude/skills ~/.local/bin
cp -R skills/toptepe-ceo ~/.claude/skills/
ln -s "$PWD/tl" ~/.local/bin/tl
```

Then start `claude` in this folder and give it a job, or open the terminal HQ with `tl up` (see `hq/README.md`).

## The notch

The program reads the Command Center on this computer, so keep that running, and give both the same `CC_PORT` if you
change it. It connects to nothing else.

```
mac/notch/build.sh             # compiles it and checks its logic; installs nothing
mac/notch/notch --show list    # invented data; Control-C ends it
mac/notch/notch                # the real thing
```

To start it at login, follow the note at the top of `mac/notch/com.toptepe.labs.notch.plist.template`.

After the six seconds a small sign and a count stay, in the colour of the most urgent news:

| Colour | Meaning | Until |
|---|---|---|
| red | a task failed or was escalated | you have seen it in the list |
| violet | a task waits for your decision | you have decided |
| green | a chat finished | you have seen it in the list, its next prompt, or ten minutes |

A finished task is only said, it leaves no sign.

A click on a chat works for Claude Code in Apple's Terminal. macOS asks once whether the program may control
Terminal, and again after every new build. In other terminal programs the click only opens Terminal.

## How a task runs

By hand it looks like this. The CEO session does the same steps for you.

```
./tl new --title "Add a --version flag" --dept engineering --kind code-change \
  --worker codex --model <a gpt- model> --effort medium \
  --accept "tool --version prints the version" --verify "python3 ./tl selftest" --status approved
./tl run T001
./tl review T001 --model <a claude- model> --effort medium
```

1. A task has acceptance lines (what must be true) and verify lines (checks that prove it). Big jobs start as
   `proposed` and wait for your approval: `./tl set T001 status=approved --actor owner`.
2. `tl run` makes a git worktree on the branch `task/T001`, starts the worker there with the task and its
   department card, and moves the task to `review` only if the worker reports a pass for every check.
3. `tl review` starts a reviewer of another family. It records a verdict and its findings. After a fail the
   worker gets the findings and tries again, at most twice. Then the CEO has to decide.
4. After a pass the CEO looks at the result itself, commits on the task's branch, merges it and sets the task
   to `done`. `tl` never commits, merges or pushes.

The board format is in `board/README.md`. The full behaviour of `tl` is in `docs/tl-spec.md`.

## Settings

Environment variables. The defaults are in the `DEFAULTS` block at the top of `tl`.

| Variable | Default | Meaning |
|---|---|---|
| `TL_OWNER` | `owner` | your id on the board, in lower case |
| `TL_OWNER_NAME` | the id with a capital letter | your name on the screens |
| `TL_ZONE` | `local` | the name of your time zone on the TV; times always follow the computer's clock |
| `TL_CAPS` | empty: 100 for everyone | highest quota use in percent, weekly or weekly/five hours, for example `claude=80 codex=50/60` |
| `TL_HOME` | the folder of `tl` | where `board/` and `departments/` are |
| `CC_PORT` | `8765` | port of the Command Center, read by the notch too |
| `TL_NOTIFY` | on | `0` turns Telegram messages off |

Choose the owner's id before your first task, and delete the sample board first. `tl` cannot read tasks that carry
an older id.
The screens show the caps. `tl quota` prints only the use and a status; the caps decide when that status becomes
`warning` or `limited`. `tl run` does not stop at a cap; the CEO is told to respect it.

`tl notify` and the automatic messages (a task failed, was escalated, or an acceptance task waits for you) go out
through your own Telegram bot. They need two files in `~/.claude/channels/telegram`:

- `.env` with the line `TELEGRAM_BOT_TOKEN=<the token of your bot>`
- `access.json` with `{"allowFrom": ["<your Telegram user id>"]}`. Messages go to the first id in the list. Send
  your bot a message first, because a bot cannot start a chat.

If one of them is missing, `tl notify` stops with exit code 1, and for an automatic message `tl` prints "notify
failed" and goes on. Set `TL_NOTIFY=0` if you do not want messages.

## Safety

- Workers run on your computer with your accounts. They are treated as helpers that make mistakes, not as
  attackers. Do not point this at code or tasks you do not trust.
- `tl` never passes the flags that switch off permission checks. Claude gets a short list of tools and
  commands, Codex runs in its own sandbox, and Antigravity gets only `git status`, `git diff`, `git log` and
  `git show`, because it runs allowed commands outside its sandbox (`docs/agy-permissions.md`).
- The lists fix only how a command starts. Every option after that is allowed, and some options write: `git diff`,
  `git log` and `git show` can write any file your account can write, with `--output=`.
- A worker writes in its own worktree and may not touch the board. `tl` checks that afterwards.
- `AGENTS.md` lists what always needs your approval: deleting, sending, spending, installing, publishing.
  That is an instruction to the models, not a lock.
- The Command Center only answers on this computer and has no buttons that change anything. The key `b`
  switches to broadcast mode, which hides task titles and shows "Owner" and "local" in place of your name and
  time zone. Check the screen yourself before you show it.
- **Your board is private data.** `tl` writes task titles, notes and full folder paths with your user name to
  `board/`, and git tracks that folder. If you push a copy you have worked in, you publish them.

## Limits

- Version 1. It was made for one person on one Mac and used there; expect rough edges elsewhere.
- The notch shows chat names and task titles even when the screens are in broadcast mode. Quit it before you share
  your whole screen.
- Tested on macOS only. Linux was not run.
- The Telegram gateway, which lets the owner talk to the company from a phone, is not part of version 1. The
  one in use is tied to a private setup. Comments in `tl` that mention a gateway mean that program.
- The radar panel on the screens stays empty: the program that fills it is not part of version 1.
- The CEO is always called Jarvis on the screens. There is no setting for that name yet.
- The quota readers depend on the output of other programs and can break when those change.
- Model names in the cards and tests are examples and get old. The CEO picks the model for every task.

## Tests

`./tl selftest` runs the Python tests. `node --test tests/test_command_center_app.mjs` tests the screens without a
browser. `node tests/command_center_e2e.mjs` opens Chrome, takes several minutes and needs a board with tasks.

## Licence

The code is MIT, see `LICENSE`. The Toptepe Labs logo is not; `NOTICE` says which files that is and lists the
parts by others.
