// A graph snapshot and its ETag always travel together. Never reuse an ETag
// across sessions, even when the server's default session changes in another tab.
import { buildDag } from './dag.js';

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

function mergeFields(base, local, remote) {
  const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
  const result = {};
  for (const key of keys) {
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
      ? mergeFields(before, ours, theirs)
      : mergeValue(before, ours, theirs, label);
    if (record) merged.push(record);
  }
  return merged;
}

// Reconcile independent changes only. Delete-vs-edit and conflicting edits must
// leave the local working copy intact until the user can recover it.
export function mergeGraphs(base, local, remote) {
  const metadata = graph => {
    const { nodes, edges, annotations, project, ...other } = graph;
    return other;
  };
  const result = mergeFields(...[base, local, remote].map(metadata));
  if (remote.project !== undefined) result.project = remote.project;
  for (const key of ['nodes', 'edges', 'annotations']) {
    result[key] = mergeRecords(base[key] || [], local[key] || [], remote[key] || [], key);
  }
  buildDag(result.nodes, result.edges);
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

  async refresh(canUpdate = () => true) {
    const original = this.tag;
    const latest = await snapshot(this.id);
    if (original !== this.tag || latest.tag === original || !canUpdate()) return false;
    const merged = this.dirty ? mergeGraphs(this.base, this.graph, latest.graph) : latest.graph;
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
    }
  }
}
