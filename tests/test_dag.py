"""Server-side graph invariants. No write is allowed to discard user records."""
from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from answer_history import inputs_by_node, invalidate_answers
from graph_validation import generation_context, generation_inputs, validate_graph, validate_records
from session_store import SessionStore, atomic_write_json


def chain(count):
    nodes = [{"id": str(i)} for i in range(count)]
    edges = [{"id": f"e{i}", "source": str(i - 1), "target": str(i)}
             for i in range(1, count)]
    return {"nodes": nodes, "edges": edges}


class GraphValidationTests(unittest.TestCase):
    def test_context_tracks_indirect_dependencies_and_parent_order_only(self):
        graph = chain(5)
        graph["nodes"][0].update(kind="material", excerpt="old")
        graph["nodes"][1].update(response="answer", source_anchor={"excerpt": "source"})
        graph["edges"].append({"id": "ref", "source": "0", "target": "3", "kind": "dashed"})
        snapshot = generation_context(graph, "3")
        self.assertEqual([row[0]["id"] for row in json.loads(snapshot)], ["0", "1", "2", "3"])
        graph["nodes"][0].update(x=99, width=640, isWrap=True, ocrDraft="unaccepted")
        graph["nodes"][3].update(response="new output", status="done")
        graph["nodes"][4]["question"] = "unrelated"
        graph["nodes"].reverse()
        self.assertEqual(snapshot, generation_context(graph, "3"))
        graph["nodes"].reverse()
        for change in [
            lambda g: g["nodes"][0].update(excerpt="new"),
            lambda g: g["nodes"][0].update(ocrStatus="manual"),
            lambda g: g["nodes"][0].update(ocrModel="vision"),
            lambda g: g["nodes"][0].update(ocrSource={"doc_name": "paper.pdf", "target_page": 1}),
            lambda g: g["nodes"][1].update(response="new"),
            lambda g: g["nodes"][1]["source_anchor"].update(excerpt="new"),
            lambda g: g["nodes"][3].update(question="new"),
            lambda g: g["edges"].pop(1),
            lambda g: g["edges"].reverse(),
            lambda g: g["edges"][-1].update(kind="solid"),
        ]:
            other = deepcopy(graph)
            change(other)
            self.assertNotEqual(snapshot, generation_context(other, "3"))
        with self.assertRaises(ValueError):
            generation_context(graph, "unknown")

    def test_image_and_provenance_changes_invalidate_dependent_answers(self):
        graph = chain(2)
        graph["nodes"][0].update(kind="material", excerpt="SAMPLE")
        graph["nodes"][1].update(kind="question", response="Old answer", status="done")
        original = generation_context(graph, "1")
        for fields in [
            {"imageUrl": "data:image/png;base64,YQ=="},
            {"excerpt_origin": {"kind": "answer", "node_id": "source"}},
        ]:
            changed = deepcopy(graph)
            changed["nodes"][0].update(fields)
            snapshot = generation_context(changed, "1")
            self.assertNotEqual(snapshot, original)
            self.assertNotIn("data:image", snapshot)
            self.assertEqual(generation_inputs(changed["nodes"][0])["hasImage"], "imageUrl" in fields)
            self.assertEqual(invalidate_answers(inputs_by_node(graph), changed)["stale"], ["1"])
            self.assertEqual(changed["nodes"][1]["status"], "stale")

    def test_invalid_excerpt_origin(self):
        graph = chain(1)
        for value in ["answer", {}, {"kind": "answer"}, {"kind": "paper", "node_id": "1"}]:
            graph["nodes"][0]["excerpt_origin"] = value
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_records(graph)

    def test_empty_and_legacy_payloads(self):
        validate_graph(chain(0))
        graph = chain(3)
        graph["nodes"][0].update(kind="custom", payload={"name": "旧记录"})
        graph["edges"].append({"id": "r", "source": "0", "target": "2", "kind": "dashed"})
        before = deepcopy(graph)
        validate_graph(graph)
        self.assertEqual(graph, before)

    def test_missing_or_ambiguous_ids(self):
        for value in (None, 1, {}, [], "", "   "):
            for collection in ("nodes", "edges"):
                with self.subTest(collection=collection, value=value):
                    graph = chain(3)
                    graph[collection][0]["id"] = value
                    with self.assertRaises(ValueError):
                        validate_graph(graph)
        for collection in ("nodes", "edges"):
            graph = chain(3)
            graph[collection][1]["id"] = graph[collection][0]["id"]
            with self.assertRaisesRegex(ValueError, "重复"):
                validate_graph(graph)

    def test_incomplete_graph_and_edges(self):
        for invalid in (None, {}, [], {"nodes": []}, {"edges": []},
                        {"nodes": {}, "edges": []}, {"nodes": [None], "edges": []}):
            with self.assertRaises(ValueError):
                validate_graph(invalid)
        for edge in (None, {}, {"id": "bad"}, {"id": "bad", "source": [], "target": "1"},
                     {"id": "bad", "source": "0", "target": "missing"},
                     {"id": "bad", "source": "0", "target": "0"},
                     {"id": "bad", "source": "0", "target": "1", "kind": "dashed"}):
            graph = chain(2)
            graph["edges"].append(edge)
            with self.subTest(edge=edge), self.assertRaises(ValueError):
                validate_graph(graph)

    def test_deep_chain_and_dashed_back_edge(self):
        graph = chain(20_000)
        graph["edges"].reverse()
        validate_graph(graph)
        self.assertEqual(len(json.loads(generation_context(graph, "19999"))), 20_000)
        graph["edges"].append({"id": "back", "source": "19999", "target": "0", "kind": "dashed"})
        with self.assertRaisesRegex(ValueError, "循环"):
            validate_graph(graph)

    def test_records_allow_repairable_edges_and_legacy_notes(self):
        graph = chain(2)
        graph["annotations"] = [{"id": "n", "text": "Old note", "page": 2}]
        graph["edges"].append({"id": "orphan", "source": "0", "target": "removed"})
        validate_records(graph)
        with self.assertRaisesRegex(ValueError, "端点"):
            validate_graph(graph)
        graph["edges"].pop()
        validate_graph(graph)

    def test_unrenderable_records_are_rejected_without_mutating_input(self):
        for group in ("nodes", "edges", "annotations"):
            for bad in (None, {}, ["row"], [None], [{"id": "x"}, {"id": "x"}]):
                graph = {**chain(2), group: bad}
                before = deepcopy(graph)
                with self.subTest(group=group, bad=bad), self.assertRaises(ValueError):
                    validate_records(graph)
                self.assertEqual(graph, before)
        for bad in ({"x": False}, {"y": float("inf")}, {"width": float("nan")},
                    {"title": {}}, {"source_anchor": []}, {"source_anchor": {"excerpt": []}},
                    {"ocrModel": {}}, {"ocrSource": []}, {"ocrDraft": 1},
                    {"ocrSource": {"doc_name": "paper.pdf", "target_page": False}}):
            with self.subTest(node=bad), self.assertRaises(ValueError):
                validate_records({"nodes": [{"id": "q", **bad}], "edges": []})
        for bad in ({"text": 42}, {"note": {}}, {"rects": None}, {"rects": [None]},
                    {"rects": [{"x": 1}]}, {"page": True}, {"page": -1}):
            with self.subTest(annotation=bad), self.assertRaises(ValueError):
                validate_records({**chain(1), "annotations": [{"id": "n", **bad}]})

    def test_legacy_cycle_can_be_read_and_repaired_without_data_loss(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = SessionStore(root)
            store.initialize()
            sid, _, _ = store.read(None)
            path = root / f"{sid}.json"
            old = chain(3)
            old["edges"].append({"id": "bad", "source": "2", "target": "1"})
            atomic_write_json(path, old)
            original = path.read_bytes()
            _, graph, version = store.read(sid)
            with self.assertRaises(ValueError):
                store.save(sid, graph, version["revision"])
            self.assertEqual(path.read_bytes(), original)
            graph["edges"].pop()
            store.save(sid, graph, version["revision"])
            self.assertEqual(store.read(sid)[1]["nodes"], old["nodes"])
            self.assertEqual(store.read(sid)[1]["edges"], old["edges"][:-1])
