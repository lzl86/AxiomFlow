"""Screenshot capture, manual corrections and out-of-order OCR calls with no model traffic."""
import base64
from contextlib import ExitStack
import struct
import unittest

from playwright.sync_api import expect, sync_playwright

import server
from browser_support import launch_browser, run_app
from test_evidence import make_pdf


PNG = ("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC"
       "AAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")


def saved(response):
    return "/api/graph?" in response.url and response.request.method == "POST"


class OcrBrowserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        stack = ExitStack()
        cls.addClassCleanup(stack.close)
        cls.browser = launch_browser(stack.enter_context(sync_playwright()))
        stack.callback(cls.browser.close)

    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.url, httpd = stack.enter_context(run_app())
        self.store = httpd.sessions
        self.page = self.browser.new_page(viewport={"width": 1600, "height": 950})
        stack.callback(self.page.close)
        self.page.set_default_timeout(6000)
        self.errors = []
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.page.add_init_script("""
            window.ocr = [];
            const request = window.fetch;
            window.fetch = (url, options) => {
                if (url !== '/api/ocr-formula') return request(url, options);
                return new Promise(resolve => ocr.push({
                    body: JSON.parse(options.body),
                    reply: data => resolve(Response.json(data))
                }));
            };
        """)

    def tearDown(self):
        self.assertFalse(self.errors)

    def legacy(self):
        placeholder = f"![公式切片]({PNG})"
        nodes = [
            dict(id="slice", kind="material", x=20, y=20, title="Figure", ocrStatus="failed",
                 imageUrl=PNG, excerpt=placeholder, content=placeholder, citation="paper.pdf P.1"),
            dict(id="q", kind="question", x=500, y=20, title="Q", question="Explain"),
        ]
        edges = [dict(id="sq", source="slice", target="q")]
        self.store.mutate(self.store.read(None)[0], lambda graph: graph.update(nodes=nodes, edges=edges))
        self.page.goto(self.url)
        expect(self.page.locator(".node[data-id=slice] img")).to_have_count(1)

    def test_latest_retry_wins_and_text_request_omits_old_images(self):
        self.legacy()
        page = self.page
        page.locator('[data-id=q] .node-title').click()
        prompts = []

        def generate(route):
            prompts.append(route.request.post_data_json["prompt"])
            route.fulfill(json={"ok": False, "error": "mocked"})

        page.route("**/api/generate", generate)
        with page.expect_response("**/api/generate"):
            page.locator("#btn-trigger-generate").click()
        self.assertNotIn("base64", prompts[0])
        self.assertNotIn("paper.pdf", prompts[0])
        page.reload()
        expect(page.locator("[data-retry-ocr]")).to_be_visible()
        page.evaluate("() => { window.old = retryOcrFormula('slice'); }")
        self.assertEqual(page.evaluate("ocr.length"), 1)
        page.locator("[data-retry-ocr]").click()
        with page.expect_response(saved):
            page.evaluate("ocr[1].reply({ok:true, analysis:'NEW', model_used:'model-two'})")
        page.evaluate("() => { ocr[0].reply({ok:false, error:'OLD'}); return window.old; }")
        expect(page.locator("#engine-diag-modal")).to_be_hidden()
        expect(page.locator(".node[data-id=slice]")).to_contain_text("model-two")
        saved_node = self.store.read(None)[1]["nodes"][0]
        self.assertEqual(saved_node["excerpt"], "NEW")
        self.assertEqual(saved_node["imageUrl"], PNG)
        self.assertEqual(saved_node["ocrStatus"], "done")

    def test_late_transcription_is_only_a_draft_after_manual_edit(self):
        self.legacy()
        page = self.page
        page.locator('[data-id=slice] .node-title').click()
        editor = page.locator("#node-edit-excerpt")
        expect(editor).to_have_value("")
        page.locator("#btn-re-ocr").click()
        with page.expect_response(saved):
            editor.fill("CORRECTION")
        with page.expect_response(saved):
            page.evaluate("ocr[0].reply({ok:true, analysis:'DRAFT', model_used:'vision'})")
        expect(editor).to_be_focused()
        expect(editor).to_have_value("CORRECTION")
        page.reload()
        page.locator('[data-id=slice] .node-title').click()
        expect(editor).to_have_value("CORRECTION")
        page.locator("#ocr-draft summary").click()
        expect(page.locator("#ocr-draft pre")).to_have_text("DRAFT")
        page.once("dialog", lambda dialog: dialog.accept())
        with page.expect_response(saved):
            page.locator("#ocr-draft button").click()
        expect(editor).to_have_value("DRAFT")
        expect(page.locator("#ocr-draft button")).to_have_count(0)
        self.assertEqual(self.store.read(None)[1]["nodes"][0]["ocrModel"], "vision")

    def test_switch_waits_for_original_session_and_preserves_manual_edit(self):
        other = self.store.create("Other")["activeId"]
        other_node = dict(id="slice", kind="material", x=80, y=90, title="Other figure",
                          imageUrl=PNG, excerpt="UNRELATED", ocrStatus="done")
        self.store.mutate(other, lambda g: g.update(nodes=[other_node]))
        source = self.store.create("Source")["activeId"]
        self.legacy()
        page = self.page
        page.locator('[data-id=slice] .node-title').click()
        page.locator("#btn-re-ocr").click()
        page.locator("#btn-toggle-sidebar").click()
        target = page.locator(f'.session-item[data-id="{other}"]')
        messages = []
        page.once("dialog", lambda d: (messages.append(d.message), d.dismiss()))
        target.click()
        self.assertIn("识别", messages[0])
        expect(page.locator("#current-session-title")).to_have_text("Source")
        page.locator("#btn-close-sidebar").click()

        with page.expect_response(saved):
            page.locator("#node-edit-excerpt").fill("TEACHER EDIT")
        page.locator("#btn-toggle-sidebar").click()
        page.once("dialog", lambda d: d.accept())
        target.click()
        expect(page.locator("body[inert]")).to_have_count(1)
        self.assertEqual(self.store.read(None)[0], source)
        self.assertEqual(page.evaluate("ocr.length"), 1)
        page.evaluate("ocr[0].reply({ok:true, analysis:'LATE TRANSCRIPTION', model_used:'vision'})")
        expect(page.locator("#current-session-title")).to_have_text("Other")
        expect(page.locator("body[inert]")).to_have_count(0)
        self.assertEqual(self.store.read(other)[1]["nodes"], [other_node])
        saved_node = self.store.read(source)[1]["nodes"][0]
        self.assertEqual(saved_node["excerpt"], "TEACHER EDIT")
        self.assertEqual(saved_node["ocrDraft"], "LATE TRANSCRIPTION")
        page.locator("#btn-toggle-sidebar").click()
        page.locator(f'.session-item[data-id="{source}"]').click()
        expect(page.locator(".node[data-id=slice]")).to_contain_text("TEACHER EDIT")
        self.assertEqual(page.evaluate("ocr.length"), 1)

    def test_newer_transcription_loaded_from_another_tab_wins(self):
        self.legacy()
        page = self.page
        page.evaluate("() => { window.job = retryOcrFormula('slice'); }")

        def update(graph):
            graph["nodes"][0].update(ocrStatus="done", ocrModel="new", excerpt="LATEST", content="LATEST")

        self.store.mutate(self.store.read(None)[0], update)
        card = page.locator(".node[data-id=slice]")
        expect(card).to_contain_text("LATEST")
        page.evaluate("() => { ocr[0].reply({ok:true, analysis:'OLDER'}); return window.job; }")
        expect(card).to_contain_text("LATEST")
        self.assertEqual(self.store.read(None)[1]["nodes"][0]["excerpt"], "LATEST")

    def test_failed_ocr_save_keeps_session_open_for_retry_without_resubmitting_image(self):
        other = self.store.create("Other")["activeId"]
        source = self.store.create("Source")["activeId"]
        self.legacy()
        page = self.page

        def fail_save(route):
            if route.request.method == "POST":
                route.fulfill(status=503, json={"error": "storage unavailable"})
            else:
                route.continue_()

        page.route("**/api/graph?*", fail_save)
        page.locator("[data-retry-ocr]").click()
        page.locator("#btn-toggle-sidebar").click()
        target = page.locator(f'.session-item[data-id="{other}"]')
        page.once("dialog", lambda d: d.accept())
        target.click()
        page.evaluate("ocr[0].reply({ok:true, analysis:'RETRY SAVE', model_used:'vision'})")
        expect(page.locator("#save-error")).to_contain_text("storage unavailable")
        expect(page.locator("body[inert]")).to_have_count(0)
        self.assertEqual(self.store.read(None)[0], source)
        self.assertEqual(self.store.read(source)[1]["nodes"][0]["ocrStatus"], "failed")
        page.unroute("**/api/graph?*", fail_save)
        target.click()
        expect(page.locator("#current-session-title")).to_have_text("Other")
        self.assertEqual(self.store.read(source)[1]["nodes"][0]["excerpt"], "RETRY SAVE")
        self.assertEqual(page.evaluate("ocr.length"), 1)

    def test_real_pdf_capture_has_single_image_and_recoverable_location(self):
        (server.MATERIALS_DIR / "paper.pdf").write_bytes(make_pdf())
        page = self.page
        page.goto(self.url)
        page.locator("#btn-toggle-reader").click()
        page.select_option("#doc-selector", label="paper.pdf")
        canvas = page.locator("#pdf-slot-1 .pdf-canvas")
        expect(canvas).to_be_visible()
        page.locator("#btn-pdf-snip").click()
        box = canvas.bounding_box()
        page.mouse.move(box["x"] + 20, box["y"] + 30)
        page.mouse.down()
        page.mouse.move(box["x"] + 160, box["y"] + 120, steps=6)
        with page.expect_response(saved):
            page.mouse.up()
        page.wait_for_function("ocr.length === 1")
        node = self.store.read(None)[1]["nodes"][-1]
        source = node["ocrSource"]
        self.assertEqual(source["doc_name"], "paper.pdf")
        self.assertEqual(source["target_page"], 1)
        self.assertAlmostEqual(source["x"] / source["pageWidth"] * box["width"], 20, delta=2)
        self.assertAlmostEqual(source["y"] / source["pageHeight"] * box["height"], 30, delta=2)
        raw = base64.b64decode(node["imageUrl"].split(",")[1])
        self.assertEqual(struct.unpack(">II", raw[16:24]), (source["width"], source["height"]))
        self.assertNotIn("excerpt", node)
        self.assertNotIn("content", node)
        self.assertEqual(page.evaluate("ocr[0].body.imageUrl"), node["imageUrl"])
        with page.expect_response(saved):
            page.evaluate("ocr[0].reply({ok:true, analysis:'formula', model_used:'vision'})")
        page.reload()
        page.locator(".node-source-anchor-badge").click()
        expect(canvas).to_be_visible()
        expect(page.locator(".node")).to_contain_text("视觉模型转录")
