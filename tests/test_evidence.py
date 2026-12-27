"""Document snapshots, uploads and regeneration against disposable local storage."""
import base64
import hashlib
import io
import json
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection, IncompleteRead
from importlib.util import find_spec
from pathlib import Path
from unittest.mock import patch

import evidence
import server
from session_store import SessionStore


def encode(raw):
    return base64.b64encode(raw).decode("ascii")


def make_pdf(label=b"Target PDF page", *, leading_blank=False):
    from pypdf import PdfWriter
    from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

    writer = PdfWriter()
    if leading_blank:
        writer.add_blank_page(width=200, height=200)
    page = writer.add_blank_page(width=200, height=200)
    font = DictionaryObject({
        NameObject("/Type"): NameObject("/Font"),
        NameObject("/Subtype"): NameObject("/Type1"),
        NameObject("/BaseFont"): NameObject("/Helvetica"),
    })
    page[NameObject("/Resources")] = DictionaryObject({
        NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})
    })
    stream = DecodedStreamObject()
    stream.set_data(b"BT /F1 12 Tf 10 100 Td (" + label + b") Tj ET")
    page.replace_contents(stream)
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)

    def test_concurrent_uploads_keep_each_original(self):
        filename = "论文 1.md"
        existing = self.directory / filename
        existing.write_bytes(b"original")
        documents = [f"version {i}".encode() for i in range(8)]

        def upload(data):
            return evidence.save_upload(self.directory, filename, encode(data))

        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(upload, documents))
        self.assertEqual(len({r["url"] for r in results}), len(documents))
        self.assertEqual(existing.read_bytes(), b"original")
        for data, result in zip(documents, results):
            self.assertEqual((self.directory / result["name"]).read_bytes(), data)
            self.assertEqual(result["type"], "markdown")
            self.assertNotIn(" ", result["url"])

    def test_upload_publishes_only_after_successful_sync(self):
        path = self.directory / "article.md"

        def disk_full(_):
            self.assertFalse(path.exists())
            self.assertFalse(list(self.directory.glob("*.md")))
            raise OSError("disk full")

        with patch("evidence.os.fsync", side_effect=disk_full), self.assertRaises(OSError):
            evidence.save_upload(self.directory, path.name, encode(b"interrupted"))
        self.assertFalse(list(self.directory.iterdir()))
        saved = evidence.save_upload(self.directory, path.name, encode(b"complete"))
        self.assertEqual(saved["name"], path.name)
        self.assertEqual(path.read_bytes(), b"complete")

    def test_invalid_uploads_leave_no_files(self):
        cases = [
            ("new.txt", ""), ("new.md", "???"), ("new.md", encode(b"\xff")),
            ("new.exe", encode(b"test")), ("book.pdf", encode(b"text")),
            ("subfolder/file.md", encode(b"test")),
        ]
        for name, content in cases:
            with self.subTest(name=name), self.assertRaises(ValueError):
                evidence.save_upload(self.directory, name, content)
        with patch.object(evidence, "MAX_UPLOAD_BYTES", 2), self.assertRaises(ValueError):
            evidence.save_upload(self.directory, "new.txt", encode(b"123"))
        self.assertFalse(list(self.directory.iterdir()))

    def test_target_page_survives_large_preceding_pages(self):
        path = self.directory / "paper.md"
        path.write_bytes(("a" * 300 + "\n").encode() * 90 + b"TARGET\n")
        snapshot = evidence.paper_neighborhood(self.directory, path.name, 3)
        self.assertIn("TARGET", snapshot["excerpt"])
        self.assertEqual(snapshot["page_range"], [2, 3])
        self.assertTrue(snapshot["truncated"])
        self.assertEqual(snapshot["char_count"], evidence.MAX_EXCERPT_CHARS)
        self.assertEqual(snapshot["doc_sha256"], hashlib.sha256(path.read_bytes()).hexdigest())
        path.write_text("other", encoding="utf-8")
        self.assertEqual(evidence.resolve_anchor(self.directory, snapshot), snapshot)

    def test_empty_or_missing_evidence_rejected(self):
        path = self.directory / "empty.txt"
        path.write_bytes(b" \n")
        for page, window in [(1, 0), (2, 1), (0, 2), (1, -1), (1, 6)]:
            with self.subTest(page=page, window=window), self.assertRaises(ValueError):
                evidence.paper_neighborhood(self.directory, path.name, page, window)
        with self.assertRaises(ValueError):
            evidence.resolve_anchor(self.directory, {"doc_name": "missing.pdf", "target_page": 1})

    def test_old_client_can_send_excerpt_separately(self):
        anchor = {"doc_name": "legacy.md", "target_page": 2, "chapterTitle": "Introduction"}
        context = {**anchor, "excerpt": "excerpt"}
        self.assertEqual(evidence.resolve_anchor(self.directory, anchor, context), context)
        with self.assertRaises(ValueError):
            evidence.resolve_anchor(self.directory, anchor, {**context, "target_page": 3})

    @unittest.skipUnless(find_spec("pypdf"), "Install requirements.txt for PDF extraction")
    def test_extract_pdf_with_text_and_blank_page(self):
        doc = evidence.save_upload(self.directory, "paper.pdf", encode(make_pdf(leading_blank=True)))
        result = evidence.paper_neighborhood(self.directory, doc["name"], 2)
        self.assertIn("Target PDF page", result["excerpt"])
        self.assertEqual(result["included_pages"], [2])
        with self.assertRaisesRegex(ValueError, "目标页"):
            evidence.paper_neighborhood(self.directory, doc["name"], 1)


class RegenerationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        directory = Path(temp.name)
        self.materials = directory / "materials"
        self.materials.mkdir()
        for key, value in (("MATERIALS_DIR", self.materials), ("CONFIG_FILE", directory / "config.json")):
            override = patch.object(server, key, value)
            override.start()
            self.addCleanup(override.stop)
        httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.ThoughtDAGHandler)
        self.addCleanup(httpd.server_close)
        self.store = httpd.sessions = SessionStore(directory / "sessions")
        self.store.initialize()
        self.sid = self.store.create("evidence")["activeId"]
        self.node_id = self.store.read(self.sid)[1]["nodes"][0]["id"]
        self.port = httpd.server_port
        thread = threading.Thread(target=httpd.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(httpd.shutdown)

    def post(self, path, payload, expected=200, **headers):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request("POST", path, json.dumps(payload).encode(), {"Content-Type": "application/json", **headers})
            response = conn.getresponse()
            result = json.loads(response.read())
            self.assertEqual(response.status, expected, result)
            return result
        finally:
            conn.close()

    def test_legacy_regeneration_saves_excerpt_and_reuses_it(self):
        doc = self.post("/api/upload-material", {"filename": "old.txt", "contentBase64": encode(b"EVIDENCE")})
        name = doc["material"]["name"]
        preview = self.post("/api/paper-neighborhood", {"doc_name": name, "page": 1})
        legacy = {"doc_name": name, "target_page": 1, "page_range": [1, 1], "chapterTitle": "Origin"}
        self.store.mutate(self.sid, lambda g: g["nodes"][0].update(source_anchor=legacy))
        request = {"nodeId": self.node_id, "sessionId": self.sid, "prompt": "Explain"}
        answer = b'{"choices":[{"message":{"content":"Done"}}]}'
        with patch.object(server, "open_model", side_effect=lambda *_a, **_k: io.BytesIO(answer)) as model:
            self.assertTrue(self.post("/api/generate", request)["ok"])
            saved = self.store.read(self.sid)[1]["nodes"][0]["source_anchor"]
            self.assertEqual(saved["chapterTitle"], legacy["chapterTitle"])
            self.assertEqual(saved["excerpt"], preview["excerpt"])
            (self.materials / name).unlink()
            self.assertTrue(self.post("/api/generate", {**request, "source_anchor": saved})["ok"])
            self.assertEqual(model.call_count, 2)
            for call in model.call_args_list:
                prompt = json.loads(call.args[0].data)["messages"][-1]["content"]
                self.assertEqual(prompt.count(preview["excerpt"]), 1)

    def test_missing_legacy_document_never_calls_model(self):
        anchor = {"doc_name": "missing.txt", "target_page": 1}
        with patch.object(server, "open_model") as model:
            result = self.post("/api/generate", {
                "nodeId": self.node_id, "sessionId": self.sid,
                "prompt": "Explain", "source_anchor": anchor,
            }, expected=400)
            self.assertFalse(result["ok"])
            model.assert_not_called()

    def test_stale_tab_cannot_send_evidence_to_a_new_provider(self):
        headers = {"X-Config-Revision": server.get_config()["revision"]}
        self.post("/api/config", {"api_base": "http://127.0.0.1:9000/v1"})
        (self.materials / "private.pdf").write_bytes(make_pdf())
        requests = [
            ("generate", {"nodeId": self.node_id, "sessionId": self.sid, "prompt": "research"}),
            ("ocr-formula", {"imageUrl": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"}),
            ("paper-outline", {"doc_name": "private.pdf", "ai_fallback": True}),
        ]
        with patch.object(server, "open_model") as model:
            for route, data in requests:
                result = self.post("/api/" + route, data, 409, **headers)
                self.assertIn("模型配置已变化", result["error"])
            model.assert_not_called()

    def test_ocr_needs_a_screenshot_and_a_nonempty_reply(self):
        with patch.object(server, "open_model") as model:
            self.post("/api/ocr-formula", {"imageUrl": "missing"}, 400)
            model.assert_not_called()
            image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC"
            for value in ("{}", "not JSON", '{"choices":[{"message":{"content":" "}}]}'):
                model.return_value = io.BytesIO(value.encode())
                result = self.post("/api/ocr-formula", {"imageUrl": image}, 502)
                self.assertFalse(result["ok"])
            model.return_value = io.BytesIO(b'{"choices":[{"message":{"content":"OCR"}}]}')
            self.assertEqual(self.post("/api/ocr-formula", {"imageUrl": image})["analysis"], "OCR")

    def test_unreadable_provider_reply_cannot_replace_existing_answer(self):
        self.store.mutate(self.sid, lambda graph: graph["nodes"][0].update(response="saved"))
        before = self.store.read(self.sid)
        with patch.object(server, "open_model", return_value=io.BytesIO(b'{"choices":[]}')):
            result = self.post("/api/generate", {"nodeId": self.node_id, "sessionId": self.sid,
                                                 "prompt": "Question"}, 502)
            self.assertFalse(result["ok"])
        self.assertEqual(self.store.read(self.sid), before)

    @unittest.skipUnless(find_spec("pypdf"), "Install requirements.txt for PDF outline")
    def test_partial_http_replies_are_reported_as_provider_failures(self):
        (self.materials / "paper.pdf").write_bytes(make_pdf())
        with patch.object(server, "open_model", side_effect=IncompleteRead(b"private fragment", 18)):
            result = self.post("/api/paper-outline", {"doc_name": "paper.pdf", "ai_fallback": True}, 502)
        self.assertEqual(result["error_type"], "network_error")
        self.assertNotIn("private fragment", json.dumps(result))

    def test_connection_probe_requires_chat_message(self):
        with patch.object(server, "open_model", return_value=io.BytesIO(b'{"choices":[{}]}')):
            result = self.post("/api/test-connection", {"api_base": "http://localhost:1/v1"})
        self.assertFalse(result["ok"])

    def test_ai_outline_checks_the_document_actually_opened(self):
        path = self.materials / "paper.pdf"
        path.write_bytes(b"another edition")
        payload = {"doc_name": path.name, "ai_fallback": True,
                   "doc_sha256": hashlib.sha256(b"original").hexdigest()}
        with patch.object(server, "open_model") as model:
            self.assertIn("文献已变化", self.post("/api/paper-outline", payload, 409)["error"])
            model.assert_not_called()

    def test_ai_outline_page_numbers_must_match_the_source(self):
        raw = json.dumps([{"title": " Intro ", "page": 1}, {"title": "Earlier", "page": -5},
                          {"title": "Later", "page": 19, "level": 100},
                          {"title": "Unknown", "page": True}])
        result = evidence.parse_ai_outline("```json\n" + raw + "\n```", 3)
        self.assertEqual(result[0], {"title": "Intro", "page": 1, "level": 1})
        self.assertEqual([item["page"] for item in result[1:]], [None] * 3)
        self.assertEqual(result[2]["level"], 1)
        for bad in ("{}", "[null]", '[{"title":42}]'):
            with self.assertRaises(ValueError):
                evidence.parse_ai_outline(bad, 1)

    @unittest.skipUnless(find_spec("pypdf"), "Install requirements.txt for PDF outline")
    def test_no_bookmarks_does_not_send_text_to_model_without_opt_in(self):
        (self.materials / "private.pdf").write_bytes(make_pdf())
        payload = {"doc_name": "private.pdf"}
        reply = b'{"choices":[{"message":{"content":"[]"}}]}'
        with patch.object(server, "open_model", return_value=io.BytesIO(reply)) as model:
            for options in ({}, {"ai_fallback": False}, {"ai_fallback": "false"}):
                result = self.post("/api/paper-outline", {**payload, **options})
                self.assertEqual(result["source"], "native")
                self.assertEqual(result["outline"], [])
            model.assert_not_called()
            result = self.post("/api/paper-outline", {**payload, "ai_fallback": True})
            self.assertEqual(result["source"], "ai")
            model.assert_called_once()


if __name__ == "__main__":
    unittest.main()
