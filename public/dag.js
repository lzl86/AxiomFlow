// Keep topology checks in sync with graph_validation.py. Never repair on read.
export class DagError extends Error {
  constructor(message, edge = null) {
    super(message);
    this.edge = edge;
  }
}

function identifier(item, label) {
  if (typeof item?.id !== 'string' || !item.id.trim()) {
    throw new DagError(`${label} ID 必须是非空字符串`);
  }
  return item.id;
}

/** Index edges in insertion order and compute a stable topological order in O(V + E). */
export function buildDag(nodes, edges) {
  if (!Array.isArray(nodes) || !Array.isArray(edges)) {
    throw new DagError('图谱必须包含 nodes 和 edges 数组');
  }
  const nodesById = new Map();
  const incoming = new Map();
  const outgoing = new Map();
  for (const node of nodes) {
    const id = identifier(node, '节点');
    if (nodesById.has(id)) throw new DagError('节点 ID 重复');
    nodesById.set(id, node);
    incoming.set(id, []);
    outgoing.set(id, []);
  }

  const edgeIds = new Set();
  for (const edge of edges) {
    const id = identifier(edge, '连线');
    if (edgeIds.has(id)) throw new DagError('连线 ID 重复');
    edgeIds.add(id);
    const { source, target } = edge;
    if (!nodesById.has(source) || !nodesById.has(target)) {
      throw new DagError('连线端点不存在', edge);
    }
    if (source === target) throw new DagError('节点不能连接自身', edge);
    incoming.get(target).push(edge);
    outgoing.get(source).push(edge);
  }

  const order = [];
  const remaining = new Map();
  for (const [id, parents] of incoming) {
    const seen = new Set();
    for (const edge of parents) {
      if (seen.has(edge.source)) throw new DagError('相同方向的连线已存在', edge);
      seen.add(edge.source);
    }
    if (!parents.length) order.push(id);
    else remaining.set(id, parents.length);
  }
  for (let i = 0; i < order.length; i++) {
    for (const { target } of outgoing.get(order[i])) {
      const count = remaining.get(target) - 1;
      if (count) remaining.set(target, count);
      else {
        remaining.delete(target);
        order.push(target);
      }
    }
  }

  if (remaining.size) {
    // A blocked vertex may be downstream of a cycle. Walk back to an actual cycle edge.
    const seen = new Set();
    let id = remaining.keys().next().value;
    let edge;
    do {
      seen.add(id);
      edge = incoming.get(id).find(e => remaining.has(e.source));
      id = edge.source;
    } while (!seen.has(id));
    throw new DagError('图谱包含循环依赖', edge);
  }
  return { nodesById, incoming, outgoing, order };
}

/**
 * 拓扑后序 DFS 遍历所有连入节点的上游祖先
 */
function traverseAncestors(startId, { nodesById, incoming }) {
  if (!nodesById.has(startId)) throw new DagError('所选节点不存在');
  const ordered = [];
  const visited = new Set([startId]);
  const visitedEdgeIds = new Set();
  // 显式栈保留原 DFS 的入边顺序，深链不占用 JS 调用栈。
  const stack = [{ id: startId, next: 0 }];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    const edge = incoming.get(frame.id)[frame.next++];
    if (!edge) {
      ordered.push(nodesById.get(frame.id));
      stack.pop();
      continue;
    }
    visitedEdgeIds.add(edge.id);
    if (!visited.has(edge.source)) {
      visited.add(edge.source);
      stack.push({ id: edge.source, next: 0 });
    }
  }
  return { ordered, visitedEdgeIds };
}

export function walkUpAncestors(startId, nodes, edges) {
  return traverseAncestors(startId, buildDag(nodes, edges));
}

// Keep the field list and traversal in sync with graph_validation.generation_context.
const GENERATION_FIELDS = [
  'id', 'kind', 'title', 'question', 'excerpt', 'content', 'citation', 'code',
  'language', 'location', 'registers', 'disassembly', 'stack', 'notes',
  'source_anchor', 'annotation_note', 'annotation_ref', 'ocrStatus', 'ocrModel', 'ocrSource',
  'excerpt_origin'
];

function sortedValue(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sortedValue);
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedValue(value[key])]));
}

export function generationInputs(node) {
  const inputs = {};
  for (const key of GENERATION_FIELDS) {
    if (Object.hasOwn(node, key)) inputs[key] = sortedValue(node[key]);
  }
  // isSlice() consults image presence. Never include the image bytes here.
  if (node.kind === 'material') inputs.hasImage = Boolean(node.imageUrl);
  return inputs;
}

export function generationContext(graph, nodeId) {
  const dag = buildDag(graph.nodes, graph.edges);
  const { ordered } = traverseAncestors(nodeId, dag);
  const snapshot = ordered.map(node => {
    const inputs = generationInputs(node);
    if (node.id !== nodeId) {
      inputs.response = node.response;
      inputs.status = node.status;
    }
    return [inputs, dag.incoming.get(node.id).map(e => [e.source, e.kind || 'solid'])];
  });
  return JSON.stringify(snapshot);
}

/** Return a proposed edge list. Rejected drops leave the graph and undo stack intact. */
export function planConnection(nodes, edges, candidate, previous = null) {
  const next = edges.slice();
  if (previous) {
    const index = next.indexOf(previous);
    if (index === -1) throw new DagError('原连线已变更，请重新拖拽');
    next[index] = candidate;
  } else {
    next.push(candidate);
  }
  buildDag(nodes, next);
  return next;
}

// Allow inspection of legacy cycles while the user chooses which edge to remove.
export function focusedNodeIds(startId, edges) {
  const result = new Set([startId]);
  for (const [from, to] of [['source', 'target'], ['target', 'source']]) {
    const neighbors = new Map();
    for (const edge of edges) {
      if (!neighbors.has(edge[from])) neighbors.set(edge[from], []);
      neighbors.get(edge[from]).push(edge[to]);
    }
    // Each direction needs its own visited set to avoid following sibling branches.
    const visited = new Set([startId]);
    for (const id of visited) {
      for (const other of neighbors.get(id) || []) visited.add(other);
      result.add(id);
    }
  }
  return result;
}
