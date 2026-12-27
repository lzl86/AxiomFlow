// A graph snapshot and its ETag always travel together. Never reuse an ETag
// across sessions, even when the server's default session changes in another tab.
import { buildDag, generationContext, generationInputs } from './dag.js';

export async function requestJson(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok || data.ok === false) {
    const error = new Error(data.error || `请求失败（${response.status}）`);
    error.status = response.status;
    throw error;
  }
  return data;
}

const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

function mergeValue(base, local, remote, label) {
  if (same(local, base)) return remote;
  if (same(remote, base) || same(local, remote)) return local;
  throw new Error(`“${label}”在两处同时修改，已暂停自动保存。请先导出本地副本。`);
}

function mergeFields(base, local, remote, collection) {
  const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
  const result = {};
  for (const key of keys) {
    // Editing a note and changing its learning status both touch this
    // derived field. Keep the later timestamp, but still check the edits.
    if (collection === 'annotations' && key === 'updatedAt' &&
        typeof local[key] === 'string' && typeof remote[key] === 'string' &&
        Number.isFinite(Date.parse(local[key])) && Number.isFinite(Date.parse(remote[key]))) {
      result.updatedAt = Date.parse(local[key]) > Date.parse(remote[key]) ? local[key] : remote[key];
      continue;
    }
    const value = mergeValue(base[key], local[key], remote[key], key);
    if (value !== undefined) Object.defineProperty(result, key, {
      value, enumerable: true, configurable: true, writable: true
    });
  }
  return result;
}

function mergeRecords(base, local, remote, label) {
  const maps = [base, local, remote].map(list => {
    const entries = new Map(list.map(item => [item.id, item]));
    if (entries.size !== list.length || entries.has(undefined)) {
      throw new Error(`${label}缺少唯一编号，无法合并。请先导出本地副本。`);
    }
    return entries;
  });
  const merged = [];
  for (const id of new Set([...maps[1].keys(), ...maps[2].keys()])) {
    const [before, ours, theirs] = maps.map(map => map.get(id));
    const record = before && ours && theirs
      ? mergeFields(before, ours, theirs, label)
      : mergeValue(before, ours, theirs, label);
    if (record) merged.push(record);
  }
  return merged;
}

// The last saved document is a default for new tabs. A live reader keeps its
// own selection even when a different tab switches documents in this session.
function readingState(base, local, remote) {
  const activeDoc = local.activeDoc?.url ? local.activeDoc : remote.activeDoc;
  function bookmarks(graph) {
    const positions = { ...graph.readingPositions };
    if (graph.activeDoc?.url) positions[graph.activeDoc.url] = graph.activeDoc;
    return positions;
  }
  const previous = bookmarks(base);
  const positions = bookmarks(remote);
  for (const [url, state] of Object.entries(local.readingPositions || {})) {
    if (!positions[url] || !same(previous[url], state)) positions[url] = state;
  }
  if (activeDoc?.url) delete positions[activeDoc.url];
  const result = {};
  if (activeDoc !== undefined) result.activeDoc = activeDoc;
  if (remote.readingPositions || Object.keys(positions).length) result.readingPositions = positions;
  return result;
}

// Reconcile independent changes only. Delete-vs-edit and conflicting edits must
// leave the local working copy intact until the user can recover it.
export function mergeGraphs(base, local, remote) {
  const metadata = graph => {
    const { nodes, edges, annotations, project, activeDoc, readingPositions, ...other } = graph;
    return other;
  };
  const result = mergeFields(...[base, local, remote].map(metadata));
  if (remote.project !== undefined) result.project = remote.project;
  Object.assign(result, readingState(base, local, remote));
  for (const key of ['nodes', 'edges', 'annotations']) {
    result[key] = mergeRecords(base[key] || [], local[key] || [], remote[key] || [], key);
  }
  buildDag(result.nodes, result.edges);
  // A response and its upstream evidence form a single semantic change, even
  // when the conflicting edit was made on a different node or edge.
  const previous = new Map(base.nodes.map(node => [node.id, node]));
  for (const source of [local, remote]) {
    for (const node of source.nodes) {
      if (!node.response || node.response === previous.get(node.id)?.response) continue;
      if (generationContext(source, node.id) !== generationContext(result, node.id)) {
        throw new Error('回答对应的问题或上游证据已经变化，已暂停合并。');
      }
    }
  }
  return result;
}

async function snapshot(id) {
  const response = await fetch(`/api/graph?sessionId=${encodeURIComponent(id)}`, { cache: 'no-store' });
  const graph = await response.json();
  const tag = response.headers.get('ETag');
  if (!response.ok || !tag || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new Error(graph.error || '无法载入完整图谱。');
  }
  graph.annotations ??= [];
  return { graph, tag };
}

// Copies and downloads bypass the server's normal save path. Mirror
// answer_history.invalidate_answers without modifying the user's working copy.
function recoveryGraph(base, graph) {
  const inputs = snapshot => {
    const incoming = new Map(snapshot.nodes.map(n => [n.id, []]));
    for (const edge of snapshot.edges) {
      incoming.get(edge.target)?.push([edge.source, edge.kind || 'solid']);
    }
    return new Map(snapshot.nodes.map(node => [node.id, {
      prompt: [generationInputs(node), incoming.get(node.id)],
      response: node.response, status: node.status
    }]));
  };
  const before = inputs(base);
  const after = inputs(graph);
  const children = new Map(graph.nodes.map(node => [node.id, []]));
  for (const edge of graph.edges) children.get(edge.source)?.push(edge.target);
  const stale = new Set();
  for (const [id, node] of after) {
    const previous = before.get(id);
    if (!previous) continue;
    if (!same(node.prompt, previous.prompt) ||
        (previous.status === 'stale' && previous.response === node.response &&
          !['stale', 'pending'].includes(node.status))) stale.add(id);
    if (previous.response !== node.response || previous.status !== node.status) {
      for (const child of children.get(id)) stale.add(child);
    }
  }
  // Set iteration also visits new descendants, even in a legacy graph with cycles.
  for (const id of stale) {
    for (const child of children.get(id) || []) stale.add(child);
  }
  return { ...graph, nodes: graph.nodes.map(node => {
    if (!stale.has(node.id)) return node;
    const copy = { ...node };
    delete copy.compiledContext;
    if (copy.response && copy.status !== 'pending') copy.status = 'stale';
    return copy;
  }) };
}

export class GraphSession {
  static async open(id, onUpdate) {
    return new GraphSession(id, await snapshot(id), onUpdate);
  }

  constructor(id, { graph, tag }, onUpdate) {
    this.id = id;
    this.graph = graph;
    this.base = structuredClone(graph);
    this.tag = tag;
    this.onUpdate = onUpdate;
    this.dirty = false;
    this.pending = null;
  }

  recoverySnapshot() {
    return recoveryGraph(this.base, this.graph);
  }

  async refresh(canUpdate = () => true) {
    const original = this.tag;
    const latest = await snapshot(this.id);
    if (original !== this.tag || latest.tag === original || !canUpdate()) return false;
    const merged = this.dirty
      ? mergeGraphs(this.base, this.graph, latest.graph)
      : { ...latest.graph, ...readingState(this.base, this.graph, latest.graph) };
    this.base = structuredClone(latest.graph);
    this.tag = latest.tag;
    this.graph = merged;
    this.onUpdate(this);
    return true;
  }

  flush() {
    if (!this.pending) {
      this.pending = this._write().finally(() => { this.pending = null; });
    }
    return this.pending;
  }

  async _write() {
    let conflicts = 0;
    while (this.dirty) {
      const body = JSON.stringify(this.graph);
      const response = await fetch(`/api/graph?sessionId=${encodeURIComponent(this.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'If-Match': this.tag },
        body
      });
      if (response.status === 409 && conflicts++ < 2) {
        await this.refresh();
        continue;
      }
      const data = await response.json();
      const tag = response.headers.get('ETag');
      if (!response.ok || !data.ok || !tag) {
        throw new Error(data.error || '服务器未确认保存，请重试。');
      }
      this.base = JSON.parse(body);
      this.tag = tag;
      this.dirty = body !== JSON.stringify(this.graph);
      if (data.stale?.length || data.clearedContexts?.length) {
        const stale = new Set(data.stale);
        const cleared = new Set(data.clearedContexts);
        for (const graph of [this.base, this.graph]) {
          for (const node of graph.nodes) {
            if (cleared.has(node.id)) delete node.compiledContext;
            if (stale.has(node.id) && node.status !== 'pending') node.status = 'stale';
          }
        }
        this.onUpdate(this, { invalidated: true });
      }
    }
  }
}
