"""Opt-in browser regression for PDF upload, delayed generation and regeneration."""
import io
import json
import unittest
from unittest.mock import patch

from playwright.sync_api import expect, sync_playwright

import server
from browser_support import launch_browser, run_app
from test_evidence import make_pdf


class BrowserEvidenceTests(unittest.TestCase):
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
