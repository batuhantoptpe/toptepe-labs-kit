"""Exercise the HTTP handler offline. Worker sandboxes disallow binding ports."""

import importlib.util
import io
import json
import os
import subprocess
import tempfile
import threading
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import Mock, patch


TESTS = Path(__file__).resolve().parent
CENTER = TESTS.parent / "command-center"
for name in ("TL_OWNER", "TL_OWNER_NAME", "TL_ZONE", "TL_CAPS"):
    os.environ.pop(name, None)  # the defaults are what the sample shows
SPEC = importlib.util.spec_from_file_location("command_center", CENTER / "server.py")
cc = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cc)
SAMPLE = json.loads((TESTS / "fixtures/sample.json").read_text(encoding="utf-8"))


class CommandCenterTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=TESTS)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        tasks = self.root / "board/tasks"
        tasks.mkdir(parents=True)
        self.task = tasks / "T001.md"
        self.task.write_text("---\nid: T001\ntitle: Build: test\nstatus: running\n"
                             "acceptance:\n  - title: ignore\nworktree: /private/path\n"
                             "rounds: 2\n---\ntitle: ignore\n")
        self.events = self.root / "board/events.jsonl"
        with self.events.open("w") as stream:
            for i in range(45):
                event = dict(SAMPLE["events"][0], ts=f"2030-01-06T12:30:{i:02}+01:00",
                             msg=str(i), data={"path": "/private/path"})
                print(json.dumps(event), file=stream)
        self.board = cc.Board(self.root)
        # Run refreshes deterministically except in the concurrency test.
        self.inline = patch.object(threading.Thread, "start", threading.Thread.run)
        self.inline.start()
        self.addCleanup(self.inline.stop)
        self.quota = {name: dict(report, source="/private/path")
                      for name, report in SAMPLE["quota"].items()}
        self.agents = [dict(name="Başlık", kind="interactive", cwd="/private/path/Labs/",
                            sessionId="secret", status="busy", startedAt=1797935117150, pid=4711)]
        self.run = self.enterContext(patch.object(cc.subprocess, "run", side_effect=self.fake))
        self.clock = self.enterContext(patch.object(cc.time, "monotonic", return_value=100))
        self.enterContext(patch.object(cc.Handler, "log_message"))

    def fake(self, args, **kwargs):
        if args == [str(self.root / "tl"), "quota", "--json"]:
            data = self.quota
        else:
            self.assertEqual(args, ["claude", "agents", "--json"])
            data = self.agents
        self.assertTrue(kwargs["check"])
        self.assertGreater(kwargs["timeout"], 0)
        return subprocess.CompletedProcess(args, 0, stdout=json.dumps(data).encode())

    def request(self, path, status=200, host="127.0.0.1:8765"):
        # Use the real request parser and response writer with a memory socket.
        sock = Mock()
        sock.makefile.return_value = io.BytesIO(
            f"GET {path} HTTP/1.1\r\nHost: {host}\r\n\r\n".encode())
        output = io.BytesIO()
        sock.sendall.side_effect = output.write
        cc.Handler(sock, ("127.0.0.1", 1234), Mock(board=self.board))
        headers, content = output.getvalue().split(b"\r\n\r\n", 1)
        self.assertEqual(int(headers.split()[1]), status, path)
        if b"Content-Type: application/json" in headers:
            return json.loads(content)
        return content

    def test_loopback_binding_and_url(self):
        for setting, port in [("", 8765), ("9500", 9500)]:
            with self.subTest(port=port), patch.dict(os.environ, CC_PORT=setting,
                    TL_HOME=str(self.root)), patch("socket.socket") as socket, \
                    patch("socket.getfqdn"), patch.object(cc.ThreadingHTTPServer, "serve_forever"), \
                    patch("builtins.print") as output, patch.object(cc, "Board") as board:
                socket.return_value.getsockname.return_value = ("127.0.0.1", port)
                cc.main()
                socket.return_value.bind.assert_called_once_with(("127.0.0.1", port))
                board.assert_called_once_with(self.root)
                board.return_value.warm.assert_called_once_with()
                output.assert_called_once_with(f"http://127.0.0.1:{port}/", flush=True)

    def test_state_matches_sample(self):
        state = self.request("/api/state")
        self.assertEqual(state.keys(), SAMPLE.keys() | {"runs", "radar"})
        self.assertIsNone(state["radar"])
        for key in ("company", "boss", "owner", "ceo", "workers", "quota"):
            self.assertEqual(state[key], SAMPLE[key])
        self.assertEqual((state["zone"], state["caps"].keys()), (cc.TL.ZONE, SAMPLE["caps"].keys()))
        self.assertIsNotNone(datetime.fromisoformat(state["snapshot"]).tzinfo)
        task, = state["tasks"]
        self.assertEqual(task.keys(), SAMPLE["tasks"][0].keys())
        self.assertEqual((task["title"], task["parent"], task["rounds"]), ("Build: test", None, "2"))
        self.assertEqual(state["events"][0].keys(), SAMPLE["events"][0].keys())
        self.assertEqual([e["msg"] for e in state["events"]], list(map(str, range(5, 45))))
        self.assertEqual(state["sessions"], [dict(name="Başlık", kind="interactive",
                                                 state=None, project="Labs", status="busy",
                                                 started="1797935117150", finished=None, pid="4711")])
        self.assertNotIn("/private", json.dumps(state))

    def test_finished_chat_is_news_until_it_works_again(self):
        def finished(status, clock):
            self.agents[0]["status"], self.clock.return_value = status, clock
            return self.request("/api/state")["sessions"][0]["finished"]
        self.assertIsNone(finished("idle", 100))  # idle from the start is no news
        self.assertIsNone(finished("busy", 104))
        self.assertIsNone(finished("waiting", 108))
        stamp = finished("idle", 112)
        self.assertIsNotNone(datetime.fromisoformat(stamp).tzinfo)
        self.assertEqual(finished("idle", 116), stamp)
        self.assertIsNone(finished("busy", 120))
        self.assertTrue(finished("idle", 124))
        with patch.object(cc, "NEWS", timedelta(0)):
            self.assertIsNone(finished("idle", 128))
            kept, self.agents = self.agents, "unreadable"  # it also ends while claude does not answer
            self.clock.return_value = 132
            state = self.request("/api/state")
            self.assertIn("sessions", state["error"])
            self.assertIsNone(state["sessions"][0]["finished"])
            self.agents = kept
        self.agents[0]["kind"] = "background"
        self.assertIsNone(finished("busy", 136))
        self.assertIsNone(finished("idle", 140))

    def test_radar_latest_failure_and_recovery(self):
        folder = self.root / "radar/out"
        folder.mkdir(parents=True)
        report = dict(date="2030-01-06", generated_at="2030-01-06T09:00:00+01:00",
                      items=[], releases=[], errors=["trending"])
        latest = folder / "2030-01-06.json"
        latest.write_text(json.dumps(report))
        (folder / "2030-01-05.json").write_text("{")
        self.assertEqual(self.request("/api/state")["radar"], report)
        invalid = json.dumps(dict(report, items=[{"stars": "NUMBER"}]))
        for broken in ("{", "[]", "{}", *(invalid.replace('"NUMBER"', n) for n in ("1e400", "NaN", "-Infinity"))):
            latest.write_text(broken)
            state = self.request("/api/state")
            self.assertIsNone(state["radar"])
            self.assertEqual(set(state["error"]), {"radar"})
            self.assertTrue(state["tasks"])
            self.assertEqual(state["quota"], SAMPLE["quota"])
            self.assertNotIn("error", self.request("/api/events"))
        latest.write_text(json.dumps(report))
        self.assertEqual(self.request("/api/state")["radar"], report)

    def test_runs_span_the_full_log(self):
        now = datetime.now().astimezone()
        def event(hours, attempt, phase, msg=None):
            return dict(ts=(now - timedelta(hours=hours)).isoformat(), task="T001",
                        actor="tl", type="run", msg=msg or phase,
                        data=dict(who="agy-gemini", attempt=attempt, phase=phase,
                                  worktree="/private/path"))

        rows = [event(30, 1, "start"), event(29, 1, "end"),
                event(25, 2, "start"), event(23, 2, "end", "interrupted"),
                event(3, 3, "start"), event(2, 3, "end"), event(1, 4, "start")]
        self.events.write_text("".join(json.dumps(r) + "\n" for r in rows) + self.events.read_text())
        state = self.request("/api/state")
        self.assertEqual(len(state["events"]), 40)
        self.assertEqual(self.board.events.value[1], state["runs"])
        self.assertEqual(state["runs"], [
            dict(task="T001", worker="agy-gemini", start=rows[i]["ts"],
                 end=rows[i+1]["ts"] if i < 6 else None) for i in (2, 4, 6)])

    def test_stale_run_without_worker_only_ends_that_attempt(self):
        now = datetime.now().astimezone()
        def run(minutes, attempt, phase):
            data = dict(attempt=attempt, phase=phase)
            if phase == "stale":
                data["role"] = "run"
            else:
                data["who"] = "codex"
            return dict(ts=(now - timedelta(minutes=minutes)).isoformat(), task="T001",
                        actor="ceo", type="run", msg=phase, data=data)

        first = run(4, 1, "start")
        self.events.write_text(json.dumps(first) + "\n")
        self.assertIsNone(self.request("/api/state")["runs"][0]["end"])
        rows = [run(3, 1, "stale"), run(2, 2, "start"), run(1, 2, "end")]
        self.task.write_text(self.task.read_text().replace("running", "review"))
        with self.events.open("a") as stream:
            for row in rows:
                print(json.dumps(row), file=stream)
        self.request("/api/events")
        runs = self.request("/api/state")["runs"]
        self.assertEqual([r["end"] for r in runs], [rows[0]["ts"], rows[2]["ts"]])

    def test_event_tail_is_shared_and_resets_on_replacement_and_truncation(self):
        self.events.write_bytes(self.events.read_bytes() * 100)
        self.board.snapshot()
        extra = dict(SAMPLE["events"][-1], msg="new")
        with patch.object(cc.json, "loads", wraps=json.loads) as loads:
            self.board.snapshot(events_only=True)
            with self.events.open("a") as stream:
                print(json.dumps(extra), file=stream)
            self.assertEqual(self.board.snapshot(events_only=True)["events"][-1], extra)
            self.assertEqual(self.board.snapshot()["events"][-1], extra)
            self.assertEqual(loads.call_count, 1)
        self.assertLess(len(self.board.events.value[0]), 4500)
        older = self.request("/api/events?since=2030-01-06T12:30:42+01:00")
        self.assertEqual([e["msg"] for e in older["events"]], ["43", "44"] * 100 + ["new"])
        replacement = self.root / "new.jsonl"
        replacement.write_bytes(self.events.read_bytes().replace(b'"new"', b'"two"'))
        replacement.replace(self.events)
        self.assertEqual(self.request("/api/events")["events"][-1]["msg"], "two")
        self.events.write_text(json.dumps(extra) + "\n")
        self.assertEqual(self.request("/api/state")["events"], [extra])

    def test_partial_append_keeps_last_good_events_until_complete(self):
        before = self.request("/api/events")["events"]
        line = json.dumps(SAMPLE["events"][-1]) + "\n"
        with self.events.open("a") as stream:
            stream.write(line + line[:8])
        broken = self.request("/api/events")
        self.assertIn("events", broken["error"])
        self.assertEqual(broken["events"], before)
        with self.events.open("a") as stream:
            stream.write(line[8:])
        self.assertEqual(self.request("/api/events")["events"], before[2:] + [SAMPLE["events"][-1]] * 2)

    def test_pending_sources_do_not_block_board(self):
        self.inline.stop()
        release = threading.Event()
        ready = threading.Barrier(3, timeout=3)
        threads = []

        def slow(args, **kwargs):
            threads.append(threading.current_thread())
            ready.wait()
            release.wait(3)
            return self.fake(args, **kwargs)

        self.run.side_effect = slow
        self.board.warm()
        try:
            ready.wait()
            state = self.request("/api/state")
            self.assertEqual(state["pending"], {"quota": True, "sessions": True})
            self.assertTrue(state["tasks"])
            self.assertTrue(state["events"])
        finally:
            release.set()
            for thread in threads:
                thread.join(3)
        state = self.request("/api/state")
        self.assertNotIn("pending", state)
        self.assertTrue(state["sessions"])
        self.assertEqual(state["quota"], SAMPLE["quota"])
        self.assertEqual(self.run.call_count, 2)

    def test_event_poll_is_exclusive_and_independent(self):
        for suffix in ("12:30:42+01:00", "12:30:42%2B01:00", "11:30:42Z"):
            data = self.request("/api/events?since=2030-01-06T" + suffix)
            self.assertEqual([e["msg"] for e in data["events"]], ["43", "44"])
        data = self.request("/api/events?since=2030-01-06T11:29:59Z")
        self.assertEqual(len(data["events"]), 45)
        self.request("/api/events?since=bad", 400)
        self.run.assert_not_called()

    def test_cache_expiry_and_live_files(self):
        self.request("/api/state")
        self.task.write_text(self.task.read_text().replace("running", "done"))
        with self.events.open("a") as stream:
            print(json.dumps(SAMPLE["events"][-1]), file=stream)
        self.agents = []
        self.clock.return_value = 103
        data = self.request("/api/state")
        self.assertEqual(data["tasks"][0]["status"], "done")
        self.assertEqual(data["events"][-1], SAMPLE["events"][-1])
        self.assertTrue(data["sessions"])
        self.assertEqual(self.run.call_count, 2)
        self.clock.return_value = 104
        self.assertEqual(self.request("/api/state")["sessions"], [])
        self.assertEqual(self.run.call_count, 3)
        self.assertEqual(self.run.call_args.args[0][1], "agents")
        self.clock.return_value = 160
        self.request("/api/state")
        self.assertEqual(self.run.call_count, 5)

    def test_failure_stale_retry_and_recovery(self):
        good = self.request("/api/state")
        self.clock.return_value = 160
        self.run.side_effect = subprocess.TimeoutExpired("private", 10)
        self.events.write_text("{")
        self.task.write_text("---\n")
        stale = self.request("/api/state")
        self.assertEqual(set(stale["error"]), {"tasks", "events", "quota", "sessions"})
        for key in stale["error"]:
            self.assertEqual(stale[key], good[key])
        self.assertEqual(self.request("/api/events")["events"], good["events"])
        self.run.side_effect = self.fake
        self.assertIn("sessions", self.request("/api/state")["error"])
        self.clock.return_value = 220
        self.assertEqual(set(self.request("/api/state")["error"]), {"events", "tasks"})

    def test_partial_quota_failure(self):
        good = self.request("/api/state")["quota"]
        self.clock.return_value = 160
        self.quota["codex"] = dict(status="unknown", error="/private/file", windows=[])
        self.quota["claude"]["status"] = "warning"
        quota = self.request("/api/state")["quota"]
        self.assertEqual(quota["codex"]["windows"], good["codex"]["windows"])
        self.assertEqual(quota["codex"]["status"], "stale")
        self.assertTrue(quota["codex"]["error"])
        self.assertEqual(quota["claude"]["status"], "warning")

    def test_missing_commands_on_start(self):
        self.run.side_effect = FileNotFoundError("/private/path")
        state = self.request("/api/state")
        self.assertEqual(set(state["error"]), {"sessions", "quota"})
        self.assertEqual(state["sessions"], [])
        self.assertEqual(state["quota"].keys(), SAMPLE["quota"].keys())
        for report in state["quota"].values():
            self.assertEqual(report["status"], "unknown")
            self.assertEqual(report["windows"], [])
            self.assertTrue(report["error"])
        self.assertTrue(state["tasks"])
        self.assertNotIn("/private", json.dumps(state))

    def test_static_files_and_traversal(self):
        app = self.root / "app"
        app.mkdir()
        (app / "index.html").write_text("overview")
        (app / "tv.html").write_text("tv")
        (app / "main.js").write_text("script")
        (app / "link").symlink_to(self.task)
        with patch.object(cc, "APP", app):
            self.assertEqual(self.request("/"), b"overview")
            self.assertEqual(self.request("/tv?scene=1"), b"tv")
            self.assertEqual(self.request("/main.js?v=2"), b"script")
            for path in ("/link", "/../board/tasks/T001.md", "/%2e%2e%2fboard/tasks/T001.md",
                         "/%2Fetc/passwd", "/%00", "/api/other", "/../app/index.html"):
                self.request(path, 404)
            self.request("/api/state", 403, host="example.com")
        self.run.assert_not_called()
