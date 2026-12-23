"""Exercise the CLI in a private board with offline quota sources."""

import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path

if __package__:
    from .fake_telegram import BASE, FakeTelegram
else:  # unittest discovery from tests/
    from fake_telegram import BASE, FakeTelegram


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures"
TOKEN = "777:" + "secret-notify-token"  # in two parts, or the kit export takes it for a real one


def fake_telegram(home):
    """A fake Telegram plus the channel folder tl reads; returns (fake, env)."""
    bot = FakeTelegram(home / "fake-telegram", TOKEN)
    folder = home / "tg"
    folder.mkdir()
    (folder / ".env").write_text(f"OTHER=1\nTELEGRAM_BOT_TOKEN='{TOKEN}'\n")
    (folder / "access.json").write_text(json.dumps({"allowFrom": [111, 222]}))
    return bot, dict(bot.env(), TL_TG_DIR=str(folder), TL_NOTIFY="1")


class BoardCase(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.tasks = self.home / "board" / "tasks"
        self.tasks.mkdir(parents=True)
        self.log = self.home / "board" / "events.jsonl"
        shutil.copytree(ROOT / "departments", self.home / "departments")
        # Even a missing fixture override must never run a real provider binary.
        # TL_NOTIFY=0: no test outside the notify tests may reach Telegram, real or fake.
        self.env = dict(os.environ, TL_HOME=temp.name, TL_ACTOR="tl", PATH=temp.name,
                        PYTHONPATH=temp.name, PYTHONDONTWRITEBYTECODE="1", TZ="UTC",
                        TL_NOTIFY="0", TL_DENY_ACTORS="",
                        CODEX_HOME=str(FIXTURES / "codex-home"),
                        TL_CLAUDE_USAGE_FILE=str(FIXTURES / "claude-usage.jsonl"),
                        TL_AGY_USAGE_FILE=str(FIXTURES / "agy-usage.json"))
        for name in ("TL_OWNER", "TL_OWNER_NAME", "TL_ZONE", "TL_CAPS"):
            self.env.pop(name, None)
        self.script = ROOT / "tl"

    def cli(self, *args, code=0, **env):
        result = subprocess.run([sys.executable, self.script, *args], cwd=self.home,
                                env=dict(self.env, **env), capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, code, (args, result.stdout, result.stderr))
        if code:
            self.assertTrue(result.stderr.startswith("tl: "), result.stderr)
        else:
            self.assertEqual(result.stderr, "")
        return result

    def data(self, *args, code=0):
        return json.loads(self.cli(*args, "--json", code=code).stdout)

    def events(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def interrupt_task_write(self, *args):
        # Stop the private CLI just before publication, without running its cleanup.
        site = self.home / "interrupt"
        site.mkdir()
        (site / "sitecustomize.py").write_text(
            "import os, sys\n"
            "def interrupt(event, args):\n"
            "    if event in ('os.rename', 'os.link') and args[1].endswith('.md'):\n"
            "        os._exit(23)\n"
            "sys.addaudithook(interrupt)\n"
        )
        result = subprocess.run([sys.executable, self.script, *args], cwd=self.home,
                                env=dict(self.env, PYTHONPATH=str(site)), capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 23, result.stderr)

    def review_task(self):
        self.cli("new", "--title", "Tool", "--worker", "claude", "--status", "approved",
                 "--accept", "Works", "--verify", "Run tests")
        self.cli("set", "T001", "status=running")
        self.cli("set", "T001", "status=review")


class TLTests(BoardCase):
    def test_new_files_and_events(self):
        self.env["TL_ACTOR"] = "ceo"
        first = self.cli("new", "--title", "Build: tool", "--dept", "engineering",
                         "--kind", "terminal-automation", "--worker", "codex", "--model", "m1",
                         "--effort", "xhigh", "--accept", "Works", "--accept", "Fast",
                         "--verify", "Run: tests")
        self.assertEqual(first.stdout, "T001\n")
        child = self.data("new", "--title", "Child", "--parent", "T001", "--actor", "claude")
        self.assertEqual(child["id"], "T002")
        self.assertEqual(child["parent"], "T001")
        self.assertIsNone(child["worker"])
        self.assertEqual(child["verify"], [])
        events = self.events()
        self.assertEqual([(e["type"], e["task"], e["actor"]) for e in events],
                         [("created", "T001", "ceo"), ("created", "T002", "claude")])
        created = events[0]["ts"]
        self.assertIsNotNone(datetime.fromisoformat(created).utcoffset())
        self.assertEqual(events[0]["data"], dict(id="T001", title="Build: tool",
                         department="engineering", kind="terminal-automation", worker="codex",
                         model="m1", effort="xhigh", status="proposed", created=created,
                         acceptance=["Works", "Fast"], verify=["Run: tests"]))
        self.assertEqual(events[1]["data"], {k: v for k, v in child.items() if v})
        expected = (
            "---\nid: T001\nparent:\ntitle: Build: tool\ndepartment: engineering\n"
            "kind: terminal-automation\nworker: codex\nmodel: m1\neffort: xhigh\n"
            "status: proposed\nacceptance:\n  - Works\n  - Fast\nverify:\n  - Run: tests\n"
            f"worktree:\nreviewer:\nverdict:\nrounds:\ncost:\ncreated: {created}\n"
            "started:\nfinished:\nresult:\n---\n"
        )
        self.assertEqual((self.tasks / "T001.md").read_bytes(), expected.encode())
        self.assertEqual((self.tasks / "T002.md").read_text(),
                         "---\nid: T002\nparent: T001\ntitle: Child\ndepartment:\nkind:\nworker:\n"
                         "model:\neffort:\nstatus: proposed\nacceptance:\nverify:\nworktree:\n"
                         f"reviewer:\nverdict:\nrounds:\ncost:\ncreated: {child['created']}\n"
                         "started:\nfinished:\nresult:\n---\n")

    def test_concurrent_new(self):
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(lambda n: self.cli("new", "--title", f"Job {n}"), range(8)))
        ids = [f"T{n:03d}" for n in range(1, 9)]
        self.assertEqual(sorted(r.stdout.strip() for r in results), ids)
        self.assertEqual([e["task"] for e in self.events()], ids)
        self.assertEqual(sorted(p.stem for p in self.tasks.iterdir()), ids)
        self.assertEqual(sorted(t["title"] for t in self.data("list")), [f"Job {n}" for n in range(8)])

    def test_interrupted_new_keeps_board_readable(self):
        first = self.data("new", "--title", "Original")
        self.interrupt_task_write("new", "--title", "Interrupted")
        self.assertEqual(self.data("list"), [first])
        self.assertEqual(self.cli("new", "--title", "Next").stdout, "T002\n")

    def test_unavailable_event_log(self):
        self.cli("new", "--title", "Original")
        path = self.tasks / "T001.md"
        before = path.read_bytes()
        self.log.rename(self.home / "saved.jsonl")
        self.log.mkdir()
        self.cli("set", "T001", "title=Changed", code=1)
        self.cli("new", "--title", "Another", code=1)
        self.assertEqual(list(self.tasks.iterdir()), [path])
        self.assertEqual(path.read_bytes(), before)

    def test_set_lifecycle(self):
        self.cli("new", "--title", "Job", "--worker", "codex", "--accept", "Done", "--verify", "Test")
        self.cli("set", "T001", "status=approved")
        running = self.data("set", "T001", "status=running")
        self.cli("set", "T001", "status=review")
        done = self.data("set", "T001", "status=done", "verdict=pass", "reviewer=claude",
                         "result= Ready ", "--actor", "claude")
        self.assertEqual(done["started"], running["started"])
        for key in ("started", "finished"):
            self.assertIsNotNone(datetime.fromisoformat(done[key]).utcoffset())
        events = self.events()
        self.assertEqual([e["type"] for e in events], ["created"] + ["set"] * 4)
        self.assertEqual([e["data"]["status"][1] for e in events[1:]],
                         ["approved", "running", "review", "done"])
        self.assertEqual(events[2]["data"]["started"], [None, done["started"]])
        self.assertEqual(events[-1]["data"], dict(status=["review", "done"], verdict=[None, "pass"],
                         reviewer=[None, "claude"], finished=[None, done["finished"]], result=[None, "Ready"]))

    def test_invalid_changes_are_atomic(self):
        self.cli("new", "--title", "Job")
        path = self.tasks / "T001.md"
        before = path.read_bytes(), self.log.read_bytes()
        for assignment in ("status=running", "bad=1", "effort=slow", "worker=bogus", "kind=x",
                           "department=absent", "department=../board/README", "parent=T999",
                           "created=", "id=T004", "finished=", "started=", "cost=a\nb", "result=x\ry",
                           "verify=oops", "acceptance+=", "rounds=1", "no_equals"):
            with self.subTest(assignment=assignment):
                error = self.cli("set", "T001", "title=Changed", assignment, code=2)
                if assignment == "status=running":
                    self.assertIn("approved, cancelled", error.stderr)
        self.cli("new", "--title", "Bad", "--parent", "T999", code=2)
        self.cli("new", "--title", "Bad", "--status", "running", code=2)
        self.cli("log", "T001", "Bad", "--actor", "other", code=2)
        self.cli("show", "../README", code=2)
        self.assertEqual(self.cli("set", "T001", "title= Job ", "verify=").stdout, "no change\n")
        self.assertEqual(before, (path.read_bytes(), self.log.read_bytes()))
        self.assertEqual(list(self.tasks.iterdir()), [path])

    def test_verdict_gate(self):
        self.review_task()
        self.cli("set", "T001", "status=done", code=2)
        for verdict in ("verdict=pass", "verdict=fail"):
            self.cli("set", "T001", verdict, "reviewer=agy-claude", "--actor", "agy-claude", code=2)
            self.cli("set", "T001", verdict, "reviewer=codex", "--actor", "claude", code=2)
            self.cli("set", "T001", verdict, "--actor", "codex", code=2)
            for key in ("worker", "acceptance", "verify"):
                self.cli("set", "T001", key + "=", verdict, "reviewer=codex", "--actor", "codex", code=2)
        for key in ("acceptance", "verify"):
            self.cli("set", "T001", key + "=", "status=done", "verdict=pass", "reviewer=owner",
                     "--actor", "owner", code=2)
        self.assertEqual(len(self.events()), 3)
        self.cli("set", "T001", "reviewer=owner", "verdict=pass", "--actor", "owner")
        self.cli("set", "T001", "status=done")

    def test_owner_and_caps_are_settings(self):
        self.review_task()
        stamp = ("set", "T001", "reviewer=sam", "verdict=pass", "--actor", "sam")
        self.cli(*stamp, code=2)
        self.cli(*stamp, TL_OWNER="sam")
        self.cli("set", "T001", "status=done", TL_OWNER="sam")
        for bad in ({"TL_OWNER": "claude"}, {"TL_OWNER": "tl"}, {"TL_OWNER": "Sam Lee"},
                    {"TL_CAPS": "codex=0"}, {"TL_CAPS": "codex=101"}, {"TL_CAPS": "sam=50"}, {"TL_CAPS": "70"}):
            with self.subTest(bad=bad):
                self.assertIn("invalid " + next(iter(bad)), self.cli("events", code=2, **bad).stderr)
        self.clock()
        for caps, status in (("codex=40", "limited"), ("codex=100/12", "limited"), ("codex=50", "warning"),
                             ("codex=51", "ok"), ("claude=1", "ok")):
            with self.subTest(caps=caps):
                reports = json.loads(self.cli("quota", "--json", TL_CAPS=caps).stdout)
                self.assertEqual(reports["codex"]["status"], status)

    def test_contract_changes_clear_verdict(self):
        self.review_task()
        for change in ("acceptance+=More", "verify+=More", "worktree=/tmp/other", "worker=agy-gemini"):
            self.cli("set", "T001", "reviewer=codex", "verdict=pass", "--actor", "codex")
            self.assertIsNone(self.data("set", "T001", change)["verdict"])
            self.assertEqual(self.events()[-1]["data"]["verdict"], ["pass", None])
            self.cli("set", "T001", "status=done", code=2)

    def test_fix_rounds(self):
        self.review_task()
        self.cli("set", "T001", "rounds=", code=2)
        for number in ("1", "2"):
            self.cli("set", "T001", "status=escalated", code=2)
            task = self.data("set", "T001", "status=fix", "verdict=fail", "reviewer=codex",
                             "--actor", "codex")
            self.assertEqual(task["rounds"], number)
            self.assertEqual(self.events()[-1]["data"]["rounds"][1], number)
            self.cli("set", "T001", "status=review")
        error = self.cli("set", "T001", "status=fix", code=2)
        self.assertEqual(error.stderr, "tl: 2 fix rounds used; set status=escalated\n")
        self.cli("set", "T001", "status=escalated")
        self.cli("set", "T001", "status=approved")
        self.assertEqual(self.data("set", "T001", "status=running")["started"], task["started"])
        self.assertIsNotNone(self.data("set", "T001", "status=failed")["finished"])

    def test_final_and_parent_rules(self):
        self.cli("new", "--title", "Parent")
        self.cli("new", "--title", "Child", "--parent", "T001")
        self.cli("new", "--title", "Leaf", "--parent", "T002")
        self.cli("set", "T001", "parent=T001", code=2)
        self.cli("set", "T001", "parent=T003", code=2)
        self.assertTrue(self.data("set", "T001", "status=cancelled")["finished"])
        self.cli("set", "T001", "title=", code=2)
        self.cli("set", "T001", "status=approved", code=2)
        task = self.data("set", "T001", "result=Stopped", "cost=1%")
        self.assertEqual((task["result"], task["cost"]), ("Stopped", "1%"))

    def test_lists_and_body(self):
        self.cli("new", "--title", "Body", "--accept", "First")
        path = self.tasks / "T001.md"
        body = "\r\n# Notes\r\n---\nkeep: this  \n\nİş".encode()
        with path.open("ab") as stream:
            stream.write(body)
        self.cli("set", "T001", "acceptance+= Second: test ", "acceptance+=a=b", "verify+=x")
        task = self.data("show", "T001")
        self.assertEqual(task["acceptance"], ["First", "Second: test", "a=b"])
        self.assertEqual(task["verify"], ["x"])
        self.assertEqual(task["body"], body.decode())
        self.assertEqual(self.events()[-1]["data"]["acceptance"], [["First"], task["acceptance"]])
        cleared = self.data("set", "T001", "acceptance=", "verify=")
        self.assertEqual([cleared["acceptance"], cleared["verify"]], [[], []])
        self.assertTrue(path.read_bytes().endswith(b"---\n" + body))

    def test_list_and_show_events(self):
        self.assertEqual(self.cli("list").stdout, "no tasks\n")
        self.assertEqual(self.data("list"), [])
        self.cli("new", "--title", "Root")
        self.cli("new", "--title", "Other", "--dept", "engineering")
        self.cli("new", "--title", "Child", "--parent", "T001", "--worker", "codex",
                 "--dept", "engineering", "--status", "approved")
        self.cli("new", "--title", "Leaf", "--parent", "T003", "--worker", "codex")
        lines = self.cli("list", "--tree").stdout.splitlines()
        self.assertEqual([line[:line.index("T") + 4] for line in lines],
                         ["T001", "  T003", "    T004", "T002"])
        self.assertTrue(self.cli("list", "--worker", "codex", "--tree").stdout.startswith("T003"))
        tasks = self.data("list", "--status", "proposed", "--status", "approved")
        self.assertEqual([t["id"] for t in tasks], ["T001", "T002", "T003", "T004"])
        self.assertIsNone(tasks[0]["parent"])
        self.assertEqual(tasks[0]["acceptance"], [])
        self.assertEqual(self.data("list", "--worker", "codex", "--dept", "engineering",
                                   "--status", "approved", "--parent", "T001"), [tasks[2]])
        path = self.tasks / "T003.md"
        before = path.read_bytes(), path.stat().st_mtime_ns
        self.cli("log", "T003", "First note", "--actor", "codex")
        self.cli("log", "T003", "Second note")
        self.assertEqual(before, (path.read_bytes(), path.stat().st_mtime_ns))
        shown = self.data("show", "T003", "--events")
        self.assertEqual([e["type"] for e in shown["events"]], ["created", "log", "log"])
        self.assertEqual(shown["events"][1]["actor"], "codex")
        text = self.cli("show", "T003", "--events").stdout
        self.assertIn("title: Child\n", text)
        self.assertLess(text.index("First note"), text.index("Second note"))
        self.assertNotIn("T002", text)

    def test_events(self):
        self.assertEqual(self.cli("events").stdout, "no events\n")
        self.assertEqual(self.data("events", "--task", "T001", "--tail", "3"), [])
        self.cli("new", "--title", "One")
        self.cli("new", "--title", "Two")
        self.cli("log", "T001", "First\u2028note", "--actor", "codex")
        self.cli("log", "T002", "Other")
        self.cli("log", "T001", "Last note")
        raw = self.log.read_text(encoding="utf-8").split("\n")[:-1]
        self.assertEqual(self.cli("events").stdout, "".join(line + "\n" for line in raw))
        mine = [raw[0], raw[2], raw[4]]
        self.assertEqual(self.cli("events", "--task", "T001").stdout,
                         "".join(line + "\n" for line in mine))
        self.assertEqual(self.cli("events", "--task", "T001", "--tail", "2").stdout,
                         raw[2] + "\n" + raw[4] + "\n")
        self.assertEqual(self.cli("events", "--tail", "1").stdout, raw[4] + "\n")
        self.assertEqual(self.cli("events", "--tail", "99").stdout.count("\n"), 5)
        shown = self.data("events", "--task", "T001", "--tail", "2")
        self.assertEqual(shown, [json.loads(raw[2]), json.loads(raw[4])])
        self.assertEqual(shown[0]["msg"], "First\u2028note")
        self.assertEqual(self.cli("events", "--task", "T009").stdout, "no events\n")
        for bad in (("--tail", "0"), ("--tail", "-1"), ("--tail", "x"), ("--task", "../x"),
                    ("--task", "")):
            with self.subTest(bad=bad):
                self.cli("events", *bad, code=2)
        with self.log.open("a", encoding="utf-8") as stream:
            stream.write("[1]\n")
        self.cli("events", code=1)

    def test_scorecard(self):
        self.assertEqual(self.data("scorecard"), [])
        self.assertEqual(self.cli("scorecard").stdout, "no done tasks\n")

        def fixture(task_id, worker="codex", kind="code-change", status="done",
                    rounds="", cost="", finished="2030-01-05T22:01:00+01:00"):
            reviewer = "claude" if worker == "codex" else "codex"
            verdict = "pass" if status == "done" else ""
            (self.tasks / f"{task_id}.md").write_text(
                f"---\nid: {task_id}\nparent:\ntitle: Example\ndepartment:\nkind: {kind}\n"
                f"worker: {worker}\nmodel:\neffort:\nstatus: {status}\nacceptance:\n  - Works\n"
                f"verify:\n  - Test\nworktree:\nreviewer: {reviewer}\nverdict: {verdict}\n"
                f"rounds: {rounds}\ncost: {cost}\ncreated: 2030-01-05T20:00:00Z\n"
                f"started: 2030-01-05T21:00:00Z\nfinished: {finished}\nresult:\n---\n")

        cost = "codex ~3%, claude 2 reviews"
        fixture("T001", cost=cost)
        fixture("T002", rounds="2", finished="2030-01-05T21:02:00Z")
        fixture("T003", status="failed", cost="excluded")
        fixture("T004", status="review", finished="")
        fixture("T005", worker="claude")
        fixture("T006", kind="", finished="")

        rows = self.data("scorecard")
        self.assertEqual([(r["worker"], r["kind"]) for r in rows],
                         [("claude", "code-change"), ("codex", None), ("codex", "code-change")])
        self.assertIsNone(rows[1]["avg_duration_s"])
        self.assertEqual(rows[2], dict(worker="codex", kind="code-change", done=2,
                                       pass_rate=1, first_pass_rate=0.5, fix_rounds=2,
                                       avg_duration_s=90, costs={"T001": cost, "T002": None}))
        text = self.cli("scorecard").stdout
        self.assertIn("codex  code-change  done 2  pass 100.0%  first pass 50.0%  "
                      "fix rounds 2  avg duration 90.0s", text)
        self.assertIn(f"T001  cost {cost}", text)
        self.assertNotIn("excluded", text)
        self.assertFalse(self.log.exists())

    def clock(self, now="2030-01-05T10:00:00"):
        # Inject the fixture date in the child interpreter, without a production clock flag.
        (self.home / "sitecustomize.py").write_text(
            "import datetime\n"
            "class Clock(datetime.datetime):\n"
            "    @classmethod\n"
            "    def now(cls, tz=None):\n"
            f"        return cls.fromisoformat({now!r}).replace(tzinfo=tz)\n"
            "datetime.datetime = Clock\n"
        )

    def test_quota_fixtures_and_stale_windows(self):
        self.clock()
        reports = self.data("quota", "--strict")
        expected = {"claude": (25, 45), "codex": (12, 40), "agy-claude": (0, 0), "agy-gemini": (10, 25)}
        self.assertEqual(reports.keys(), expected.keys())
        for key, values in expected.items():
            report = reports[key]
            self.assertEqual(report["status"], "ok")
            self.assertIsNone(report["error"])
            self.assertTrue(report["source"])
            self.assertEqual([w["name"] for w in report["windows"]], ["5h", "weekly"])
            for item, value in zip(report["windows"], values):
                self.assertAlmostEqual(item["used_percent"], value)
                self.assertIsNone(item["note"])
        self.assertIsNone(reports["agy-claude"]["windows"][0]["resets_at"])
        codex = reports["codex"]
        self.assertEqual(datetime.fromisoformat(codex["data_time"]),
                         datetime.fromisoformat("2030-01-05T09:48:00Z"))
        self.assertEqual(datetime.fromisoformat(codex["windows"][0]["resets_at"]).timestamp(), 1893848400)
        text = self.cli("quota").stdout
        self.assertIn("claude  ok  5h 25% (resets 12:00)  weekly 45% (resets Tue 09:00)  age now", text)
        self.assertIn("age 12m", text)
        self.clock("2030-01-05T23:00:00")
        stale = self.data("quota", "--strict")["codex"]
        self.assertEqual(stale["status"], "stale")
        self.assertIsNone(stale["windows"][0]["used_percent"])
        self.assertEqual(stale["windows"][0]["note"], "reset since data was read")
        self.assertEqual(stale["windows"][1]["used_percent"], 40)
        self.assertIn("age 13h", self.cli("quota").stdout)

    def test_quota_thresholds(self):
        self.clock()
        claude = self.home / "claude.jsonl"
        agy = self.home / "agy.json"
        codex = self.home / "codex"
        self.env.update(TL_CLAUDE_USAGE_FILE=str(claude), TL_AGY_USAGE_FILE=str(agy), CODEX_HOME=str(codex),
                        TL_CAPS="claude=80 codex=50/60 agy-gemini=80")
        rollout = codex / "sessions/2030/01/05/rollout-test.jsonl"
        rollout.parent.mkdir(parents=True)
        agy_obj = json.loads((FIXTURES / "agy-usage.json").read_text())
        # The same snapshot exercises every provider, including the nested Claude format.
        for session, weekly, statuses in [
            (59.99, 39.99, "ok ok ok ok"),
            (60, 0, "ok limited ok ok"),
            (99, 69.99, "ok limited ok ok"),
            (0, 40, "ok warning ok ok"),
            (0, 49.99, "ok warning ok ok"),
            (0, 50, "ok limited ok ok"),
            (0, 70, "warning limited ok ok"),
            (0, 79.99, "warning limited ok ok"),
            (0, 80, "limited limited ok ok"),
            (0, 80.4, "limited limited limited ok"),
            (0, 90, "limited limited limited warning"),
            (0, 100, "limited limited limited limited"),
            (100, 0, "limited limited limited limited"),
        ]:
            with self.subTest(session=session, weekly=weekly):
                reset = "2030-01-10T00:00:00Z"
                limits = [dict(kind="session", percent=session, resets_at=reset),
                          dict(kind="weekly_all", percent=weekly, resets_at=reset),
                          dict(kind="weekly_scoped", scope={"display_name": "Model"},
                               percent=95, resets_at=reset)]
                report = {"rate_limits": {"limits": limits}}
                claude.write_text(json.dumps(dict(type="assistant", message={"usage_report": report})))
                rates = {"primary": dict(used_percent=session, resets_at=1894183200),
                         "secondary": dict(used_percent=weekly, resets_at=1894183200)}
                rollout.write_text(json.dumps(dict(timestamp="2030-01-05T09:30:00Z",
                                                   payload={"rate_limits": rates})))
                for group in agy_obj["command"]["data"]["groups"]:
                    for bucket in group["buckets"]:
                        used = weekly if bucket["window"] == "weekly" else session
                        bucket["remaining_fraction"] = (100 - used) / 100
                agy.write_text(json.dumps(agy_obj))
                reports = self.data("quota", "--strict")
                self.assertEqual(reports["claude"]["windows"][2]["name"], "weekly:Model")
                providers = ("claude", "codex", "agy-gemini", "agy-claude")
                self.assertEqual([reports[p]["status"] for p in providers], statuses.split())

    def test_claude_quota_from_the_text(self):
        """Claude Code 2.1.357 leaves the numbers out of the report and only prints them."""
        self.clock()
        text = ("You are using your subscription\n\nCurrent session: 18% used · 49m of 5h · resets Jan 5 at 11:40pm (Europe/Paris)\n"
                "Current week (all models): 91% used · day 7 of 7 · resets Jan 6 at 8pm (Europe/Paris)\n"
                "Current week (Model): 3% used\n\n  80%  Start fresh")
        entry = {"type": "assistant", "message": {"content": [{"type": "text", "text": text}]},
                 "usage_report": {"rate_limits": {"limits": None}}}
        fixture = self.home / "usage.jsonl"
        fixture.write_text(json.dumps(entry))
        self.env["TL_CLAUDE_USAGE_FILE"] = str(fixture)
        windows = {w["name"]: w for w in self.data("quota", "--strict")["claude"]["windows"]}
        self.assertEqual({name: w["used_percent"] for name, w in windows.items()}, {"5h": 18, "weekly": 91, "weekly:Model": 3})
        resets = [w["resets_at"] and datetime.fromisoformat(w["resets_at"]) for w in windows.values()]
        self.assertEqual(resets, [datetime.fromisoformat("2030-01-05T22:40+00:00"), datetime.fromisoformat("2030-01-06T19:00+00:00"), None])
        entry["message"]["content"][0]["text"] = "No usage here"
        fixture.write_text(json.dumps(entry))
        self.assertEqual(self.data("quota")["claude"]["status"], "unknown")
        entry["message"]["content"] = []
        fixture.write_text(json.dumps(entry))
        reports = self.data("quota", "--strict", code=1)
        self.assertEqual(reports["claude"]["status"], "unknown")
        for provider in ("codex", "agy-gemini", "agy-claude"):
            self.assertEqual(reports[provider]["status"], "ok")

    def test_quota_partial_failure_and_skip(self):
        self.clock()
        self.env["TL_CLAUDE_USAGE_FILE"] = str(self.home / "missing")
        reports = self.data("quota", "--no-claude", "--strict")
        self.assertNotIn("claude", reports)
        self.assertEqual(reports["agy-gemini"]["status"], "ok")
        self.assertEqual(reports["codex"]["status"], "ok")
        broken = self.home / "broken.json"
        broken.write_text("{")
        self.env["TL_AGY_USAGE_FILE"] = str(broken)
        reports = self.data("quota", "--no-claude")
        for provider in ("agy-gemini", "agy-claude"):
            self.assertEqual(reports[provider]["status"], "unknown")
            self.assertTrue(reports[provider]["error"])
        self.assertEqual(reports["codex"]["windows"][1]["used_percent"], 40)
        self.assertEqual(self.data("quota", "--no-claude", "--strict", code=1), reports)

    def test_codex_newest_rollout_last_valid_limits(self):
        self.clock()
        sessions = self.home / "sessions"
        self.env["CODEX_HOME"] = str(self.home)
        oldest = sessions / "2029/12/23/rollout-old.jsonl"
        oldest.parent.mkdir(parents=True)
        today = sessions / "2030/01/05/rollout-today.jsonl"
        today.parent.mkdir(parents=True)
        today.write_text("no data\n")
        os.utime(today, (1, 1))
        fixture = next((FIXTURES / "codex-home").rglob("rollout-2030-*.jsonl")).read_text()
        oldest.write_text(fixture + "\n" + fixture.replace('"used_percent": 40.0', '"used_percent": 100.0')
                          + '\n{"payload":{"rate_limits":null}}\n{"rate_limits":')
        outside = sessions / "2029/12/22/rollout-outside.jsonl"
        outside.parent.mkdir(parents=True)
        outside.write_text("outside 14 days\n")
        self.assertEqual(self.data("quota")["codex"]["status"], "limited")


class NotifyTests(BoardCase):
    """Tests 25-30: the only tests that send, and only to a local fake Telegram."""

    def setUp(self):
        super().setUp()
        self.bot, env = fake_telegram(self.home)
        self.env.update(env)
        self.env.pop("TL_NOTIFY_LEVEL", None)
        self.entries = self.home / "board/runs/notify.jsonl"

    def test_notify_sends_and_splits(self):
        self.cli("notify", "--task", "T001", "Merhaba")
        self.assertEqual(self.bot.requests(), [{
            "method": "sendMessage", "url": f"{BASE}/bot{TOKEN}/sendMessage",
            "payload": {"chat_id": "111", "text": "[T001] Merhaba", "link_preview_options": {"is_disabled": True}}}])
        self.cli("notify", "x" * 4000)
        self.assertEqual([len(text) for text in self.bot.texts()[1:]], [3900, 100])
        self.assertEqual(len(self.entries.read_text().splitlines()), 3)

    def test_notify_dry_run_and_missing_config(self):
        output = self.cli("notify", "--dry-run", "--task", "T002", "Önizleme").stdout
        self.assertEqual(json.loads(output), {"chat_id": "111", "parts": ["[T002] Önizleme"]})
        self.assertNotIn(TOKEN, output)
        self.assertEqual(self.bot.requests(), [])
        self.assertFalse(self.entries.exists())
        self.cli("notify", "--task", "../x", "Merhaba", code=2)
        (Path(self.env["TL_TG_DIR"]) / ".env").unlink()
        self.assertEqual(self.cli("notify", "Merhaba", code=1).stderr, "tl: telegram not configured\n")
        self.cli("notify", "--dry-run", "Merhaba", code=1)
        self.assertEqual(self.bot.requests(), [])

    def test_notify_redacts_token(self):
        output = self.cli("notify", "--dry-run", f"anahtar {TOKEN} son").stdout
        self.assertEqual(json.loads(output)["parts"], ["anahtar <token> son"])
        self.cli("notify", "a" * 3895 + TOKEN)
        self.assertEqual(self.bot.texts(), ["a" * 3895 + "<toke", "n>"])

    def test_notify_levels_and_switch(self):
        self.assertEqual(self.cli("notify", "--level", "info", "Bilgi").stdout, "tl: info notification skipped\n")
        self.assertEqual(self.bot.requests(), [])
        self.cli("notify", "--level", "info", "Bilgi", TL_NOTIFY_LEVEL="info")
        self.assertEqual(self.bot.texts(), ["Bilgi"])
        self.assertEqual(self.cli("notify", "Kapalı", TL_NOTIFY="0").stdout, "tl: notify disabled\n")
        self.assertEqual(self.bot.texts(), ["Bilgi"])

    def write_entries(self, count, age):
        self.entries.parent.mkdir(parents=True, exist_ok=True)
        at = (datetime.now().astimezone() - age).isoformat(timespec="seconds")
        entry = json.dumps({"at": at, "level": "important", "task": None}) + "\n"
        self.entries.write_text(entry * count)

    def test_notify_rate_limit(self):
        self.write_entries(19, timedelta(minutes=5))
        self.assertEqual(self.cli("notify", "y" * 4000, code=1).stderr, "tl: notify rate limit (20/h)\n")
        self.assertEqual(self.bot.requests(), [])
        self.assertEqual(len(self.entries.read_text().splitlines()), 19)
        self.write_entries(30, timedelta(hours=1, minutes=1))
        self.cli("notify", "y" * 4000)
        self.assertEqual(len(self.bot.requests()), 2)
        self.write_entries(18, timedelta(minutes=5))

        def call(number):
            return subprocess.run([sys.executable, ROOT / "tl", "notify", f"Eşzamanlı {number}"],
                                  env=self.env, capture_output=True, text=True, timeout=20).returncode

        with ThreadPoolExecutor(max_workers=4) as pool:
            codes = list(pool.map(call, range(4)))
        self.assertEqual(sorted(codes), [0, 0, 1, 1])
        self.assertEqual(len(self.bot.requests()), 4)

    def test_automatic_notifications(self):
        self.cli("new", "--title", "Proposed")
        self.cli("new", "--title", "Root", "--worker", "codex", "--status", "approved",
                 "--accept", "Works", "--verify", "Test")
        self.cli("set", "T002", "status=running")
        self.cli("set", "T002", "status=review")
        self.cli("set", "T002", "status=done", "verdict=pass", "reviewer=claude", "--actor", "claude")
        self.assertEqual(self.bot.requests(), [])
        self.cli("new", "--title", "Gate", "--kind", "acceptance", "--status", "approved")
        self.cli("set", "T003", "status=running")
        self.cli("set", "T003", "status=review")
        self.cli("new", "--title", "Loop", "--status", "approved")
        self.cli("set", "T004", "status=running")
        self.cli("set", "T004", "status=review")
        for _ in range(2):
            self.cli("set", "T004", "status=fix")
            self.cli("set", "T004", "status=review")
        self.cli("set", "T004", "status=escalated")
        self.cli("set", "T004", "status=failed")
        self.assertEqual(self.bot.texts(), ["T003 review: Gate", "T004 escalated: Loop", "T004 failed: Loop"])
        self.bot.mode("down")
        self.cli("new", "--title", "Down", "--status", "approved")
        self.cli("set", "T005", "status=running")
        result = subprocess.run([sys.executable, ROOT / "tl", "set", "T005", "status=failed"],
                                env=self.env, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("tl: notify failed: ", result.stderr)
        self.assertEqual(self.data("show", "T005")["status"], "failed")

    def test_set_from_and_denied_actors(self):
        self.cli("new", "--title", "Job")
        self.cli("set", "T001", "status=approved", "--from", "proposed")
        before = (self.tasks / "T001.md").read_bytes(), self.log.read_bytes()
        error = self.cli("set", "T001", "status=cancelled", "--from", "proposed", code=2)
        self.assertEqual(error.stderr, "tl: T001 is approved, not proposed\n")
        self.assertEqual(before, ((self.tasks / "T001.md").read_bytes(), self.log.read_bytes()))
        error = self.cli("set", "T001", "result=x", "--actor", "owner", code=2, TL_DENY_ACTORS="owner")
        self.assertEqual(error.stderr, "tl: actor owner not allowed here\n")
        self.cli("log", "T001", "note", code=2, TL_DENY_ACTORS="ceo,owner", TL_ACTOR="owner")
        self.assertEqual(before, ((self.tasks / "T001.md").read_bytes(), self.log.read_bytes()))
        self.cli("set", "T001", "result=x", "--actor", "ceo", TL_DENY_ACTORS="owner")
        self.cli("new", "--title", "Big job")
        error = self.cli("set", "T002", "status=approved", "--actor", "ceo", code=2, TL_DENY_ACTORS="owner")
        self.assertEqual(error.stderr, "tl: T002 waits for owner's own approval\n")
        self.assertEqual(self.data("show", "T002")["status"], "proposed")
        self.cli("set", "T002", "status=cancelled", "--actor", "ceo", TL_DENY_ACTORS="owner")


WORK = "DONE: yes\nCHANGED: tool\nVERIFY: Tests -> pass OK\nVERIFY: gate: QA -> skip"
CHECKS = "VERIFY: Tests -> pass OK\nVERIFY: gate: QA -> pass OK"
PASS = "VERDICT: pass\n" + CHECKS
FINDING = "tool:1 missing test | fix: cover empty input"
FAIL = "VERDICT: fail\nFINDING: " + FINDING + "\n" + CHECKS.replace("pass", "fail")
GATE_BODY = "Check every line.\n---\nKeep this second separator.\n"
MODELS = {"claude": "claude-opus-5-5", "codex": "gpt-6.3-astra", "agy-gemini": "gemini-4-neon",
          "agy-claude": "claude-opus-5-5"}
EFFORTS = {"claude": "high", "codex": "xhigh", "agy-gemini": "high", "agy-claude": "high"}
SHELL_LIST = ("Shell: the ONLY shell commands allowed in this run start with: `git status`, `git diff`, "
              "`git log`, `git show`, `python3 -m unittest`, `python3 ./tl selftest`, `./tl selftest`")

# One executable per provider. Capture the real invocation, including stdin and the
# isolated test environment. Only the real provider's final-message channel is valid.
FAKE = r'''
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

options = json.loads(os.environ["FAKE"])
home = Path.home()
task = options["task"]
tree = home / ".worktrees" / task
active = home / "board" / "runs" / (task + ".active")
live = home / "board" / "tasks" / (task + ".md")
action = options.get("action")
call = dict(argv=sys.argv, cwd=os.getcwd(), env=dict(os.environ), pid=os.getpid(),
            stdin=sys.stdin.read(), pgid=os.getpgrp())
if options.get("child"):
    # The child inherits SIG_IGN across exec, even if its leader exits immediately.
    old = signal.signal(signal.SIGTERM, signal.SIG_IGN)
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(45)"])
    signal.signal(signal.SIGTERM, old)
    call["child"] = child.pid
(home / (task + ".call")).write_text(json.dumps(call))
if action == "contract":
    live.write_text(live.read_text().replace("  - Works", "  - Changed"))
elif action == "live":
    with live.open("a") as stream:
        stream.write("unexpected note\n")
elif action == "token":
    data = json.loads(active.read_text())
    data["token"] = "foreign"
    active.write_text(json.dumps(data))
elif action == "board":
    (tree / "board/tasks").mkdir(parents=True, exist_ok=True)
    (tree / "board/tasks/bad.md").write_text("bad")
elif action == "events":
    (tree / "board/events.jsonl").write_text("{}")
elif action == "docs":
    (tree / "board/README.md").write_text("docs")
elif action == "fifo":
    os.mkfifo(tree / "pipe")
elif action == "edit":
    (tree / "file").write_text("modified")
elif action == "links":
    (tree / "tool").write_bytes(b"\x00\xff")
    (tree / "link").symlink_to("missing")
elif action == "sleep":
    time.sleep(45)
print("noise on stderr", file=sys.stderr)
message = options["message"]
provider = Path(sys.argv[0]).name
if provider == "codex":
    Path(sys.argv[sys.argv.index("-o") + 1]).write_text(message)
    print("ignored stdout")
else:
    data = {"result": message} if provider == "claude" else {"response": message, "status": "SUCCESS"}
    data.update(options.get("fields", {}))
    print(json.dumps(data))
sys.exit(options.get("exit", 0))
'''


def option(argv, name):
    return argv[argv.index(name) + 1]


class JobTests(BoardCase):
    def setUp(self):
        super().setUp()
        self.home = self.home.resolve()
        home = str(self.home)
        self.runs = self.home / "board/runs"
        self.tree = self.home / ".worktrees/T001"
        self.gate = self.home / ".claude/agents/qa-gate.md"
        self.gate.parent.mkdir(parents=True)
        self.gate.write_text("---\nname: qa-gate\ntools: Read\n---\n" + GATE_BODY)
        self.env = dict(TL_HOME=home, HOME=home, TMPDIR=home, PYTHONDONTWRITEBYTECODE="1", TL_NOTIFY="0",
                        PATH=os.pathsep.join([home, str(Path(shutil.which("git")).parent),
                                              str(Path(sys.executable).parent)]),
                        GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        for provider in ("claude", "codex", "agy"):
            binary = self.home / provider
            binary.write_text(f"#!{sys.executable}\n" + FAKE)
            binary.chmod(0o700)
            self.env[f"TL_{provider.upper()}_BIN"] = str(binary)
        self.init_repo(self.home)

    def git(self, *args, repo=None):
        return subprocess.check_output(["git", "-C", repo or self.home, *args],
                                       env=self.env, text=True, stderr=subprocess.PIPE).strip()

    def init_repo(self, path):
        self.git("init", "-q", "-b", "main", repo=path)
        (path / "board").mkdir(exist_ok=True)
        (path / "board/README.md").write_text("board")
        (path / "file").write_text("original")
        self.git("add", "file", "board/README.md", repo=path)
        self.commit_fixture(path)

    def commit_fixture(self, path):
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                 "commit", "-q", "-am", "fixture", repo=path)

    def new(self, worker="codex", *options):
        # tl has no default model or effort; tests pick them like the CEO does.
        picked = [] if "--model" in options else ["--model", MODELS[worker], "--effort", EFFORTS[worker]]
        return self.cli("new", "--title", "Tool", "--status", "approved", "--worker", worker,
                        "--accept", "Works", "--verify", "Tests", "--verify", "gate: QA",
                        *picked, *options).stdout.strip()

    def job(self, command="run", *flags, task="T001", code=0, **options):
        options.setdefault("message", WORK if command == "run" else PASS)
        if command == "review" and "--model" not in flags:
            reviewer = (flags[flags.index("--reviewer") + 1] if "--reviewer" in flags else
                        "codex" if self.data("show", task)["worker"] in ("claude", "agy-claude") else "claude")
            flags += ("--model", MODELS.get(reviewer, "claude-opus-5-5"), "--effort", "high")
        return self.cli(command, task, *flags, code=code, FAKE=json.dumps(dict(task=task, **options)))

    def call(self, task="T001"):
        return json.loads((self.home / f"{task}.call").read_text())

    def meta(self, attempt="1", task="T001"):
        return json.loads((self.runs / f"{task}.{attempt}.json").read_text())

    def snapshot(self):
        return {p: p.read_bytes() for p in (self.home / "board").rglob("*") if p.is_file()}

    def refused(self, command="run", *flags, task="T001"):
        before = self.snapshot()
        result = self.job(command, *flags, task=task, code=2)
        self.assertEqual(self.snapshot(), before)
        return result.stderr

    def assert_isolated(self, argv, review=False):
        self.assertEqual(option(argv, "--setting-sources"), "project")
        self.assertEqual(option(argv, "--permission-mode"), "dontAsk")
        tools = ["Read", "Grep", "Glob"] if review else ["Read", "Grep", "Glob", "Edit", "Write"]
        self.assertEqual(option(argv, "--tools"), ",".join(tools + ["Bash"]))
        grants = argv[argv.index("--allowedTools") + 1:argv.index("--output-format")]
        self.assertEqual(grants[:len(tools)], tools)
        self.assertIn("Bash(git status:*)", grants)
        self.assertIn("Bash(python3 ./tl selftest:*)", grants)
        self.assertNotIn("Bash", grants)
        self.assertIn("--strict-mcp-config", argv)
        self.assertNotIn("--mcp-config", argv)
        self.assertIn("--no-session-persistence", argv)
        self.assertEqual(json.loads(option(argv, "--settings")),
                         {"enabledPlugins": {"telegram@claude-plugins-official": False},
                          "sandbox": {"enabled": True}})
        if review:
            self.assertNotIn("--agent", argv)
            self.assertEqual(option(argv, "--append-system-prompt"), GATE_BODY)
            self.assertNotIn("Edit", grants)
            self.assertNotIn("Write", grants)
        else:
            self.assertNotIn("--append-system-prompt", argv)

    def test_dry_run_commands(self):
        for worker in ("claude", "codex", "agy-gemini", "agy-claude"):
            with self.subTest(worker=worker):
                task = self.new(worker)
                before = self.snapshot()
                extra = [] if worker.startswith("agy") else ["--allow", "npm-test", "--allow", "node-test"]
                output = self.job("run", "--dry-run", *extra, "--timeout", "0.5", task=task).stdout
                argv = json.loads(output.splitlines()[-1])
                self.assertIn(f"worker: {worker},", output)
                for flag in ("--dangerously-skip-permissions", "bypassPermissions", "--channels"):
                    self.assertNotIn(flag, output)
                if worker == "claude":
                    self.assert_isolated(argv)
                    self.assertIn("Bash(npm run test:*)", argv)
                    self.assertEqual(option(argv, "--effort"), "high")
                elif worker == "codex":
                    self.assertEqual(argv[1:9], ["exec", "-m", "gpt-6.3-astra", "-c",
                                     "model_reasoning_effort=xhigh", "-s", "workspace-write", "-C"])
                    self.assertEqual(option(argv, "-C"), str(self.tree.parent / task))
                else:
                    self.assertEqual(option(argv, "--mode"), "accept-edits")
                    self.assertIn("--no-server", argv)
                    self.assertEqual(option(argv, "--print-timeout"), "0.5m")
                    expected = "gemini-4-neon-high" if worker == "agy-gemini" else "claude-opus-5-5-high"
                    self.assertEqual(option(argv, "--model"), expected)
                    allowed = json.loads(option(argv, "--settings"))["permissions"]["allow"]
                    self.assertEqual(allowed, [f"command({cmd})" for cmd in (
                        "git status", "git diff", "git log", "git show")])
                if worker == "codex":
                    self.assertIn("the Codex sandbox (-s workspace-write) is the limit", output)
                    self.assertNotIn("ONLY shell commands", output)
                elif worker.startswith("agy"):
                    self.assertIn("start with: `git status`, `git diff`, `git log`, `git show`.\n", output)
                else:
                    self.assertIn(SHELL_LIST + ", `npm test`, `npm run test`, `node --test`.\n", output)
                    self.assertIn("Pipes, ;, &&, redirection and every other program are denied", output)
                    tools = "the Read, Grep and Glob tools" if worker == "claude" else "your file tools"
                    self.assertIn(f"Read and search with {tools}, never the shell.", output)
                self.assertEqual(self.snapshot(), before)
                self.assertFalse(self.runs.exists() or self.tree.parent.exists())
                self.assertFalse((self.home / f"{task}.call").exists())

    def test_run_lifecycle(self):
        self.new("codex", "--dept", "engineering")
        extra = self.home / "extra"
        extra.write_text("Additional instructions")
        self.job("run", "--prompt-file", extra, "--actor", "ceo", action="links")
        self.assertEqual(self.git("branch", "--show-current", repo=self.tree), "task/T001")
        created, started, start, end, moved = self.events()
        self.assertEqual([e["type"] for e in self.events()], ["created", "set", "run", "run", "set"])
        self.assertEqual([e["actor"] for e in (started, start, end, moved)], ["ceo"] * 4)
        self.assertEqual(started["data"]["status"], ["approved", "running"])
        self.assertEqual(moved["data"]["status"], ["running", "review"])
        self.assertEqual(start["data"], dict(phase="start", attempt=1, who="codex",
                                            model="gpt-6.3-astra", worktree=str(self.tree)))
        result = end["data"]
        self.assertEqual(result["phase"], "end")
        self.assertTrue(result["done"] and result["success"] and result["verify_ok"])
        self.assertEqual(result["changed"], ["tool"])
        self.assertRegex(result["state"], "^[0-9a-f]{64}$")
        meta, call = self.meta(), self.call()
        self.assertEqual(set(meta), set("task attempt role who model pid argv cwd repo base_ref base "
                                        "started ended exit timed_out denied state".split()))
        self.assertEqual((meta["pid"], call["pid"]), (call["pgid"], call["pgid"]))
        self.assertEqual((call["cwd"], meta["cwd"]), (str(self.tree),) * 2)
        self.assertEqual(call["stdin"], "")
        self.assertNotIn("TL_HOME", call["env"])
        self.assertEqual(meta["state"], result["state"])
        self.assertEqual(meta["base"], self.git("rev-parse", "HEAD"))
        self.assertEqual(meta["repo"], str(self.home))
        self.assertEqual(meta["exit"], 0)
        self.assertFalse(meta["denied"] or meta["timed_out"])
        for key in ("started", "ended"):
            self.assertIsNotNone(datetime.fromisoformat(meta[key]).utcoffset())
        prompt = self.runs / "T001.1.prompt.txt"
        self.assertEqual(meta["argv"][-1], "@" + str(prompt))
        self.assertEqual(prompt.read_text(), call["argv"][-1])
        self.assertIn((self.home / "departments/engineering.md").read_text(), prompt.read_text())
        self.assertIn("status: running", prompt.read_text())
        self.assertTrue(prompt.read_text().endswith("--- extra ---\nAdditional instructions"))
        self.assertEqual((self.runs / "T001.1.last.txt").read_text(), WORK)
        self.assertIn("noise", (self.runs / "T001.1.err").read_text())
        self.assertIn("ignored", (self.runs / "T001.1.out").read_text())
        self.assertFalse((self.runs / "T001.active").exists())

    def assert_gone(self, pid):
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
            time.sleep(0.02)
        self.fail(f"child {pid} survived")

    def test_unsuccessful_runs_and_group_cleanup(self):
        cases = [
            ("codex", 1, dict(message=WORK + "\nDONE: no")),
            ("codex", 9, dict(exit=9)),
            ("claude", 1, dict(message=WORK.rsplit("\n", 1)[0])),
            ("codex", 1, dict(message=WORK.replace("pass", "fail"))),
            ("claude", 1, dict(message=WORK.replace("pass", "skip"))),
            ("agy-gemini", 1, dict(fields={"denied_actions": ["write"]})),
            ("agy-claude", 1, dict(fields={"status": "ERROR"})),
            ("claude", 1, dict(fields={"is_error": True})),
            ("claude", 1, dict(fields={"permission_denials": ["command"]})),
            ("codex", 1, dict(action="fifo")),
            ("agy-gemini", 124, dict(action="sleep")),
        ]
        tasks = [self.new(worker) for worker, _, _ in cases]

        def attempt(pair):
            task, (_, code, options) = pair
            flags = ["--timeout", "0.02"] if code == 124 else []
            result = self.job("run", *flags, task=task, code=code, child=True, **options)
            self.assert_gone(self.call(task)["child"])
            if options.get("action") == "fifo":
                self.assertIn("unsupported file type: pipe", result.stderr)

        # Different tasks can overlap the five-second grace period.
        with ThreadPoolExecutor(max_workers=len(cases)) as pool:
            list(pool.map(attempt, zip(tasks, cases)))
        for task, (_, code, options) in zip(tasks, cases):
            with self.subTest(task=task):
                self.assertEqual(self.data("show", task)["status"], "running")
                last = [e for e in self.events() if e["task"] == task][-1]["data"]
                self.assertEqual(last["phase"], "end")
                self.assertFalse(last["success"])
                self.assertIsNone(last["state"])
                self.assertEqual(last["timed_out"], code == 124)
                self.assertEqual(last["denied"], bool(options.get("fields", {}).keys()
                                                       & {"denied_actions", "permission_denials"}))
                self.assertFalse((self.runs / f"{task}.active").exists())
        self.job()
        self.assertEqual(self.meta("2")["attempt"], 2)
        self.assertEqual(self.data("show", "T001")["status"], "review")

    def test_run_refusals(self):
        self.new("agy-gemini", "--status", "proposed")
        self.refused()
        self.cli("set", "T001", "status=approved")
        for name in ("*", "/bin/sh", "python3", "git branch", "npm-test; rm x", "npm-test"):
            self.refused("run", "--allow", name)
        for invalid in ("0", "-1", "nan", "inf"):
            self.refused("run", "--timeout", invalid)
        for value, restore in [
            ("worker=owner", "worker=agy-gemini"), ("worker=", "worker=agy-gemini"),
            ("acceptance=", "acceptance+=Works"), ("verify=", "verify+=Tests"),
            ("model=claude-opus-5-5", "model=gemini-4-neon"), ("model=gemini-Hi", "model=gemini-4-neon"),
            ("kind=claude-tools", "kind="), (f"worktree={self.home}", "worktree="),
            (f"worktree={self.tree.parent / 'T002'}", "worktree="),
            # No fallback: an empty model or effort is refused, never filled in.
            ("model=", "model=gemini-4-neon"), ("effort=", "effort=high"),
        ]:
            with self.subTest(value=value):
                self.cli("set", "T001", value)
                message = self.refused()
                if value in ("model=", "effort="):
                    self.assertIn("no default", message)
                self.cli("set", "T001", restore)
        self.cli("set", "T001", "model=gemini-4-neon-medium", "effort=low")
        self.refused()
        self.cli("set", "T001", "model=claude-opus-5-5", "worker=agy-claude", "effort=xhigh")
        self.assertIn("xhigh", self.refused())
        self.assertFalse(self.tree.parent.exists() or self.runs.exists())
        self.cli("set", "T001", "status=running", "effort=high")
        self.cli("set", "T001", "status=review")
        self.refused()
        self.cli("set", "T001", "status=done", "reviewer=codex", "verdict=pass", "--actor", "codex")
        self.refused()
        self.assertFalse((self.home / "T001.call").exists())

    def test_worktree_and_active_refusals(self):
        self.new()
        self.runs.mkdir()
        active = self.runs / "T001.active"
        dead = 99999999
        for pid, pgid in [(os.getpid(), None), (dead, os.getpgrp()), (dead, None)]:
            active.write_text(json.dumps(dict(pid=pid, pgid=pgid, token="old")))
            message = self.refused()
            if pid == dead and pgid is None:
                self.assertEqual(message, "tl: incomplete T001.active, check for a leftover "
                                 "model process and remove it by hand\n")
        active.rename(self.home / "incomplete")
        self.assertFalse(self.tree.parent.exists())
        with tempfile.TemporaryDirectory(dir=self.home.parent) as outside:
            self.tree.parent.symlink_to(outside)
            self.refused()
            self.assertEqual(list(Path(outside).iterdir()), [])
            self.tree.parent.unlink()
        self.git("worktree", "add", "-q", "-b", "task/T001", self.tree)
        self.cli("set", "T001", f"worktree={self.tree}")
        self.assertIn("metadata", self.refused())
        self.assertFalse((self.home / "T001.call").exists())

    def test_retry_before_worktree_creation(self):
        self.new()
        self.git("branch", "release")
        self.git("switch", "-c", "task/T001")  # The branch is busy, so worktree add will fail.
        self.job("run", "--base", "release", code=2)
        self.assertFalse(self.tree.exists())
        self.assertEqual(self.meta()["base_ref"], "release")
        self.git("switch", "main")
        self.job()
        self.assertEqual(self.meta("2")["base_ref"], "release")
        self.assertEqual(self.data("show", "T001")["status"], "review")

    def test_interrupted_first_run_reuses_worktree(self):
        self.new()
        self.git("branch", "release")
        self.interrupt_task_write("run", "T001", "--base", "release")
        self.assertEqual(self.data("show", "T001")["status"], "approved")
        inode = self.tree.stat().st_ino
        self.assertEqual(self.meta()["base_ref"], "release")
        self.assertFalse((self.runs / "T001.active").exists())
        self.git("switch", "-c", "wrong", repo=self.tree)
        self.refused()
        self.git("switch", "task/T001", repo=self.tree)
        self.job()
        self.assertEqual(self.tree.stat().st_ino, inode)
        self.assertEqual(self.meta("2")["base_ref"], "release")
        self.assertEqual(self.data("show", "T001")["status"], "review")

    def test_interrupt_releases_live_job(self):
        for sig in (signal.SIGTERM, signal.SIGINT):
            with self.subTest(signal=sig):
                task = self.new()
                active = self.runs / f"{task}.active"
                fake = json.dumps(dict(task=task, action="sleep", message=WORK))
                with subprocess.Popen([sys.executable, ROOT / "tl", "run", task], cwd=self.home,
                                      env=dict(self.env, FAKE=fake), stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, text=True) as process:
                    try:
                        deadline = time.monotonic() + 5
                        while time.monotonic() < deadline:
                            if ((self.home / f"{task}.call").exists()
                                    and self.meta(task=task)["pid"]):
                                break
                            time.sleep(0.02)
                        else:
                            self.fail("model did not start")
                        owner = json.loads(active.read_text())
                        self.assertEqual(owner["pid"], process.pid)
                        self.assertEqual(owner["pgid"], self.meta(task=task)["pid"])
                        self.assertRegex(owner["token"], "^[0-9a-f]{16}$")
                        self.assertIn("active", self.refused(task=task))
                    finally:
                        process.send_signal(sig)
                        _, error = process.communicate(timeout=10)
                self.assertEqual(process.returncode, 1, error)
                self.assert_gone(owner["pgid"])
                self.assertFalse(active.exists())
                self.assertFalse(self.events()[-1]["data"]["success"])
                self.assertEqual(self.data("show", task)["status"], "running")

    def test_other_repo_base_and_branch(self):
        repo = self.home / "other repo"
        repo.mkdir()
        self.init_repo(repo)
        self.git("branch", "release", repo=repo)
        base = self.git("rev-parse", "HEAD", repo=repo)
        self.git("switch", "-c", "feature", repo=repo)
        (repo / "file").write_text("inherited change")
        self.commit_fixture(repo)
        self.git("branch", "task/T001", repo=repo)
        self.new("claude")
        self.job("run", "--repo", repo / "board", "--base", "release", code=1, message="DONE: no")
        self.assert_isolated(self.call()["argv"])
        self.assertEqual(self.git("rev-parse", "HEAD", repo=self.tree),
                         self.git("rev-parse", "HEAD", repo=repo))
        self.job()
        self.job("review")
        for attempt in ("1", "2", "r1"):
            meta = self.meta(attempt)
            self.assertEqual((meta["repo"], meta["base_ref"], meta["base"]), (str(repo), "release", base))
        self.assertIn(f"diff {base}...HEAD", self.call()["argv"][-1])
        self.git("switch", "-c", "wrong", repo=self.tree)
        self.refused("review")
        self.cli("set", "T001", "status=fix")
        self.refused()
        self.git("switch", "task/T001", repo=self.tree)
        # Same branch name in another repository is insufficient.
        (self.runs / "T001.1.json").write_text(json.dumps(dict(self.meta(), repo=str(self.home))))
        self.refused()

    def test_stale_active_and_foreign_token(self):
        self.new()
        self.runs.mkdir()
        active = self.runs / "T001.active"
        active.write_text(json.dumps(dict(pid=99999999, pgid=99999999, token="dead")))
        self.job(action="token", code=1)
        self.assertEqual(json.loads(active.read_text())["token"], "foreign")
        self.assertEqual([e["data"]["phase"] for e in self.events() if e["type"] == "run"],
                         ["stale", "start"])
        self.assertIsNone(self.meta()["ended"])
        self.assertEqual(self.data("show", "T001")["status"], "running")

    def test_board_protection(self):
        for action in ("contract", "live", "board", "events", "docs"):
            with self.subTest(action=action):
                task = self.new("claude")
                self.cli("set", task, "reviewer=codex", "verdict=pass", "--actor", "codex")
                self.job(task=task, action=action, code=0 if action == "docs" else 1)
                shown = self.data("show", task, "--events")
                self.assertIsNone(shown["verdict"])
                self.assertEqual(shown["events"][2]["data"]["verdict"], ["pass", None])
                if action == "docs":
                    self.assertEqual(shown["status"], "review")
                else:
                    self.assertEqual(shown["status"], "running")
                    end = shown["events"][-1]["data"]
                    self.assertFalse(end["success"])
                    self.assertTrue(end["board_touched"])
                    if action == "contract":
                        self.assertTrue(end["stale_contract"])
                        self.assertEqual(shown["acceptance"], ["Changed"])

    def test_agy_denial_shapes_and_effort(self):
        for fields in ({}, {"denied_actions": None}, {"denied_actions": []}):
            task = self.new("agy-claude", "--model", "claude-opus-5-5-medium")
            self.job(task=task, fields=fields)
            argv = self.call(task)["argv"]
            self.assertIn("--no-server", argv)
            self.assertEqual(option(argv, "--model"), "claude-opus-5-5-medium")
            self.assertEqual(self.data("show", task)["effort"], "medium")
            self.assertFalse(self.meta(task=task)["denied"])
            self.assertEqual((self.runs / f"{task}.1.last.txt").read_text(), WORK)

    def test_fix_reuses_tree_and_findings(self):
        self.new()
        self.job(action="links")
        self.job("review", message=FAIL)
        first_tree = self.tree.stat().st_ino
        self.job(code=1, message="DONE: no")
        shown = self.data("show", "T001")
        self.assertEqual(shown["status"], "fix")
        self.assertIsNone(shown["verdict"])
        self.assertIn(FINDING, self.call()["argv"][-1])
        self.job()
        self.assertEqual(self.data("show", "T001")["status"], "review")
        self.assertEqual(self.tree.stat().st_ino, first_tree)
        self.assertEqual(self.meta("3")["state"], self.meta("1")["state"])
        self.assertIn("status: fix", self.call()["argv"][-1])

    def test_review_routing_and_prompts(self):
        for worker, reviewer in (("claude", "codex"), ("codex", "claude"),
                                 ("agy-gemini", "claude"), ("agy-claude", "codex")):
            with self.subTest(worker=worker):
                task = self.new(worker)
                tree = self.tree.parent / task
                self.job(task=task)
                # Neither a changed model label nor a previous reviewer decides routing.
                self.cli("set", task, "model=other", "reviewer=owner")
                before = self.snapshot()
                dry = self.job("review", "--dry-run", task=task)
                self.assertIn("RUN BY tl review", dry.stdout)
                self.assertEqual(self.snapshot(), before)
                self.job("review", task=task)
                call = self.call(task)
                argv = call["argv"]
                self.assertEqual(Path(argv[0]).name, reviewer)
                self.assertNotIn("TL_HOME", call["env"])
                for arg in ("--channels", "--dangerously-skip-permissions", "bypassPermissions"):
                    self.assertNotIn(arg, argv)
                meta = self.meta("r1", task)
                self.assertEqual(meta["who"], reviewer)
                self.assertEqual(meta["state"], self.meta(task=task)["state"])
                prompt = (self.runs / f"{task}.r1.prompt.txt").read_text()
                self.assertTrue(prompt.startswith((self.home / "departments/qa.md").read_text()))
                self.assertEqual(meta["model"], MODELS[reviewer])
                if reviewer == "claude":
                    self.assert_isolated(argv, review=True)
                    self.assertEqual((option(argv, "--model"), option(argv, "--effort")),
                                     ("claude-opus-5-5", "high"))
                    self.assertEqual(call["cwd"], str(tree))
                    self.assertEqual(option(argv, "-p"), prompt)
                    self.assertIn(f"Review all of: git diff {meta['base']}...HEAD, git diff HEAD, "
                                  "git diff --cached HEAD, git status --porcelain", prompt)
                    self.assertIn(SHELL_LIST + ".\nPipes, ;, &&", prompt)
                else:
                    self.assertIn("the Codex sandbox (-s workspace-write) is the limit", prompt)
                    self.assertNotIn("ONLY shell commands", prompt)
                    self.assertNotEqual(call["cwd"], str(tree))
                    self.assertEqual(option(argv, "-C"), call["cwd"])
                    self.assertIn("--skip-git-repo-check", argv)
                    self.assertEqual(option(argv, "-s"), "workspace-write")
                    self.assertEqual(option(argv, "-m"), "gpt-6.3-astra")
                    self.assertEqual(option(argv, "-c"), "model_reasoning_effort=high")
                    self.assertEqual(argv[-1], prompt)
                    self.assertIn(f"git -C {tree} diff {meta['base']}...HEAD", prompt)
                    self.assertIn(f"git -C {tree} diff HEAD", prompt)
                    self.assertIn(f"git -C {tree} diff --cached HEAD", prompt)
                    self.assertIn(f"git -C {tree} status --porcelain", prompt)

    def test_review_model_and_effort_are_required(self):
        self.new("claude")
        self.job()
        before, worker_call = self.snapshot(), self.call()
        for flags in ((), ("--model", "gpt-6.3-astra"), ("--effort", "high"),
                      ("--model", "", "--effort", "high"), ("--model", "gpt-6.3-astra", "--effort", "max"),
                      ("--model", "claude-opus-5-5", "--effort", "high"),
                      ("--model", "GPT-6", "--effort", "high")):
            with self.subTest(flags=flags):
                self.cli("review", "T001", *flags, code=2, FAKE=json.dumps(dict(task="T001", message=PASS)))
                self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.call(), worker_call)
        self.job("review", "--model", "gpt-6.3-mini", "--effort", "low")
        self.assertEqual(self.call()["argv"][1:6],
                         ["exec", "-m", "gpt-6.3-mini", "-c", "model_reasoning_effort=low"])
        self.assertEqual(self.meta("r1")["model"], "gpt-6.3-mini")
        task = self.new("codex")
        self.job(task=task)
        self.job("review", "--model", "claude-sonnet-5-5", "--effort", "medium", task=task)
        argv = self.call(task)["argv"]
        self.assertEqual((option(argv, "--model"), option(argv, "--effort")), ("claude-sonnet-5-5", "medium"))

    def test_review_requires_gate_file_only_for_claude(self):
        self.gate.rename(self.home / "saved.md")
        # A script without the shipped file beside it, and a board (TL_HOME) in another folder.
        install = self.home / "install"
        (install / "agents").mkdir(parents=True)
        self.script = Path(shutil.copy(ROOT / "tl", install))
        self.new()
        self.job()
        self.assertIn("qa-gate.md", self.refused("review"))
        self.assertIn("qa-gate.md", self.refused("review", "--dry-run"))
        task = self.new("claude")
        self.job(task=task)
        self.job("review", task=task)
        self.gate.write_text("---\r\nname: changed\r\n---\r\nNew instructions")
        self.job("review")
        self.assertEqual(option(self.call()["argv"], "--append-system-prompt"), "New instructions")
        # Without a personal gate file the one beside the script is used.
        self.gate.unlink()
        (install / "agents/qa-gate.md").write_text("---\nname: qa-gate\n---\nShipped instructions")
        output = self.job("review", "--dry-run").stdout
        self.assertEqual(option(json.loads(output.splitlines()[-1]), "--append-system-prompt"), "Shipped instructions")

    def test_review_refusals_and_state(self):
        self.new()
        self.refused("review")
        self.job(action="links")
        for who in ("codex", "agy-gemini", "agy-claude"):
            self.refused("review", "--reviewer", who)
        for value, restore in [
            ("kind=acceptance", "kind="), ("kind=research", "kind="),
            ("worker=claude", "worker=codex"), ("worktree=", f"worktree={self.tree}"),
            ("acceptance=", "acceptance+=Works"), ("verify=", "verify+=Tests"),
        ]:
            self.cli("set", "T001", value)
            self.refused("review")
            self.cli("set", "T001", restore)
        self.cli("set", "T001", "verify+=gate: QA")
        tool = self.tree / "tool"
        tool.chmod(0o755)
        self.assertIn("work changed", self.refused("review"))
        tool.chmod(0o644)
        self.job("review", "--dry-run")
        link = self.tree / "link"
        link.unlink()
        link.symlink_to("another-missing-file")
        self.assertIn("work changed", self.refused("review"))
        link.unlink()
        link.symlink_to("missing")
        tool.write_bytes(b"\x00\xfe")
        self.assertIn("work changed", self.refused("review"))
        tool.write_bytes(b"\x00\xff")
        (self.tree / "file").write_text("edited after run")
        self.assertIn("work changed", self.refused("review"))
        self.assertFalse((self.runs / "T001.r1.json").exists())
        failed = self.new("claude")
        self.job(task=failed, code=1, message="DONE: no")
        self.cli("set", failed, "status=review")
        self.assertIn("successful run", self.refused("review", task=failed))

    def test_review_pass_and_record_order(self):
        self.new("claude")
        self.job()
        self.env["TL_ACTOR"] = "ceo"
        reply = ("VERDICT: fail\nVERDICT: PaSs\nFINDING: " + FINDING +
                 "\nFINDING: tool:2 style | fix: align\n" + CHECKS)
        self.job("review", message=reply)
        shown = self.data("show", "T001", "--events")
        self.assertEqual((shown["reviewer"], shown["verdict"], shown["status"]),
                         ("codex", "pass", "review"))
        records = shown["events"][5:]
        self.assertEqual([(e["type"], e["actor"]) for e in records],
                         [("log", "codex")] * 3 + [("set", "codex"), ("review", "ceo")])
        self.assertEqual([e["msg"] for e in records[:3]], [FINDING, "tool:2 style | fix: align", CHECKS])
        self.assertEqual(records[3]["data"], {"reviewer": [None, "codex"], "verdict": [None, "pass"]})
        self.assertEqual(records[4]["data"], dict(attempt=1, who="codex", valid=True, verdict="pass",
                         findings=[FINDING, "tool:2 style | fix: align"], state=self.meta()["state"]))
        self.cli("set", "T001", "status=done")

    def test_review_fail_and_escalate(self):
        self.new()
        for attempt, expected in enumerate(("fix", "fix", "escalated"), 1):
            self.job()
            self.job("review", message=FAIL)
            shown = self.data("show", "T001", "--events")
            self.assertEqual(shown["status"], expected)
            self.assertEqual(shown["rounds"], str(min(attempt, 2)))
            self.assertEqual(shown["verdict"], "fail")
            result = shown["events"][-1]["data"]
            self.assertTrue(result["valid"])
            self.assertEqual((result["attempt"], result["verdict"]), (attempt, "fail"))
            changes = shown["events"][-2]
            self.assertEqual(changes["actor"], "claude")
            self.assertEqual(changes["data"]["status"], ["review", expected])

    def test_review_escalation_notifies(self):
        bot, env = fake_telegram(self.home)
        self.env.update(env)
        self.new()
        for _ in range(3):
            self.job()
            self.job("review", message=FAIL)
        self.assertEqual(self.data("show", "T001")["status"], "escalated")
        self.assertEqual(bot.texts(), ["T001 escalated: Tool"])

    def test_invalid_reviews(self):
        self.new()
        self.job()
        for options in (
            dict(message=CHECKS), dict(exit=3), dict(message="VERDICT: pass\nVERIFY: Tests -> pass"),
            dict(message=PASS.replace("pass OK", "fail")), dict(message=PASS.replace("Tests", "Other")),
            dict(message=PASS + "\nVERDICT: unsure"), dict(message=FAIL.replace("fail OK", "skip")),
            dict(fields={"permission_denials": ["command"]}), dict(fields={"is_error": True}),
            dict(action="edit"),
        ):
            with self.subTest(options=options):
                before = (self.tasks / "T001.md").read_bytes()
                count = len(self.events())
                self.job("review", code=1, **options)
                self.assertEqual((self.tasks / "T001.md").read_bytes(), before)
                self.assertEqual(len(self.events()), count + 1)
                end = self.events()[-1]
                self.assertEqual(end["type"], "review")
                self.assertFalse(end["data"]["valid"])
                self.assertTrue(end["data"]["reason"])
                if options.get("action") == "edit":
                    self.assertEqual(end["data"]["reason"], "work changed")

    def test_review_timeout_and_contract_change(self):
        self.new("claude")
        self.job()
        self.job("review", "--timeout", "0.01", code=124, action="sleep")
        self.assertTrue(self.meta("r1")["timed_out"])
        self.assertFalse(self.events()[-1]["data"]["valid"])
        count = len(self.events())
        self.job("review", action="contract", code=1)
        self.assertEqual(len(self.events()), count + 1)
        self.assertTrue(self.events()[-1]["data"]["stale_contract"])
        self.assertIsNone(self.data("show", "T001")["reviewer"])

    def test_verdict_reset_and_acceptance(self):
        self.new()
        stamp = ("reviewer=claude", "verdict=pass", "--actor", "claude")
        self.cli("set", "T001", *stamp)
        self.assertIsNone(self.data("set", "T001", "status=running")["verdict"])
        self.cli("set", "T001", "status=review", *stamp)
        self.assertIsNone(self.data("set", "T001", "status=fix")["verdict"])
        self.cli("set", "T001", "status=review", *stamp)
        self.assertIsNone(self.data("set", "T001", "kind=acceptance")["verdict"])
        self.cli("set", "T001", *stamp, code=2)
        self.cli("set", "T001", "status=done", *stamp, code=2)
        self.cli("set", "T001", "status=done", "reviewer=owner", "verdict=pass", "--actor", "owner")

    def test_done_checks_run_and_review_state(self):
        self.new()
        self.job()
        self.job("review")
        (self.tree / "file").write_text("changed after review")
        self.assertIn("work changed", self.refused("set", "status=done"))
        (self.tree / "file").write_text("original")
        # Simulate a later, inconsistent gate record on this private board.
        entry = self.events()[-1]
        entry["data"]["state"] = "0" * 64
        with self.log.open("a") as log:
            log.write(json.dumps(entry) + "\n")
        self.assertIn("review", self.refused("set", "status=done"))

    def test_done_checks_the_index(self):
        self.new()
        self.job()
        self.job("review")
        path = self.tree / "file"
        path.write_text("unreviewed")
        self.git("add", "file", repo=self.tree)
        path.write_text("original")
        self.assertEqual(self.git("diff", "HEAD", repo=self.tree), "")
        self.assertIn("work changed", self.refused("set", "status=done"))
        self.git("add", "file", repo=self.tree)
        self.cli("set", "T001", "status=done")

    def test_hand_review_checks_actual_worker(self):
        self.new()
        self.job()
        self.cli("set", "T001", "worker=claude")
        self.cli("set", "T001", "reviewer=codex", "verdict=pass", "--actor", "codex")
        self.assertIn("worker", self.refused("set", "status=done"))
        self.cli("set", "T001", "worker=codex", "reviewer=claude", "verdict=pass", "--actor", "claude")
        self.cli("set", "T001", "status=done")

    def test_hand_review_checks_run_state(self):
        self.new("codex", "--kind", "research")
        self.job()
        self.cli("set", "T001", "reviewer=claude", "verdict=pass", "--actor", "claude")
        (self.tree / "file").write_text("changed")
        self.assertIn("work changed", self.refused("set", "status=done"))
        (self.tree / "file").write_text("original")
        self.cli("set", "T001", "status=done")
        self.assertNotIn("review", [e["type"] for e in self.events()])


FAKE_TMUX = r'''
import json
import os
import sys

with open("tmux.jsonl", "a") as log:
    print(json.dumps(sys.argv), file=log)
if sys.argv[1] == "has-session":
    sys.exit(0 if os.environ.get("SESSION_EXISTS") else 1)
if sys.argv[1] == os.environ.get("FAIL_COMMAND"):
    sys.exit(7)
'''


class UpTests(BoardCase):
    def setUp(self):
        super().setUp()
        fake = self.home / "fake-tmux"
        fake.write_text(f"#!{sys.executable}\n" + FAKE_TMUX)
        fake.chmod(0o700)
        tmux, root = str(fake), str(self.home.resolve())
        self.env = dict(TL_HOME=root, TL_TMUX_BIN=tmux, PATH=root, PYTHONDONTWRITEBYTECODE="1", TL_NOTIFY="0")
        self.sequence = [
            [tmux, "has-session", "-t", "=toptepe"],
            [tmux, "new-session", "-d", "-s", "toptepe", "-n", "hq", "-c", root,
             "-x", "240", "-y", "60", "claude", "--plugin-dir", f"{root}/hq/panel"],
            [tmux, "split-window", "-h", "-l", "40%", "-t", "toptepe:hq", "-c", root,
             "env", "PIXTUOID_NO_TRUECOLOR_WARN=1", "pixtuoid"],
            [tmux, "set-option", "-w", "-t", "toptepe:hq", "allow-passthrough", "on"],
            [tmux, "set-option", "-t", "toptepe", "mouse", "on"],
            [tmux, "select-pane", "-t", "toptepe:hq.0"],
            [tmux, "attach-session", "-t", "=toptepe"],
        ]

    def up(self, *flags, **options):
        log = self.home / "tmux.jsonl"
        log.write_text("")
        result = self.cli("up", *flags, **options)
        return result, [json.loads(line) for line in log.read_text().splitlines()]

    def test_new_session(self):
        _, calls = self.up()
        self.assertEqual(calls, self.sequence)
        for argv in calls:
            self.assertFalse(any(arg in ("-g", "source-file", "all") or arg.startswith("kill-")
                                 for arg in argv), argv)

    def test_existing_session(self):
        _, calls = self.up(SESSION_EXISTS="1")
        self.assertEqual(calls, [self.sequence[0], self.sequence[-1]])
        _, calls = self.up(SESSION_EXISTS="1", TMUX="inside", TL_TMUX_SESSION="test-hq")
        tmux = self.env["TL_TMUX_BIN"]
        self.assertEqual(calls, [[tmux, "has-session", "-t", "=test-hq"],
                                 [tmux, "switch-client", "-t", "=test-hq"]])

    def test_up_options(self):
        result, calls = self.up("--dry-run")
        self.assertEqual(calls, self.sequence[:1])
        self.assertEqual([json.loads(line) for line in result.stdout.splitlines()], self.sequence)
        for exists in ("", "1"):
            result, calls = self.up("--no-attach", SESSION_EXISTS=exists)
            self.assertEqual(calls, self.sequence[:1] if exists else self.sequence[:-1])
            self.assertEqual(result.stdout, "tl: session toptepe ready (tmux attach -t toptepe)\n")
        result, calls = self.up(TL_TMUX_BIN="missing-tmux", code=2)
        self.assertEqual(calls, [])
        self.assertEqual(result.stderr, "tl: tmux not found\n")

    def test_up_stops_on_tmux_failure(self):
        _, calls = self.up(FAIL_COMMAND="split-window", code=7)
        self.assertEqual(calls, self.sequence[:3])
