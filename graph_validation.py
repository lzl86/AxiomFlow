"""Validate graph topology before persisting a change. Never rewrite legacy data."""

import json
from graphlib import CycleError, TopologicalSorter
from sys import float_info
from urllib.parse import unquote

from evidence import validate_material_name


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


def _check_material_url(url):
    if not url:
        return
    if not url.startswith("/materials/") or "?" in url or "#" in url:
        raise ValueError("文献必须指向本地资料库")
    validate_material_name(unquote(url[len("/materials/"):], errors="strict"))


def validate_records(graph):
    """Check renderable data on read, allowing legacy topology to be repaired."""
    if not isinstance(graph, dict):
        raise ValueError("图谱必须是对象")
    _check_text(graph, ("project",))
    positions = graph.get("readingPositions", {})
    if not isinstance(positions, dict):
        raise ValueError("文献阅读进度必须按地址登记")
    for url, position in positions.items():
        if not url or not isinstance(position, dict) or position.get("url") != url:
            raise ValueError("文献阅读进度与地址不符")
    docs = list(positions.values())
    if graph.get("activeDoc") is not None:
        docs.append(graph["activeDoc"])
    for doc in docs:
        if not isinstance(doc, dict):
            raise ValueError("当前阅读文献必须是对象")
        _check_text(doc, ("name", "url", "title", "type", "drawerWidth", "doc_sha256"))
        _check_material_url(doc.get("url"))
        if "currentPage" in doc and (type(doc["currentPage"]) is not int or doc["currentPage"] < 1):
            raise ValueError("阅读页码必须是正整数")
        for key in ("scrollTop", "userScale", "zoomRatio", "pageOffset"):
            if doc.get(key) is not None and not _is_number(doc[key]):
                raise ValueError("阅读进度和缩放必须是有限数值")
    _check_records(graph.get("nodes"), "节点")
    _check_records(graph.get("edges"), "连线")
    _check_records(graph.get("annotations", []), "批注")

    for node in graph["nodes"]:
        _check_text(node, ("kind", "title", "question", "response", "status", "excerpt",
                           "content", "citation", "code", "language", "location", "notes",
                           "stack", "disassembly", "imageUrl", "tracer", "annotation_note",
                           "ocrStatus", "ocrModel", "ocrDraft", "ocrDraftModel"))
        source = node.get("ocrSource")
        if source is not None:
            if not isinstance(source, dict) or not isinstance(source.get("doc_name"), str):
                raise ValueError("切片出处必须包含文档名")
            _check_text(source, ("doc_sha256",))
            if type(source.get("target_page")) is not int or source["target_page"] < 1:
                raise ValueError("切片页码必须是正整数")
        for key in ("x", "y", "width"):
            if key in node and not _is_number(node[key]):
                raise ValueError(f"节点 {key} 必须是有限数值")
        anchor = node.get("source_anchor")
        if anchor is not None:
            if not isinstance(anchor, dict):
                raise ValueError("文献锚点必须是对象")
            _check_text(anchor, ("doc_name", "excerpt", "chapterTitle", "doc_sha256"))
        ref = node.get("annotation_ref")
        if ref is not None:
            if not isinstance(ref, dict):
                raise ValueError("批注出处必须是对象")
            _check_text(ref, ("id", "doc_name", "doc_sha256"))
        origin = node.get("excerpt_origin")
        if origin is not None:
            if not isinstance(origin, dict) or origin.get("kind") not in ("answer", "ocr", "canvas"):
                raise ValueError("画布摘录必须标记来源类型")
            if not isinstance(origin.get("node_id"), str) or not origin["node_id"].strip():
                raise ValueError("画布摘录必须标记来源节点")

    for edge in graph["edges"]:
        _check_text(edge, ("source", "target", "kind"))

    for ann in graph.get("annotations", []):
        # Some older notes predate docUrl and may have no highlight geometry.
        _check_text(ann, ("docUrl", "docTitle", "text", "note", "status", "doc_sha256"))
        _check_material_url(ann.get("docUrl"))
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
    "source_anchor", "annotation_note", "annotation_ref", "ocrStatus", "ocrModel", "ocrSource",
    "excerpt_origin",
)


def generation_inputs(node):
    """Keep image presence for slice classification, without duplicating image bytes."""
    inputs = {field: node[field] for field in GENERATION_FIELDS if field in node}
    if node.get("kind") == "material":
        inputs["hasImage"] = bool(node.get("imageUrl"))
    return inputs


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
            node = nodes[key]
            inputs = generation_inputs(node)
            if key != node_id:
                inputs.update((field, node[field]) for field in ("response", "status") if field in node)
            snapshot.append([inputs, incoming[key]])
        elif edge[0] not in visited:
            visited.add(edge[0])
            stack.append((edge[0], iter(incoming[edge[0]])))
    return json.dumps(snapshot, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
