"""End-to-end graph edits with real pointer events and disposable sessions."""
import unittest

from playwright.sync_api import expect, sync_playwright

from browser_support import launch_browser, run_app
from session_store import atomic_write_json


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
    def setUp(self):
        self.url, httpd = self.enterContext(run_app())
        self.store = httpd.sessions
        pw = self.enterContext(sync_playwright())
        browser = launch_browser(pw)
        self.addCleanup(browser.close)
        self.page = browser.new_page(viewport={"width": 1680, "height": 1000})
        self.page.set_default_timeout(6000)
        self.errors = []
        self.page.on("pageerror", lambda e: self.errors.append(str(e)))
        self.page.on("dialog", lambda dialog: (self.errors.append(dialog.message), dialog.dismiss()))

    def open_graph(self, cyclic=False):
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
        atomic_write_json(self.store.directory / f"{sid}.json", graph)
        self.page.goto(self.url)
        expect(self.page.locator(".edge-hitarea")).to_have_count(len(graph["edges"]))

    def edges(self):
        return [(e["source"], e["target"]) for e in self.store.read(None)[1]["edges"]]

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
