"""Validate graph topology before persisting a change. Never rewrite legacy data."""

from graphlib import CycleError, TopologicalSorter


def _identifier(item, label):
    value = item.get("id") if isinstance(item, dict) else None
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} ID 必须是非空字符串")
    return value


def validate_graph(graph):
    """Raise ValueError on malformed topology, including cycles through references."""
    if not isinstance(graph, dict) or not all(
        isinstance(graph.get(key), list) for key in ("nodes", "edges")
    ):
        raise ValueError("图谱必须包含 nodes 和 edges 数组")

    nodes = set()
    for node in graph["nodes"]:
        node_id = _identifier(node, "节点")
        if node_id in nodes:
            raise ValueError("节点 ID 重复")
        nodes.add(node_id)

    edge_ids = set()
    pairs = set()
    order = TopologicalSorter()
    for edge in graph["edges"]:
        edge_id = _identifier(edge, "连线")
        if edge_id in edge_ids:
            raise ValueError("连线 ID 重复")
        edge_ids.add(edge_id)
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
