"""Run server.py as a separate local process with its own data directory."""
import base64
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import urllib.request

import server


class StartupTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        self.command = [sys.executable, "-u", server.__file__, "0"]
        self.env = {**os.environ, "AXIOMFLOW_DATA_DIR": str(self.path), "PYTHONUTF8": "1"}

    @contextmanager
    def app(self):
        with subprocess.Popen(self.command, cwd=self.path, env=self.env, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf8") as child:
            try:
                line = child.stdout.readline()
                self.assertIn("http://127.0.0.1:", line)
                yield line.split()[-1]
            finally:
                child.terminate()
                # A Windows venv launcher may exit before its Python child
                # releases the workspace lock. Wait for their shared pipe's EOF.
                child.communicate(timeout=10)

    def test_ephemeral_http_port_retries_browser_blocked_assignment(self):
        blocked = Mock(server_port=1719)
        ready = Mock(server_port=45447)
        with patch.object(server, "ThreadingHTTPServer", side_effect=[blocked, ready]) as bind:
            self.assertIs(server.browser_server(0), ready)
        self.assertEqual(bind.call_count, 2)
        blocked.server_close.assert_called_once_with()
        ready.server_close.assert_not_called()

    def test_explicit_port_is_never_silently_changed(self):
        with patch.object(server, "ThreadingHTTPServer", side_effect=OSError("in use")) as bind:
            with self.assertRaisesRegex(OSError, "in use"):
                server.browser_server(8765)
        bind.assert_called_once_with(("127.0.0.1", 8765), server.ThoughtDAGHandler)

    def test_custom_root_is_empty_and_restart_preserves_data(self):
        with self.app() as url:
            with urllib.request.urlopen(url + "/api/materials", timeout=5) as response:
                self.assertEqual(json.load(response)["materials"], [])
            with urllib.request.urlopen(url + "/api/graph", timeout=5) as response:
                self.assertEqual(json.load(response)["nodes"], [])
            raw = "临时文献".encode()
            data = {"filename": "独立工作区.md", "contentBase64": base64.b64encode(raw).decode()}
            request = urllib.request.Request(url + "/api/upload-material",
                                             data=json.dumps(data).encode(),
                                             headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(request, timeout=5) as response:
                material = json.load(response)["material"]["url"]
            with urllib.request.urlopen(url + "/api/config", timeout=5) as response:
                self.assertNotIn("api_key", json.load(response))
            self.assertTrue((self.path / "config.json").is_file())
            self.assertTrue((self.path / "materials" / data["filename"]).is_file())
            second = subprocess.run(self.command, env=self.env, cwd=self.path,
                                    capture_output=True, timeout=10, encoding="utf8")
            self.assertNotEqual(second.returncode, 0)
            self.assertIn("AXIOMFLOW_DATA_DIR", second.stderr)
        with self.app() as url:
            with urllib.request.urlopen(url + material, timeout=5) as response:
                self.assertEqual(response.read(), raw)
