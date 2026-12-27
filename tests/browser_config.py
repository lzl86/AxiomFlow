"""Optional browser checks. Run python -m unittest discover -s tests -p browser_config.py."""

import io
import threading
import unittest
from contextlib import ExitStack
from unittest.mock import patch

from playwright.sync_api import expect, sync_playwright

import server
from browser_support import launch_browser, run_app
from test_evidence import make_pdf


class BrowserConfigTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        playwright = sync_playwright().start()
        cls.addClassCleanup(playwright.stop)
        cls.browser = launch_browser(playwright)
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.base, self.httpd = stack.enter_context(run_app())
        self.page = self.browser.new_page(viewport={"width": 1280, "height": 640})
        self.addCleanup(self.page.close)
        self.page.set_default_timeout(5000)
        self.errors = []
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        def offline(route):
            if route.request.url.startswith(self.base + "/"):
                return route.continue_()
            self.errors.append("Unexpected external resource " + route.request.url)
            route.abort()
        self.page.route("**/*", offline)
        self.page.add_init_script("""
            window.violations = [];
            document.addEventListener('securitypolicyviolation', event => {
                window.violations.push([event.effectiveDirective, event.blockedURI]);
            });
        """)

    def tearDown(self):
        self.assertEqual(self.errors, [])
        self.assertFalse(self.page.evaluate("window.violations"))

    def open_page(self):
        response = self.page.goto(self.base)
        self.assertIn("script-src 'self'", response.headers["content-security-policy"])
        self.page.locator("body:not([inert])").wait_for()

    def test_stale_settings_show_a_conflict_and_preserve_the_new_provider(self):
        self.open_page()
        page = self.page
        page.locator("#btn-open-settings").click()
        expect(page.locator("#settings-modal")).to_be_visible()
        switched = "http://127.0.0.1:2/v1"
        page.request.post(self.base + "/api/config", data={"api_base": switched})
        warnings = []
        page.once("dialog", lambda dialog: (warnings.append(dialog.message), dialog.accept()))
        with page.expect_response("**/api/config") as response:
            page.locator("#btn-save-settings").click()
        self.assertEqual(response.value.status, 409)
        expect(page.locator("#btn-save-settings")).to_be_enabled()
        self.assertIn("模型配置已变化", warnings[0])
        self.assertEqual(server.get_config()["api_base"], switched)
        page.keyboard.press("Escape")
        page.locator("#btn-open-settings").click()
        expect(page.locator("#cfg-api-base")).to_have_value(switched)

    def test_credentials_are_never_repopulated_and_can_be_cleared(self):
        page = self.page
        page.request.post(self.base + "/api/config", data={"api_key": "local-test-only", "temperature": 1.3})
        self.open_page()
        page.locator("#btn-open-settings").click()
        key = page.locator("#cfg-api-key")
        expect(key).to_have_value("")
        expect(page.locator("#cfg-key-status")).to_have_text("已保存")
        expect(page.locator("#cfg-temperature")).to_have_value("1.3")
        self.assertEqual(page.locator("#cfg-vision-model-select").input_value(), "local-test")
        key.fill("draft")
        page.locator("#btn-toggle-key-visibility").click()
        page.locator("#cfg-api-base").fill("http://127.0.0.1:1/another")
        expect(key).to_have_value("")
        expect(key).to_have_attribute("type", "password")
        expect(page.locator("#cfg-key-status")).to_have_text("未设置")
        key.fill("second-key")
        page.locator("#btn-save-settings").click()
        expect(page.locator("#settings-modal")).to_be_hidden()
        expect(key).to_have_value("")
        self.assertIsNone(page.evaluate("localStorage.getItem('axiomflow_provider_keys')"))
        self.assertEqual(server.get_config()["api_key"], "second-key")
        self.assertEqual(server.get_config()["temperature"], 1.3)
        page.locator("#btn-open-settings").click()
        page.locator("#cfg-clear-key").check()
        page.locator("#btn-save-settings").click()
        expect(page.locator("#settings-modal")).to_be_hidden()
        self.assertEqual(server.get_config()["api_key"], "")
        self.assertEqual(server.get_config()["provider_keys"]["http://127.0.0.1:1/v1"], "local-test-only")

    def test_legacy_cache_requires_explicit_removal(self):
        page = self.page
        page.add_init_script("localStorage.setItem('axiomflow_provider_keys', 'legacy')")
        self.open_page()
        page.locator("#btn-open-settings").click()
        expect(page.locator("#cfg-api-key")).to_have_value("")
        expect(page.locator("#cfg-legacy-notice")).to_be_visible()
        page.once("dialog", lambda dialog: dialog.accept())
        page.locator("#cfg-delete-legacy").click()
        self.assertIsNone(page.evaluate("localStorage.getItem('axiomflow_provider_keys')"))

    def test_browser_storage_can_be_disabled(self):
        page = self.page
        page.add_init_script("""
            Object.defineProperty(window, 'localStorage', {
                get() { throw new DOMException('Storage disabled', 'SecurityError'); }
            });
        """)
        self.open_page()
        page.locator("#btn-toggle-theme").click()
        expect(page.locator("html")).to_have_attribute("data-theme", "light")
        page.locator("#btn-open-settings").click()
        expect(page.locator("#cfg-api-base")).to_have_value("http://127.0.0.1:1/v1")
        expect(page.locator("#cfg-legacy-notice")).to_be_hidden()

    def test_configuration_can_recover_after_a_temporary_outage(self):
        page = self.page
        dialogs = []
        page.on("dialog", lambda dialog: (dialogs.append(dialog.message), dialog.accept()))
        config = "**/api/config"
        disconnect = lambda route: route.abort("internetdisconnected")
        page.route(config, disconnect)
        self.open_page()
        with page.expect_event("dialog"):
            page.locator("#btn-open-settings").click()
        expect(page.locator("#settings-modal")).to_be_hidden()
        self.assertIn("无法读取", dialogs[-1])

        # Read the actual persisted endpoint, not an initial fallback.
        page.unroute(config, disconnect)
        page.locator("#btn-open-settings").click()
        expect(page.locator("#cfg-api-base")).to_have_value("http://127.0.0.1:1/v1")
        key = page.locator("#cfg-api-key")
        key.fill("retry-me")
        page.route(config, disconnect)
        with page.expect_event("dialog"):
            page.locator("#btn-save-settings").click()
        self.assertIn("保存失败", dialogs[-1])
        expect(key).to_have_value("retry-me")
        self.assertFalse(server.get_config()["api_key"])
        page.unroute(config, disconnect)
        page.locator("#btn-save-settings").click()
        expect(page.locator("#settings-modal")).to_be_hidden()
        expect(key).to_have_value("")
        self.assertEqual(server.get_config()["api_key"], "retry-me")

    def test_slow_connection_probe_must_not_update_new_settings(self):
        page = self.page
        self.open_page()
        page.locator("#btn-open-settings").click()
        release = threading.Event()

        def respond(request, timeout):
            release.wait(5)
            return io.BytesIO(b'{"choices":[{"message":{"content":"pong"}}]}')

        with patch.object(server, "open_model", side_effect=respond):
            with page.expect_request("**/api/test-connection") as probe:
                page.locator("#btn-test-connection").click()
            self.assertNotIn("api_key", probe.value.post_data_json)
            page.locator("[data-provider=custom_proxy]").click()
            release.set()
            expect(page.locator("#btn-test-connection")).to_be_enabled()
            expect(page.locator("#cfg-test-status")).to_be_hidden()

    def test_provider_presets_do_not_share_key_drafts_or_test_results(self):
        page = self.page
        self.open_page()
        page.locator("#btn-open-settings").click()
        page.locator("[data-provider=siliconflow]").click()
        key = page.locator("#cfg-api-key")
        key.fill("discard-this")
        page.locator("[data-provider=openai]").click()
        expect(key).to_have_value("")
        expect(page.locator("#cfg-api-base")).to_have_value("https://api.openai.com/v1")
        page.route("**/api/fetch-models", lambda route: route.fulfill(
            json={"ok": True, "models": ["test-vision"]}))
        with page.expect_request("**/api/fetch-models") as request:
            page.locator("#btn-fetch-models").click()
        self.assertNotIn("api_key", request.value.post_data_json)
        page.locator("#cfg-vision-model-select").select_option("test-vision")
        key.fill("mock-key")
        page.route("**/api/test-connection", lambda route: route.fulfill(
            json={"ok": True, "message": "Test completed"}))
        with page.expect_request("**/api/test-connection") as probe:
            page.locator("#btn-test-connection").click()
        self.assertEqual(probe.value.post_data_json["api_key"], "mock-key")
        expect(page.locator("#cfg-test-status")).to_contain_text("Test completed")
        page.locator("[data-provider=custom_proxy]").click()
        expect(page.locator("#cfg-test-status")).to_be_hidden()
        expect(key).to_have_value("")
        page.locator("#btn-cancel-settings").click()
        self.assertFalse(server.get_config()["provider_keys"])
        self.assertIsNone(page.evaluate("localStorage.getItem('axiomflow_provider_keys')"))

    def test_manual_vision_model_without_discovery_and_blank_fallback(self):
        page = self.page
        self.open_page()
        page.locator("#btn-open-settings").click()
        page.locator("[data-provider=localproxy]").click()
        expect(page.locator("#cfg-api-base")).to_have_value("http://127.0.0.1:8045/v1")
        expect(page.locator("#cfg-model-select")).to_have_value("local-model")
        vision = page.locator("#cfg-vision-model-select")
        manual = page.locator("#cfg-custom-vision-model-input")
        expect(vision).to_have_value("")
        expect(manual).to_be_hidden()
        vision.select_option("__custom__")
        manual.fill("  local/vision-v2  ")
        page.route("**/api/fetch-models", lambda route: route.fulfill(
            json={"ok": False, "error": "GET /models unavailable"}))
        page.once("dialog", lambda dialog: dialog.accept())
        with page.expect_event("dialog"):
            page.locator("#btn-fetch-models").click()
        expect(manual).to_have_value("  local/vision-v2  ")
        page.locator("#btn-save-settings").click()
        expect(page.locator("#settings-modal")).to_be_hidden()
        self.assertEqual(server.get_config()["vision_model"], "local/vision-v2")

        self.open_page()
        page.locator("#btn-open-settings").click()
        expect(vision).to_have_value("local/vision-v2")
        vision.select_option("__custom__")
        expect(manual).to_have_value("local/vision-v2")
        manual.fill("  ")
        page.locator("#btn-save-settings").click()
        expect(page.locator("#settings-modal")).to_be_hidden()
        self.assertEqual(server.get_config()["vision_model"], "")
        self.assertEqual(server.get_config()["model"], "local-model")
        page.locator("#btn-open-settings").click()
        expect(vision).to_have_value("")
        expect(manual).to_be_hidden()

    def test_online_vision_list_preserves_manual_edit_and_selected_option_wins(self):
        page = self.page
        self.open_page()
        page.locator("#btn-open-settings").click()
        vision = page.locator("#cfg-vision-model-select")
        manual = page.locator("#cfg-custom-vision-model-input")
        vision.select_option("__custom__")
        manual.fill("custom-vision")
        page.route("**/api/fetch-models", lambda route: route.fulfill(
            json={"ok": True, "models": ["online-vision"]}))
        page.locator("#btn-fetch-models").click()
        expect(vision.locator("option[value=online-vision]")).to_have_count(1)
        expect(manual).to_be_visible()
        expect(manual).to_have_value("custom-vision")
        vision.select_option("online-vision")
        expect(manual).to_be_hidden()
        page.locator("#btn-save-settings").click()
        expect(page.locator("#settings-modal")).to_be_hidden()
        self.assertEqual(server.get_config()["vision_model"], "online-vision")

    def test_local_pdf_worker_and_fallback_outline(self):
        page = self.page
        self.open_page()
        page.locator("#btn-toggle-reader").click()
        page.locator("#input-upload-file").set_input_files({
            "name": "read.pdf", "mimeType": "application/pdf", "buffer": make_pdf(),
        })
        expect(page.locator("#pdf-slot-1 .textLayer")).to_contain_text("Target PDF page")
        outline = page.locator("#pdf-outline-tree [data-outline-page]")
        expect(outline).to_have_count(1)
        outline.evaluate("button => button.click()")
        expect(page.locator("#pdf-page-input")).to_have_value("1")

    def test_copy_and_retry_controls_work_without_inline_script(self):
        page = self.page
        source = "int x = 1;"
        node = dict(id="snippet", kind="source_code", code=source, x=30, y=40, title="Test")
        material = dict(id="ocr", kind="material", title="OCR", x=470, y=40, ocrStatus="failed",
                        imageUrl="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC"
                                 "AAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        sid = self.httpd.sessions.read(None)[0]
        self.httpd.sessions.mutate(sid, lambda graph: graph.update(nodes=[node, material]))
        page.add_init_script("""
            Object.defineProperty(navigator, 'clipboard', {
                value: {writeText: async value => { window.copiedText = value; }}
            });
        """)
        self.open_page()
        expect(page.locator("[onclick]")).to_have_count(0)
        page.locator(".node [data-copy-snippet]").click()
        self.assertEqual(page.evaluate("window.copiedText"), source)
        page.locator("[data-id=snippet] .node-btn-expand").click()
        page.evaluate("window.copiedText = ''")
        page.locator("#modal-card-body [data-copy-snippet]").click()
        self.assertEqual(page.evaluate("window.copiedText"), source)
        page.keyboard.press("Escape")
        result = {"ok": True, "analysis": "formula result"}
        page.route("**/api/ocr-formula", lambda route: route.fulfill(json=result))
        page.locator("[data-retry-ocr]").click()
        expect(page.locator(".node[data-id=ocr] blockquote")).to_have_text("formula result")

    def test_markdown_filters_document_controls_and_renders_math_and_code(self):
        page = self.page
        code = "  int n = 2; // <b>literal</b>\n"
        sample = (
            "# Read me\n\n<span class='fake' style='font-size: 0'>safe</span>"
            "<button id='doc-action'>ignore</button>\n\n**bold** and $k^2$\n\n"
            "$$\\frac{1}{2}$$\n\n```c\n" + code + "```\n"
        )
        (server.MATERIALS_DIR / "sample_paper.md").write_text(sample, encoding="utf-8")
        page.add_init_script("""
            Object.defineProperty(navigator, 'clipboard', {
                value: {writeText: async value => { window.copiedText = value; }}
            });
        """)
        self.open_page()
        page.locator("#btn-toggle-reader").click()
        paper = page.locator("#paper-content")
        expect(paper.locator("h1")).to_have_count(1)
        expect(paper.locator(".fake, #doc-action, [onclick]")).to_have_count(0)
        expect(paper.locator("strong")).to_have_text("bold")
        expect(paper.locator(".katex")).to_have_count(2)
        expect(paper.locator(".code-pre .tok-type")).to_have_text("int")
        expect(paper.locator(".code-pre b")).to_have_count(0)
        paper.locator("[data-copy-markdown]").evaluate("btn => btn.click()")
        self.assertEqual(page.evaluate("window.copiedText"), code)
