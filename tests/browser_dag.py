"""End-to-end graph edits with real pointer events and disposable sessions."""
import io
import json
import unittest
from contextlib import ExitStack
from unittest.mock import patch

from playwright.sync_api import expect, sync_playwright

import server
from browser_support import launch_browser, run_app
from session_store import atomic_write_json
from test_evidence import make_pdf


def drag(page, start, end):
    def center(selector):
        box = page.locator(selector).bounding_box()
        return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2

    page.mouse.move(*center(start))
    page.mouse.down()
    page.mouse.move(*center(end), steps=6)
    page.mouse.up()


def saved(response):
    return "/api/graph?" in response.url and response.request.method == "POST"


class BrowserDagTests(unittest.TestCase):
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
        self.page = self.browser.new_page(viewport={"width": 1680, "height": 1000})
        stack.callback(self.page.close)
        self.page.set_default_timeout(6000)
        self.errors = []
        self.page.on("pageerror", lambda e: self.errors.append(str(e)))
        self.page.on("dialog", lambda dialog: (self.errors.append(dialog.message), dialog.dismiss()))

    def open_graph(self, cyclic=False, annotations=None):
        sid, graph, _ = self.store.read(None)
        graph["nodes"] = [
            {"id": name, "kind": "question", "title": name, "question": f"Q-{name}",
             "x": 50 + index * 470, "y": 100} for index, name in enumerate("abcd")
        ]
        graph["edges"] = [
            {"id": key, "source": key[0], "target": key[1], "kind": "solid"}
            for key in (["ab", "bc", "ca"] if cyclic else ["ab", "bc"])
        ]
        graph["activeDoc"] = {"name": "sample_paper.md", "type": "markdown",
                              "url": "/materials/sample_paper.md"}
        if annotations is not None:
            graph["annotations"] = annotations
        atomic_write_json(self.store.directory / f"{sid}.json", graph)
        self.page.goto(self.url)
        expect(self.page.locator(".edge-hitarea")).to_have_count(len(graph["edges"]))

    def open_reader(self):
        (server.MATERIALS_DIR / "paper.pdf").write_bytes(make_pdf(b"QUOTED_FACT"))
        self.open_graph(annotations=[{
            "id": "ann1", "docUrl": "/materials/paper.pdf", "page": 1,
            "text": "QUOTED_FACT", "note": "WHY_QUESTION", "status": "confused",
            "rects": [{"x": 0.1, "y": 0.25, "w": 0.1, "h": 0.05}],
        }])
        self.page.locator("#btn-toggle-reader").click()
        self.page.select_option("#doc-selector", label="paper.pdf")
        expect(self.page.locator("#pdf-slot-1 .textLayer")).to_contain_text("QUOTED_FACT")
        self.prompts = []

        def respond(req, timeout):
            self.prompts.append(json.loads(req.data)["messages"][-1]["content"])
            answer = {"choices": [{"message": {"content": f"reply-{len(self.prompts)}"}}]}
            return io.BytesIO(json.dumps(answer).encode())

        mock = patch.object(server, "open_model", respond)
        mock.start()
        self.addCleanup(mock.stop)

    def test_neighborhood_parent_is_explicit_and_removable(self):
        self.open_reader()
        page = self.page
        select = page.locator("#inquiry-parent-select")
        page.locator("#btn-neighborhood-probe").click()
        expect(select).to_have_value("")
        page.locator("#btn-submit-inquiry").click()
        expect(page.locator("#nodes-container")).to_contain_text("reply-1")
        self.assertNotIn("Q-a", self.prompts[0])
        self.assertIn("QUOTED_FACT", self.prompts[0])
        self.assertEqual(self.edges(), [("a", "b"), ("b", "c")])

        # The chapter and toolbar entry points share the parent picker.
        page.evaluate("window.openNeighborhoodInquiry(1, 'Chapter')")
        expect(select).to_have_value(self.store.read(None)[1]["nodes"][-1]["id"])
        select.select_option(value="")
        page.locator("#btn-submit-inquiry").click()
        expect(page.locator("#nodes-container")).to_contain_text("reply-2")
        self.assertNotIn("reply-1", self.prompts[1])

        page.evaluate("window.openNeighborhoodInquiry(1, 'Chapter')")
        select.select_option(value="b")
        page.locator("#btn-submit-inquiry").click()
        expect(page.locator("#nodes-container")).to_contain_text("reply-3")
        self.assertIn("Q-a", self.prompts[2])
        self.assertIn("Q-b", self.prompts[2])
        self.assertNotIn("Q-c", self.prompts[2])
        self.assertEqual(self.edges()[-1][0], "b")

        page.locator("#btn-open-inquiry").click()
        expect(select).to_be_hidden()
        page.locator("#inquiry-question-input").fill("Concept follow-up")
        page.locator("#btn-submit-inquiry").click()
        expect(page.locator("#nodes-container")).to_contain_text("reply-4")
        self.assertIn("reply-3", self.prompts[3])
        self.assertFalse(self.errors, self.errors)

    def test_annotation_question_preserves_quote_and_note_after_reload(self):
        self.open_reader()
        page = self.page
        page.locator("#btn-reader-annotations").click()
        page.locator(".btn-card-canvas").click()
        expect(page.locator("#node-edit-question")).to_have_value("WHY_QUESTION")
        expect(page.locator("#inspector-content")).to_contain_text("QUOTED_FACT")
        with page.expect_response(saved):
            page.locator("#node-edit-question").fill("Edited question")
        page.reload()
        page.locator(".node .node-title").last.click()
        page.locator("#btn-trigger-generate").click()
        expect(page.locator("#nodes-container")).to_contain_text("reply-1")
        self.assertIn("QUOTED_FACT", self.prompts[0])
        self.assertIn("WHY_QUESTION", self.prompts[0])
        self.assertIn("Edited question", self.prompts[0])
        self.assertIn("paper.pdf (P.1)", self.prompts[0])
        self.assertNotIn("Q-a", self.prompts[0])
        page.locator(".node-source-anchor-badge").click()
        expect(page.locator("#pdf-slot-1 .textLayer")).to_be_visible()
        self.assertFalse(self.errors, self.errors)

    def edges(self):
        return [(e["source"], e["target"]) for e in self.store.read(None)[1]["edges"]]

    def test_undo_preserves_new_followup_and_restores_evidence_order(self):
        self.open_graph()
        page = self.page
        with page.expect_response(saved):
            drag(page, '.port.out[data-node="a"]', '.port.in[data-node="c"]')
        page.locator('.port.in[data-node="c"]').click()
        with page.expect_response(saved):
            page.locator("#btn-popover-cut-all").click()
        self.assertEqual(self.edges(), [("a", "b")])

        page.locator('.node[data-id="b"] .node-title').click()
        page.locator("#btn-open-inquiry").click()
        page.locator("#inquiry-question-input").fill("Keep my follow-up")
        page.locator("#inquiry-auto-ask").uncheck()
        with page.expect_response(saved):
            page.locator("#btn-submit-inquiry").click()
        followup = self.store.read(None)[1]["nodes"][-1]["id"]
        self.assertEqual(self.edges(), [("a", "b"), ("b", followup)])
        with page.expect_response(saved):
            page.keyboard.press("Control+z")
        self.assertEqual(self.edges(), [("a", "b"), ("b", "c"), ("a", "c"), ("b", followup)])
        with page.expect_response(saved):
            page.keyboard.press("Control+z")
        self.assertEqual(self.edges(), [("a", "b"), ("b", "c"), ("b", followup)])
        self.assertFalse(self.errors, self.errors)

    def test_connect_rewire_cut_undo_and_layout(self):
        self.open_graph()
        page = self.page
        for start, port, target, reason in [
            ("c", "out", "a", "循环"), ("a", "out", "b", "已存在"),
            ("c", "in", "a", "循环"), ("b", "in", "a", "自身"),
        ]:
            drag(page, f'.port.{port}[data-node="{start}"]', f'.port.in[data-node="{target}"]')
            expect(page.locator("#axiom-toast")).to_contain_text(reason)
            self.assertEqual(self.edges(), [("a", "b"), ("b", "c")])
            expect(page.locator(".edge-hitarea")).to_have_count(2)

        with page.expect_response(saved) as response:
            drag(page, '.port.in[data-node="c"]', '.port.in[data-node="d"]')
        self.assertTrue(response.value.ok)
        self.assertEqual(self.edges(), [("a", "b"), ("b", "d")])
        with page.expect_response(saved):
            page.keyboard.press("Control+z")
        self.assertEqual(self.edges(), [("a", "b"), ("b", "c")])

        # A horizontal SVG path has a zero-height bounding box. Click the actual stroke.
        point = page.locator('.edge-hitarea[data-edge-id="ab"]').evaluate("""path => {
            const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM());
            return [p.x, p.y];
        }""")
        with page.expect_response(saved):
            page.mouse.click(*point)
        self.assertEqual(self.edges(), [("b", "c")])
        with page.expect_response(saved):
            page.keyboard.press("Control+z")
        self.assertEqual(self.edges(), [("a", "b"), ("b", "c")])

        with page.expect_response(saved):
            page.keyboard.down("Shift")
            drag(page, '.port.out[data-node="d"]', '.port.in[data-node="a"]')
            page.keyboard.up("Shift")
        self.assertEqual(self.store.read(None)[1]["edges"][-1]["kind"], "dashed")
        with page.expect_response(saved):
            page.locator("#btn-auto-layout").click()
        expect(page.locator(".node.smooth-moving")).to_have_count(0)
        page.reload()
        expect(page.locator(".edge-hitarea")).to_have_count(3)
        xs = [page.locator(f'.node[data-id="{n}"]').bounding_box()["x"] for n in "dabc"]
        self.assertTrue(all(x < y for x, y in zip(xs, xs[1:])))
        with page.expect_response(saved):
            page.locator("#btn-add-question").click()
        expect(page.locator("#nodes-container .node")).to_have_count(5)
        self.assertFalse(self.errors, self.errors)

    def test_legacy_graph_offers_manual_repair(self):
        self.open_graph(cyclic=True)
        page = self.page
        page.locator('.node[data-id="a"] .node-title').click()
        expect(page.locator("#inspector-content")).to_contain_text("循环依赖")
        expect(page.locator("#btn-trigger-generate")).to_have_count(0)
        self.assertEqual(len(self.edges()), 3)
        with page.expect_response(saved) as response:
            page.locator("#inspector-content button").click()
        self.assertTrue(response.value.ok)
        self.assertEqual(len(self.edges()), 2)
        expect(page.locator("#btn-trigger-generate")).to_be_visible()
        self.assertFalse(self.errors, self.errors)
