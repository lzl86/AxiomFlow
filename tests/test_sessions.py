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

    def test_interrupted_membership_change_is_reported_without_reviving_the_file(self):
        self.assertEqual(self.store.initialize(), [])
        index = self.store.index.read_bytes()
        sid = self.store.create("未登记")["activeId"]
        path = self.store.directory / (sid + ".json")
        saved = path.read_bytes()
        self.store.index.write_bytes(index)
        self.assertEqual(self.store.initialize(), [path.name])
        self.assertEqual(path.read_bytes(), saved)
        self.assertEqual(self.store.index.read_bytes(), index)
        with self.assertRaises(SessionError):
            self.store.read(sid)

    def test_missing_index_does_not_hide_new_sessions_by_reimporting_examples(self):
        legacy = SessionStore(self.root / "sessions")
        legacy.initialize()
        legacy.create("示例")
        self.store.initialize()
        self.store.create("个人课题")
        self.store.index.unlink()
        before = {p.name: p.read_bytes() for p in self.store.directory.iterdir()}
        with self.assertRaisesRegex(SessionError, "index.json"):
            self.store.initialize()
        self.assertEqual({p.name: p.read_bytes() for p in self.store.directory.iterdir()}, before)

    def test_missing_legacy_index_does_not_fall_back_to_an_unrelated_graph(self):
        legacy = SessionStore(self.root / "sessions")
        legacy.initialize()
        legacy.index.unlink()
        atomic_write_json(self.root / "graph.json", {"nodes": [], "edges": []})
        with self.assertRaisesRegex(SessionError, "index.json"):
            self.store.initialize()
        self.assertFalse(self.store.index.exists())
        self.assertTrue((legacy.directory / "session_default.json").exists())

    def test_interrupted_import_can_resume_only_with_matching_files(self):
        legacy = SessionStore(self.root / "sessions")
        legacy.initialize()
        sid = legacy.create("原课题")["activeId"]

        def fail_second_file(path, data):
            if path.name == "session_default.json":
                raise OSError("interrupted")
            atomic_write_json(path, data)

        with patch("session_store.atomic_write_json", side_effect=fail_second_file):
            with self.assertRaises(OSError):
                self.store.initialize()
        self.assertFalse(self.store.index.exists())
        first = self.store.directory / (sid + ".json")
        original = first.read_bytes()
        atomic_write_json(first, {"nodes": [], "edges": []})
        with self.assertRaises(SessionError):
            self.store.initialize()
        self.assertFalse(self.store.index.exists())
        first.write_bytes(original)
        self.store.initialize()
        self.assertEqual(self.store.read(None)[0], sid)
        self.assertEqual(len(self.store.list_sessions()["sessions"]), 2)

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

    def test_delete_protects_last_readable_session_even_when_inactive(self):
        self.store.initialize()
        other = self.store.create("可用")["activeId"]
        broken = self.store.create("损坏")["activeId"]
        (self.store.directory / (broken + ".json")).write_text("{", encoding="utf8")
        self.assertEqual(self.store.delete("session_default")["activeId"], other)
        (self.store.directory / (broken + ".json")).write_text('{"nodes":[],"edges":[]}', encoding="utf8")
        self.store.switch(broken)
        (self.store.directory / (broken + ".json")).unlink()
        index_before = self.store.index.read_bytes()
        with self.assertRaises(SessionError):
            self.store.delete(other)
        self.assertEqual(self.store.index.read_bytes(), index_before)
        self.assertEqual(self.store.read(other)[0], other)

    def test_parallel_updates_apply_to_latest_graph(self):
        self.store.initialize()

        def add(i):
            self.store.mutate(None, lambda g: g["nodes"].append({"id": f"n{i}"}))

        with concurrent.futures.ThreadPoolExecutor(8) as executor:
            list(executor.map(add, range(32)))
        self.assertEqual(len(self.store.read(None)[1]["nodes"]), 32)
        self.assertEqual(self.store.list_sessions()["sessions"][0]["nodeCount"], 32)

    def test_simultaneous_versioned_answers_have_only_one_winner(self):
        self.store.initialize()
        sid = self.store.create("同一待办")["activeId"]
        revision = self.store.version(sid)["revision"]
        ready = threading.Barrier(2)

        def answer(text):
            ready.wait(timeout=5)
            try:
                self.store.mutate(sid, lambda g: g["nodes"][0].update(response=text),
                                  revision=revision)
                return text
            except SessionError as error:
                self.assertEqual(error.status, 409)

        with concurrent.futures.ThreadPoolExecutor(2) as executor:
            results = list(executor.map(answer, ["first", "second"]))
        stored = self.store.read(sid)[1]["nodes"][0]["response"]
        self.assertIn(stored, ["first", "second"])
        self.assertCountEqual(results, [None, stored])

    def test_pending_context_and_regeneration_with_a_stale_parent(self):
        self.store.initialize()
        sid = self.store.create("Example", {
            "nodes": [
                {"id": "a", "question": "before", "status": "done", "response": "old"},
                {"id": "b", "status": "pending", "compiledContext": "before"},
                {"id": "c", "status": "pending", "compiledContext": "independent"},
            ],
            "edges": [{"id": "ab", "source": "a", "target": "b"}],
        })["activeId"]
        _, result = self.store.mutate(sid, lambda g: g["nodes"][0].update(question="after"))
        self.assertEqual(result["clearedContexts"], ["b"])
        self.store.mutate(sid, lambda g: g["nodes"][1].update(status="done", response="fresh"), completed="b")
        self.store.mutate(sid, lambda g: g["nodes"][0].update(x=400))
        a, b, c = self.store.read(sid)[1]["nodes"]
        self.assertEqual(a["status"], "stale")
        self.assertEqual(b["status"], "done")
        self.assertNotIn("compiledContext", b)
        self.assertEqual(c["compiledContext"], "independent")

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

    def test_stale_session_row_cannot_remove_a_new_version_or_reverse_a_rename(self):
        row = self.request("/api/sessions")[0]["sessions"][0]
        payload = {"sessionId": self.sid, "expected": row}
        graph, tag = self.request(self.graph_url)
        graph["nodes"][0]["question"] = "fresh"
        self.request(self.graph_url, graph, etag=tag)
        self.request("/api/sessions/delete", payload, status=409)
        self.assertEqual(self.request(self.graph_url)[0]["nodes"][0]["question"], "fresh")
        payload["expected"] = self.request("/api/sessions")[0]["sessions"][0]
        rename = {"sessionId": self.sid, "expectedTitle": row["title"], "title": "new name"}
        self.request("/api/sessions/rename", rename)
        self.request("/api/sessions/rename", {**rename, "title": "old tab"}, status=409)
        self.request("/api/sessions/delete", payload, status=409)
        self.assertEqual(self.request(self.graph_url)[0]["project"], "new name")
        payload["expected"] = self.request("/api/sessions")[0]["sessions"][0]
        self.request("/api/sessions/delete", payload)
        self.request(self.graph_url, status=404)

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

    def bridge(self, *args, success=True):
        bridge = Path(server.__file__).with_name("antigravity_bridge.py")
        url = f"http://127.0.0.1:{self.httpd.server_port}/api/probe/gdb-dump"
        result = subprocess.run([sys.executable, str(bridge), "--url", url, *args],
                                capture_output=True, encoding="utf8", timeout=10)
        self.assertEqual(result.returncode == 0, success, result.stderr)
        return result.stdout if success else result.stderr

    def test_bridge_uses_server_on_custom_port(self):
        self.request("/api/sessions/switch", {"sessionId": "session_default"})
        for args in (["--status"], ["--answer", "result", "--node", self.node],
                     ["--mock-csapp-eval", "--target", self.node]):
            self.bridge("--session", self.sid, *args)
        graph, _ = self.request(self.graph_url)
        self.assertEqual(graph["nodes"][0]["response"], "result")
        self.assertEqual(graph["edges"][0]["target"], self.node)
        self.assertEqual(self.request("/api/graph")[0]["nodes"], [])

    def test_targeted_probe_rejects_ambiguous_or_missing_target_without_writing(self):
        route = "/api/probe/gdb-dump"
        original = self.request(self.graph_url)
        self.request("/api/sessions/new", {"title": "副本", "graph": original[0]})
        copy = self.request("/api/graph")
        self.request(route, {"targetNodeId": self.node}, status=400)
        self.request(route, {"sessionId": self.sid, "targetNodeId": "deleted"}, status=404)
        self.assertIn("--session", self.bridge("--mock-csapp-eval", "--target", self.node, success=False))
        self.assertIn("404", self.bridge("--mock-csapp-eval", "--target", "deleted",
                                        "--session", self.sid, success=False))
        self.assertEqual(self.request(self.graph_url), original)
        self.assertEqual(self.request("/api/graph"), copy)

    def test_standalone_probe_and_single_session_target_remain_supported(self):
        route = "/api/probe/gdb-dump"
        self.request(route, {"notes": "standalone"})
        graph, _ = self.request(self.graph_url)
        self.assertEqual(graph["nodes"][-1]["notes"], "standalone")
        self.assertFalse(graph["edges"])
        self.request("/api/sessions/delete", {"sessionId": "session_default"})
        self.request(route, {"targetNodeId": self.node})
        self.bridge("--mock-csapp-eval", "--target", self.node)
        graph, _ = self.request(self.graph_url)
        self.assertEqual([edge["target"] for edge in graph["edges"]], [self.node, self.node])

    def test_bridge_pending_targets_original_snapshot_after_restoring_a_copy(self):
        self.request("/api/ask", {"nodeId": self.node, "sessionId": self.sid, "compiledContext": "context"})
        pending = json.loads(self.bridge("--pending"))
        self.assertEqual(pending["sessionId"], self.sid)
        self.assertEqual(pending["compiledContext"], "context")
        graph, tag = self.request(self.graph_url)
        self.assertEqual(pending["revision"], tag.strip('"'))
        graph["nodes"][0].update(status="done", response="copy only")
        self.request("/api/sessions/new", {"title": "副本", "graph": graph})
        command = ["--node", pending["id"], "--answer", "original only"]
        self.assertIn("--session", self.bridge(*command, success=False))
        self.assertIn("--revision", self.bridge(*command, "--session", self.sid, success=False))
        args = [*command, "--session", pending["sessionId"], "--revision", pending["revision"]]
        self.bridge(*args)
        self.assertEqual(self.request(self.graph_url)[0]["nodes"][0]["response"], "original only")
        self.assertEqual(self.request("/api/graph")[0]["nodes"][0]["response"], "copy only")
        self.assertEqual(json.loads(self.bridge("--pending", "--session", self.sid)), {})
        self.assertIn("未写入", self.bridge(*args, success=False))

    def test_bridge_conflict_keeps_latest_answer_and_legacy_http_requests_work(self):
        data = {"nodeId": self.node, "sessionId": self.sid}
        self.request("/api/ask", data)
        pending = json.loads(self.bridge("--pending", "--session", self.sid))
        graph, tag = self.request(self.graph_url)
        graph["nodes"][0]["question"] = "Changed after dispatch"
        self.request(self.graph_url, graph, tag)
        self.request("/api/answer", {**data, "response": "new"})
        self.assertIn("未写入", self.bridge("--session", self.sid, "--revision", pending["revision"],
                                         "--node", self.node, "--answer", "old", success=False))
        self.assertIn("--revision", self.bridge("--session", self.sid, "--node", self.node,
                                               "--answer", "old", success=False))
        self.request("/api/ask", {**data, "revision": pending["revision"]}, status=409)
        self.request("/api/answer", {**data, "revision": "", "response": "old"}, status=400)
        self.request("/api/answer", {"nodeId": self.node, "revision": pending["revision"],
                                    "response": "old"}, status=400)
        node = self.request(self.graph_url)[0]["nodes"][0]
        self.assertEqual((node["status"], node["response"]), ("done", "new"))
