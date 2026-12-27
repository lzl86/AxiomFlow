"""Reader lifecycle regressions using generated, disposable documents only."""
import io
import unittest
from contextlib import ExitStack

from playwright.sync_api import expect, sync_playwright
from pypdf import PdfReader, PdfWriter

import server
from browser_support import launch_browser, run_app
from test_evidence import make_pdf


def write_document(path, label, count=1):
    reader = PdfReader(io.BytesIO(make_pdf(label.encode())))
    writer = PdfWriter()
    for _ in range(count):
        writer.add_page(reader.pages[0])
    writer.write(path)


class ReaderBrowserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = sync_playwright().start()
        cls.browser = launch_browser(cls.engine)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.engine.stop()

    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        url, httpd = stack.enter_context(run_app())
        self.store = httpd.sessions
        directory = server.MATERIALS_DIR
        write_document(directory / "slow.pdf", "Slow PDF")
        write_document(directory / "first.pdf", "First PDF", 32)
        write_document(directory / "second.pdf", "Second PDF", 12)
        (directory / "slow.md").write_text("Slow Markdown", encoding="utf-8")
        (directory / "fast.md").write_text("Fast Markdown", encoding="utf-8")

        def seed(graph):
            graph["activeDoc"] = {"name": "sample_paper.md", "type": "markdown",
                                  "title": "Sample", "url": "/materials/sample_paper.md"}
            graph["annotations"] = [{
                "id": "note1", "page": 1, "docUrl": "/materials/first.pdf",
                "text": "First PDF", "status": "confused", "note": "Saved note",
                "rects": [{"x": 0.05, "y": 0.45, "w": 0.25, "h": 0.055}],
            }]

        self.store.mutate("session_default", seed)
        self.page = self.browser.new_page(viewport={"width": 1600, "height": 960})
        stack.callback(self.page.close)
        self.errors = []
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.page.on("dialog", lambda dialog: (self.errors.append(dialog.message), dialog.dismiss()))
        self.page.set_default_timeout(6000)
        self.page.goto(url)
        self.page.locator("#btn-toggle-reader").click()
        expect(self.page.locator("#paper-content")).not_to_be_empty()

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def select(self, name):
        self.page.select_option("#doc-selector", label=name)

    def test_remote_refresh_keeps_this_reader_open(self):
        page = self.page
        self.select("fast.md")
        expect(page.locator("#save-state")).to_have_text("已保存")
        page.locator("#doc-selector").blur()

        def switch_elsewhere(graph):
            graph["activeDoc"] = dict(name="first.pdf", title="First", type="pdf",
                                      url="/materials/first.pdf", currentPage=6)
            graph["nodes"].append(dict(id="external", kind="question", x=30, y=65))

        self.store.mutate("session_default", switch_elsewhere)
        expect(page.locator('.node[data-id="external"]')).to_have_count(1)
        expect(page.locator("#paper-content")).to_have_text("Fast Markdown")
        expect(page.locator("#doc-selector option:checked")).to_have_text("fast.md")
        self.select("first.pdf")
        expect(page.locator("#pdf-slot-6 canvas")).to_be_in_viewport()

    def test_switching_documents_preserves_each_position(self):
        page = self.page
        for name, target in [("first.pdf", 6), ("second.pdf", 4)]:
            self.select(name)
            expect(page.locator("#pdf-slot-1 canvas")).to_be_in_viewport()
            with page.expect_response(lambda r: "/api/graph?" in r.url and r.request.method == "POST"
                                      and r.request.post_data_json["activeDoc"].get("currentPage") == target):
                page.locator(f"#pdf-slot-{target}").evaluate(
                    "slot => slot.scrollIntoView({block:'start', behavior:'instant'})"
                )
        for name, target in [("first.pdf", 6), ("second.pdf", 4)]:
            self.select(name)
            expect(page.locator(f"#pdf-slot-{target} canvas")).to_be_in_viewport()
            expect(page.locator("#pdf-page-input")).to_have_value(str(target))

    def test_source_jump_waits_for_document_load(self):
        page = self.page
        node = dict(id="q", kind="question", x=20, y=70, question="Why?",
                    source_anchor=dict(doc_name="first.pdf", target_page=6))
        self.store.mutate(None, lambda g: g.update(nodes=[node]))
        page.reload()
        page.locator("#btn-toggle-reader").click()
        held = []
        page.route("**/materials/first.pdf", lambda route: held.append(route), times=1)
        with page.expect_request("**/materials/first.pdf"):
            self.select("first.pdf")
        try:
            page.locator(".node-source-anchor-badge").click()
            # The old fixed delay of 160 ms fired before PDF.js had a document.
            page.wait_for_timeout(350)
        finally:
            for route in held:
                route.continue_()
        expect(page.locator("#pdf-slot-6 canvas")).to_be_in_viewport()
        expect(page.locator("#pdf-page-input")).to_have_value("6")

    def test_stale_document_response_does_not_overwrite_selection(self):
        for old, current, target, expected in [
            ("slow.md", "fast.md", "#paper-content", "Fast Markdown"),
            ("slow.pdf", "second.pdf", "#pdf-slot-1 .textLayer", "Second PDF"),
        ]:
            with self.subTest(current=current):
                held = []
                self.page.route("**/" + old, lambda route: held.append(route))
                with self.page.expect_request("**/" + old):
                    self.select(old)
                self.select(current)
                expect(self.page.locator(target)).to_contain_text(expected)
                self.assertTrue(held)
                for route in held:
                    route.continue_()
                # The obsolete request may finish or be cancelled. Observe the next
                # autosave interval before checking both the screen and disk.
                self.page.wait_for_timeout(750)
                expect(self.page.locator("#doc-selector option:checked")).to_have_text(current)
                expect(self.page.locator(target)).to_contain_text(expected)
                self.assertEqual(self.store.read(None)[1]["activeDoc"]["name"], current)

    def test_reopening_after_hidden_pdf_load_restores_page_and_relative_offset(self):
        page = self.page
        self.select("first.pdf")
        expect(page.locator("#pdf-slot-1 .textLayer")).to_contain_text("First PDF")
        with page.expect_response(lambda r: "/api/graph?" in r.url and r.request.method == "POST"
                                  and r.request.post_data_json["activeDoc"].get("currentPage") == 9):
            page.locator("#pdf-slot-9").evaluate("""slot => {
                slot.scrollIntoView({block: 'start', behavior: 'instant'});
                document.querySelector('#pdf-view-container').scrollTop += slot.offsetHeight * 0.32;
            }""")
        page.set_viewport_size({"width": 1258, "height": 761})
        page.reload()
        # Let PDF.js finish mounting while the reader has no measurable width.
        page.locator("#pdf-slot-32").wait_for(state="attached")
        expect(page.locator("#pdf-view-container")).to_be_hidden()
        with page.expect_response(lambda r: "/api/graph?" in r.url and r.request.method == "POST"):
            page.locator("#btn-toggle-reader").click()
        doc = self.store.read(None)[1]["activeDoc"]
        self.assertEqual(doc["currentPage"], 9)
        self.assertAlmostEqual(doc["pageOffset"], 0.32, delta=0.01)
        expect(page.locator("#pdf-page-input")).to_have_value("9")
        expect(page.locator("#pdf-slot-9 canvas")).to_be_in_viewport()
        dismiss = page.get_by_role("button", name="关闭续读提示")
        dismiss.evaluate("button => button.scrollIntoView({block: 'center', behavior: 'instant'})")
        dismiss.click()
        offset = page.locator("#pdf-slot-9").evaluate("""slot => {
            const view = document.querySelector('#pdf-view-container');
            return (view.getBoundingClientRect().top - slot.getBoundingClientRect().top) / slot.offsetHeight;
        }""")
        self.assertAlmostEqual(offset, 0.32, delta=0.01)

    def test_landscape_figure_before_destination_keeps_pdf_page_aligned(self):
        path = server.MATERIALS_DIR / "mixed.pdf"
        template = PdfReader(io.BytesIO(make_pdf(b"Mixed PDF"))).pages[0]
        pdf = PdfWriter()
        for number in range(1, 21):
            sheet = pdf.add_page(template)
            sheet.mediabox.upper_right = (200, 140 if number == 15 else 280)
        pdf.write(path)
        page = self.page
        page.reload()
        page.locator("#btn-toggle-reader").click()
        self.select(path.name)
        expect(page.locator("#pdf-slot-1 .textLayer")).to_contain_text("Mixed PDF")
        page.fill("#pdf-page-input", "16")
        page.locator("#pdf-page-input").press("Enter")
        expect(page.locator("#pdf-slot-15 .textLayer")).to_contain_text("Mixed PDF")
        expect(page.locator("#pdf-slot-16 canvas")).to_be_in_viewport()
        distance = page.locator("#pdf-slot-16").evaluate("""slot =>
            slot.getBoundingClientRect().top - document.querySelector('#pdf-view-container').getBoundingClientRect().top
        """)
        self.assertAlmostEqual(distance, 0, delta=1)

    def test_page_number_jump_does_not_allocate_intermediate_canvases(self):
        self.select("first.pdf")
        page = self.page
        expect(page.locator("#pdf-slot-1 .textLayer")).to_contain_text("First PDF")
        paints = page.locator("#pdf-continuous-scroll").evaluate_handle("""list => {
            const pages = new Set();
            const observer = new MutationObserver(records => {
              for (const record of records) {
                if (record.target.matches('canvas.pdf-canvas')) {
                  pages.add(Number(record.target.parentElement.dataset.page));
                }
              }
            });
            observer.observe(list, { attributes: true, attributeFilter: ['width'], subtree: true });
            return { pages, observer };
        }""")
        page.fill("#pdf-page-input", "30")
        page.locator("#pdf-page-input").press("Enter")
        expect(page.locator("#pdf-slot-30 .textLayer")).to_contain_text("First PDF")
        rendered = paints.evaluate("p => { p.observer.disconnect(); return [...p.pages]; }")
        self.assertIn(30, rendered)
        self.assertFalse(set(rendered).intersection(range(8, 24)), rendered)

    def test_evict_distant_pages_and_restore_annotated_page(self):
        self.select("first.pdf")
        badge = self.page.locator('#pdf-slot-1 .pdf-ann-badge[data-ann-id="note1"]')
        expect(badge).to_be_visible()

        def jump(n):
            slot = self.page.locator(f"#pdf-slot-{n}")
            slot.evaluate("el => el.scrollIntoView({block:'start', behavior:'instant'})")
            expect(slot.locator(".textLayer")).to_contain_text("First PDF")
            expect(slot.locator("canvas")).to_be_in_viewport()

        for page_num in (5, 9, 13, 17, 21, 25, 29):
            jump(page_num)
        expect(self.page.locator("#pdf-slot-1 .textLayer span")).to_have_count(0)
        expect(self.page.locator("#pdf-slot-1 canvas")).to_be_hidden()
        self.assertLessEqual(self.page.locator("#pdf-continuous-scroll canvas").evaluate_all(
            "nodes => nodes.filter(c => c.width && c.height).length"
        ), 6)
        jump(1)
        expect(badge).to_be_visible()
        badge.click()
        expect(self.page.locator("#bubble-note-input")).to_have_value("Saved note")
        self.page.locator("#bubble-btn-close").click()
        self.select("fast.md")
        expect(self.page.locator("#paper-content")).to_contain_text("Fast Markdown")
        expect(self.page.locator("#pdf-continuous-scroll .textLayer span")).to_have_count(0)

    def test_zoom_relative_to_fit_and_isolated_per_document(self):
        self.select("first.pdf")
        first = self.page.locator("#pdf-slot-1 canvas")
        expect(first).to_be_visible()
        original = first.evaluate("c => c.clientWidth")
        self.page.locator("#pdf-zoom-in").click()
        expect(first).to_be_visible()
        self.assertGreater(first.evaluate("c => c.clientWidth"), original)
        self.assertTrue(self.page.locator("#pdf-view-container").evaluate(
            "el => el.scrollWidth > el.clientWidth && getComputedStyle(el).overflowX === 'auto'"
        ))
        for _ in range(7):
            self.page.locator("#pdf-zoom-out").click()
        expect(self.page.locator("#pdf-zoom-level")).to_have_text("50%")
        self.assertTrue(self.page.locator("#pdf-slot-2").evaluate(
            "el => el.getBoundingClientRect().top >= el.previousElementSibling.getBoundingClientRect().bottom"
        ))
        self.select("second.pdf")
        expect(self.page.locator("#pdf-slot-1 .textLayer")).to_contain_text("Second PDF")
        self.assertAlmostEqual(first.evaluate("c => c.clientWidth"), original, delta=2)

    def test_reopening_reader_does_not_copy_last_document_position(self):
        self.select("first.pdf")
        expect(self.page.locator("#pdf-slot-1 .textLayer")).to_contain_text("First PDF")
        self.page.fill("#pdf-page-input", "6")
        self.page.locator("#pdf-page-input").press("Enter")
        expect(self.page.locator("#pdf-slot-6 canvas")).to_be_in_viewport()

        def reopen():
            self.page.locator("#btn-close-drawer").click()
            self.page.locator("#btn-toggle-reader").click()

        reopen()
        self.select("second.pdf")
        expect(self.page.locator("#pdf-slot-1 .textLayer")).to_contain_text("Second PDF")
        expect(self.page.locator("#pdf-slot-1 canvas")).to_be_in_viewport()
        reopen()
        # Cover delayed smooth-scroll restoration and its debounced save.
        self.page.wait_for_timeout(1400)
        expect(self.page.locator("#pdf-page-input")).to_have_value("1")
        expect(self.page.locator("#pdf-slot-1 canvas")).to_be_in_viewport()
        doc = self.store.read(None)[1]["activeDoc"]
        self.assertEqual(doc["name"], "second.pdf")
        self.assertEqual(doc["currentPage"], 1)
