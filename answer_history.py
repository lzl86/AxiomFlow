"""Preserve previous answers for inspection without reusing invalidated evidence."""

from collections import defaultdict, deque

from graph_validation import generation_inputs


def inputs_by_node(graph):
    """Project the fields relevant to a prompt, preserving incoming edge order."""
    incoming = defaultdict(list)
    for edge in graph["edges"]:
        incoming[edge.get("target")].append((edge.get("source"), edge.get("kind") or "solid"))
    return {
        node["id"]: (
            (generation_inputs(node), incoming[node["id"]]),
            (node.get("response"), node.get("status")),
        )
        for node in graph["nodes"]
    }


def invalidate_answers(before, graph, completed=None):
    """One downstream walk even if many inputs changed in the same save.

    An answer is stale when its question, evidence or upstream answers change.
    Layout edits and updates in disconnected components do not count.
    """
    after = inputs_by_node(graph)
    downstream = defaultdict(list)
    for edge in graph["edges"]:
        downstream[edge["source"]].append(edge["target"])

    invalid = set()
    for key, (inputs, output) in after.items():
        if key not in before:
            continue
        old_inputs, old_output = before[key]
        if inputs != old_inputs:
            invalid.add(key)
        if output != old_output:
            invalid.update(downstream[key])
        # Do not repeatedly invalidate a fresh descendant that was generated
        # while an unchanged stale ancestor was intentionally skipped.
        if (old_output[1] == "stale" and output[0] == old_output[0]
                and output[1] not in ("stale", "pending")):
            invalid.add(key)

    queue = deque(invalid)
    while queue:
        for child in downstream[queue.popleft()]:
            if child not in invalid:
                invalid.add(child)
                queue.append(child)

    changed = []
    cleared = []
    for node in graph["nodes"]:
        key = node["id"]
        if (key in invalid or key == completed) and "compiledContext" in node:
            del node["compiledContext"]
            cleared.append(key)
        if (key in invalid and key != completed and node.get("response")
                and node.get("status") not in ("pending", "stale")):
            node["status"] = "stale"
            changed.append(key)
    return {"stale": changed, "clearedContexts": cleared}
