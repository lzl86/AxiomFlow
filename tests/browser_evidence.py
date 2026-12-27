"""Opt-in browser regression for PDF upload, delayed generation and regeneration."""
from contextlib import ExitStack
import hashlib
import io
import json
import unittest
from unittest.mock import patch

from playwright.sync_api import expect, sync_playwright

import server
from browser_support import launch_browser, run_app
from test_evidence import make_pdf


class BrowserEvidenceTests(unittest.TestCase):
    def restore_backup(self, *, collision):
        stack = ExitStack()
        self.addCleanup(stack.close)
        url, _ = stack.enter_context(run_app())
        if collision:
            (server.MATERIALS_DIR / "paper.pdf").write_bytes(make_pdf(b"Different", leading_blank=True))
        original = make_pdf(b"Original", leading_blank=True)
        # The old note and active document have only URLs. The paper question
        # is the sole record that can distinguish two files with the same name.
        doc = dict(name="paper.pdf", title="paper", type="pdf", url="/materials/paper.pdf")
        anchor = dict(doc_name=doc["name"], target_page=2, included_pages=[2],
                      doc_sha256=hashlib.sha256(original).hexdigest(), excerpt="=== 第 2 页 ===\nOriginal")
        note = dict(id="old", page=2, docUrl=doc["url"], text="Original", note="Saved note",
                    rects=[dict(x=0.05, y=0.45, w=0.25, h=0.05)])
        node = dict(id="q", kind="question", x=30, y=70, question="Why?", source_anchor=anchor)
        graph = dict(activeDoc=doc, nodes=[node], edges=[], annotations=[note])
        browser = launch_browser(stack.enter_context(sync_playwright()))
        stack.callback(browser.close)
        page = browser.new_page(viewport={"width": 1600, "height": 960})
        page.set_default_timeout(6500)
        page.goto(url)
        page.locator("body:not([inert])").wait_for()
        page.once("dialog", lambda dialog: dialog.accept())
        page.locator("#session-file").set_input_files({
            "name": "backup.json", "mimeType": "application/json", "buffer": json.dumps(graph).encode()
        })
        page.locator(".node-source-anchor-badge").wait_for()
        page.locator("#btn-toggle-reader").click()
        return page, original

    def test_recovered_annotations_follow_original_bytes(self):
        page, original = self.restore_backup(collision=True)
        expect(page.locator("#reader-ann-count")).to_have_text("0")
        expect(page.locator(".pdf-ann-badge")).to_have_count(0)
        page.locator("#input-upload-file").set_input_files({
            "name": "paper.pdf", "mimeType": "application/pdf", "buffer": original
        })
        selected = page.locator("#doc-selector option:checked")
        expect(selected).to_have_text("paper (2).pdf")
        expect(page.locator("#reader-ann-count")).to_have_text("1")
        page.select_option("#doc-selector", label="sample_paper.md")
        expect(page.locator("#paper-content h1")).to_be_visible()
        page.locator(".node-source-anchor-badge").click()
        expect(selected).to_have_text("paper (2).pdf")
        expect(page.locator("#pdf-slot-2 .textLayer")).to_contain_text("Original")
        badge = page.locator('#pdf-slot-2 .pdf-ann-badge[data-ann-id="old"]')
        expect(badge).to_be_in_viewport()
        badge.click()
        expect(page.locator("#bubble-note-input")).to_have_value("Saved note")

    def test_missing_document_keeps_selector_unselected(self):
        page, _ = self.restore_backup(collision=False)
        expect(page.locator("#doc-selector")).to_have_value("")
        page.select_option("#doc-selector", label="sample_paper.md")
        expect(page.locator("#paper-content h1")).to_be_visible()

    def test_same_name_uploads_and_saved_evidence(self):
        prompts = []
        errors = []

        def respond(req, timeout):
            prompts.append(json.loads(req.data)["messages"][-1]["content"])
            answer = {"choices": [{"message": {"content": f"Answer {len(prompts)}"}}]}
            return io.BytesIO(json.dumps(answer).encode())

        with run_app() as (url, httpd), sync_playwright() as pw, patch.object(server, "open_model", respond):
            browser = launch_browser(pw)
            page = browser.new_page(viewport={"width": 1680, "height": 1000})
            page.set_default_timeout(8000)
            page.on("pageerror", lambda err: errors.append(str(err)))
            page.on("dialog", lambda dialog: (errors.append(dialog.message), dialog.dismiss()))
            page.goto(url)
            page.locator("#btn-toggle-reader").click()
            expect(page.locator("#paper-content")).not_to_be_empty()

            for text in ("First paper", "Second paper"):
                page.locator("#input-upload-file").set_input_files({
                    "name": "paper.pdf", "mimeType": "application/pdf",
                    "buffer": make_pdf(text.encode()),
                })
                expect(page.locator("#pdf-slot-1 .textLayer")).to_contain_text(text)
            expect(page.locator("#doc-selector option:checked")).to_have_text("paper (2).pdf")
            page.select_option("#doc-selector", label="paper.pdf")
            expect(page.locator("#pdf-slot-1 .textLayer")).to_contain_text("First paper")
            page.locator("#btn-neighborhood-probe").click()
            expect(page.locator("#neighborhood-banner-doc")).to_contain_text("paper.pdf")
            page.locator("#inquiry-auto-ask").uncheck()
            page.locator("#inquiry-question-input").fill("What does this paper say?")

            def saved(response):
                return ("/api/graph?" in response.url and response.request.method == "POST"
                        and "source_anchor" in response.request.post_data)

            with page.expect_response(saved) as response:
                page.locator("#btn-submit-inquiry").click()
            self.assertTrue(response.value.ok)
            self.assertEqual(prompts, [])
            anchor = httpd.sessions.read(None)[1]["nodes"][-1]["source_anchor"]
            self.assertIn("First paper", anchor["excerpt"])

            page.reload()
            page.locator(".node .node-title").last.click()
            expect(page.locator("#inspector-content pre")).to_contain_text("First paper")
            for n in (1, 2):
                page.locator("#btn-trigger-generate").click()
                expect(page.locator("#nodes-container")).to_contain_text(f"Answer {n}")

            page.locator("#btn-toggle-reader").click()
            page.select_option("#doc-selector", label="paper (2).pdf")
            expect(page.locator("#pdf-slot-1 .textLayer")).to_contain_text("Second paper")
            page.locator("#btn-neighborhood-probe").click()
            page.locator("#inquiry-auto-ask").check()
            page.locator("#btn-submit-inquiry").click()
            expect(page.locator("#nodes-container")).to_contain_text("Answer 3")
            self.assertEqual(len(prompts), 3)
            for prompt in prompts[:2]:
                self.assertEqual(prompt.count(anchor["excerpt"]), 1)
                self.assertNotIn("Second paper", prompt)
            self.assertIn("Second paper", prompts[2])
            page.locator("#btn-close-drawer").click()
            page.locator(".node-source-anchor-badge").first.click()
            expect(page.locator("#pdf-slot-1 .textLayer")).to_contain_text("First paper")
            expect(page.locator("#doc-selector option:checked")).to_have_text("paper.pdf")
            self.assertFalse(errors, errors)
            browser.close()
