#!/usr/bin/env python3
"""Toptepe Labs task board, worker dispatch, quota reader, terminal HQ and Telegram notifications."""

import argparse
import fcntl
import hashlib
import json
import math
import os
import re
import secrets
import shlex
import signal
import stat
import subprocess
import sys
import time
import urllib.request
from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from zoneinfo import ZoneInfo


ROOT = Path(os.environ.get("TL_HOME") or Path(__file__).resolve().parent).resolve()
BOARD = ROOT / "board"
TASKS = BOARD / "tasks"
EVENTS = BOARD / "events.jsonl"
RUNS = BOARD / "runs"
FIELDS = ("id parent title department kind worker model effort status acceptance verify "
          "worktree reviewer verdict rounds cost created started finished result").split()
LISTS = ("acceptance", "verify")
FAMILY = {"claude": "anthropic", "agy-claude": "anthropic", "codex": "openai", "agy-gemini": "google"}

# Settings of this installation, also used by command-center/server.py. The environment overrides each one.
DEFAULTS = {
    "TL_OWNER": "owner",
    "TL_ZONE": "local",
    "TL_CAPS": "",
}


def setting(name):
    return os.environ.get(name) or DEFAULTS[name]


def bad_setting(name):
    print(f"tl: invalid {name}: {setting(name)}", file=sys.stderr)
    sys.exit(2)


def read_caps():
    """Highest use in percent: weekly, or weekly/five hours. A worker that is not named may use 100."""
    caps = {name: {"weekly": 100} for name in FAMILY}
    for item in setting("TL_CAPS").split():
        match = re.fullmatch(r"([a-z-]+)=([0-9]{1,3})(?:/([0-9]{1,3}))?", item)
        if not match or match[1] not in caps or not all(0 < int(n) <= 100 for n in match.groups()[1:] if n):
            bad_setting("TL_CAPS")
        caps[match[1]] = {"weekly": int(match[2])}
        if match[3]:
            caps[match[1]]["hourly"] = int(match[3])
    return caps


CAPS = read_caps()
ZONE = setting("TL_ZONE")  # only a name for the screens; times always follow the computer's clock
OWNER = setting("TL_OWNER")  # the human who decides: a worker, reviewer and actor id on the board
if not re.fullmatch(r"[a-z][a-z0-9-]*", OWNER) or OWNER in (*FAMILY, "ceo", "tl"):
    bad_setting("TL_OWNER")
OWNER_NAME = os.environ.get("TL_OWNER_NAME") or OWNER.capitalize()
FAMILY[OWNER] = "human"
MOVES = {
    "proposed": ("approved", "cancelled"),
    "approved": ("running", "cancelled"),
    "running": ("review", "failed", "cancelled"),
    "review": ("done", "fix", "cancelled"),
    "fix": ("review", "escalated", "cancelled"),
    "escalated": ("approved", "failed", "cancelled"),
    "done": (), "failed": (), "cancelled": (),
}
ENUMS = {
    "worker": FAMILY, "reviewer": FAMILY,
    "effort": ("low", "medium", "high", "xhigh"),
    "kind": ("architecture code-change terminal-automation frontend visual research "
             "writing-tr claude-tools content bulk acceptance").split(),
    "verdict": ("pass", "fail"),
}


class UsageError(Exception):
    pass


class Failure(Exception):
    """A runtime failure (exit 1) outside the OSError/ValueError family."""


# Automatic notifications collected by set_task, sent after the command finished its board writes.
NOTES = []


def timestamp():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def one_line(value):
    if value and value.splitlines() != [value]:
        raise UsageError("values must be one line")
    return value.strip()


def task_path(task_id):
    if not re.fullmatch(r"T[0-9]{3,}", task_id):
        raise UsageError(f"invalid task id: {task_id}")
    path = TASKS / f"{task_id}.md"
    if not path.is_file():
        raise UsageError(f"task not found: {task_id}")
    return path


def task_ids():
    ids = [p.stem for p in TASKS.glob("T*.md") if re.fullmatch(r"T[0-9]+", p.stem)]
    return sorted(ids, key=lambda name: int(name[1:]))


def front_matter(task):
    lines = []
    for key, value in task.items():
        if key in LISTS:
            lines.append(f"{key}:")
            lines.extend(f"  - {item}" for item in value)
        else:
            lines.append(f"{key}: {value}" if value else f"{key}:")
    return "\n".join(lines) + "\n"


def read_task(task_id):
    # Avoid universal newline translation in the free-form Markdown.
    text = task_path(task_id).read_bytes().decode("utf-8")
    header = re.match(r"---\r?\n(.*?)^---(?:\r?\n|\Z)", text, re.M | re.S)
    bad = ValueError(f"invalid front matter in {task_id}")
    if not header:
        raise bad
    task = {}
    key = None
    for line in header[1].split("\n")[:-1]:
        if line.startswith("  - ") and key in LISTS:
            task[key].append(line[4:].strip())
            continue
        key, sep, value = line.partition(":")
        if not sep or key in task or (key in LISTS and value.strip()):
            raise bad
        task[key] = [] if key in LISTS else value.strip() or None
    if list(task) != FIELDS or task["id"] != task_id or task["status"] not in MOVES:
        raise bad
    if any(task[k] and task[k] not in choices for k, choices in ENUMS.items()):
        raise bad
    return task, text[header.end():]


@contextmanager
def board_lock(write):
    path = BOARD / ".lock"
    if write:
        BOARD.mkdir(parents=True, exist_ok=True)
    elif not path.exists():
        yield
        return
    with path.open("a" if write else "r") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
        yield


def atomic_write(path, text, *, new=False):
    temp = NamedTemporaryFile("w", dir=path.parent, encoding="utf-8", delete=False)
    try:
        with temp as stream:
            stream.write(text)
        if new:
            os.link(temp.name, path)  # Publish only the complete file, without replacing another task.
        else:
            os.replace(temp.name, path)
    finally:
        Path(temp.name).unlink(missing_ok=True)


def save_task(task, body):
    new = not task["id"]
    if new:
        TASKS.mkdir(exist_ok=True)
        ids = task_ids()
        number = int(ids[-1][1:]) + 1 if ids else 1
    while True:
        if new:
            task["id"] = f"T{number:03d}"
            path = TASKS / f"{task['id']}.md"
        else:
            path = task_path(task["id"])
        try:
            atomic_write(path, "---\n" + front_matter(task) + "---\n" + body, new=new)
            return
        except FileExistsError:
            if not new:
                raise
            number += 1


def event(task_id, actor, kind, message, data=None, *, now=None, task=None, body=""):
    # Check that the log can be opened before publishing a task.
    with EVENTS.open("ab", buffering=0) as stream:
        if task is not None:
            save_task(task, body)
            task_id = task["id"]
            if kind == "created":
                data = {k: v for k, v in task.items() if v}
        record = dict(ts=now or timestamp(), actor=actor, task=task_id, type=kind, msg=message)
        if data is not None:
            record["data"] = data
        line = (json.dumps(record, ensure_ascii=False) + "\n").encode()
        if stream.write(line) != len(line):
            raise OSError("incomplete event write")


def validate(key, value, task_id=None):
    if key in ENUMS and value not in ENUMS[key]:
        raise UsageError(f"invalid {key}: {value}")
    if key == "department" and ("/" in value or not (ROOT / "departments" / f"{value}.md").is_file()):
        raise UsageError(f"unknown department: {value}")
    if key == "parent":
        seen = {task_id}
        while value:
            if value in seen:
                raise UsageError("parent cycle")
            seen.add(value)
            value = read_task(value)[0]["parent"]


def new_task(args, now):
    task = {key: [] if key in LISTS else None for key in FIELDS}
    task["created"] = now
    for key in ("title", "parent", "department", "kind", "worker", "model", "effort", "status"):
        value = getattr(args, key)
        if value is not None:
            validate(key, value)
            task[key] = value
    task.update(acceptance=args.accept, verify=args.verify)
    event(None, args.actor, "created", task["title"], now=now, task=task)
    return task


def transition(old, task, now):
    before, after = old["status"], task["status"]
    if before == after:
        return
    allowed = MOVES[before]
    # At the fix cap the gate must be able to escalate directly from review.
    if before == "review" and old["rounds"] == "2":
        allowed += ("escalated",)
    if after not in allowed:
        raise UsageError(f"cannot move from {before} to {after or 'empty'}; "
                         f"allowed moves: {', '.join(allowed) or 'none'}")
    if after == "running" and not task["started"]:
        task["started"] = now
    if not MOVES[after]:
        task["finished"] = now
    if after == "fix":
        rounds = int(old["rounds"] or 0)
        if rounds >= 2:
            raise UsageError("2 fix rounds used; set status=escalated")
        task["rounds"] = str(rounds + 1)


def denied_actors():
    """The gateway names the owner here for the stand-in CEO, so that it cannot act as the owner."""
    return {name.strip() for name in os.environ.get("TL_DENY_ACTORS", "").split(",")} - {""}


def set_task(task_id, assignments, actor, now, report_no_change=False, expect=None):
    old, body = read_task(task_id)
    # Checked under the board lock, so a task that moved on meanwhile is refused.
    if expect and old["status"] != expect:
        raise UsageError(f"{task_id} is {old['status']}, not {expect}")
    task = old.copy()
    verdict_set = False
    for assignment in assignments:
        key, sep, raw = assignment.partition("=")
        if not sep:
            raise UsageError("expected FIELD=VALUE")
        value = one_line(raw)
        if key.endswith("+") and key[:-1] in LISTS and value:
            key = key[:-1]
            task[key] = task[key] + [value]
        elif key in LISTS and not value:
            task[key] = []
        elif key not in FIELDS or key in LISTS or key in ("id", "created", "started", "finished", "rounds"):
            raise UsageError(f"invalid assignment: {key}")
        else:
            if value:
                validate(key, value, task_id)
            if key == "status" and task[key] != old[key] and task[key] != value:
                raise UsageError("only one status change is allowed")
            if key == "verdict":
                verdict_set = True
            task[key] = value or None

    if old["status"] == "proposed" and task["status"] == "approved" and OWNER in denied_actors():
        raise UsageError(f"{task_id} waits for {OWNER}'s own approval")
    transition(old, task, now)
    # A previous verdict cannot be carried over to a new contract or reviewer.
    reviewed = ("worker", "acceptance", "verify", "worktree", "reviewer", "kind")
    new_work = task["status"] != old["status"] and task["status"] in ("fix", "running")
    if not verdict_set and (new_work or any(task[k] != old[k] for k in reviewed)):
        task["verdict"] = None
    if task["status"] == "done" and task["verdict"] != "pass":
        raise UsageError("done requires verdict=pass")
    if task["verdict"]:
        worker, reviewer = task["worker"], task["reviewer"]
        if not all((worker, reviewer, task["acceptance"], task["verify"])):
            raise UsageError("a verdict requires worker, reviewer, acceptance and verify")
        if reviewer != OWNER and FAMILY[worker] == FAMILY[reviewer]:
            raise UsageError(f"reviewer must be from a different family or {OWNER}")
        if task["kind"] == "acceptance" and reviewer != OWNER:
            raise UsageError(f"acceptance requires reviewer={OWNER}")
        if verdict_set and actor != reviewer:
            raise UsageError("only the reviewer can set a verdict")
    if task["status"] == "done" and old["status"] != "done":
        check_done(task)

    changes = {k: [old[k], v] for k, v in task.items() if old[k] != v}
    if not MOVES[old["status"]] and changes.keys() - {"result", "cost"}:
        raise UsageError("only result and cost may change on a final task")
    if changes:
        event(task_id, actor, "set", ", ".join(changes), changes, now=now, task=task, body=body)
        status = task["status"]
        if "status" in changes and (status in ("escalated", "failed")
                                    or (status == "review" and task["kind"] == "acceptance")):
            NOTES.append(f"{task_id} {status}: {task['title'] or ''}")
    elif report_no_change:
        print("no change")
    return task


def list_tasks(args):
    for key in ("worker", "department"):
        if value := getattr(args, key):
            validate(key, value)
    tasks = []
    for task_id in task_ids():
        task, _ = read_task(task_id)
        if args.status and task["status"] not in args.status:
            continue
        if all(not getattr(args, k) or task[k] == getattr(args, k)
               for k in ("department", "worker", "parent")):
            tasks.append(task)
    rows = [(task, 0) for task in tasks]
    if args.tree:
        children = {t["id"]: [] for t in tasks}
        roots = []
        for task in tasks:
            children.get(task["parent"], roots).append(task)
        rows = []
        stack = [(t, 0) for t in reversed(roots)]
        while stack:
            task, depth = stack.pop()
            rows.append((task, depth))
            stack.extend((t, depth + 1) for t in reversed(children[task["id"]]))
        if len(rows) != len(tasks):
            raise ValueError("parent cycle on board")
    if args.json:
        print(json.dumps([t for t, _ in rows], ensure_ascii=False))
    elif not rows:
        print("no tasks")
    else:
        keys = ("id", "status", "worker", "department")
        widths = {k: max(len(t[k] or "") for t in tasks) for k in keys}
        for task, depth in rows:
            columns = [(task[k] or "").ljust(widths[k]) for k in keys]
            print("  " * depth + "  ".join(columns + [task["title"] or ""]))


def duration_seconds(task):
    if not task["started"] or not task["finished"]:
        return None
    start = datetime.fromisoformat(task["started"])
    end = datetime.fromisoformat(task["finished"])
    if start.tzinfo is None or end.tzinfo is None or end < start:
        raise ValueError(f"invalid duration in {task['id']}")
    return (end - start).total_seconds()


def scorecard(args):
    groups = {}
    for task_id in task_ids():
        task, _ = read_task(task_id)
        if task["status"] == "done":
            groups.setdefault((task["worker"], task["kind"]), []).append(task)

    rows = []
    for worker, kind in sorted(groups, key=lambda pair: (pair[0] or "", pair[1] or "")):
        tasks = groups[worker, kind]
        count = len(tasks)
        passed = [t for t in tasks if t["verdict"] == "pass"]
        durations = [s for t in tasks if (s := duration_seconds(t)) is not None]
        rows.append({
            "worker": worker, "kind": kind, "done": count,
            "pass_rate": len(passed) / count,
            "first_pass_rate": sum(int(t["rounds"] or 0) == 0 for t in passed) / count,
            "fix_rounds": sum(int(t["rounds"] or 0) for t in tasks),
            "avg_duration_s": sum(durations) / len(durations) if durations else None,
            "costs": {t["id"]: t["cost"] for t in tasks},
        })

    if args.json:
        print(json.dumps(rows, ensure_ascii=False))
    elif not rows:
        print("no done tasks")
    else:
        for row in rows:
            seconds = row["avg_duration_s"]
            duration = f"{seconds:.1f}s" if seconds is not None else "-"
            print(f"{row['worker'] or '-'}  {row['kind'] or '-'}  done {row['done']}  "
                  f"pass {row['pass_rate']:.1%}  first pass {row['first_pass_rate']:.1%}  "
                  f"fix rounds {row['fix_rounds']}  avg duration {duration}")
            for task_id, cost in row["costs"].items():
                print(f"  {task_id}  cost {cost or '-'}")


def task_events(task_id):
    if not EVENTS.exists():
        return []
    with EVENTS.open(encoding="utf-8") as stream:
        return [e for e in map(json.loads, stream) if e.get("task") == task_id]


def list_events(args):
    if args.task and not re.fullmatch(r"T[0-9]{3,}", args.task):
        raise UsageError(f"invalid task id: {args.task}")
    rows = []
    if EVENTS.exists():
        # Split on "\n" only: unescaped U+2028 inside a message must not break a line.
        lines = EVENTS.read_bytes().decode("utf-8").split("\n")
        for number, line in enumerate(lines, 1):
            if not line.strip():
                continue
            entry = json.loads(line)
            if not isinstance(entry, dict):
                raise ValueError(f"invalid event on line {number}")
            if not args.task or entry.get("task") == args.task:
                rows.append((line, entry))
    if args.tail:
        rows = rows[-args.tail:]
    if args.json:
        print(json.dumps([entry for _, entry in rows], ensure_ascii=False))
    elif not rows:
        print("no events")
    else:
        print("".join(line + "\n" for line, _ in rows), end="")


def task_text(task, body, events):
    text = front_matter(task) + body
    if not text.endswith("\n"):
        text += "\n"
    return text + "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in events)


def show_task(args):
    task, body = read_task(args.id)
    events = task_events(args.id) if args.events else []
    if args.json:
        task["body"] = body
        if args.events:
            task["events"] = events
        print(json.dumps(task, ensure_ascii=False))
    else:
        print(task_text(task, body, events), end="")


# Worktree identity and the evidence used by both gates.
def git(repo, *args):
    result = subprocess.run(["git", "-C", repo, *args], stdin=subprocess.DEVNULL, capture_output=True)
    if result.returncode:
        raise UsageError(result.stderr.decode(errors="replace").strip() or f"git {args[0]} failed")
    return result.stdout


def git_path(repo, flag):
    value = os.fsdecode(git(repo, "rev-parse", flag).rstrip(b"\n"))
    return (repo / value).resolve()


def worktree_path(task):
    parent = ROOT / ".worktrees"
    tree = parent / task["id"]
    if ROOT not in parent.resolve().parents or tree.is_symlink():
        raise UsageError(f"redirected worktree: {tree}")
    if task["worktree"] and task["worktree"] != str(tree):
        raise UsageError(f"worktree must be {tree}")
    return tree


def check_tree(tree, repo):
    if (not tree.is_dir() or git_path(tree, "--show-toplevel") != tree.resolve()
            or git(tree, "rev-parse", "--abbrev-ref", "HEAD").strip() != f"task/{tree.name}".encode()
            or git_path(tree, "--git-common-dir") != git_path(repo, "--git-common-dir")):
        raise UsageError(f"wrong worktree, branch or repository for {tree.name}")


def repository(args, task, tree):
    first = RUNS / f"{args.id}.1.json"
    if first.exists():
        has_tree = tree.exists()
        try:
            info = json.loads(first.read_bytes())
            repo, ref, base = (info[k] for k in ("repo", "base_ref", "base"))
            if not all(isinstance(s, str) and s for s in (repo, ref, base)):
                raise ValueError
            # The first run can stop before worktree creation or before recording its path.
            if not task["worktree"] or not has_tree:
                if (args.command != "run" or info["task"] != args.id or info["role"] != "run"
                        or info["attempt"] != 1 or info["cwd"] != str(tree)
                        or info["pid"] is not None or info["ended"] is not None
                        or any(e["type"] == "run" and e["data"].get("phase") == "start"
                               for e in task_events(args.id))):
                    raise UsageError("task has no worktree")
        except (ValueError, KeyError, TypeError) as exc:
            raise UsageError(f"invalid first attempt metadata: {first}") from exc
        if has_tree:
            check_tree(tree, Path(repo))
        return repo, ref, base
    if tree.exists() or args.command == "review":
        raise UsageError(f"missing first attempt metadata for {args.id}")
    repo = git_path(args.repo, "--show-toplevel")
    if args.base.startswith("-"):
        raise UsageError(f"invalid base ref: {args.base}")
    base = git(repo, "merge-base", args.base, "HEAD").strip().decode()
    return str(repo), args.base, base


def add_worktree(tree, repo):
    branch = f"task/{tree.name}"
    exists = git(repo, "branch", "--list", branch)
    git(repo, "worktree", "add", tree, *([] if exists else ["-b"]), branch)
    check_tree(tree, repo)


def check_special_files(tree):
    # Some versions of Git silently omit FIFOs and sockets from ls-files.
    ignored = set(git(tree, "ls-files", "--others", "--ignored", "--directory",
                      "--exclude-standard", "-z").split(b"\0"))
    pending = [b""]
    while pending:
        folder = pending.pop()
        with os.scandir(os.path.join(os.fsencode(tree), folder)) as entries:
            for entry in entries:
                path = folder + entry.name
                if entry.name == b".git" or entry.is_symlink() or entry.is_file(follow_symlinks=False):
                    continue
                if entry.is_dir(follow_symlinks=False):
                    if path + b"/" not in ignored:
                        pending.append(path + b"/")
                elif subprocess.run(["git", "-C", tree, "check-ignore", "-q", "--", path]).returncode:
                    raise UsageError(f"unsupported file type: {os.fsdecode(path)}")


def state(tree):
    digest = hashlib.sha256()

    def record(data):
        digest.update(len(data).to_bytes(8, "big"))
        digest.update(data)

    record(git(tree, "rev-parse", "HEAD"))
    record(git(tree, "diff", "--binary", "HEAD"))
    # Keep existing hashes for worktrees with an unchanged index.
    if staged := git(tree, "diff", "--cached", "--binary", "HEAD"):
        record(staged)
    check_special_files(tree)
    paths = git(tree, "ls-files", "--others", "--exclude-standard", "-z")
    for name in sorted(paths.split(b"\0")[:-1]):
        path = os.path.join(os.fsencode(tree), name)
        info = os.lstat(path)
        if stat.S_ISLNK(info.st_mode):
            record(b"L")
            record(name)
            record(os.readlink(path))
        elif stat.S_ISREG(info.st_mode):
            record(b"F")
            record(name)
            record(b"1" if info.st_mode & 0o111 else b"0")
            # Length-prefix the contents without buffering a whole untracked file.
            digest.update(info.st_size.to_bytes(8, "big"))
            with open(path, "rb") as stream:
                while chunk := stream.read(1024 * 1024):
                    digest.update(chunk)
        else:
            raise UsageError(f"unsupported file type: {os.fsdecode(name)}")
    return digest.hexdigest()


def last_run(events):
    review = None
    for entry in reversed(events):
        data = entry.get("data", {})
        if entry["type"] == "review" and data.get("valid") and review is None:
            review = data
        if entry["type"] == "run" and data.get("phase") == "end" and data.get("success"):
            return data, review
    return None, None


def require_state(task, run):
    tree = worktree_path(task)
    if not task["worktree"] or not tree.is_dir() or state(tree) != run.get("state"):
        raise UsageError("work changed since the last successful run")


def check_done(task):
    run, review = last_run(task_events(task["id"]))
    if run:
        # set_task checked the reviewer's family against this worker.
        if run.get("who") != task["worker"]:
            raise UsageError("no matching successful run for this worker")
        require_state(task, run)
        if review and (review.get("verdict") != "pass" or review.get("state") != run["state"]):
            raise UsageError("review did not pass on the last successful run's state")


# No default model or effort: the CEO picks both per task, for workers and reviewers alike.
MODEL_PREFIXES = {"claude": "claude-", "codex": "gpt-", "agy-gemini": "gemini-", "agy-claude": "claude-"}
PREFIXES = ("git status", "git diff", "git log", "git show", "python3 -m unittest",
            "python3 ./tl selftest", "./tl selftest")
EXTRA_PREFIXES = {
    "npm-test": ("npm test", "npm run test"), "npm-build": ("npm run build",),
    "npm-lint": ("npm run lint",), "node-test": ("node --test",),
}


def worker_model(who, model, effort):
    if not model:
        raise UsageError(f"{who} needs a model: the CEO picks it per task (no default)")
    if not re.fullmatch(r"[a-z0-9][a-z0-9.-]*", model) or not model.startswith(MODEL_PREFIXES[who]):
        raise UsageError(f"invalid model for {who}: {model}")
    suffix = model.rsplit("-", 1)[-1]
    if who.startswith("agy-") and suffix in ENUMS["effort"]:
        if effort and suffix != effort:
            raise UsageError("model suffix conflicts with effort")
        effort = suffix
    if not effort:
        raise UsageError(f"{who} needs an effort: the CEO picks it per task (no default)")
    if who == "agy-claude" and effort == "xhigh":
        raise UsageError("agy-claude does not support xhigh")
    return model, effort


def participants(args, task):
    worker = task["worker"]
    if worker not in MODEL_PREFIXES or not task["acceptance"] or not task["verify"]:
        raise UsageError("an automated job requires a model worker, acceptance and verify")
    if args.command == "run":
        if task["status"] not in ("approved", "running", "fix") or task["kind"] == "claude-tools":
            raise UsageError("run requires approved, running or fix and cannot dispatch claude-tools")
        model, effort = worker_model(worker, task["model"], task["effort"])
        return worker, model, effort, None

    if task["status"] != "review" or task["kind"] in ("acceptance", "research"):
        raise UsageError("review requires status=review and cannot dispatch acceptance or research")
    run, _ = last_run(task_events(args.id))
    if not run or run.get("who") != worker:
        raise UsageError("no matching successful run for this worker")
    family = FAMILY[run["who"]]
    reviewer = args.reviewer or ("codex" if family == "anthropic" else "claude")
    if FAMILY[reviewer] == family:
        raise UsageError("reviewer must be from a different family")
    model, effort = worker_model(reviewer, args.model, args.effort)
    return reviewer, model, effort, run


def qa_gate_body():
    # Project-only settings do not load user agents. Supply just their instructions.
    path = Path.home() / ".claude" / "agents" / "qa-gate.md"
    # Next to this script, because TL_HOME may point at a folder with only a board.
    shipped = Path(__file__).resolve().parent / "agents" / "qa-gate.md"
    if not path.exists() and shipped.is_file():
        path = shipped
    try:
        text = path.read_bytes().decode("utf-8")
    except (OSError, UnicodeError) as exc:
        raise UsageError(f"Claude review requires a readable {path}: {exc}") from exc
    if re.match(r"^---[ \t]*\r?\n", text):
        header = re.match(r"^---[ \t]*\r?\n.*?^---[ \t]*(?:\r?\n|\Z)", text, re.M | re.S)
        if not header:
            raise UsageError(f"invalid front matter in {path}")
        text = text[header.end():]
    if not text.strip():
        raise UsageError(f"missing instructions in {path}")
    return text


def shell_prefixes(who, allow):
    if who.startswith("agy"):
        # agy runs allowlisted commands outside its sandbox (docs/agy-permissions.md): nothing that runs code.
        if allow:
            raise UsageError("agy runs allowlisted commands outside its sandbox; "
                             "give work that needs tests or builds to claude or codex")
        return [p for p in PREFIXES if p.startswith("git ")]
    prefixes = list(PREFIXES)
    for name in dict.fromkeys(allow):
        prefixes.extend(EXTRA_PREFIXES[name])
    return prefixes


def shell_rules(who, prefixes):
    if who == "codex":
        return ("Shell: there is no command list in this run; the Codex sandbox (-s workspace-write) "
                "is the limit.")
    tools = "the Read, Grep and Glob tools" if who == "claude" else "your file tools"
    listed = ", ".join(f"`{prefix}`" for prefix in prefixes)
    return (f"Shell: the ONLY shell commands allowed in this run start with: {listed}.\n"
            "Pipes, ;, &&, redirection and every other program are denied. A denied call ends the run or makes it\n"
            f"count as failed, even if you recover. Read and search with {tools}, never the shell.")


def model_argv(args, who, model, effort, cwd, files):
    review = args.command == "review"
    binary = who.split("-")[0]
    exe = os.environ.get(f"TL_{binary.upper()}_BIN", binary)
    prompt = "@" + str(files["prompt.txt"])
    if who == "codex":
        return [exe, "exec", "-m", model, "-c", f"model_reasoning_effort={effort}",
                "-s", "workspace-write", "-C", cwd, *(["--skip-git-repo-check"] if review else []),
                "-o", str(files["last.txt"]), prompt]

    prefixes = shell_prefixes(who, args.allow)
    if who == "claude":
        tools = ["Read", "Grep", "Glob"] if review else ["Read", "Grep", "Glob", "Edit", "Write"]
        grants = [f"Bash({prefix}:*)" for prefix in prefixes]
        gate = ["--append-system-prompt", qa_gate_body()] if review else []
        return [exe, "-p", prompt, "--model", model, "--effort", effort, *gate,
                "--permission-mode", "dontAsk", "--allowedTools", *tools, *grants,
                "--output-format", "json", "--no-session-persistence", "--setting-sources", "project",
                "--tools", ",".join(tools + ["Bash"]), "--strict-mcp-config", "--settings",
                '{"enabledPlugins":{"telegram@claude-plugins-official":false},"sandbox":{"enabled":true}}']

    if not model.endswith("-" + effort):
        model += "-" + effort
    allow = [f"command({prefix})" for prefix in prefixes]
    settings = json.dumps({"permissions": {"allow": allow}}, separators=(",", ":"))
    return [exe, "-p", prompt, "--model", model, "--mode", "accept-edits", "--no-server",
            "--settings", settings, "--output-format", "json", "--print-timeout", f"{args.timeout:g}m"]


def prompt_text(task, body, meta, card, extra, shell):
    tree = task["worktree"]
    shown = task_text(task, body, task_events(task["id"]))
    if meta["role"] == "review":
        git_cmd = "git" if meta["who"] == "claude" else "git -C " + shlex.quote(tree)
        commands = (f"{git_cmd} diff {meta['base']}...HEAD, {git_cmd} diff HEAD, "
                    f"{git_cmd} diff --cached HEAD, {git_cmd} status --porcelain")
        return card + f"""
RUN BY tl review: tl records everything. Do not run tl set, log, new, run or review; ignore those steps
above. Safe verify commands such as `python3 ./tl selftest` are fine. The task and its events are below,
so you need no `tl show`.
Work to review: {tree}, branch task/{task['id']}, base {meta['base']} (this is the QA card's `main`).
Review all of: {commands}. Do not edit anything.
{shell}
End with exactly these lines:
VERDICT: pass|fail
FINDING: <file:line> <problem> | fix: <one line>      (zero or more)
VERIFY: <verify item> -> pass|fail <one line>         (one per verify item, same order)
--- task and events ---
{shown}"""

    prompt = f"""You are a Toptepe Labs worker: {meta['who']}, model {meta['model']}, task {task['id']}.
Work only inside {tree} (git worktree, branch task/{task['id']}). Read its AGENTS.md (or CLAUDE.md) first.
Do not commit, push, install, or write outside the worktree. Do not edit board/tasks or board/events.jsonl
and do not run tl set/log/new/run/review: tl records your result. Do not ask questions: if blocked, stop and say why.
Run every verify item; fix your work until they pass. Items starting with `gate:` are for the reviewer:
write `skip` for those, and only for those.
{shell}
If this is a fix round, the findings to fix are the latest log events below.
End your reply with these lines:
DONE: yes|no
CHANGED: <path>                   (one line per changed file)
VERIFY: <verify item> -> pass|fail|skip <one line>   (one line per verify item, same order)
NOTE: <what the CEO must know>    (optional)
--- task and events ---
{shown}"""
    if card is not None:
        prompt += "--- department card ---\n" + card
    if extra is not None:
        prompt += ("" if prompt.endswith("\n") else "\n") + "--- extra ---\n" + extra
    return prompt


def alive(send, pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        send(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def check_active(path):
    try:
        previous = json.loads(path.read_bytes())
    except FileNotFoundError:
        return None
    except ValueError:
        previous = {}
    if isinstance(previous, dict):
        if alive(os.kill, previous.get("pid")) or alive(os.killpg, previous.get("pgid")):
            raise UsageError(f"job already active: {path.name}")
        if previous.get("pgid"):
            return previous
    raise UsageError(f"incomplete {path.name}, check for a leftover model process and remove it by hand")


def check_token(path, token):
    try:
        data = json.loads(path.read_bytes())
    except (OSError, ValueError):
        data = None
    if not isinstance(data, dict) or data.get("token") != token:
        raise ValueError(f"lost ownership of {path.name}")


def release_job(path, token):
    with board_lock(True):
        check_token(path, token)
        path.unlink()


def attempt_files(task_id, review):
    prefix = task_id + (".r" if review else ".")
    pattern = re.compile(re.escape(prefix) + r"(\d+)\.")
    highest = max((int(m[1]) for p in RUNS.glob(prefix + "*")
                   if (m := pattern.match(p.name))), default=0)
    attempt = highest + 1
    files = {suffix: RUNS / f"{prefix}{attempt}.{suffix}"
             for suffix in ("json", "prompt.txt", "out", "err", "last.txt")}
    return attempt, files


def stop_group(process):
    try:
        os.killpg(process.pid, signal.SIGTERM)
        deadline = time.monotonic() + 5
        # Reap the leader before probing the group. On macOS a dying leader
        # can yield EPERM to killpg(0) while its exit is still pending.
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
        while time.monotonic() < deadline and alive(os.killpg, process.pid):
            time.sleep(0.05)
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    finally:
        process.wait()


def run_process(job, interrupted):
    meta, files = job.meta, job.files
    argv = meta["argv"].copy()
    argv[argv.index("@" + str(files["prompt.txt"]))] = job.prompt
    env = os.environ.copy()
    env.pop("TL_HOME", None)
    with files["out"].open("wb") as out, files["err"].open("wb") as err:
        if interrupted:
            return "interrupted"
        try:
            process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=out, stderr=err,
                                       cwd=meta["cwd"], env=env, start_new_session=True)
        except (OSError, ValueError) as exc:
            return str(exc)
        try:
            with board_lock(True):
                check_token(job.active, job.owner["token"])
                job.owner["pgid"] = meta["pid"] = process.pid
                atomic_write(job.active, json.dumps(job.owner))
                atomic_write(files["json"], json.dumps(meta))
            deadline = time.monotonic() + job.args.timeout * 60
            while not interrupted:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    meta["timed_out"] = True
                    break
                try:
                    process.wait(timeout=min(remaining, 0.2))
                    break
                except subprocess.TimeoutExpired:
                    pass
        finally:
            stop_group(process)
            meta["exit"] = process.returncode
    if interrupted:
        return "interrupted"
    if meta["timed_out"]:
        return "timed out"
    if meta["exit"]:
        return f"model exited with {meta['exit']}"
    return None


def model_message(meta, files):
    if meta["who"] == "codex":
        return files["last.txt"].read_text(encoding="utf-8"), None
    data = json.loads(files["out"].read_bytes())
    if not isinstance(data, dict):
        raise ValueError("expected a JSON object")
    if meta["who"] == "claude":
        message = data.get("result")
        denied = data.get("permission_denials")
        failed = data.get("is_error", False) is not False
    else:
        message = data.get("response")
        denied = data.get("denied_actions")
        failed = data.get("status") != "SUCCESS"
    meta["denied"] = denied is not None and denied != []
    if not isinstance(message, str):
        raise ValueError("missing final message")
    files["last.txt"].write_text(message, encoding="utf-8")
    if meta["denied"]:
        return message, "permission denied"
    return message, "model reported an error" if failed else None


def verified(items, lines, review, verdict):
    if len(lines) != len(items):
        return False
    for item, line in zip(items, lines):
        prefix = f"VERIFY: {item} -> "
        if not line.startswith(prefix):
            return False
        allowed = {"pass"}
        if review and verdict == "fail":
            allowed.add("fail")
        if not review and item.startswith("gate:"):
            allowed.add("skip")
        result = line[len(prefix):].split(maxsplit=1)
        if not result or result[0] not in allowed:
            return False
    return True


def reply_fields(message):
    fields = {"DONE": [], "CHANGED": [], "VERIFY": [], "VERDICT": [], "FINDING": []}
    for line in message.splitlines():
        key, sep, value = line.partition(":")
        if sep and key in fields:
            fields[key].append(line.strip() if key == "VERIFY" else value.strip())
    return fields


class Job:
    """One foreground attempt. Only the model wait runs outside the board lock."""

    def __init__(self, args, stack):
        self.args = args
        self.review = args.command == "review"
        task, body = read_task(args.id)
        who, model, effort, self.run = participants(args, task)
        self.active = RUNS / f"{args.id}.active"
        previous = check_active(self.active)
        self.tree = worktree_path(task)
        repo, ref, base = repository(args, task, self.tree)
        if self.review:
            require_state(task, self.run)
        department = "qa" if self.review else task["department"]
        card = extra = None
        if department:
            validate("department", department)
            card = (ROOT / "departments" / f"{department}.md").read_bytes().decode()
        if not self.review and args.prompt_file:
            extra = args.prompt_file.read_bytes().decode()
        attempt, self.files = attempt_files(args.id, self.review)
        if not self.review and attempt > 1 and not (RUNS / f"{args.id}.1.json").is_file():
            raise UsageError(f"missing first attempt metadata for {args.id}")
        cwd = str(self.tree)
        if self.review and who == "codex":
            cwd = "<fresh temp dir>" if args.dry_run else stack.enter_context(TemporaryDirectory())
        argv = model_argv(args, who, model, effort, cwd, self.files)
        self.meta = dict(task=args.id, attempt=attempt, role=args.command, who=who, model=model,
                         pid=None, argv=argv, cwd=cwd, repo=repo, base_ref=ref, base=base,
                         started=timestamp(), ended=None, exit=None, timed_out=False, denied=False, state=None)
        if args.dry_run:
            task["worktree"] = str(self.tree)
        else:
            RUNS.mkdir(exist_ok=True)
            if previous:
                event(args.id, args.actor, "run", "stale", dict(previous, phase="stale"))
                self.active.unlink()
            atomic_write(self.files["json"], json.dumps(self.meta))
            if not self.review:
                task = self.start_run(task, effort)
            self.before = task_path(args.id).read_bytes()
        self.task = task
        shell = shell_rules(who, shell_prefixes(who, args.allow))
        self.prompt = prompt_text(task, body, self.meta, card, extra, shell)
        if not args.dry_run:
            self.files["prompt.txt"].write_text(self.prompt, encoding="utf-8")
            self.files["last.txt"].touch()
            # The board lock covers setup. A crash there must not leave an incomplete .active.
            self.reserve(stack)

    def reserve(self, stack):
        self.owner = dict(pid=os.getpid(), pgid=None, token=secrets.token_hex(8),
                          role=self.meta["role"], attempt=self.meta["attempt"],
                          turn=os.environ.get("TL_TURN"))  # the gateway stops only the jobs of its own turn
        with self.active.open("x", encoding="utf-8") as stream:
            json.dump(self.owner, stream)
        stack.callback(release_job, self.active, self.owner["token"])

    def start_run(self, task, effort):
        if not self.tree.exists():
            add_worktree(self.tree, Path(self.meta["repo"]))
        changes = [f"model={self.meta['model']}", f"effort={effort}", f"worktree={self.tree}", "verdict="]
        if task["status"] == "approved":
            changes.append("status=running")
        task = set_task(task["id"], changes, self.args.actor, self.meta["started"])
        start = dict(phase="start", attempt=self.meta["attempt"], who=task["worker"],
                     model=task["model"], worktree=task["worktree"])
        event(task["id"], self.args.actor, "run", "start", start)
        return task

    def board_changes(self):
        flags = {}
        try:
            if self.before != task_path(self.args.id).read_bytes():
                flags["board_touched"] = True
                current, _ = read_task(self.args.id)
                keys = ("worker", "model", "effort", "acceptance", "verify", "worktree", "status")
                if any(current[k] != self.task[k] for k in keys):
                    flags["stale_contract"] = True
        except (OSError, ValueError, UsageError):
            flags["board_touched"] = True
        if git(self.tree, "status", "--porcelain", "--", "board/tasks", "board/events.jsonl"):
            flags["board_touched"] = True
        return flags

    def finish(self, reason, duration):
        check_token(self.active, self.owner["token"])
        meta = self.meta
        try:
            message, error = model_message(meta, self.files)
            reason = reason or error
        except (ValueError, OSError) as exc:
            message = ""
            reason = reason or f"invalid model output: {exc}"
        fields = reply_fields(message)
        verdict = (fields["VERDICT"] or [""])[-1].lower()
        done = (fields["DONE"] or [""])[-1] == "yes"
        verify_ok = verified(self.task["verify"], fields["VERIFY"], self.review, verdict)
        if self.review and verdict not in ("pass", "fail"):
            reason = reason or "missing or invalid verdict"
        if not self.review and not done:
            reason = reason or "worker did not report DONE: yes"
        if not verify_ok:
            reason = reason or "missing or invalid verification"

        flags = {}
        try:
            flags = self.board_changes()
            if flags:
                reason = "stale contract" if flags.get("stale_contract") else "board touched"
            elif self.review or not reason:
                current = state(self.tree)
                if self.review and current != self.run["state"]:
                    reason = "work changed"
                if not reason:
                    meta["state"] = current
        except (OSError, UsageError) as exc:
            reason = str(exc)
        check_token(self.active, self.owner["token"])
        meta["ended"] = timestamp()
        atomic_write(self.files["json"], json.dumps(meta))
        result = dict(attempt=meta["attempt"], who=meta["who"], **flags)
        if self.review:
            if reason:
                result.update(valid=False, reason=reason)
            else:
                self.record_review(verdict, fields)
                result.update(valid=True, verdict=verdict, findings=fields["FINDING"], state=meta["state"])
            event(self.args.id, self.args.actor, "review", reason or verdict, result)
        else:
            result.update(phase="end", model=meta["model"], exit=meta["exit"],
                          timed_out=meta["timed_out"], duration_s=round(duration, 3), done=done,
                          changed=fields["CHANGED"], denied=meta["denied"], verify_ok=verify_ok,
                          success=not reason, state=meta["state"])
            event(self.args.id, self.args.actor, "run", reason or "end", result)
            if not reason:
                set_task(self.args.id, ["status=review"], self.args.actor, timestamp())
        if not reason:
            return 0
        print(f"tl: {reason}", file=sys.stderr)
        if flags:
            return 1
        if meta["timed_out"]:
            return 124
        if not self.review and meta["exit"] and meta["exit"] > 0:
            return meta["exit"]
        return 1

    def record_review(self, verdict, fields):
        reviewer = self.meta["who"]
        for finding in fields["FINDING"]:
            event(self.args.id, reviewer, "log", finding)
        event(self.args.id, reviewer, "log", "\n".join(fields["VERIFY"]))
        changes = [f"reviewer={reviewer}", f"verdict={verdict}"]
        if verdict == "fail":
            changes.append("status=escalated" if self.task["rounds"] == "2" else "status=fix")
        set_task(self.args.id, changes, reviewer, timestamp())


def dispatch(args):
    if not math.isfinite(args.timeout * 60) or args.timeout <= 0:
        raise UsageError("timeout must be a positive number of minutes")
    with ExitStack() as stack:
        # Defer interrupts through Popen and the locked writes, so cleanup always owns the group.
        interrupted = []
        for sig in (signal.SIGTERM, signal.SIGINT):
            old = signal.signal(sig, lambda signum, frame: interrupted.append(signum))
            stack.callback(signal.signal, sig, old)
        with board_lock(not args.dry_run):
            job = Job(args, stack)
        if args.dry_run:
            print(job.prompt)
            print(json.dumps(job.meta["argv"], ensure_ascii=False))
            return 0
        start = time.monotonic()
        reason = run_process(job, interrupted)
        with board_lock(True):
            return job.finish(reason, time.monotonic() - start)


def window(name, used, reset):
    if type(used) not in (float, int) or not math.isfinite(used) or used < 0:
        raise ValueError(f"invalid {name} usage")
    if reset is not None:
        stamp = (datetime.fromisoformat(reset) if isinstance(reset, str)
                 else datetime.fromtimestamp(reset))
        reset = stamp.astimezone().isoformat(timespec="seconds")
    return dict(name=name, used_percent=used, resets_at=reset, note=None)


def parse_claude_text(text, now):
    """Windows from "Current week (all models): 22% used · … · resets Dec 24 at 8pm (Europe/Paris)"."""
    windows = []
    for label, used, rest in re.findall(r"^Current (session|week \([^)]+\)): (\d+)% used(.*)$", text, re.M):
        name = {"session": "5h", "week (all models)": "weekly"}.get(label) or "weekly:" + label[6:-1]
        reset = None
        if found := re.search(r"resets (\w{3} \d+) at (\d+)(:\d\d)?([ap]m) \(([\w/+-]+)\)", rest):
            day, hour, minute, half, zone = found.groups()
            here = now.astimezone(ZoneInfo(zone))
            reset = datetime.strptime(f"{here.year} {day} {hour}{minute or ':00'}{half}", "%Y %b %d %I:%M%p")
            reset = reset.replace(tzinfo=here.tzinfo)
            if reset < here - timedelta(days=30):  # read in December, resets in January
                reset = reset.replace(year=here.year + 1)
            reset = reset.isoformat()
        windows.append(window(name, int(used), reset))
    if not windows:
        raise ValueError("no Claude usage report")
    return windows


def parse_claude_usage(lines, now=None):
    for line in lines:
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(entry, dict) or entry.get("type") != "assistant":
            continue
        report = entry.get("usage_report") or (entry.get("message") or {}).get("usage_report")
        if not report:
            continue
        windows = []
        limits = report["rate_limits"]["limits"]
        if limits is None:  # Claude Code 2.1.357 fills in the text only
            content = entry["message"]["content"]
            if not isinstance(content, list) or not content:
                raise ValueError("no Claude usage report")
            return parse_claude_text(content[0]["text"], now or datetime.now().astimezone())
        for item in limits:
            name = {"session": "5h", "weekly_all": "weekly"}.get(item["kind"])
            if item["kind"] == "weekly_scoped":
                name = "weekly:" + item["scope"]["display_name"]
            if name:
                windows.append(window(name, item["percent"], item["resets_at"]))
        return windows
    raise ValueError("no Claude usage report")


def read_codex_quota(codex_home, now):
    sessions = Path(codex_home) / "sessions"
    files = []
    for days in range(14):
        folder = sessions / (now.date() - timedelta(days=days)).strftime("%Y/%m/%d")
        files.extend(folder.glob("rollout-*.jsonl"))
    if not files:
        raise ValueError("no Codex rollout in the last 14 days")
    latest = max(files, key=lambda path: path.stat().st_mtime_ns)
    record = None
    with latest.open("rb") as stream:
        for line in stream:
            if b'"rate_limits"' not in line:
                continue
            try:
                entry = json.loads(line)
                if isinstance(entry["payload"]["rate_limits"], dict):
                    record = entry
            except (KeyError, TypeError, ValueError):
                continue
    if record is None:
        raise ValueError("no rate limits in latest Codex rollout")
    rates = record["payload"]["rate_limits"]
    windows = [window(name, rates[key]["used_percent"], rates[key]["resets_at"])
               for key, name in (("primary", "5h"), ("secondary", "weekly")) if rates.get(key)]
    return windows, datetime.fromisoformat(record["timestamp"]).astimezone()


def parse_agy_usage(obj):
    groups = {}
    for group in obj["command"]["data"]["groups"]:
        if group["name"].startswith("Gemini"):
            provider = "agy-gemini"
        elif "Claude" in group["name"]:
            provider = "agy-claude"
        else:
            continue
        windows = groups.setdefault(provider, [])
        for bucket in group["buckets"]:
            if bucket["window"] in ("5h", "weekly"):
                used = (1 - bucket["remaining_fraction"]) * 100
                windows.append(window(bucket["window"], used, bucket.get("reset_time")))
    return groups


def limits(provider, windows):
    live = [w for w in windows if w["used_percent"] is not None]
    weekly = max((w["used_percent"] for w in live if w["name"] == "weekly"), default=0)
    if any(w["used_percent"] >= 100 for w in live):
        return "limited"
    cap = CAPS[provider]["weekly"]
    if weekly > cap or (weekly == cap and provider != "agy-gemini"):
        return "limited"
    hourly = CAPS[provider].get("hourly", 100)
    if any(w["used_percent"] >= hourly for w in live if w["name"] == "5h"):
        return "limited"
    if len(live) < len(windows):
        return "stale"
    if provider != "agy-gemini" and weekly >= cap - 10:
        return "warning"
    return "ok"


def usage_text(variable, command, timeout):
    if os.environ.get(variable):
        return Path(os.environ[variable]).read_text(encoding="utf-8")
    return subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, cwd=BOARD,
                          timeout=timeout, check=True, encoding="utf-8").stdout


def quota_report(provider, windows, data_time, source, now, error=None):
    windows = sorted(windows, key=lambda w: w["name"])
    if not windows and not error:
        error = f"no usage windows for {provider}"
    for item in windows:
        if item["resets_at"] and datetime.fromisoformat(item["resets_at"]) < now:
            item["used_percent"] = None
            item["note"] = "reset since data was read"
    return dict(status="unknown" if error else limits(provider, windows),
                windows=windows, data_time=data_time.isoformat() if windows else None,
                source=source, error=error)


def quota_line(provider, report, now):
    parts = [provider, report["status"]]
    if report["error"]:
        return "  ".join(parts + [report["error"]])
    for item in report["windows"]:
        text = item["name"]
        if item["note"]:
            text += f" ({item['note']})"
        else:
            text += f" {item['used_percent']:.0f}%"
        if not item["note"] and item["resets_at"]:
            reset = datetime.fromisoformat(item["resets_at"])
            fmt = "%H:%M" if item["name"] == "5h" else "%a %H:%M"
            text += f" (resets {reset.strftime(fmt)})"
        parts.append(text)
    minutes = int((now - datetime.fromisoformat(report["data_time"])).total_seconds() // 60)
    age = "now" if minutes < 1 else f"{minutes}m" if minutes < 60 else f"{minutes // 60}h"
    return "  ".join(parts + ["age " + age])


def quota(args):
    reports = {}
    now = datetime.now().astimezone().replace(microsecond=0)
    for providers in (("claude",), ("codex",), ("agy-gemini", "agy-claude")):
        name = providers[0]
        if name == "claude" and args.no_claude:
            continue
        data_time = now
        try:
            if name == "claude":
                source = os.environ.get("TL_CLAUDE_USAGE_FILE") or "claude -p /usage"
                text = usage_text("TL_CLAUDE_USAGE_FILE",
                                  ["claude", "-p", "/usage", "--output-format", "stream-json", "--verbose"], 60)
                groups = {name: parse_claude_usage(text.splitlines())}
            elif name == "codex":
                home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
                source = str(home / "sessions")
                windows, data_time = read_codex_quota(home, now)
                groups = {name: windows}
            else:
                source = os.environ.get("TL_AGY_USAGE_FILE") or "agy usage --json"
                text = usage_text("TL_AGY_USAGE_FILE", ["agy", "usage", "--json"], 30)
                groups = parse_agy_usage(json.loads(text))
            for key in providers:
                reports[key] = quota_report(key, groups.get(key, []), data_time, source, now)
        except (OSError, subprocess.SubprocessError, ValueError, TypeError, AttributeError,
                KeyError, OverflowError) as exc:
            for key in providers:
                reports[key] = quota_report(key, [], None, source, now, str(exc))
    if args.json:
        print(json.dumps(reports, ensure_ascii=False))
    else:
        for key, report in reports.items():
            print(quota_line(key, report, now))
    if args.strict:
        failures = [f"{k}: {v['error']}" for k, v in reports.items() if v["status"] == "unknown"]
        if failures:
            print("tl: " + "; ".join(failures), file=sys.stderr)
            return 1
    return 0


def up(args):
    tmux = os.environ.get("TL_TMUX_BIN", "tmux")
    session = os.environ.get("TL_TMUX_SESSION") or "toptepe"
    target = f"={session}"
    window = f"{session}:hq"
    root = str(ROOT)

    # Even a dry run needs the exact session match to choose the right commands.
    probe = [tmux, "has-session", "-t", target]
    try:
        exists = subprocess.run(probe, capture_output=True).returncode == 0
    except FileNotFoundError:
        raise UsageError("tmux not found") from None

    commands = []
    if not exists:
        commands = [
            [tmux, "new-session", "-d", "-s", session, "-n", "hq", "-c", root,
             "-x", "240", "-y", "60", "claude", "--plugin-dir", f"{root}/hq/panel"],
            [tmux, "split-window", "-h", "-l", "40%", "-t", window, "-c", root,
             "env", "PIXTUOID_NO_TRUECOLOR_WARN=1", "pixtuoid"],
            [tmux, "set-option", "-w", "-t", window, "allow-passthrough", "on"],
            [tmux, "set-option", "-t", session, "mouse", "on"],
            [tmux, "select-pane", "-t", f"{window}.0"],
        ]
    if not args.no_attach:
        attach = "switch-client" if os.environ.get("TMUX") else "attach-session"
        commands.append([tmux, attach, "-t", target])
    if args.dry_run:
        for argv in [probe, *commands]:
            print(json.dumps(argv, ensure_ascii=False))
        return 0

    for argv in commands:
        code = subprocess.call(argv)
        if code:
            print(f"tl: tmux {argv[1]} failed", file=sys.stderr)
            return code
    if args.no_attach:
        print(f"tl: session {session} ready (tmux attach -t {session})")
    return 0


def telegram():
    # Only reads the Telegram channel files; the gateway owns everything else in that folder.
    folder = Path(os.environ.get("TL_TG_DIR") or Path.home() / ".claude" / "channels" / "telegram")
    token = chat = None
    try:
        for line in (folder / ".env").read_text(encoding="utf-8").splitlines():
            if line.startswith("TELEGRAM_BOT_TOKEN="):
                token = line.split("=", 1)[1].strip().strip("'\"")
        chat = str(json.loads((folder / "access.json").read_text(encoding="utf-8"))["allowFrom"][0])
    except (OSError, ValueError, KeyError, IndexError, TypeError):
        pass
    if not token or not chat:
        raise Failure("telegram not configured")
    return token, chat, (os.environ.get("TL_TG_API") or "https://api.telegram.org").rstrip("/")


def notify(text, level="important", task=None, dry_run=False):
    """Send TEXT to the owner. Returns a skip message, or None when sent (or printed with dry_run)."""
    if task:
        text = f"[{task}] {text}"
    if level == "info" and os.environ.get("TL_NOTIFY_LEVEL") != "info":
        return "tl: info notification skipped"
    if os.environ.get("TL_NOTIFY") == "0" and not dry_run:
        return "tl: notify disabled"
    token, chat, api = telegram()
    text = text.replace(token, "<token>")
    parts = [text[i:i + 3900] for i in range(0, len(text), 3900)]
    if dry_run:
        print(json.dumps({"chat_id": chat, "parts": parts}, ensure_ascii=False))
        return None
    RUNS.mkdir(parents=True, exist_ok=True)
    with (RUNS / "notify.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        now = datetime.now().astimezone()
        log = RUNS / "notify.jsonl"
        recent = 0
        if log.exists():
            for line in log.read_text(encoding="utf-8").splitlines():
                try:
                    recent += now - datetime.fromisoformat(json.loads(line)["at"]) < timedelta(hours=1)
                except (ValueError, KeyError, TypeError):
                    continue
        if recent + len(parts) > 20:
            raise Failure("notify rate limit (20/h)")
        entry = json.dumps({"at": now.isoformat(timespec="seconds"), "level": level, "task": task})
        with log.open("a", encoding="utf-8") as stream:
            stream.write("".join(entry + "\n" for _ in parts))
        for part in parts:
            payload = {"chat_id": chat, "text": part, "link_preview_options": {"is_disabled": True}}
            request = urllib.request.Request(f"{api}/bot{token}/sendMessage", data=json.dumps(payload).encode(),
                                             headers={"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    response.read()
            except Exception as exc:
                raise Failure("notify failed: " + str(exc).replace(token, "<token>")) from None
    return None


def notify_command(args):
    if not args.text.strip():
        raise UsageError("notify text must not be empty")
    if args.task and not re.fullmatch(r"T[0-9]{3,}", args.task):
        raise UsageError(f"invalid task id: {args.task}")
    message = notify(args.text, args.level, args.task, args.dry_run)
    if message:
        print(message)
    return 0


def auto_notify():
    # Never changes the command's exit code or its board write.
    for text in NOTES:
        if os.environ.get("TL_NOTIFY") == "0":
            return
        try:
            notify(text)
        except Exception as exc:
            print(f"tl: notify failed: {str(exc).removeprefix('notify failed: ')}", file=sys.stderr)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise UsageError(message)


def positive(value):
    number = int(value)
    if number < 1:
        raise ValueError(value)
    return number


def nonempty(value):
    value = one_line(value)
    if not value:
        raise UsageError("value must not be empty")
    return value


def arguments():
    parser = Parser(prog="tl", allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)
    new, edit, log, listing, show, scores, usage, run, review, events, hq, tell, _ = (
        commands.add_parser(cmd, allow_abbrev=False)
        for cmd in ("new", "set", "log", "list", "show", "scorecard", "quota", "run", "review",
                    "events", "up", "notify", "selftest")
    )
    for cmd in (new, edit, listing, show, scores, usage, events):
        cmd.add_argument("--json", action="store_true")
    for cmd in (new, edit, log, run, review):
        cmd.add_argument("--actor", default=os.environ.get("TL_ACTOR", "tl"))
    for cmd in (edit, log, show, run, review):
        cmd.add_argument("id")
    for cmd in (run, review):
        cmd.add_argument("--allow", action="append", choices=EXTRA_PREFIXES, default=[])
        cmd.add_argument("--timeout", type=float, default=60)
    for cmd in (run, review, hq, tell):
        cmd.add_argument("--dry-run", action="store_true")
    tell.add_argument("--level", choices=("important", "info"), default="important")
    tell.add_argument("--task", type=nonempty)
    tell.add_argument("text")
    edit.add_argument("--from", dest="expect", choices=MOVES)
    hq.add_argument("--no-attach", action="store_true")
    run.add_argument("--prompt-file", type=Path)
    run.add_argument("--repo", type=Path, default=ROOT)
    run.add_argument("--base", type=nonempty, default="main")
    review.add_argument("--reviewer", choices=("codex", "claude"))
    review.add_argument("--model", type=nonempty, required=True)
    review.add_argument("--effort", choices=ENUMS["effort"], required=True)
    for cmd in (new, listing):
        cmd.add_argument("--parent", type=nonempty)
        cmd.add_argument("--dept", dest="department", type=nonempty)
        cmd.add_argument("--worker", type=nonempty)
    new.add_argument("--title", type=nonempty, required=True)
    for key in ("kind", "model", "effort"):
        new.add_argument("--" + key, type=nonempty)
    for key in ("accept", "verify"):
        new.add_argument("--" + key, action="append", type=nonempty, default=[])
    new.add_argument("--status", choices=("proposed", "approved"), default="proposed")
    edit.add_argument("assignments", nargs="+")
    log.add_argument("message")
    listing.add_argument("--status", action="append", choices=MOVES)
    listing.add_argument("--tree", action="store_true")
    show.add_argument("--events", action="store_true")
    events.add_argument("--task", type=nonempty)
    events.add_argument("--tail", type=positive)
    usage.add_argument("--no-claude", action="store_true")
    usage.add_argument("--strict", action="store_true")
    return parser.parse_args()


def main():
    args = arguments()
    if args.command == "selftest":
        tests = ROOT / "tests"
        # unittest requires an importable package when -t differs from -s.
        top = ROOT if (tests / "__init__.py").is_file() else tests
        return subprocess.call([sys.executable, "-m", "unittest", "discover", "-s", tests, "-t", top],
                               env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"))
    if args.command == "quota":
        return quota(args)
    if args.command == "up":
        return up(args)
    if args.command == "notify":
        return notify_command(args)
    write = args.command in ("new", "set", "log", "run", "review")
    if write and args.actor not in (*FAMILY, "ceo", "tl"):
        raise UsageError(f"invalid actor: {args.actor}")
    if write and args.actor in denied_actors():
        raise UsageError(f"actor {args.actor} not allowed here")
    if args.command in ("run", "review"):
        return dispatch(args)
    with board_lock(write):
        if args.command == "list":
            return list_tasks(args)
        if args.command == "show":
            return show_task(args)
        if args.command == "scorecard":
            return scorecard(args)
        if args.command == "events":
            return list_events(args)
        now = timestamp()
        if args.command == "log":
            task_path(args.id)
            return event(args.id, args.actor, "log", args.message, now=now)
        if args.command == "new":
            task = new_task(args, now)
        else:
            task = set_task(args.id, args.assignments, args.actor, now,
                            report_no_change=not args.json, expect=args.expect)
        if args.json:
            print(json.dumps(task, ensure_ascii=False))
        elif args.command == "new":
            print(task["id"])


if __name__ == "__main__":
    if sys.version_info < (3, 11):
        sys.exit("tl: Python 3.11 or newer is required, this is " + sys.version.split()[0])
    try:
        code = main()
    except UsageError as error:
        print(f"tl: {error}", file=sys.stderr)
        code = 2
    except (OSError, ValueError, Failure) as error:
        print(f"tl: {error}", file=sys.stderr)
        code = 1
    auto_notify()
    sys.exit(code)
