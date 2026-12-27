"""Local, disposable workspace and browser launcher for opt-in UI tests."""
import contextlib
import os
from pathlib import Path
import shutil
import tempfile
import threading
from unittest.mock import patch

import server
from session_store import SessionStore, atomic_write_json


class QuietHandler(server.ThoughtDAGHandler):
    def log_message(self, *args):
        pass


@contextlib.contextmanager
def run_app():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        public = root / "public"
        source = Path(server.__file__).parent / "public"
        shutil.copytree(source, public, ignore=shutil.ignore_patterns("materials"))
        materials = public / "materials"
        materials.mkdir()
        shutil.copyfile(source / "materials" / "sample_paper.md", materials / "sample_paper.md")
        config = root / "config.json"
        atomic_write_json(config, {"api_base": "http://127.0.0.1:1/v1", "model": "local-test",
                                   "vision_model": "local-test", "temperature": 0.2})
        with patch.multiple(server, PUBLIC_DIR=public, MATERIALS_DIR=materials, CONFIG_FILE=config):
            with server.ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler) as httpd:
                httpd.sessions = SessionStore(root / "sessions")
                httpd.sessions.initialize()
                thread = threading.Thread(target=httpd.serve_forever, daemon=True)
                thread.start()
                try:
                    yield f"http://127.0.0.1:{httpd.server_port}", httpd
                finally:
                    httpd.shutdown()
                    thread.join()


def launch_browser(playwright):
    channel = os.environ.get("AXIOMFLOW_BROWSER")
    if channel:
        return playwright.chromium.launch(channel=channel, headless=True)
    if Path(playwright.chromium.executable_path).is_file():
        return playwright.chromium.launch(headless=True)
    for channel, executable in (("msedge", "Microsoft/Edge/Application/msedge.exe"),
                                ("chrome", "Google/Chrome/Application/chrome.exe")):
        if any((Path(os.environ.get(key, "")) / executable).is_file()
               for key in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA")):
            return playwright.chromium.launch(channel=channel, headless=True)
    return playwright.chromium.launch(headless=True)
