"""Optional browser checks. Run python -m unittest discover -s tests -p browser_config.py."""

import unittest

from playwright.sync_api import expect, sync_playwright

import server
from browser_support import launch_browser, run_app


class BrowserConfigTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        playwright = sync_playwright().start()
        cls.addClassCleanup(playwright.stop)
        cls.browser = launch_browser(playwright)
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        app = run_app()
        self.base, _ = app.__enter__()
        self.addCleanup(app.__exit__, None, None, None)
        self.page = self.browser.new_page(viewport={"width": 1280, "height": 640})
        self.addCleanup(self.page.close)
        self.page.set_default_timeout(5000)
        self.errors = []
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def open_page(self):
        self.page.goto(self.base)
        expect(self.page.locator("#paper-content h1")).to_have_count(1)

    def test_credentials_are_never_repopulated_and_can_be_cleared(self):
        page = self.page
        page.request.post(self.base + "/api/config", data={"api_key": "local-test-only"})
        self.open_page()
        page.locator("#btn-open-settings").click()
        key = page.locator("#cfg-api-key")
        expect(key).to_have_value("")
        expect(page.locator("#cfg-key-status")).to_have_text("已保存")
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
        paper = page.locator("#paper-content")
        expect(paper.locator(".fake, #doc-action, [onclick]")).to_have_count(0)
        expect(paper.locator("strong")).to_have_text("bold")
        expect(paper.locator(".katex")).to_have_count(2)
        expect(paper.locator(".code-pre .tok-type")).to_have_text("int")
        expect(paper.locator(".code-pre b")).to_have_count(0)
        paper.locator("[data-copy-markdown]").evaluate("btn => btn.click()")
        self.assertEqual(page.evaluate("window.copiedText"), code)
