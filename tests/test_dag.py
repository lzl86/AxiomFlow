"""Server-side graph invariants. No write is allowed to discard user records."""
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from graph_validation import validate_graph
from session_store import SessionStore, atomic_write_json


def chain(count):
    nodes = [{"id": str(i)} for i in range(count)]
    edges = [{"id": f"e{i}", "source": str(i - 1), "target": str(i)}
             for i in range(1, count)]
    return {"nodes": nodes, "edges": edges}


class GraphValidationTests(unittest.TestCase):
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
        graph["edges"].append({"id": "back", "source": "19999", "target": "0", "kind": "dashed"})
        with self.assertRaisesRegex(ValueError, "循环"):
            validate_graph(graph)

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
