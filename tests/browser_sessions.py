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

    def test_backup_roundtrip_is_an_independent_session(self):
        self.sidebar()
        with self.page.expect_download() as event:
            self.page.locator("#btn-export-session").click()
        backup = event.value.path()
        snapshot = json.loads(backup.read_text(encoding="utf8"))
        self.assertEqual(snapshot, self.store.read(self.a)[1])
        self.assertNotIn("api_key", snapshot)
        self.page.once("dialog", lambda dialog: dialog.accept())
        with self.page.expect_file_chooser() as picker:
            self.page.locator("#btn-import-session").click()
        picker.value.set_files({"name": "copy.json", "mimeType": "application/json",
                                "buffer": backup.read_bytes()})
        self.ready("A（恢复副本）")
        sid, restored, _ = self.store.read(None)
        self.assertNotEqual(sid, self.a)
        self.assertEqual(restored, dict(snapshot, project="A（恢复副本）"))
        self.assertEqual(self.store.read(self.a)[1], snapshot)
        self.page.reload()
        self.ready("A（恢复副本）")

    def test_bad_backup_does_not_replace_open_session(self):
        self.sidebar()
        before = self.store.list_sessions()
        messages = []

        def answer(dialog):
            messages.append(dialog.message)
            dialog.accept()

        self.page.on("dialog", answer)
        for data in (b"{", b'{"nodes":[],"edges":[],"activeDoc":{"url":"/api/graph"}}'):
            with self.page.expect_event("dialog", predicate=lambda d: d.type == "alert"):
                self.page.locator("#session-file").set_input_files(
                    {"name": "broken.json", "mimeType": "application/json", "buffer": data})
            self.ready("A")
        self.assertIn("JSON", messages[0])
        self.assertIn("本地资料库", messages[-1])
        self.assertEqual(self.store.list_sessions(), before)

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

    def test_unavailable_active_file_falls_back_without_overwriting_it(self):
        damaged = self.store.directory / (self.a + ".json")
        damaged.write_text("{", encoding="utf8")
        self.page.reload()
        self.ready("B")
        expect(self.page.locator("#axiom-toast")).to_contain_text("保留")
        self.assertEqual(damaged.read_text(), "{")

    def test_recover_when_all_graph_files_are_unavailable(self):
        for path in self.store.directory.glob("session_*.json"):
            path.write_text("{", encoding="utf8")
        self.page.reload()
        dialog = self.page.locator(".startup-error")
        expect(dialog).to_be_visible()
        dialog.get_by_role("button", name="新建空白课题").click()
        self.ready("新研究课题")
        self.assertEqual(len(self.store.list_sessions()["sessions"]), 4)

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

    def test_empty_workspace_and_nonoverlapping_question_placement(self):
        self.store.switch("session_default")
        page = self.page
        page.set_viewport_size({"width": 1200, "height": 680})
        page.reload()
        page.locator("body:not([inert])").wait_for()
        expect(page.locator("#empty-workspace")).to_be_visible()
        page.locator("#empty-open-reader").click()
        expect(page.locator("#paper-content h1")).to_be_visible()
        page.locator("#btn-close-drawer").click()
        for i in range(3):
            with self.saved():
                page.locator("#btn-add-question" if i else "#empty-add-question").click()
            expect(page.locator("#empty-workspace")).to_be_hidden()
            expect(page.locator("#node-edit-question")).to_be_focused()
            expect(page.locator("#save-state")).to_have_text("已保存")
            if i == 0:
                first = page.locator(".node").element_handle()
            else:
                self.assertTrue(first.evaluate("card => card.isConnected"))
            card = page.locator(".node").nth(i)
            expect(card).to_be_in_viewport(ratio=0.99)
            self.assertLessEqual(card.bounding_box()["x"] + card.bounding_box()["width"], 600)
        cards = page.locator(".node").evaluate_all(
            "nodes => nodes.map(n => [n.offsetTop, n.offsetTop + n.offsetHeight])")
        self.assertTrue(all(prev[1] < cur[0] for prev, cur in zip(cards, cards[1:])))
        page.reload()
        expect(page.locator(".node")).to_have_count(3)
        for index in range(3):
            expect(page.locator(".node").nth(index)).to_be_in_viewport(ratio=0.99)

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
        expect(self.page.locator("#save-state")).to_have_text("未保存")
        self.sidebar()
        with self.page.expect_response(lambda r: r.status == 503):
            self.page.locator(f'.session-item[data-id="{self.b}"]').click()
        self.ready("A")
        self.page.unroute(pattern)
        with self.saved():
            self.page.locator("#save-error button").first.click()
        expect(self.page.locator("#save-error")).to_have_count(0)
        expect(self.page.locator("#save-state")).to_have_text("已保存")
        self.assertEqual(self.store.read(self.a)[1]["nodes"][0]["question"], "Retained")

    def test_remote_title_merges_into_inspector_while_typing_question(self):
        field = self.inspect()
        field.focus()
        self.store.mutate(self.a, lambda graph: graph["nodes"][0].update(title="Remote title"))
        with self.saved():
            field.fill("Local question")
            field.evaluate("el => el.setSelectionRange(1, 4)")
        expect(self.page.locator('.node[data-id="q"] .node-title')).to_have_text("Remote title")
        title = self.page.locator("#node-edit-title")
        expect(title).to_have_value("Remote title")
        expect(field).to_be_focused()
        self.assertEqual(field.evaluate("el => [el.selectionStart, el.selectionEnd]"), [1, 4])
        with self.saved():
            title.press("End")
            title.press_sequentially(" + local")
        self.assertEqual(self.store.read(self.a)[1]["nodes"][0]["title"], "Remote title + local")

    def test_confirmed_delete_checks_the_displayed_version_and_titles_refresh(self):
        page = self.page
        messages = []

        def accept(dialog):
            messages.append(dialog.message)
            if dialog.type == "confirm":
                self.store.mutate(self.b, lambda g: g["nodes"][0].update(question="New edit"))
            dialog.accept()

        page.on("dialog", accept)
        self.sidebar()
        row = page.locator(f'.session-item[data-id="{self.b}"]')
        row.hover()
        with page.expect_response("**/api/sessions/delete") as res:
            row.locator(".btn-del").click()
        self.assertEqual(res.value.status, 409)
        page.locator("body:not([inert])").wait_for()
        self.assertIn("未删除", messages[-1])
        self.assertEqual(self.store.read(self.b)[1]["nodes"][0]["question"], "New edit")
        self.store.rename(self.a, "New title")
        self.ready("New title")
        with page.expect_download() as output:
            page.locator("#btn-export-session").click()
        self.assertEqual(json.loads(output.value.path().read_text(encoding="utf8"))["project"], "New title")

    def test_conflict_copy_and_download_mark_dependent_answers_stale(self):
        self.store.mutate(self.a, lambda graph: graph["nodes"][1].update(response="old", status="done"))
        self.page.reload()
        self.ready("A")
        field = self.inspect()
        field.focus()
        self.store.mutate(self.a, lambda graph: graph["nodes"][0].update(question="remote"))
        field.fill("local")
        banner = self.page.locator("#save-error")
        with self.page.expect_download() as event:
            banner.get_by_role("button", name="导出副本").click()
        copy = json.loads(event.value.path().read_text(encoding="utf8"))
        self.assertEqual(copy["nodes"][1]["status"], "stale")
        banner.get_by_role("button", name="另存为新课题").click()
        self.ready("A（恢复副本）")
        saved_copy = self.store.read(None)[1]
        self.assertEqual(saved_copy["nodes"][1]["status"], "stale")
        self.assertEqual(saved_copy["nodes"][1]["response"], "old")
        self.assertEqual(saved_copy["nodes"][0]["question"], "local")
        self.assertEqual(self.store.read(self.a)[1]["nodes"][0]["question"], "remote")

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

    def test_answer_updates_controls_without_interrupting_an_editor(self):
        self.inspect()
        release = threading.Event()

        def model(*args, **kwargs):
            if not release.wait(12):
                raise TimeoutError()
            return io.BytesIO(b'{"choices":[{"message":{"content":"New result"}}]}')

        button = self.page.locator("#btn-trigger-generate")
        field = self.page.locator("#node-edit-question")
        with patch.object(server, "open_model", model):
            try:
                with self.page.expect_request("**/api/generate"):
                    button.click()
                field.focus()
                field.evaluate("el => el.setSelectionRange(1, 3)")
                expect(button).to_be_disabled()
            finally:
                release.set()
            expect(self.page.locator("#nodes-container")).to_contain_text("New result")
            expect(button).to_be_enabled()
            expect(field).to_be_focused()
            self.assertEqual(field.evaluate("el => [el.selectionStart, el.selectionEnd]"), [1, 3])
            expect(self.page.locator("#answer-history-slot")).to_contain_text("local-test")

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
