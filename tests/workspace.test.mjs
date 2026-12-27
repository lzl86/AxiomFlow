import test from 'node:test';
import assert from 'node:assert/strict';
import { GraphSession, mergeGraphs } from '../public/workspace.js';

const fixture = () => ({
  nodes: [{ id: 'q', title: '研究', x: 42, question: '研究问题' }],
  edges: [],
  annotations: []
});

test('independent edits, fresh answers and new annotations survive a merge', () => {
  const [base, ours, theirs] = [fixture(), fixture(), fixture()];
  ours.nodes[0].x = 50;
  ours.annotations.push({ id: 'a', note: 'new note' });
  theirs.nodes[0].response = 'model answer';
  theirs.nodes.push({ id: 'b' });
  theirs.project = 'renamed';
  const result = mergeGraphs(base, ours, theirs);
  assert.deepEqual(result.nodes, [{ ...theirs.nodes[0], x: 50 }, { id: 'b' }]);
  assert.deepEqual(result.annotations, ours.annotations);
  assert.equal(result.project, theirs.project);
  assert.equal(base.nodes[0].x, 42);
});

test('same-field and delete-vs-edit conflicts never discard the working copy', () => {
  const [base, ours, theirs] = [fixture(), fixture(), fixture()];
  ours.nodes[0].question = 'local';
  theirs.nodes[0].question = 'remote';
  assert.throws(() => mergeGraphs(base, ours, theirs), /导出/);
  theirs.nodes = [];
  assert.throws(() => mergeGraphs(base, ours, theirs), /导出/);
  assert.equal(ours.nodes[0].question, 'local');
});

test('combined changes must still form a DAG', () => {
  const [base, ours, theirs] = [fixture(), fixture(), fixture()];
  for (const item of [base, ours, theirs]) item.nodes.push({ id: 'b' });
  ours.edges.push({ id: 'e', source: 'q', target: 'b' });
  theirs.edges.push({ id: 'f', source: 'b', target: 'q' });
  assert.throws(() => mergeGraphs(base, ours, theirs));
});

test('a remote answer cannot attach to a revised question or detached evidence', () => {
  const [base, ours, theirs] = [fixture(), fixture(), fixture()];
  theirs.nodes[0].response = 'a response';
  theirs.nodes[0].status = 'done';
  ours.nodes[0].question = 'new question';
  assert.throws(() => mergeGraphs(base, ours, theirs), /上游证据/);
  ours.nodes[0].question = base.nodes[0].question;
  for (const g of [base, ours, theirs]) {
    g.nodes.push({ id: 'paper', kind: 'material', excerpt: 'original' });
    g.edges.push({ id: 'link', source: 'paper', target: 'q' });
  }
  ours.edges = [];
  assert.throws(() => mergeGraphs(base, ours, theirs), /上游证据/);
});

test('a note edit and status change merge, but two different note edits still conflict', () => {
  const base = fixture();
  base.annotations = [{ id: 'a', note: 'old', status: 'lost' }];
  const ours = structuredClone(base);
  const theirs = structuredClone(base);
  Object.assign(ours.annotations[0], { note: 'new', updatedAt: '2026-01-01T02:03:04Z' });
  Object.assign(theirs.annotations[0], { status: 'inspired', updatedAt: '2026-01-01T02:03:05Z' });
  const expected = { ...theirs.annotations[0], note: 'new' };
  assert.deepEqual(mergeGraphs(base, ours, theirs).annotations, [expected]);
  assert.deepEqual(mergeGraphs(base, theirs, ours).annotations, [expected]);
  theirs.annotations[0].note = 'other';
  assert.throws(() => mergeGraphs(base, theirs, ours), /note/);
});

test('reading positions for the same paper do not block edits in another tab', () => {
  const [base, ours, theirs] = [fixture(), fixture(), fixture()];
  base.activeDoc = { url: '/materials/a.pdf', currentPage: 1 };
  ours.activeDoc = { ...base.activeDoc, currentPage: 2 };
  theirs.activeDoc = { ...base.activeDoc, currentPage: 3 };
  theirs.nodes[0].x = 66;
  const merged = mergeGraphs(base, ours, theirs);
  assert.equal(merged.activeDoc.currentPage, 2);
  assert.equal(merged.nodes[0].x, 66);
});

test('different open papers retain both bookmarks when edits coincide', () => {
  const [base, ours, theirs] = [fixture(), fixture(), fixture()];
  base.activeDoc = { url: '/materials/a.pdf', currentPage: 1 };
  ours.activeDoc = { url: '/materials/b.pdf', currentPage: 2 };
  theirs.activeDoc = { url: '/materials/c.pdf', currentPage: 3 };
  ours.readingPositions = { [base.activeDoc.url]: base.activeDoc };
  theirs.nodes[0].x = 67;
  const merged = mergeGraphs(base, ours, theirs);
  assert.deepEqual(merged.activeDoc, ours.activeDoc);
  assert.deepEqual(merged.readingPositions[theirs.activeDoc.url], theirs.activeDoc);
  assert.deepEqual(merged.readingPositions[base.activeDoc.url], base.activeDoc);
  assert.equal(merged.nodes[0].x, 67);
});

test('a second poll keeps later progress from the other open document', async t => {
  const url = '/materials/other.pdf';
  const tab = new GraphSession('A', { graph: {
    ...fixture(), activeDoc: { url: '/materials/my.pdf', currentPage: 1 }
  }, tag: '"one"' }, () => {});
  for (const page of [4, 8]) {
    const graph = { ...fixture(), activeDoc: { url, currentPage: page } };
    t.mock.method(globalThis, 'fetch', async () => reply(graph, '"' + page + '"'));
    await tab.refresh();
    assert.equal(tab.graph.readingPositions[url].currentPage, page);
    assert.equal(tab.graph.activeDoc.currentPage, 1);
    assert.equal(tab.dirty, false);
  }
});

function reply(body, tag, status = 200) {
  return new Response(JSON.stringify(body), { headers: { ETag: tag }, status });
}

test('only one write at a time, with the right version for the next edit', async t => {
  const session = new GraphSession('A', { graph: fixture(), tag: '"old"' }, assert.fail);
  const writes = [];
  let resume;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    writes.push({ url, tag: options.headers['If-Match'], body: JSON.parse(options.body) });
    if (writes.length === 1) await new Promise(resolve => { resume = resolve; });
    return reply({ ok: true }, '"v' + writes.length + '"');
  });
  session.dirty = true;
  const first = session.flush();
  session.graph.nodes[0].x = 150;
  const second = session.flush();
  assert.equal(first, second);
  assert.equal(writes.length, 1);
  resume();
  await second;
  assert.deepEqual(writes.map(w => w.tag), ['"old"', '"v1"']);
  assert.deepEqual(writes.map(w => w.body.nodes[0].x), [42, 150]);
  assert.equal(session.tag, '"v2"');
  assert.equal(session.dirty, false);
});

test('a concurrent probe triggers a three-way merge and versioned retry', async t => {
  const remote = fixture();
  remote.nodes.push({ id: 'p', kind: 'hardware_probe' });
  const session = new GraphSession('A', { graph: fixture(), tag: '"a"' }, () => {});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method !== 'POST') return reply(remote, '"b"');
    if (options.headers['If-Match'] === '"a"') return reply({}, null, 409);
    assert.equal(options.headers['If-Match'], '"b"');
    assert.equal(JSON.parse(options.body).nodes.length, 2);
    return reply({ ok: true }, '"c"');
  });
  session.dirty = true;
  session.graph.nodes[0].title = 'local';
  await session.flush();
  assert.equal(session.graph.nodes[0].title, 'local');
  assert.equal(session.graph.nodes[1].id, 'p');
  assert.equal(session.dirty, false);
});

test('poll response discarded if a local edit arrives during the request', async t => {
  const session = new GraphSession('A', { graph: fixture(), tag: '"a"' }, assert.fail);
  t.mock.method(globalThis, 'fetch', async () => reply(fixture(), '"b"'));
  const refresh = session.refresh(() => !session.dirty);
  session.graph.nodes[0].title = 'editing';
  session.dirty = true;
  assert.equal(await refresh, false);
  assert.equal(session.tag, '"a"');
  assert.equal(session.graph.nodes[0].title, 'editing');
});

test('a failed save stays dirty and can be retried', async t => {
  const session = new GraphSession('A', { graph: fixture(), tag: '"a"' }, assert.fail);
  let error = true;
  t.mock.method(globalThis, 'fetch', async () =>
    error ? reply({ error: 'offline' }, null, 500) : reply({ ok: true }, '"b"'));
  session.dirty = true;
  await assert.rejects(session.flush(), /offline/);
  assert.equal(session.dirty, true);
  assert.equal(session.pending, null);
  error = false;
  await session.flush();
  assert.equal(session.dirty, false);
});

test('recovery or download excludes invalid answers without changing the dirty graph', () => {
  const graph = {
    nodes: [
      { id: 'paper', kind: 'material', excerpt: 'x = 1' },
      ...['a', 'b', 'other'].map(id => ({ id, kind: 'question', response: '2', status: 'done' }))
    ],
    edges: [{ id: 'e1', source: 'paper', target: 'a' }, { id: 'e2', source: 'a', target: 'b' }]
  };
  const session = new GraphSession('s', { graph, tag: '"v1"' });
  graph.nodes[0].x = 55;
  assert.deepEqual(session.recoverySnapshot(), graph);
  graph.nodes[0].excerpt = 'x = 3';
  const copy = session.recoverySnapshot();
  assert.deepEqual(copy.nodes.map(n => n.status), [undefined, 'stale', 'stale', 'done']);
  assert.equal(copy.nodes[1].response, '2');
  assert.equal(graph.nodes[1].status, 'done');
  assert.equal(session.base.nodes[0].excerpt, 'x = 1');
  graph.nodes[0].excerpt = 'x = 1';
  graph.edges.pop();
  assert.deepEqual(session.recoverySnapshot().nodes.map(n => n.status), [undefined, 'done', 'stale', 'done']);
});

test('a stale ancestor does not repeatedly invalidate regenerated answers and bridge prompts', () => {
  const graph = {
    nodes: [
      { id: 'a', status: 'stale', response: 'old', question: 'current' },
      { id: 'b', status: 'done', response: 'new' },
      { id: 'c', status: 'pending', compiledContext: 'new' }
    ],
    edges: [{ id: 'e1', source: 'a', target: 'b' }, { id: 'e2', source: 'b', target: 'c' }]
  };
  const session = new GraphSession('s', { graph, tag: '"v1"' });
  graph.nodes[0].x = 55;
  assert.deepEqual(session.recoverySnapshot(), graph);
  graph.nodes[0].question = 'changed again';
  const copy = session.recoverySnapshot();
  assert.equal(copy.nodes[1].status, 'stale');
  assert.equal(copy.nodes[2].compiledContext, undefined);
  assert.equal(graph.nodes[2].compiledContext, 'new');
});
