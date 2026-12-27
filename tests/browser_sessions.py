"""User-facing recovery scenarios, run only against temporary workspaces."""
import io
import json
import threading
import unittest
from contextlib import ExitStack
from unittest.mock import patch

from playwright.sync_api import expect, sync_playwright

import server
from browser_support import launch_browser, run_app


class SessionBrowserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = sync_playwright().start()
        cls.browser = launch_browser(cls.engine)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.engine.stop()

    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.url, httpd = self.stack.enter_context(run_app())
        self.store = httpd.sessions
        self.b = self.store.create("B")["activeId"]
        self.a = self.store.create("A")["activeId"]

        def seed(graph):
            graph["nodes"][0].update(id="q", question="Initial", x=60, y=140)
            graph["nodes"].append(dict(id="r", title="Second", kind="question", question="More",
                                       response="", status="idle", x=600, y=140))
            graph["edges"].append(dict(id="e", source="q", target="r", kind="solid"))

        self.store.mutate(self.a, seed)
        self.errors = []
        self.page = self.browser.new_page(viewport={"width": 1600, "height": 950})
        self.stack.callback(self.page.close)
        self.page.set_default_timeout(6000)
        self.page.on("pageerror", lambda exc: self.errors.append(str(exc)))
        self.page.goto(self.url)
        self.ready("A")

    def ready(self, title):
        expect(self.page.locator("#current-session-title")).to_have_text(title)
        self.page.locator("body:not([inert])").wait_for()

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def sidebar(self):
        self.page.locator("#btn-toggle-sidebar").click()
        expect(self.page.locator("#sidebar-sessions")).to_have_class("sidebar-sessions open")

    def switch(self, sid, title):
        self.sidebar()
        self.page.locator(f'.session-item[data-id="{sid}"]').click()
        self.ready(title)

    def saved(self):
        return self.page.expect_response(lambda r: "/api/graph?" in r.url
                                         and r.request.method == "POST" and r.ok)

    def inspect(self):
        self.page.locator('.node[data-id="q"] .node-title').click()
        return self.page.locator("#node-edit-question")

    def cut(self):
        with self.saved():
            self.page.locator(".edge-hitarea").dispatch_event("click")

    def test_cut_then_switch_undo_never_overwrites_another_session(self):
        self.cut()
        self.switch(self.b, "B")
        self.page.keyboard.press("Control+z")
        expect(self.page.locator("#axiom-toast")).to_contain_text("没有可撤销")
        expect(self.page.locator(".node")).to_have_count(1)
        self.switch(self.a, "A")
        expect(self.page.locator(".edge-hitarea")).to_have_count(0)
        self.assertEqual(len(self.store.read(self.b)[1]["nodes"]), 1)

    def test_undo_preserves_text_and_can_save_a_new_question(self):
        self.cut()
        field = self.inspect()
        with self.saved():
            field.fill("Edited after cut")
        field.blur()
        with self.saved():
            self.page.keyboard.press("Control+z")
        expect(self.page.locator(".edge-hitarea")).to_have_count(1)
        with self.saved():
            self.page.locator("#btn-add-question").click()
        nodes = self.store.read(self.a)[1]["nodes"]
        self.assertEqual(len(nodes), 3)
        self.assertEqual(nodes[0]["question"], "Edited after cut")

    def test_load_failure_keeps_previous_graph_and_session_id_together(self):
        self.page.route(f"**/api/graph?sessionId={self.b}", lambda r: r.fulfill(
            status=500, json={"error": "disk offline"}))
        dialogs = []
        self.page.once("dialog", lambda d: (dialogs.append(d.message), d.accept()))
        self.sidebar()
        with self.page.expect_event("dialog"):
            self.page.locator(f'.session-item[data-id="{self.b}"]').click()
        self.ready("A")
        self.assertIn("disk offline", dialogs[0])
        self.page.locator("#btn-close-sidebar").click()
        with self.saved():
            self.inspect().fill("A after error")
        self.assertEqual(self.store.read(self.a)[1]["nodes"][0]["question"], "A after error")
        self.assertEqual(self.store.read(self.b)[1]["nodes"][0]["question"], "")

    def test_autosave_failure_blocks_navigation_until_retry(self):
        field = self.inspect()

        def offline(route):
            if route.request.method == "POST":
                route.fulfill(status=503, json={"error": "offline"})
            else:
                route.continue_()

        pattern = "**/api/graph?*"
        self.page.route(pattern, offline)
        field.fill("Retained")
        expect(self.page.locator("#save-error")).to_contain_text("offline")
        self.sidebar()
        with self.page.expect_response(lambda r: r.status == 503):
            self.page.locator(f'.session-item[data-id="{self.b}"]').click()
        self.ready("A")
        self.page.unroute(pattern)
        with self.saved():
            self.page.locator("#save-error button").first.click()
        expect(self.page.locator("#save-error")).to_have_count(0)
        self.assertEqual(self.store.read(self.a)[1]["nodes"][0]["question"], "Retained")

    def test_remote_edit_produces_recoverable_conflict(self):
        field = self.inspect()
        field.focus()
        self.store.mutate(self.a, lambda g: g["nodes"][0].update(question="Elsewhere"))
        field.fill("Local")
        expect(self.page.locator("#save-error")).to_contain_text("导出")
        expect(field).to_have_value("Local")
        self.assertEqual(self.store.read(self.a)[1]["nodes"][0]["question"], "Elsewhere")
        with self.page.expect_download() as output:
            self.page.locator("#save-error button").last.click()
        self.assertEqual(json.loads(output.value.path().read_text(encoding="utf-8"))["nodes"][0]["question"],
                         "Local")
        self.page.get_by_role("button", name="另存为新课题").click()
        self.ready("A（恢复副本）")
        self.assertEqual(self.store.read(None)[1]["nodes"][0]["question"], "Local")
        self.assertEqual(self.store.read(self.a)[1]["nodes"][0]["question"], "Elsewhere")

    def test_generation_after_switch_changes_only_original_session(self):
        self.inspect()
        release = threading.Event()

        def model(*args, **kwargs):
            if not release.wait(12):
                raise TimeoutError()
            return io.BytesIO(b'{"choices":[{"message":{"content":"Late answer"}}]}')

        with patch.object(server, "open_model", model):
            try:
                with self.page.expect_request("**/api/generate"):
                    self.page.locator("#btn-trigger-generate").click()
                self.page.once("dialog", lambda d: d.accept())
                self.switch(self.b, "B")
            finally:
                with self.page.expect_response("**/api/generate") as result:
                    release.set()
            self.assertTrue(result.value.ok)
        expect(self.page.locator("#nodes-container")).not_to_contain_text("Late answer")
        self.switch(self.a, "A")
        expect(self.page.locator("#nodes-container")).to_contain_text("Late answer")
        self.assertEqual(self.store.read(self.b)[1]["nodes"][0]["response"], "")
