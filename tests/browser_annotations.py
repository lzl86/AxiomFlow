"""Annotations, view switching and reading positions in disposable sessions."""
import io
import unittest
from contextlib import ExitStack

from playwright.sync_api import expect, sync_playwright
from pypdf import PdfReader, PdfWriter

import server
from browser_support import launch_browser, run_app
from test_evidence import make_pdf


class AnnotationBrowserTests(unittest.TestCase):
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
        self.other = self.store.create("Other")["activeId"]
        self.reading = self.store.create("Reading")["activeId"]
        writer = PdfWriter()
        for n in range(1, 13):
            writer.add_page(PdfReader(io.BytesIO(make_pdf(f"Page {n}".encode()))).pages[0])
        writer.add_outline_item("Methods", 7)
        writer.write(server.MATERIALS_DIR / "book.pdf")
        (server.MATERIALS_DIR / "paper.md").write_text(
            "# Notes\n\nFirst **quote** here\n\nSecond **quote** here\n\n"
            + "\n\n".join(f"Paragraph {n} in the paper." for n in range(120)), encoding="utf-8"
        )
        self.errors = []
        self.page = self.browser.new_page(viewport={"width": 1600, "height": 960})
        stack.callback(self.page.close)
        self.page.set_default_timeout(5500)
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.page.on("dialog", lambda dialog: (self.errors.append(dialog.message), dialog.dismiss()))

    def open(self, name, annotations=None):
        doc = {"url": f"/materials/{name}", "name": name, "title": name.split(".")[0],
               "type": "pdf" if name.endswith(".pdf") else "markdown"}
        self.store.mutate(self.reading, lambda g: g.update(activeDoc=doc, annotations=annotations or []))
        self.page.goto(self.url)
        self.page.locator("#btn-toggle-reader").click()

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def switch(self, sid):
        self.page.locator("#btn-toggle-sidebar").click()
        self.page.locator(f'.session-item[data-id="{sid}"]').click()
        self.page.locator("body:not([inert])").wait_for()

    def select_text(self, locator):
        locator.wait_for()
        locator.evaluate("""el => {
          const range = document.createRange();
          range.selectNodeContents(el);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          el.dispatchEvent(new MouseEvent('mouseup', {bubbles: true}));
        }""")
        expect(self.page.locator("#reader-annotation-toolbar")).to_be_visible()

    def wait_for_fitted_page(self, num):
        # The generated fixture has square 200pt pages. PDF.js rounds canvas
        # dimensions down after applying the available-width scale.
        width = self.page.locator("#pdf-view-container").evaluate(
            "view => Math.floor((view.clientWidth - 40) / 200 * 200)"
        )
        expect(self.page.locator(f"#pdf-slot-{num}")).to_have_css("width", f"{width}px")

    def test_bad_ai_outline_keeps_bookmarks_and_can_be_retried(self):
        self.open("book.pdf")
        page = self.page
        page.locator("#btn-toggle-outline").click()
        native = page.locator('.outline-item[data-page="8"]')
        expect(native).to_be_visible()
        button = page.locator("#btn-ai-outline")
        page.route("**/api/paper-outline", lambda route: route.fulfill(
            status=502, json={"ok": False, "error": "Model unavailable"}), times=1)
        button.click()
        expect(page.locator(".outline-notice")).to_contain_text("Model unavailable")
        expect(native).to_be_visible()
        page.route("**/api/paper-outline", lambda route: route.fulfill(json={
            "ok": True, "source": "ai", "outline": [{"title": "Retry", "page": 6, "level": 1}]}))
        button.click()
        expect(page.locator(".outline-notice")).to_have_count(0)
        page.locator('.outline-item[data-page="6"]').click()
        expect(page.locator("#pdf-slot-6 .textLayer span").first).to_be_in_viewport()

    def test_pdf_note_immediately_closed_and_switched_survives(self):
        self.open("book.pdf")
        p = self.page
        p.locator("#btn-toggle-outline").click()
        p.locator('.outline-item[data-page="8"]').click()
        # Navigation can reach the requested page on the old canvas while
        # ResizeObserver is still fitting the document beside the outline.
        self.wait_for_fitted_page(8)
        line = p.locator("#pdf-slot-8 .textLayer span").first
        expect(line).to_be_in_viewport()
        self.select_text(line)
        p.locator("#btn-ann-write-note").click()
        p.fill("#bubble-note-input", "Remember the methods")
        p.locator("#bubble-btn-close").click()
        self.switch(self.other)
        self.assertFalse(self.store.read(self.other)[1]["annotations"])
        self.switch(self.reading)
        badge = p.locator("#pdf-slot-8 .pdf-ann-badge")
        expect(badge).to_be_in_viewport()
        badge.click()
        expect(p.locator("#bubble-note-input")).to_have_value("Remember the methods")
        self.assertEqual(self.store.read(self.reading)[1]["activeDoc"]["currentPage"], 8)

    def test_pdf_drag_survives_resize_until_annotation(self):
        self.open("book.pdf")
        p = self.page
        line = p.locator("#pdf-slot-1 .textLayer span").first
        expect(line).to_be_in_viewport()
        self.wait_for_fitted_page(1)
        line.scroll_into_view_if_needed()
        box = line.bounding_box()
        y = box["y"] + box["height"] / 2
        p.mouse.move(box["x"] + 1, y)
        p.mouse.down()
        p.mouse.move(box["x"] + box["width"] - 1, y, steps=5)
        p.mouse.up()
        expect(p.locator("#reader-annotation-toolbar")).to_be_visible()
        p.set_viewport_size({"width": 1480, "height": 960})
        # Cover the drawer transition and the reader's debounced reflow.
        p.wait_for_timeout(500)
        self.assertEqual(p.evaluate("String(window.getSelection())"), "Page 1")
        p.locator("#btn-ann-write-note").click()
        expect(p.locator("#bubble-quote")).to_contain_text("Page 1")
        self.wait_for_fitted_page(1)
        expect(p.locator("#pdf-slot-1 .pdf-ann-badge")).to_be_visible()

    def test_markdown_quotes_preserve_tex_and_exclude_hidden_code_and_controls(self):
        path = server.MATERIALS_DIR / "equations.md"
        formula = "$$I(x)=I_0 e^{-kx}$$"
        inline = "实验测得 $E = mc^2$，单位焦耳。"
        code = "x = 4\nprint(x)"
        path.write_text(f"{inline}\n\n{formula}\n\n```python\n{code}\n```\n\n{formula}", encoding="utf8")
        self.open(path.name)
        p = self.page
        doc = p.locator("#paper-content")
        for el, expected in [(doc.locator("p").first, inline),
                             (doc.locator(".math-display").last, formula),
                             (doc.locator(".code-block-wrapper"), code)]:
            self.select_text(el)
            p.locator("#btn-ann-write-note").click()
            expect(p.locator("#bubble-quote")).to_have_text(f"“{expected}”")
            p.locator("#bubble-btn-close").click()
            expect(p.locator("#save-state")).to_have_text("已保存")
        notes = self.store.read(self.reading)[1]["annotations"]
        self.assertEqual([ann["text"] for ann in notes], [inline, formula, code])
        p.reload()
        p.locator("#btn-toggle-reader").click()
        expect(doc.locator(".katex")).to_have_count(3)
        expect(doc.locator("mark .math-display")).to_have_count(1)
        expect(doc.locator(".math-display").first.locator("xpath=parent::mark")).to_have_count(0)
        expect(doc.locator(".raw-code-stash mark, .code-block-header mark, .katex mark")).to_have_count(0)
        doc.locator(".math-display").last.click()
        expect(p.locator("#bubble-quote")).to_have_text(f"“{formula}”")

    def test_markdown_data_keeps_row_cell_and_line_boundaries(self):
        path = server.MATERIALS_DIR / "data.md"
        path.write_bytes((
            "| Sample | Mass | Volume |\n|---|---|---|\n| A | 12 | 3 |\n| B | 1 | 23 |\n\n"
            "<table><tr><td>12</td><td>3</td></tr><tr><td>1</td><td>23</td></tr></table>\n\n"
            "Sample<br>12\n3\n\n"
            "```python\r\n# imports\r\nprint(123)\r\n```"
        ).encode())
        self.open(path.name)
        p = self.page
        doc = p.locator("#paper-content")
        elements = [doc.locator("table").first, doc.locator("table").last,
                    doc.locator("p").first, doc.locator(".code-block-wrapper")]
        expected = ["Sample\tMass\tVolume\nA\t12\t3\nB\t1\t23", "12\t3\n1\t23",
                    "Sample\n12\n3", "# imports\nprint(123)"]
        for el, text in zip(elements, expected):
            self.select_text(el)
            p.locator("#btn-ann-write-note").click()
            expect(p.locator("#bubble-quote")).to_have_css("white-space", "pre-wrap")
            self.assertEqual(p.locator("#bubble-quote").text_content(), f"“{text}”")
            p.locator("#bubble-btn-close").click()
            expect(p.locator("#save-state")).to_have_text("已保存")
        notes = self.store.read(self.reading)[1]["annotations"]
        self.assertEqual([ann["text"] for ann in notes], expected)
        p.reload()
        p.locator("#btn-toggle-reader").click()
        for el, note in zip(elements, notes):
            expect(el.locator("mark").first).to_have_attribute("data-ann-id", note["id"])
        expect(doc.locator("td mark")).to_have_count(10)

    def test_partial_markdown_selection_across_inline_elements_and_repeated_equations(self):
        path = server.MATERIALS_DIR / "partial.md"
        path.write_text("**Dry mass** $m$ and *volume*\n\n" * 2, encoding="utf8")
        self.open(path.name)
        p = self.page
        doc = p.locator("#paper-content")
        expect(doc.locator(".katex")).to_have_count(2)
        result = doc.evaluate("""async root => {
            const { markdownQuote } = await import('/markdown_annotations.js');
            const second = root.querySelectorAll('p')[1];
            const range = document.createRange();
            range.setStart(second.querySelector('strong').firstChild, 4);
            range.setEnd(second.querySelector('em').firstChild, 3);
            const full = markdownQuote(root, range);
            range.setStart(second.querySelector('.katex-html .mathnormal').firstChild, 0);
            const partial = markdownQuote(root, range);
            const prefix = document.createRange();
            prefix.selectNodeContents(root);
            prefix.setEnd(second.querySelector('strong').firstChild, 4);
            return {full, partial, offset: prefix.toString().length};
        }""")
        self.assertEqual(result["full"], {"text": "mass $m$ and vol", "textStart": result["offset"]})
        self.assertEqual(result["partial"], {"text": "$m$ and vol", "textStart": result["offset"] + 5})

    def test_markdown_repeat_text_restore_edit_and_delete(self):
        self.open("paper.md")
        p = self.page
        self.select_text(p.locator("#paper-content strong").nth(1))
        expect(p.locator("#selection-toolbar")).to_be_hidden()
        p.locator("#btn-ann-write-note").click()
        with p.expect_response(lambda r: "/api/graph?" in r.url and r.request.method == "POST"
                               and "Second note" in r.request.post_data):
            p.fill("#bubble-note-input", "Second note")
            p.locator("#bubble-btn-close").click()
        p.reload()
        p.locator("#btn-toggle-reader").click()
        expect(p.locator("#paper-content strong").nth(0).locator("mark")).to_have_count(0)
        p.locator("#paper-content strong").nth(1).locator("mark").click()
        expect(p.locator("#bubble-note-input")).to_have_value("Second note")
        p.locator('.bubble-status-pill[data-status="inspired"]').click()
        expect(p.locator("mark.md-ann-highlight.ann-status-inspired")).to_have_count(1)
        p.locator("#bubble-btn-close").click()
        p.locator("#btn-reader-annotations").click()
        expect(p.locator(".ann-card-note")).to_contain_text("Second note")
        p.locator(".btn-card-delete").click()
        expect(p.locator("#paper-content mark")).to_have_count(0)
        expect(p.locator("#reader-ann-count")).to_have_text("0")

    def test_markdown_legacy_highlight_and_compact_navigation(self):
        notes = [
            {"id": "repeat", "text": "quote", "note": "Ambiguous", "docTitle": "paper"},
            {"id": "end", "text": "Paragraph 117", "note": "Unique", "docTitle": "paper"},
            {"id": "elsewhere", "text": "Paragraph 118", "docTitle": "another book"},
        ]
        self.open("paper.md", notes)
        p = self.page
        p.locator("#btn-drawer-compact").click()
        expect(p.locator("#reader-ann-count")).to_have_text("2")
        expect(p.locator("#paper-content mark")).to_have_count(1)
        p.locator("#btn-reader-annotations").click()
        p.locator('.ann-card-item[data-ann-id="end"]').click()
        expect(p.locator("#pdf-annotations-panel")).to_be_hidden()
        expect(p.locator("#paper-content mark")).to_be_in_viewport()
        p.locator("#btn-reader-annotations").click()
        p.locator('.ann-card-item[data-ann-id="repeat"]').click()
        expect(p.locator("#bubble-note-input")).to_have_value("Ambiguous")

    def test_filtered_navigation_and_legacy_note(self):
        def note(num):
            return {"id": f"a{num}", "page": num, "text": f"Page {num}", "note": f"Saved {num}",
                    "status": "confused", "rects": [{"x": .05, "y": .45, "w": .2, "h": .05}]}

        self.open("book.pdf", [note(1), note(9)])
        p = self.page
        p.locator("#btn-reader-annotations").click()
        p.fill("#ann-search-input", "Saved 9")
        expect(p.locator(".ann-card-item")).to_have_count(1)
        p.locator("#btn-ann-jump-next").click()
        expect(p.locator("#pdf-slot-9 .pdf-ann-badge")).to_be_in_viewport()
        p.fill("#ann-search-input", "")
        p.locator('.ann-card-item[data-ann-id="a1"]').click()
        expect(p.locator("#pdf-slot-1 .pdf-ann-badge")).to_be_in_viewport()

    def test_open_note_tracks_new_session_snapshot(self):
        self.open("paper.md", [{"id": "a1", "text": "Second", "note": "Original"}])
        p = self.page
        mark = p.locator("#paper-content mark")
        mark.click()
        editor = p.locator("#bubble-note-input")
        expect(editor).to_be_focused()
        editor.blur()
        self.store.mutate(self.reading, lambda g: g["annotations"][0].update(note="Remote edit"))
        expect(mark).to_have_attribute("title", "Remote edit")
        expect(editor).to_have_value("Remote edit")
        p.locator('.bubble-status-pill[data-status="lost"]').click()
        expect(p.locator("mark.ann-status-lost")).to_be_visible()

    def test_markdown_saved_position_survives_reload_while_drawer_closed(self):
        self.open("paper.md")
        p = self.page
        body = p.locator("#paper-content")
        expect(body).to_contain_text("Paragraph 119")
        p.locator("#btn-drawer-compact").click()
        with p.expect_response(lambda r: "/api/graph?" in r.url and r.request.method == "POST"
                               and '"scrollTop":910' in r.request.post_data):
            body.evaluate("el => { el.scrollTop = 910; }")
        p.reload()
        p.locator("#btn-toggle-reader").click()
        expect(body).to_have_js_property("scrollTop", 910)
        expect(p.locator("#btn-drawer-compact.active")).to_be_visible()
        p.locator('.drawer-tab[data-tab="inspector"]').click()
        p.locator('.drawer-tab[data-tab="reader"]').click()
        expect(body).to_have_js_property("scrollTop", 910)
        expect(p.locator("#btn-drawer-compact.active")).to_be_visible()
