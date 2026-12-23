#!/usr/bin/env python3
"""Local, read-only Command Center. GET /api/events returns {"events": [...]}.

Both APIs add an "error" map keyed by source when serving last-known data.
"""

import json
import math
import mimetypes
import os
import re
import subprocess
import threading
import time
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path
from urllib.parse import parse_qs, unquote


def load_tl(path):
    # The settings (owner, zone, caps) live in tl, which has no .py ending.
    loader = SourceFileLoader("tl", str(path))
    module = module_from_spec(spec_from_loader("tl", loader))
    loader.exec_module(module)
    return module


HERE = Path(__file__).resolve().parent
TL = load_tl(HERE.parent / "tl")
APP = HERE / "app"
WORKERS = ["claude", "codex", "agy-gemini", "agy-claude"]
TASK_FIELDS = ("id parent title department kind worker model effort status reviewer "
               "verdict rounds started finished result").split()
EVENT_FIELDS = ("ts", "actor", "task", "type", "msg")


def read_task(path):
    # Board scalars are unquoted. Lists, the Markdown body and private fields
    # (including worktree) are never part of the dashboard.
    fields = {}
    with path.open(encoding="utf-8") as stream:
        if next(stream, "").rstrip() != "---":
            raise ValueError("missing front matter")
        for line in stream:
            if line.rstrip() == "---":
                break
            if line.startswith("  - "):
                continue
            key, sep, value = line.partition(":")
            if not sep or key in fields:
                raise ValueError("invalid front matter")
            fields[key] = value.strip() or None
        else:
            raise ValueError("unfinished front matter")
    if fields["id"] != path.stem or not fields["title"] or not fields["status"]:
        raise ValueError("invalid task")
    return {key: fields.get(key) for key in TASK_FIELDS}


def read_tasks(folder):
    paths = [p for p in folder.iterdir() if re.fullmatch(r"T[0-9]+\.md", p.name)]
    return [read_task(p) for p in sorted(paths, key=lambda p: int(p.stem[1:]))]


def read_radar(folder):
    # ISO day filenames sort chronologically, even after restoring a backup.
    latest = max(folder.glob("*.json"), default=None)
    if latest is None:
        return None
    report = json.loads(latest.read_text(encoding="utf-8"))
    if (not isinstance(report, dict) or report.get("date") != latest.stem
            or not isinstance(report.get("generated_at"), str)
            or not all(isinstance(report.get(k), list) for k in ("items", "releases", "errors"))
            or not all(isinstance(row, dict) for row in report["items"] + report["releases"])):
        raise ValueError("invalid radar report")
    return report


def timestamp(value):
    stamp = datetime.fromisoformat(value)
    if stamp.tzinfo is None:
        raise ValueError("timestamp needs a UTC offset")
    return stamp


def read_events(path):
    events, runs, active = [], [], {}
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            event = {key: row[key] for key in EVENT_FIELDS}
            if not all(isinstance(v, str) for v in event.values()):
                raise ValueError("invalid event")
            events.append((timestamp(event["ts"]), event))
            if event["type"] != "run":
                continue
            data = row.get("data") or {}
            worker = data.get("who")
            if worker not in WORKERS:
                continue
            key = event["task"], worker, data.get("attempt")
            # Failed runs often have a diagnostic message instead of "end".
            phase = data.get("phase", event["msg"])
            if phase == "start":
                run = dict(task=event["task"], worker=worker, start=event["ts"], end=None)
                runs.append(run)
                active[key] = run
            elif phase == "end" and key in active:
                active.pop(key)["end"] = event["ts"]
    return events, runs


def command(args, timeout):
    result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=timeout, check=True)
    return json.loads(result.stdout)


def read_sessions():
    rows = command(["claude", "agents", "--json"], 10)
    if not isinstance(rows, list):
        raise ValueError("expected an agent list")
    sessions = []
    for row in rows:
        folder = row.get("cwd") or row.get("project") or ""
        path = Path(folder.replace("\\", "/"))
        project = "home" if path == Path.home() else path.name or "home"
        session = dict(name=row.get("name"), kind=row["kind"],
                       state=row.get("state"), project=project)
        if any(v is not None and not isinstance(v, str) for v in session.values()):
            raise ValueError("invalid session")
        sessions.append(session)
    return sessions


def unavailable_quota(old):
    return dict(status="stale" if old.get("windows") else "unknown",
                windows=old.get("windows", []), data_time=old.get("data_time"),
                error="Provider unavailable")


def read_quota(root, previous):
    # tl bounds its two subprocesses at 60 and 30 seconds respectively.
    reports = command([str(root / "tl"), "quota", "--json"], 95)
    if not isinstance(reports, dict) or not reports:
        raise ValueError("expected quota reports")
    quota = {}
    for name in WORKERS:
        report = reports.get(name)
        # tl can exit successfully while an individual provider is offline.
        if not report or report.get("error") or report["status"] == "unknown":
            quota[name] = unavailable_quota(previous[name])
            continue
        if report["status"] not in ("ok", "limited", "warning", "stale"):
            raise ValueError("invalid quota status")
        windows = [{key: w.get(key) for key in ("name", "used_percent", "resets_at", "note")}
                   for w in report["windows"]]
        for window in windows:
            used = window["used_percent"]
            if not window["name"] or (used is not None and not math.isfinite(used)):
                raise ValueError("invalid quota window")
        quota[name] = dict(status=report["status"], windows=windows,
                           data_time=report.get("data_time"), error=None)
    return quota


class Source:
    """Serialize refreshes per source, caching failures for the same TTL."""

    def __init__(self, load, initial, ttl=0):
        self.load = load
        self.value = initial
        self.ttl = ttl
        self.expires = 0
        self.error = None
        self.lock = threading.RLock()
        self.refreshing = False

    def refresh(self):
        try:
            value = self.load()
            error = None
        except (OSError, subprocess.SubprocessError, ValueError, TypeError,
                KeyError, AttributeError, RecursionError, OverflowError) as exc:
            # Never forward file paths, command output or raw exceptions.
            value, error = self.value, type(exc).__name__
        with self.lock:
            self.value, self.error = value, error
            self.expires = time.monotonic() + self.ttl
            self.refreshing = False

    def read(self):
        with self.lock:
            if not self.ttl:
                self.refresh()
            elif not self.refreshing and time.monotonic() >= self.expires:
                self.refreshing = True
                threading.Thread(target=self.refresh, daemon=True).start()
            return self.value, self.error, self.expires == 0


class Board:
    def __init__(self, root):
        folder = root / "board"
        self.tasks = Source(lambda: read_tasks(folder / "tasks"), [])
        self.radar = Source(lambda: read_radar(root / "radar/out"), None)
        self.events = Source(lambda: read_events(folder / "events.jsonl"), ([], []))
        initial = {name: unavailable_quota({}) for name in WORKERS}
        self.quota = Source(lambda: read_quota(root, self.quota.value), initial, 60)
        self.sessions = Source(read_sessions, [], 15)

    def warm(self):
        self.quota.read()
        self.sessions.read()

    def snapshot(self, *, events_only=False, since=None):
        result = {}
        errors, pending = {}, {}

        def get(name):
            value, error, loading = getattr(self, name).read()
            if loading:
                pending[name] = True
            if error:
                errors[name] = error
                if name == "radar":
                    return None  # Never pass off yesterday's picks as today's.
            return value

        events, runs = get("events")
        if not events_only:
            now = datetime.now().astimezone()
            cutoff = now - timedelta(hours=24)
            result["runs"] = [run for run in runs if timestamp(run["start"]) <= now
                              and (run["end"] is None or timestamp(run["end"]) > cutoff)]
            result.update(company="Toptepe Labs", boss=TL.OWNER_NAME, ceo="Jarvis (Claude Code)",
                          owner=TL.OWNER, zone=TL.ZONE, caps={name: TL.CAPS[name] for name in WORKERS},
                          workers=WORKERS, quota=get("quota"), sessions=get("sessions"),
                          tasks=get("tasks"), radar=get("radar"),
                          snapshot=now.isoformat(timespec="seconds"))
        if pending:
            result["pending"] = pending
        if since is None:
            events = events[-40:]
        result["events"] = [row for ts, row in events if since is None or ts > since]
        if errors:
            result["error"] = errors
        return result


def asset(path):
    # Resolve the final file (including index aliases) before checking symlinks.
    relative = Path(unquote(path[1:]))
    if relative.is_absolute() or ".." in relative.parts or "\\" in str(relative):
        return None
    file = APP / relative
    if path == "/":
        file = APP / ("index.html" if (APP / "index.html").is_file() else "overview.html")
    elif path in ("/tv", "/tv/"):
        file = APP / ("tv.html" if (APP / "tv.html").is_file() else "index.html")
    file = file.resolve()
    if file.is_relative_to(APP) and file.is_file():
        return file
    return None


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        host = self.headers.get("Host", "").partition(":")[0].lower()
        if host not in ("127.0.0.1", "localhost"):
            return self.send_error(403)
        path, _, query = self.path.partition("?")
        if path == "/api/state":
            data = self.server.board.snapshot()
        elif path == "/api/events":
            # Accept both a literal +01:00 and the URL-encoded %2B01:00.
            raw = parse_qs(query.replace("+", "%2B")).get("since", [None])[0]
            try:
                since = timestamp(raw) if raw else None
            except ValueError:
                return self.send_error(400, "Expected an ISO timestamp with offset")
            data = self.server.board.snapshot(events_only=True, since=since)
        elif path.startswith("/api/") or not path.startswith("/"):
            return self.send_error(404)
        else:
            try:
                file = asset(path)
                if file:
                    content = file.read_bytes()
                    mime = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
                    return self.reply(content, mime)
            except (OSError, ValueError, RuntimeError):
                pass
            return self.send_error(404)
        self.reply(json.dumps(data).encode(), "application/json")

    def reply(self, content, mime):
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(content)


def main():
    root = Path(os.environ.get("TL_HOME") or HERE.parent).resolve()
    port = int(os.environ.get("CC_PORT") or 8765)
    with ThreadingHTTPServer(("127.0.0.1", port), Handler) as server:
        server.board = Board(root)
        server.board.warm()
        print(f"http://127.0.0.1:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
