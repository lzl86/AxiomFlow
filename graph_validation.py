"""Validate graph topology before persisting a change. Never rewrite legacy data."""

import json
from graphlib import CycleError, TopologicalSorter
from sys import float_info


def _check_records(records, label):
    if not isinstance(records, list):
        raise ValueError(f"{label}必须为数组")
    seen = set()
    for item in records:
        value = item.get("id") if isinstance(item, dict) else None
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"{label} ID 必须是非空字符串")
        if value in seen:
            raise ValueError(f"{label} ID 重复")
        seen.add(value)


def _check_text(record, fields):
    for key in fields:
        if record.get(key) is not None and not isinstance(record[key], str):
            raise ValueError(f"字段 {key} 必须为文本")


def _is_number(value):
    return type(value) in (int, float) and -float_info.max <= value <= float_info.max


def validate_records(graph):
    """Check renderable data on read, allowing legacy topology to be repaired."""
    if not isinstance(graph, dict):
        raise ValueError("图谱必须是对象")
    _check_records(graph.get("nodes"), "节点")
    _check_records(graph.get("edges"), "连线")
    _check_records(graph.get("annotations", []), "批注")

    for node in graph["nodes"]:
        _check_text(node, ("kind", "title", "question", "response", "status", "excerpt",
                           "content", "citation", "code", "language", "location", "notes",
                           "stack", "disassembly", "imageUrl", "tracer", "annotation_note"))
        for key in ("x", "y", "width"):
            if key in node and not _is_number(node[key]):
                raise ValueError(f"节点 {key} 必须是有限数值")
        anchor = node.get("source_anchor")
        if anchor is not None:
            if not isinstance(anchor, dict):
                raise ValueError("文献锚点必须是对象")
            _check_text(anchor, ("doc_name", "excerpt", "chapterTitle"))
        ref = node.get("annotation_ref")
        if ref is not None:
            if not isinstance(ref, dict):
                raise ValueError("批注出处必须是对象")
            _check_text(ref, ("id", "doc_name"))

    for edge in graph["edges"]:
        _check_text(edge, ("source", "target", "kind"))

    for ann in graph.get("annotations", []):
        # Some older notes predate docUrl and may have no highlight geometry.
        _check_text(ann, ("docUrl", "docTitle", "text", "note", "status"))
        if "page" in ann and (type(ann["page"]) is not int or ann["page"] < 1):
            raise ValueError("批注页码必须是正整数")
        rects = ann.get("rects", [])
        if not isinstance(rects, list) or any(
            not isinstance(rect, dict) or not all(_is_number(rect.get(k)) for k in ("x", "y", "w", "h"))
            for rect in rects
        ):
            raise ValueError("批注矩形必须包含有效的 x、y、w、h")


def validate_graph(graph):
    """Raise ValueError on malformed topology, including cycles through references."""
    validate_records(graph)
    nodes = {node["id"] for node in graph["nodes"]}

    pairs = set()
    order = TopologicalSorter()
    for edge in graph["edges"]:
        source, target = edge.get("source"), edge.get("target")
        if not all(isinstance(key, str) and key in nodes for key in (source, target)):
            raise ValueError("连线端点不存在")
        if source == target:
            raise ValueError("节点不能连接自身")
        if (source, target) in pairs:
            raise ValueError("相同方向的连线已存在")
        pairs.add((source, target))
        order.add(target, source)

    try:
        order.prepare()
    except CycleError as exc:
        raise ValueError("图谱包含循环依赖，请先剪断环中的连线") from exc


# Keep in sync with GENERATION_FIELDS in public/dag.js. The target's previous
# answer is an output conflict, checked separately by the caller.
GENERATION_FIELDS = (
    "id", "kind", "title", "question", "excerpt", "content", "citation", "code",
    "language", "location", "registers", "disassembly", "stack", "notes",
    "source_anchor", "annotation_note", "annotation_ref",
)


def generation_context(graph, node_id):
    """Snapshot reachable inputs in compiler order, ignoring layout and unrelated nodes."""
    validate_graph(graph)
    nodes = {node["id"]: node for node in graph["nodes"]}
    if node_id not in nodes:
        raise ValueError("所选节点不存在")
    incoming = {key: [] for key in nodes}
    for edge in graph["edges"]:
        incoming[edge["target"]].append([edge["source"], edge.get("kind") or "solid"])

    snapshot = []
    visited = {node_id}
    stack = [(node_id, iter(incoming[node_id]))]
    while stack:
        key, parents = stack[-1]
        edge = next(parents, None)
        if edge is None:
            stack.pop()
            fields = GENERATION_FIELDS if key == node_id else GENERATION_FIELDS + ("response", "status")
            node = nodes[key]
            snapshot.append([{field: node[field] for field in fields if field in node}, incoming[key]])
        elif edge[0] not in visited:
            visited.add(edge[0])
            stack.append((edge[0], iter(incoming[edge[0]])))
    return json.dumps(snapshot, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
