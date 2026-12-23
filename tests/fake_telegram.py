"""File-backed stand-in for the Telegram Bot API, for tests only.

The sandboxes Toptepe Labs workers and gates run in refuse to bind local ports, so instead of an http.server
the fake replaces urllib.request.urlopen inside the process under test. Tests copy this file as
sitecustomize.py into a directory on PYTHONPATH. With FAKE_TG_DIR set, every urlopen call for TL_TG_API is
answered from files in that directory and recorded in requests.jsonl; any other URL fails, so a test can never
reach the network. Imported normally (no FAKE_TG_DIR), it only provides the FakeTelegram test helper.
"""
# shortcut: no local http.server (sandboxes deny port binding), so real HTTP transport is not covered by these tests.

import io
import json
import os
import re
import shutil
import threading
import time
import urllib.error
import urllib.request
from email.message import Message
from pathlib import Path

BASE = "http://fake-telegram.invalid"


def _install(folder):
    lock = threading.Lock()
    token = os.environ.get("FAKE_TG_TOKEN", "")

    def record(method, payload, url):
        line = (json.dumps({"method": method, "payload": payload, "url": url}) + "\n").encode()
        with lock:
            fd = os.open(folder / "requests.jsonl", os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
            try:
                os.write(fd, line)
            finally:
                os.close(fd)

    def mode():
        try:
            return (folder / "mode").read_text().strip()
        except OSError:
            return ""

    def updates(offset):
        found = []
        for path in (folder / "updates").glob("*.json"):
            if int(path.stem) >= offset:
                found.append(json.loads(path.read_text()))
        return sorted(found, key=lambda update: update["update_id"])

    def urlopen(request, data=None, timeout=None, **kwargs):
        url = request.full_url if isinstance(request, urllib.request.Request) else request
        body = request.data if isinstance(request, urllib.request.Request) else data
        if not url.startswith(BASE + "/") or os.environ.get("TL_TG_API") != BASE:
            raise urllib.error.URLError(f"fake telegram refuses {url}")
        if mode() == "down":
            raise urllib.error.URLError("fake telegram is down")
        path = url[len(BASE) + 1:]
        if match := re.fullmatch(r"file/bot([^/]+)/(.+)", path):
            record("download", {"path": match[2]}, url)
            return io.BytesIO(b"file-bytes")
        match = re.fullmatch(r"bot([^/]+)/(\w+)", path)
        if not match or match[1] != token:
            raise urllib.error.HTTPError(url, 404, "Not Found", Message(), io.BytesIO(b"{}"))
        method, payload = match[2], json.loads(body or b"{}")
        record(method, payload, url)
        if method == "getUpdates":
            if mode() == "409":
                raise urllib.error.HTTPError(url, 409, "Conflict", Message(), io.BytesIO(b'{"ok":false}'))
            deadline = time.monotonic() + (0.2 if payload.get("timeout") else 0)
            while not (result := updates(payload.get("offset", 0))) and time.monotonic() < deadline:
                time.sleep(0.02)
        elif method == "getMe":
            result = {"id": int(token.split(":")[0]), "is_bot": True, "first_name": "Jarvis"}
        elif method == "getFile":
            # A file_id starting with "fail" makes the download fail (no file_path), as Telegram can.
            file_id = str(payload.get("file_id"))
            result = {} if file_id.startswith("fail") else {"file_path": f"photos/{file_id}.jpg"}
        else:
            result = True
        return io.BytesIO(json.dumps({"ok": True, "result": result}).encode())

    urllib.request.urlopen = urlopen


if os.environ.get("FAKE_TG_DIR"):
    _install(Path(os.environ["FAKE_TG_DIR"]))


class FakeTelegram:
    """Test side: queue updates, switch modes and read what the process under test sent."""

    def __init__(self, folder, token):
        self.folder = Path(folder)
        self.token = token
        self.site = self.folder / "site"
        (self.folder / "updates").mkdir(parents=True)
        self.site.mkdir()
        shutil.copy(__file__, self.site / "sitecustomize.py")
        self.next_id = 1

    def env(self):
        return dict(FAKE_TG_DIR=str(self.folder), FAKE_TG_TOKEN=self.token, TL_TG_API=BASE,
                    PYTHONPATH=str(self.site))

    def push(self, message):
        update = {"update_id": self.next_id, "message": message}
        temp = self.folder / "updates" / f"{self.next_id}.tmp"
        temp.write_text(json.dumps(update))
        os.replace(temp, self.folder / "updates" / f"{self.next_id}.json")
        self.next_id += 1
        return update["update_id"]

    def mode(self, value):
        (self.folder / "mode").write_text(value)

    def requests(self, method=None):
        try:
            lines = (self.folder / "requests.jsonl").read_text().splitlines()
        except FileNotFoundError:
            return []
        entries = []
        for line in lines:
            try:
                entries.append(json.loads(line))
            except ValueError:
                continue  # a line still being written
        return [e for e in entries if method is None or e["method"] == method]

    def payloads(self, method):
        return [entry["payload"] for entry in self.requests(method)]

    def texts(self):
        return [payload["text"] for payload in self.payloads("sendMessage")]
