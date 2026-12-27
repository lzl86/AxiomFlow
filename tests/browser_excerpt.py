"""A selection from a model response stays separate from primary paper evidence."""
import unittest

from playwright.sync_api import expect, sync_playwright

from browser_support import launch_browser, run_app


class ExcerptTests(unittest.TestCase):
    def test_extracting_an_answer_does_not_wire_it_back_into_its_source(self):
        with run_app() as (url, httpd), sync_playwright() as playwright:
            source = dict(id="p", title="Source", kind="question", question="What?",
                          response="MODEL_OUTPUT", status="done", x=50, y=100)
            httpd.sessions.mutate(None, lambda g: g.update(nodes=[source]))
            browser = launch_browser(playwright)
            page = browser.new_page(viewport={"width": 1600, "height": 950})
            page.set_default_timeout(6000)
            errors = []
            page.on("pageerror", lambda err: errors.append(str(err)))
            page.goto(url)
            page.locator(".node-btn-expand").click()
            page.locator("#modal-card-body").get_by_text("MODEL_OUTPUT", exact=True).evaluate("""el => {
              const range = document.createRange();
              range.selectNodeContents(el);
              window.getSelection().removeAllRanges();
              window.getSelection().addRange(range);
              el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            }""")
            with page.expect_response(lambda r: "/api/graph?" in r.url and r.request.method == "POST"
                                      and "excerpt_origin" in r.request.post_data):
                page.locator("#card-modal #sel-btn-material").click()
            expect(page.locator("#card-modal")).to_be_hidden()
            expect(page.locator("#node-edit-excerpt")).to_have_value("MODEL_OUTPUT")
            expect(page.locator("#inspector-content")).to_contain_text("回答摘录")
            graph = httpd.sessions.read(None)[1]
            self.assertEqual(graph["edges"], [])
            self.assertEqual(graph["nodes"][0]["status"], "done")
            self.assertEqual(graph["nodes"][1]["excerpt_origin"], {"kind": "answer", "node_id": "p"})
            page.reload()
            card = page.locator(".node.material")
            expect(card.locator(".node-badge")).to_have_text("回答摘录")
            expect(card.locator(".node-footer")).to_contain_text("仅供参考")
            self.assertEqual(errors, [])
            browser.close()
