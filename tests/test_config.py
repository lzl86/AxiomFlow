"""Local settings and provider isolation. All HTTP calls use disposable loopback servers."""

import concurrent.futures
import http.client
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.error import URLError

import server
from config_store import ConfigError, read_config, sanitize_api_base, save_config


class SettingsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "config.json"

    def test_canonical_provider_uses_full_endpoint(self):
        for raw, expected in (
            ("LOCALHOST:9044", "http://localhost:9044/v1"),
            ("127.0.0.1:8080/models", "http://127.0.0.1:8080/v1"),
            ("[::1]:9999/v2/", "http://[::1]:9999/v2"),
            ("API.EXAMPLE:443/chat/completions/", "https://api.example/v1"),
            ("https://api.example/tenant/v1/models", "https://api.example/tenant/v1"),
        ):
            with self.subTest(url=raw):
                self.assertEqual(sanitize_api_base(raw), expected)
        for raw in ("", None, "https://", "https://user@api.example", "api.example?a=1",
                    "https://api.example:99999", "ftp://api.example", "https://bad host"):
            with self.subTest(url=raw), self.assertRaises(ConfigError):
                sanitize_api_base(raw)

    def test_concurrent_edits_do_not_lose_inactive_provider_keys(self):
        bases = [f"https://api.example/provider/{n}" for n in range(12)]
        def edit(base):
            save_config(self.path, {"api_base": base, "api_key": "test-" + base[-1]})
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(edit, bases))
        conf = read_config(self.path)
        for base in bases:
            self.assertEqual(conf["provider_keys"][base], "test-" + base[-1])

    def test_invalid_existing_data_is_not_overwritten(self):
        self.path.write_text("{", encoding="utf-8")
        with self.assertRaises(ConfigError):
            save_config(self.path, {"model": "next"})
        self.assertEqual(self.path.read_text(encoding="utf-8"), "{")


class QuietApp(server.ThoughtDAGHandler):
    def log_message(self, *args):
        pass


class FakeProvider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.server.calls.append((self.path, self.headers.get("Authorization"), body))
        if self.path.endswith("/models"):
            response = {"data": [{"id": "test-model"}, {"id": 7}, None]}
        else:
            response = {"choices": [{"message": {"content": "pong"}}]}
        if self.path.startswith("/rejected/"):
            self.send_response(401)
            response = {"error": {"message": self.headers.get("Authorization")}}
        elif self.path.startswith("/redirect/"):
            self.send_response(302)
            self.send_header("Location", "/v1/models")
        elif self.path.startswith("/incomplete/"):
            self.send_response(200)
            response = {"error": "model unavailable"}
        else:
            self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(response).encode())

    do_POST = do_GET


class ConfigApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        def serve(handler):
            httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
            thread = threading.Thread(target=httpd.serve_forever, args=(0.02,), daemon=True)
            thread.start()
            cls.addClassCleanup(httpd.server_close)
            cls.addClassCleanup(thread.join)
            cls.addClassCleanup(httpd.shutdown)
            return httpd

        cls.app = serve(QuietApp)
        cls.provider = serve(FakeProvider)
        cls.base = f"http://127.0.0.1:{cls.provider.server_port}"

    def setUp(self):
        self.provider.calls = []
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "config.json"
        self.path.write_text(json.dumps({
            "api_base": self.base, "api_key": "test-only", "model": "one", "extra": "private",
        }), encoding="utf-8")
        config = patch.object(server, "CONFIG_FILE", self.path)
        config.start()
        self.addCleanup(config.stop)

    def request(self, data=None, route="/api/config", status=200, **headers):
        conn = http.client.HTTPConnection(*self.app.server_address, timeout=5)
        try:
            if data is None:
                conn.request("GET", route, headers=headers)
            else:
                conn.request("POST", route, json.dumps(data), {"Content-Type": "application/json", **headers})
            res = conn.getresponse()
            body = res.read().decode()
            self.assertEqual(res.status, status, body)
            self.assertIsNone(res.getheader("Access-Control-Allow-Origin"))
            for private in ('"api_key"', "test-only", "private", "provider_keys", "other-token"):
                self.assertNotIn(private, body)
            if status != 403:
                return json.loads(body)
        finally:
            conn.close()

    def test_stale_tab_cannot_overwrite_newer_settings(self):
        before = self.request()
        headers = {"X-Config-Revision": before["revision"]}
        saved = self.request({"model": "updated"}, **headers)["config"]
        self.assertNotEqual(before["revision"], saved["revision"])
        self.request({"api_base": self.base + "/elsewhere"}, status=409, **headers)
        self.assertEqual(self.request(), saved)
        self.assertNotIn("revision", json.loads(self.path.read_text(encoding="utf-8")))

    def test_legacy_key_migration_switch_restore_and_remove(self):
        self.assertTrue(self.request()["has_api_key"])
        self.assertTrue(self.request({"model": "other"})["config"]["has_api_key"])
        self.assertNotIn("api_key", json.loads(self.path.read_text(encoding="utf-8")))
        alt = self.base + "/other"
        self.assertFalse(self.request({"api_base": alt})["config"]["has_api_key"])
        self.assertEqual(read_config(self.path)["api_key"], "")
        self.request({"api_key": "other-token"})
        self.request({"api_base": self.base + "/v1/chat/completions"})
        self.assertEqual(read_config(self.path)["api_key"], "test-only")
        self.assertFalse(self.request({"api_key": ""})["config"]["has_api_key"])
        self.request({"api_base": alt})
        self.assertEqual(read_config(self.path)["api_key"], "other-token")
        self.assertNotIn(self.base + "/v1", self.request()["configured_bases"])

    def test_request_origin_must_match_host(self):
        self.request(Origin=f"http://127.0.0.1:{self.app.server_port}")
        self.request(Origin=self.base, status=403)
        self.request(Host="other.example", status=403)
        self.request({"model": "other"}, Origin=self.base, status=403)
        self.assertEqual(read_config(self.path)["model"], "one")

    def test_bad_updates_preserve_saved_settings(self):
        original = self.path.read_bytes()
        for bad in ({"api_base": ""}, {"api_key": None}, {"model": ""},
                    {"temperature": 3}, {"provider_keys": {}}, {"api_key": "test\nonly"}):
            self.request(bad, status=400)
        self.assertEqual(self.path.read_bytes(), original)

    def test_model_listing_and_probe_share_only_this_base_key(self):
        for route in ("/api/test-connection", "/api/fetch-models"):
            self.assertTrue(self.request({"api_base": self.base}, route)["ok"])
            self.assertEqual(self.provider.calls[-1][1], "Bearer test-only")
            self.request({"api_base": self.base + "/other"}, route)
            self.assertIsNone(self.provider.calls[-1][1])
            self.request({"api_base": self.base, "api_key": ""}, route)
            self.assertIsNone(self.provider.calls[-1][1])
            self.request({"api_base": self.base, "api_key": "other-token"}, route)
            self.assertEqual(self.provider.calls[-1][1], "Bearer other-token")
        self.assertEqual(self.request(route="/api/models")["models"], ["test-model"])
        self.assertEqual(self.provider.calls[-1][1], "Bearer test-only")

    def test_provider_diagnostics_and_redirects_do_not_pass_on_keys(self):
        for suffix, error_type in (("/rejected", "auth_failed"), ("/redirect", "redirect")):
            result = self.request({"api_base": self.base + suffix, "api_key": "test-only"},
                                  "/api/test-connection")
            self.assertFalse(result["ok"])
            self.assertEqual(result["error_type"], error_type)
        self.assertEqual(len(self.provider.calls), 2)

    def test_connection_errors_are_distinct_and_recoverable(self):
        for reason, expected in (
            (TimeoutError("timed out"), "timeout"),
            (ConnectionRefusedError(), "connection_refused"),
            ("network unreachable", "network_error"),
        ):
            with patch.object(server, "open_model", side_effect=URLError(reason)):
                result = self.request({"api_base": self.base}, "/api/test-connection")
                self.assertFalse(result["ok"])
                self.assertEqual(result["error_type"], expected)
        self.assertTrue(self.request({"api_base": self.base}, "/api/test-connection")["ok"])
        self.assertEqual(self.provider.calls[-1][1], "Bearer test-only")

    def test_http_success_needs_an_actual_provider_response(self):
        request = {"api_base": self.base + "/incomplete"}
        self.assertFalse(self.request(request, "/api/test-connection")["ok"])
        listing = self.request(request, "/api/fetch-models")
        self.assertFalse(listing["ok"])
        self.assertEqual(listing["models"], [])
