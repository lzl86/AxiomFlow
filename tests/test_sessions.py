"""Exercise the real HTTP handler against a disposable graph store."""
import concurrent.futures
import http.client
import io
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import server
from session_store import SessionError, SessionStore, atomic_write_json


class StoreTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.store = SessionStore(self.root / "data", self.root)

    def test_import_is_one_way_and_idempotent(self):
        legacy = SessionStore(self.root / "sessions")
        legacy.initialize()
        sid = legacy.create("论文")["activeId"]
        self.store.initialize()
        self.store.rename(sid, "新版")
        self.store.initialize()
        self.assertEqual(self.store.read(sid)[1]["project"], "新版")
        self.assertEqual(legacy.read(sid)[1]["project"], "论文")

    def test_legacy_graph_and_read_only_list(self):
        graph = {"nodes": [{"id": "a", "title": "研究"}], "edges": []}
        atomic_write_json(self.root / "graph.json", graph)
        self.store.initialize()
        before = self.store.index.stat().st_mtime_ns
        self.assertEqual(self.store.list_sessions()["sessions"][0]["nodeCount"], 1)
        self.assertEqual(self.store.read(None)[1]["project"], "研究")
        self.assertEqual(self.store.index.stat().st_mtime_ns, before)

    def test_bad_index_does_not_reset_workspace(self):
        self.store.initialize()
        self.store.index.write_text("{", encoding="utf8")
        with self.assertRaises(SessionError):
            self.store.create("不要覆盖")
        self.assertEqual(self.store.index.read_text(), "{")

    def test_interrupted_write_preserves_original(self):
        path = self.root / "example.json"
        atomic_write_json(path, {"version": 1})
        with patch("session_store.os.replace", side_effect=PermissionError):
            with self.assertRaises(PermissionError):
                atomic_write_json(path, {"version": 2})
        self.assertEqual(json.loads(path.read_text()), {"version": 1})
        self.assertEqual(list(self.root.glob(".saving-*")), [])

    def test_unknown_and_deleted_sessions_cannot_be_recreated(self):
        self.store.initialize()
        sid = self.store.create("临时课题")["activeId"]
        _, graph, version = self.store.read(sid)
        self.store.delete(sid)
        for bad in (sid, "other", "", "session_missing"):
            with self.assertRaises(SessionError):
                self.store.save(bad, graph, version["revision"])
            with self.assertRaises(SessionError):
                self.store.delete(bad)
        with self.assertRaises(SessionError):
            self.store.delete("session_default")
        self.assertEqual(len(self.store.list_sessions()["sessions"]), 1)

    def test_deleting_active_requires_a_readable_successor(self):
        self.store.initialize()
        broken = self.store.create("损坏")["activeId"]
        active = self.store.create("临时课题")["activeId"]
        (self.store.directory / (broken + ".json")).write_text("{", encoding="utf8")
        result = self.store.delete(active)
        self.assertEqual(result["activeId"], "session_default")
        with self.assertRaises(SessionError):
            self.store.delete("session_default")
        self.assertEqual(self.store.read(None)[0], "session_default")

    def test_parallel_updates_apply_to_latest_graph(self):
        self.store.initialize()

        def add(i):
            self.store.mutate(None, lambda g: g["nodes"].append({"id": f"n{i}"}))

        with concurrent.futures.ThreadPoolExecutor(8) as executor:
            list(executor.map(add, range(32)))
        self.assertEqual(len(self.store.read(None)[1]["nodes"]), 32)
        self.assertEqual(self.store.list_sessions()["sessions"][0]["nodeCount"], 32)

    def test_invalidated_answers_remain_readable_but_do_not_propagate(self):
        self.store.initialize()
        graph = {
            "nodes": [
                {"id": "evidence", "excerpt": "Original", "kind": "material"},
                *[{"id": key, "response": "record", "status": "done"}
                  for key in ("a", "b", "c", "independent")],
            ],
            "edges": [
                {"id": "e1", "source": "evidence", "target": "a"},
                {"id": "e2", "source": "a", "target": "b", "kind": "dashed"},
                {"id": "e3", "source": "b", "target": "c"},
            ],
        }
        sid = self.store.create("branch", graph)["activeId"]
        _, version = self.store.mutate(sid, lambda g: g["nodes"][0].update(x=55))
        self.assertEqual(version["stale"], [])
        _, graph, version = self.store.read(sid)
        graph["nodes"][0]["excerpt"] = "Revision"
        result = self.store.save(sid, graph, version["revision"])
        self.assertEqual(result["stale"], ["a", "b", "c"])
        _, graph, _ = self.store.read(sid)
        self.assertEqual(graph["nodes"][1]["response"], "record")
        self.assertEqual(graph["nodes"][-1]["status"], "done")
        self.store.mutate(sid, lambda g: g["nodes"][1].update(status="done"), completed="a")
        _, graph, _ = self.store.read(sid)
        self.assertEqual(graph["nodes"][1]["status"], "done")
        self.assertEqual(graph["nodes"][2]["status"], "stale")


class QuietHandler(server.ThoughtDAGHandler):
    def log_message(self, *args):
        pass


class ApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.httpd.sessions = SessionStore(tmp.name)
        self.httpd.sessions.initialize()
        data = self.httpd.sessions.create("测试")
        self.sid = data["activeId"]
        self.graph_url = "/api/graph?sessionId=" + self.sid
        self.node = self.httpd.sessions.read(self.sid)[1]["nodes"][0]["id"]

    def request(self, url, data=None, etag=None, status=200):
        conn = http.client.HTTPConnection(*self.httpd.server_address, timeout=5)
        try:
            headers = {"Content-Type": "application/json"}
            if etag:
                headers["If-Match"] = etag
            if data is None:
                conn.request("GET", url, headers=headers)
            else:
                conn.request("POST", url, json.dumps(data), headers)
            resp = conn.getresponse()
            payload = json.load(resp)
            self.assertEqual(resp.status, status, payload)
            return payload, resp.getheader("ETag")
        finally:
            conn.close()

    def test_optimistic_saves_and_invalid_graph(self):
        graph, version = self.request(self.graph_url)
        self.assertTrue(version)
        self.request(self.graph_url, graph, status=428)
        graph["nodes"][0]["question"] = "新内容"
        result, newer = self.request(self.graph_url, graph, version)
        self.assertNotEqual(newer, version)
        self.assertEqual(newer, '"' + result["revision"] + '"')
        graph["nodes"][0]["question"] = "旧内容"
        self.request(self.graph_url, graph, version, status=409)
        graph["edges"].append({"id": "loop", "source": self.node, "target": self.node})
        self.request(self.graph_url, graph, newer, status=400)
        saved, actual = self.request(self.graph_url)
        self.assertEqual(actual, newer)
        self.assertEqual(saved["nodes"][0]["question"], "新内容")

    def test_session_routes_and_explicit_selection(self):
        self.request("/api/sessions/switch", {"sessionId": "session_default"})
        self.request("/api/sessions/delete", {}, status=400)
        self.request("/api/graph?sessionId=", status=400)
        self.request("/api/version?sessionId=session_unknown", status=404)
        self.request("/api/ask", {"nodeId": self.node, "sessionId": self.sid})
        self.request("/api/answer", {"nodeId": self.node, "response": "A"}, status=404)
        self.request("/api/answer", {"nodeId": self.node, "response": "A", "sessionId": self.sid})
        self.assertEqual(self.request(self.graph_url)[0]["nodes"][0]["response"], "A")
        self.assertEqual(self.request("/api/graph")[0]["nodes"], [])

    def test_text_generation_rejects_images_and_bad_prompts(self):
        with patch.object(server, "get_config", return_value=server.DEFAULT_CONFIG), \
                patch.object(server, "open_model") as send:
            for prompt in ([], "OCR: DATA:image/png;base64,eHl6"):
                self.request("/api/generate", {"nodeId": self.node, "sessionId": self.sid,
                                               "prompt": prompt}, status=400)
            send.assert_not_called()

    def test_defaults_and_vision_follow_explicit_settings(self):
        example = Path(server.BASE_DIR, "config.example.json")
        self.assertEqual(json.loads(example.read_text(encoding="utf8")), server.DEFAULT_CONFIG)
        conf = dict(server.DEFAULT_CONFIG, model="my-model")
        self.assertEqual(server.resolve_vision_model(conf), "my-model")
        self.assertEqual(server.resolve_vision_model(dict(conf, vision_model="custom-vl")), "custom-vl")

    def test_generation_rechecks_inputs_but_allows_layout_changes(self):
        def seed(graph):
            graph["nodes"].append({"id": "source", "kind": "material", "excerpt": "before"})
            graph["edges"].append({"id": "link", "source": "source", "target": self.node})

        self.httpd.sessions.mutate(self.sid, seed)
        payload = {"nodeId": self.node, "sessionId": self.sid, "prompt": "Use this source"}

        def perform(change, status):
            def model(request, timeout):
                self.httpd.sessions.mutate(self.sid, change)
                return io.BytesIO(b'{"choices":[{"message":{"content":"Result"}}]}')

            with patch.object(server, "get_config", return_value={"api_base": "http://127.0.0.1:1/v1"}), \
                    patch.object(server, "open_model", model):
                self.request("/api/generate", payload, status=status)

        perform(lambda graph: graph["nodes"][1].update(excerpt="after"), 409)
        perform(lambda graph: graph["edges"].clear(), 409)
        self.assertFalse(self.request(self.graph_url)[0]["nodes"][0]["response"])
        perform(lambda graph: graph["nodes"][0].update(x=100), 200)
        node = self.request(self.graph_url)[0]["nodes"][0]
        self.assertEqual((node["response"], node["x"]), ("Result", 100))
        self.assertEqual(node["generation"]["userCharacters"], len(payload["prompt"]))
        self.assertGreater(node["generation"]["systemCharacters"], 0)

    def test_copy_recovery_validates_before_creating_anything(self):
        self.request("/api/sessions/new", {"title": "invalid", "graph": {}}, status=400)
        for doc in ([], {"url": "/api/graph"}, {"url": "/materials/..%2Fpaper.md"},
                    {"currentPage": 0}, {"userScale": "broken"}):
            graph = {"nodes": [], "edges": [], "activeDoc": doc}
            self.request("/api/sessions/new", {"title": "invalid", "graph": graph}, status=400)
        self.assertEqual(len(self.httpd.sessions.list_sessions()["sessions"]), 2)
        graph = self.request(self.graph_url)[0]
        graph["nodes"][0]["question"] = "local only"
        result, _ = self.request("/api/sessions/new", {"title": "copy", "graph": graph})
        self.assertNotEqual(result["activeId"], self.sid)
        self.assertEqual(self.request("/api/graph")[0]["nodes"][0]["question"], "local only")
        self.assertEqual(self.request(self.graph_url)[0]["nodes"][0]["question"], "")

    def test_bridge_uses_server_on_custom_port(self):
        bridge = Path(server.__file__).with_name("antigravity_bridge.py")
        url = f"http://127.0.0.1:{self.httpd.server_port}/api/probe/gdb-dump"
        self.request("/api/sessions/switch", {"sessionId": "session_default"})
        for args in (["--status"], ["--answer", "result", "--node", self.node],
                     ["--mock-csapp-eval", "--target", self.node]):
            subprocess.run([sys.executable, str(bridge), "--url", url, "--session", self.sid, *args],
                           check=True, capture_output=True, timeout=10)
        graph, _ = self.request(self.graph_url)
        self.assertEqual(graph["nodes"][0]["response"], "result")
        self.assertEqual(graph["edges"][0]["target"], self.node)
        self.assertEqual(self.request("/api/graph")[0]["nodes"], [])
