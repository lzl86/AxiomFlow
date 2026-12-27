"""Classroom workflows with disposable sessions and a simulated clipboard."""
from contextlib import ExitStack
import unittest
import subprocess
import sys
from pathlib import Path

import server

from playwright.sync_api import expect, sync_playwright

from browser_support import launch_browser, run_app


def saved(response):
    return "/api/graph?" in response.url and response.request.method == "POST"


class ClassroomTests(unittest.TestCase):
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
        self.page = self.browser.new_page(viewport={"width": 1740, "height": 980})
        stack.callback(self.page.close)
        self.page.set_default_timeout(6500)
        self.errors = []
        self.page.on("pageerror", lambda err: self.errors.append(str(err)))
        self.page.add_init_script("""
            window.violations = [];
            addEventListener('securitypolicyviolation', e => violations.push(e.violatedDirective));
            Object.defineProperty(navigator, 'clipboard', {value: {
                readText: async () => window.paste || '',
                writeText: async text => { window.copied = text; }
            }});
        """)

    def tearDown(self):
        self.assertFalse(self.errors)
        self.assertFalse(self.page.evaluate("window.violations"))

    def test_modal_focus_and_short_screen_submission(self):
        page = self.page
        page.set_viewport_size({"width": 800, "height": 440})
        page.goto(self.url)
        page.locator("#btn-open-settings").click()
        settings = page.get_by_role("dialog", name="模型配置")
        expect(settings).to_be_visible()
        page.keyboard.press("Alt+c")
        page.keyboard.press("Control+b")
        expect(page.locator("#code-modal")).to_be_hidden()
        expect(page.locator("#sidebar-sessions")).not_to_have_class("sidebar-sessions open")
        page.keyboard.press("Tab")
        self.assertTrue(settings.evaluate("el => el.contains(document.activeElement)"))
        page.keyboard.press("Escape")
        expect(settings).to_be_hidden()
        expect(page.locator("#btn-open-settings")).to_be_focused()
        page.locator("#btn-add-code").click()
        page.locator("#code-modal-content").fill("return 0;")
        with page.expect_response(saved):
            page.locator("#btn-submit-code-modal").click()
        expect(page.locator("#node-edit-code")).to_have_value("return 0;")

    def test_card_selection_toolbar_is_accessible_inside_modal(self):
        page = self.page
        node = dict(id="n", title="Example", kind="question", question="What?",
                    response="A verifiable observation", status="done", x=80, y=80)
        self.store.mutate(None, lambda g: g.update(nodes=[node]))
        page.goto(self.url)
        page.locator(".node-btn-expand").click()
        text = page.locator("#modal-card-body").get_by_text("A verifiable observation", exact=True).last
        text.evaluate("""el => {
          const range = document.createRange();
          range.selectNodeContents(el);
          window.getSelection().removeAllRanges();
          window.getSelection().addRange(range);
          el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        }""")
        page.locator("#card-modal #sel-btn-copy").click()
        self.assertEqual(page.evaluate("window.copied"), "A verifiable observation")
        page.keyboard.press("Escape")
        expect(page.locator("#card-modal")).to_be_hidden()
        expect(page.locator("body > #selection-toolbar")).to_have_count(1)

    def test_generated_module_can_be_selected_and_reopened(self):
        title = "Newton's law <example>"
        subtitle = "课堂记录 */ \nSecond line"
        tool = Path(server.__file__).parent / "tools" / "create_tracer.py"
        subprocess.run([sys.executable, str(tool), "--name", "spring-demo.js",
                        "--out-dir", str(server.PUBLIC_DIR / "tracers"), "--title", title,
                        "--subtitle", subtitle], check=True, capture_output=True)
        page = self.page
        page.goto(self.url)
        page.locator("#btn-add-tracer").click()
        selector = page.locator("#node-edit-tracer")
        # The initial add and the later module choice are separate saves.
        with page.expect_response(lambda r: saved(r) and r.ok and
                                   r.request.post_data_json["nodes"][0]["tracer"] == "spring_demo"):
            selector.select_option("spring_demo")
        expect(page.locator("#save-state")).to_have_text("已保存")
        expect(page.locator(".tr-title")).to_have_text(title)
        expect(page.locator(".tr-subtitle")).to_have_text(subtitle)
        page.reload()
        expect(page.locator(".tr-title")).to_have_text(title)
        page.locator(".node-title").click()
        expect(selector).to_have_value("spring_demo")
        page.locator(".btn-next").click()
        expect(page.locator(".tr-step-indicator")).to_have_text("2/3")

    def test_source_shortcut_paste_and_copy_preserve_code_and_provenance(self):
        page = self.page
        page.goto(self.url)
        source = "   import os\n   os.fork()\n"
        page.evaluate("text => { window.paste = text; }", source)
        page.locator("#btn-add-code").click()
        editor = page.locator("#code-modal-content")
        expect(editor).to_have_value(source)
        expect(page.locator("#code-modal-lang")).to_have_value("python")
        expect(page.locator("#code-modal-citation")).to_have_value("")

        correction = "\n    def example():\n        return 4\n"
        editor.fill(correction)
        page.keyboard.press("Alt+c")
        expect(editor).to_have_value(correction)
        with page.expect_response(saved):
            page.locator("#btn-submit-code-modal").click()
        self.assertEqual(self.store.read(None)[1]["nodes"][0]["code"], correction)
        expect(page.locator("#node-edit-code")).to_have_value(correction)
        self.assertEqual(page.locator(".code-pre").text_content(), correction)
        page.locator("[data-copy-snippet]").click()
        self.assertEqual(page.evaluate("window.copied"), correction)

        # An asynchronous paste cannot revert edits that happened while permission was pending.
        page.keyboard.press("Alt+c")
        expect(editor).to_have_value(source)
        page.evaluate("() => { navigator.clipboard.readText = () => new Promise(r => { window.applyPaste = r; }); }")
        page.locator("#btn-paste-clipboard").click()
        editor.fill("newer")
        page.evaluate("applyPaste('older')")
        expect(editor).to_have_value("newer")
        page.keyboard.press("Escape")

        # Rejecting clipboard permission must not report success or raise an uncaught exception.
        page.locator(".node-btn-expand").click()
        page.evaluate("() => { navigator.clipboard.writeText = async () => { throw Error('Denied'); }; }")
        notices = []
        page.once("dialog", lambda dialog: (notices.append(dialog.message), dialog.accept()))
        page.locator("#modal-btn-copy").click()
        self.assertIn("复制失败", notices[0])

    def test_clearing_legacy_code_does_not_restore_old_text(self):
        page = self.page
        node = dict(id="old", title="Example", kind="source_code", content="OLD", x=80, y=80)
        self.store.mutate(self.store.read(None)[0], lambda g: g.update(nodes=[node]))
        page.goto(self.url)
        page.locator(".node-title").click()
        page.select_option("#node-edit-lang", value="python")
        expect(page.locator(".code-pre")).to_have_text("OLD")
        with page.expect_response(saved):
            page.locator("#node-edit-code").fill("")
        page.locator("[data-copy-snippet]").click()
        self.assertEqual(page.evaluate("window.copied"), "")
        page.reload()
        page.locator(".node-title").click()
        expect(page.locator("#node-edit-code")).to_have_value("")
        expect(page.locator(".code-pre")).to_have_text("")

    def test_highlighting_does_not_introduce_markup_into_displayed_code(self):
        page = self.page
        snippets = [
            ("python", "class Demo:\n    # comment\n    print('hi')\n"),
            ("bash", "echo 'hello' # comment\n"),
            ("c", "int main() { return 0; } // $&\n"),
        ]
        nodes = [dict(id=f"s{i}", kind="source_code", code=text, language=lang, x=40 + 320*i, y=50)
                 for i, (lang, text) in enumerate(snippets)]
        self.store.mutate(self.store.read(None)[0], lambda graph: graph.update(nodes=nodes))
        page.goto(self.url)
        for i, (_, text) in enumerate(snippets):
            self.assertEqual(page.locator(f"[data-id=s{i}] .code-pre").text_content(), text)

    def test_tracer_survives_fullscreen_and_redraw_then_releases_playback(self):
        page = self.page
        page.add_init_script("""
            window.playbacks = new Set();
            const start = setInterval, stop = clearInterval;
            window.setInterval = (fn, ms, ...args) => {
                const id = start(fn, ms, ...args);
                if (ms === 1800) playbacks.add(id);
                return id;
            };
            window.clearInterval = id => { playbacks.delete(id); return stop(id); };
        """)
        page.goto(self.url)
        page.locator("#btn-add-tracer").click()
        card = page.locator(".node.tracer")
        card.locator(".tr-whatif-toggle input").check()
        card.locator(".btn-next").click()
        card.locator(".node-btn-expand").click()
        modal = page.locator("#modal-card-body")
        expect(modal.locator(".tr-step-indicator")).to_have_text("2/8")
        expect(modal.locator(".tr-whatif-toggle input")).to_be_checked()
        modal.locator(".btn-next").click()
        page.keyboard.press("ArrowRight")
        expect(modal.locator(".tr-step-indicator")).to_have_text("4/8")
        page.keyboard.press("Space")
        self.assertEqual(page.evaluate("playbacks.size"), 1)
        page.keyboard.press("Escape")
        self.assertEqual(page.evaluate("playbacks.size"), 0)
        expect(card.locator(".tr-step-indicator")).to_have_text("4/8")
        page.locator("#btn-add-question").click()
        expect(card.locator(".tr-step-indicator")).to_have_text("4/8")
        expect(card.locator(".tr-whatif-toggle input")).to_be_checked()
        card.locator(".btn-play").click()
        page.once("dialog", lambda dialog: dialog.accept())
        card.locator(".node-btn-del").click()
        self.assertEqual(page.evaluate("playbacks.size"), 0)

    def test_tracer_switch_keeps_teacher_text_and_respects_focused_select(self):
        page = self.page
        page.goto(self.url)
        page.locator("#btn-add-tracer").click()
        page.locator("#node-edit-title").fill("Lesson")
        page.locator("#node-edit-question").fill("Compare the two cases")
        select = page.locator("#node-edit-tracer")
        select.focus()
        page.locator(".tr-title").hover()
        with page.expect_response(saved):
            page.keyboard.press("ArrowRight")
        expect(select).to_have_value("cache_direct_mapped")
        expect(page.locator(".tr-step-indicator")).to_have_text("1/4")
        self.assertIn("\n", page.locator(".sp-code-box code").text_content())
        expect(page.locator(".node-title")).to_have_text("Lesson")
        page.reload()
        page.locator(".node-title").click()
        expect(page.locator("#node-edit-question")).to_have_value("Compare the two cases")
        page.select_option("#node-edit-tracer", value="socket_lifecycle")
        expect(page.locator(".tr-step-indicator")).to_have_text("1/8")
        expect(page.locator("#node-edit-title")).to_have_value("Lesson")
