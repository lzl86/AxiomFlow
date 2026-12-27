import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDag, DagError, focusedNodeIds, generationContext, generationInputs, planConnection } from '../public/dag.js';
import { walkUpAncestors, partitionContext, compilePrompt } from '../public/context_compiler.js';
import { calculateSugiyamaLayout } from '../public/sugiyama_layout.js';

const node = (id, fields = {}) => ({ id, kind: 'question', question: id, ...fields });
const edge = (source, target, id = source + '-' + target, kind = 'solid') =>
  ({ id, source, target, kind });
const ids = nodes => nodes.map(n => n.id);

test('generation snapshots include ordered indirect evidence and ignore unrelated edits', () => {
  const graph = {
    nodes: [
      node('paper', { kind: 'material', excerpt: 'old' }),
      node('a', { response: 'answer', source_anchor: { doc_name: 'p.pdf', excerpt: 'source' } }),
      node('b'), node('target'), node('unrelated')
    ],
    edges: [edge('paper', 'a'), edge('a', 'b'), edge('b', 'target'),
            edge('paper', 'target', 'ref', 'dashed'), edge('target', 'unrelated')]
  };
  const before = generationContext(graph, 'target');
  assert.deepEqual(JSON.parse(before).map(([n]) => n.id), ['paper', 'a', 'b', 'target']);
  Object.assign(graph.nodes[0], { x: 99, width: 640, isWrap: true });
  graph.nodes[1].source_anchor = { excerpt: 'source', doc_name: 'p.pdf' };
  Object.assign(graph.nodes[3], { response: 'new output', status: 'done' });
  graph.nodes[4].question = 'irrelevant';
  graph.nodes.reverse();
  assert.equal(generationContext(graph, 'target'), before);
  graph.nodes.reverse();
  for (const change of [
    g => g.nodes[0].excerpt = 'new',
    g => g.nodes[1].response = 'new',
    g => g.nodes[1].source_anchor.excerpt = 'new',
    g => g.nodes[3].question = 'new',
    g => g.edges.splice(1, 1),
    g => g.edges.reverse(),
    g => g.edges[3].kind = 'solid'
  ]) {
    const other = structuredClone(graph);
    change(other);
    assert.notEqual(generationContext(other, 'target'), before);
  }
  assert.throws(() => generationContext(graph, 'unknown'), DagError);
});

test('annotation excerpts, citations and personal notes stay distinct across follow-ups', () => {
  const source = node('n_ann_1', {
    excerpt: 'Selected sentence', citation: 'paper.pdf (P.5)', annotation_note: 'Initial note',
    question: 'Revised question'
  });
  const target = node('target');
  for (const [id, edges] of [['n_ann_1', []], ['target', [edge(source.id, target.id)]]]) {
    const { fullText } = compilePrompt(partitionContext(id, [source, target], edges));
    assert.match(fullText, /批注原文 · paper\.pdf \(P\.5\)/);
    assert.match(fullText, /Selected sentence/);
    assert.match(fullText, /个人笔记（非原文）：Initial note/);
    assert.match(fullText, /Revised question/);
  }
  const material = { ...source, kind: 'material', annotation_ref: { id: 'ann_1' } };
  const linked = partitionContext(target.id, [material, target], [edge(source.id, target.id)]);
  assert.match(compilePrompt(linked).fullText, /Selected sentence\n个人笔记（非原文）：Initial note/);
});

test('upstream neighborhood evidence survives both kinds of link and overlapping pages appear once', () => {
  const source = (...pages) => ({
    doc_name: 'paper.pdf', target_page: pages[0], included_pages: pages,
    excerpt: pages.map(n => `=== 第 ${n} 页 ===\nFACT_${n}`).join('\n\n')
  });
  const nodes = [
    node('a', { source_anchor: source(1, 2), response: 'old answer', status: 'stale' }),
    node('b', { source_anchor: source(2, 3, 4) }),
    node('other', { source_anchor: source(5) }),
    node('target', { source_anchor: source(4) })
  ];
  const prompt = () => compilePrompt(partitionContext('target', nodes, [
    edge('a', 'target'), edge('b', 'target', 'ref', 'dashed')
  ])).fullText;
  const text = prompt();
  assert.match(text, /paper\.pdf/);
  for (const fact of ['FACT_1', 'FACT_2', 'FACT_3']) {
    assert.equal(text.split(fact).length, 2);
  }
  // The server appends the current target's own excerpt.
  assert.doesNotMatch(text, /FACT_4|FACT_5|old answer/);
  nodes[0].source_anchor.excerpt = 'LEGACY_SNAPSHOT';
  nodes[1].source_anchor.excerpt = 'LEGACY_SNAPSHOT';
  assert.equal(prompt().split('LEGACY_SNAPSHOT').length, 2);
});

test('answer selections cannot become primary evidence or feed back into the original question', () => {
  const answer = node('p', { status: 'stale', response: 'OLD_CLAIM' });
  for (const fields of [
    { excerpt_origin: { kind: 'answer', node_id: 'p' } },
    { citation: '提取自 #p (Question)' }
  ]) {
    const material = node('n_mat_1', { kind: 'material', excerpt: answer.response, ...fields });
    const nodes = [material, answer, node('next')];
    const linked = [edge(material.id, 'p', 'reverse', 'dashed'), edge('p', 'next')];
    for (const id of ['p', 'next']) {
      assert.doesNotMatch(compilePrompt(partitionContext(id, nodes, linked)).fullText, /OLD_CLAIM/);
    }
    const independent = compilePrompt(partitionContext('next', nodes, [edge(material.id, 'next')])).fullText;
    assert.match(independent, /画布摘录/);
    assert.match(independent, /来源节点 #p/);
    assert.match(independent, /OLD_CLAIM/);
    assert.doesNotMatch(independent, /客观文献|Evidence #/);
  }
});

test('image presence and excerpt provenance affect generation snapshots without embedding image bytes', () => {
  const material = node('m', { kind: 'material', excerpt: 'SAMPLE' });
  const graph = { nodes: [material, node('q')], edges: [edge('m', 'q')] };
  const snapshot = () => generationContext(graph, 'q');
  const prompt = () => compilePrompt(partitionContext('q', graph.nodes, graph.edges)).fullText;
  const before = snapshot();
  assert.match(prompt(), /SAMPLE/);
  material.imageUrl = 'data:image/png;base64,YQ==';
  assert.notEqual(snapshot(), before);
  assert.equal(generationInputs(material).hasImage, true);
  assert.doesNotMatch(snapshot(), /data:image|YQ==/);
  assert.doesNotMatch(prompt(), /SAMPLE/);
  delete material.imageUrl;
  material.excerpt_origin = { kind: 'ocr', node_id: 'old' };
  assert.notEqual(snapshot(), before);
  assert.match(prompt(), /转录摘录/);
});

test('new connections and rewires validate the proposed graph before editing', () => {
  const nodes = [node('a'), node('b'), node('c'), node('d')];
  const edges = Object.freeze([Object.freeze(edge('a', 'b')), Object.freeze(edge('b', 'c'))]);
  for (const candidate of [
    edge('c', 'a', 'new', 'dashed'), edge('a', 'b', 'new'), edge('a', 'a'),
    edge('c', 'missing'), edge('c', 'd', edges[0].id)
  ]) {
    assert.throws(() => planConnection(nodes, edges, candidate), DagError);
  }
  const previous = edges[1];
  assert.throws(() => planConnection(nodes, edges, { ...previous, target: 'a' }, previous), /循环/);
  assert.throws(() => planConnection(nodes, edges, edge('b', 'd'), { ...previous }), /变更/);
  const next = planConnection(nodes, edges, { ...previous, target: 'd' }, previous);
  assert.deepEqual(next, [edges[0], edge('b', 'd', previous.id)]);
  assert.equal(previous.target, 'c');
  assert.throws(() => planConnection(nodes, next, { ...next[0], target: 'd', source: 'b' }, next[0]), /已存在/);
});

test('validation rejects missing IDs, duplicate IDs, invalid rows and malformed lists', () => {
  for (const bad of [null, {}, 1, undefined, '', '  ', []]) {
    assert.throws(() => buildDag([node(bad)], []), DagError);
    assert.throws(() => buildDag([node('a'), node('b')], [{ ...edge('a', 'b'), id: bad }]), DagError);
  }
  assert.throws(() => buildDag(null, []), DagError);
  assert.throws(() => buildDag([node('a'), node('a')], []), DagError);
  assert.throws(() => buildDag([], [null]), DagError);
  assert.throws(() => partitionContext('missing', [], []), DagError);
});

test('a legacy cycle reports an edge on the cycle, not a blocked descendant', () => {
  const nodes = [node('tail'), node('a'), node('b')];
  const edges = [edge('a', 'tail'), edge('a', 'b'), edge('b', 'a')];
  assert.throws(() => buildDag(nodes, edges), error =>
    error instanceof DagError && [edges[1], edges[2]].includes(error.edge));
  assert.throws(() => calculateSugiyamaLayout(nodes, edges), /循环/);
  assert.throws(() => partitionContext('tail', nodes, edges), /循环/);
  assert.equal(focusedNodeIds('tail', edges).size, 3);
});

test('ancestor order and isolation survive a diamond, dashed reference and disconnected branch', () => {
  const nodes = [
    node('paper', { kind: 'material', excerpt: 'raw passage', citation: 'P.7' }),
    node('code', { kind: 'source_code', code: 'return 0;' }),
    node('probe', { kind: 'hardware_probe', registers: { rax: '42' } }),
    node('left', { response: 'left answer' }), node('right', { response: 'right answer' }),
    node('question'), node('sibling'), node('child')
  ];
  const edges = [
    edge('paper', 'left'), edge('paper', 'right'), edge('left', 'question'),
    edge('right', 'question', 'ref', 'dashed'), edge('code', 'left'), edge('probe', 'question'),
    edge('left', 'sibling'), edge('question', 'child')
  ];
  const walk = walkUpAncestors('question', nodes, edges);
  assert.deepEqual(ids(walk.ordered), ['paper', 'code', 'left', 'right', 'probe', 'question']);
  assert.equal(walk.visitedEdgeIds.size, 6);
  const focus = focusedNodeIds('question', edges);
  assert.ok(focus.has('child') && !focus.has('sibling'));
  const p = partitionContext('question', nodes, edges);
  assert.deepEqual(ids(p.materials), ['paper']);
  assert.deepEqual(ids(p.codes), ['code']);
  assert.deepEqual(ids(p.probes), ['probe']);
  assert.deepEqual(ids(p.references), ['right']);
  assert.deepEqual(ids(p.chainTurns), ['left']);
  const { fullText, fingerprint } = compilePrompt(p);
  assert.match(fullText, /P\.7/);
  assert.match(fullText, /rax = 42/);
  assert.equal(fullText.match(/raw passage/g).length, 1);
  assert.doesNotMatch(fullText, /sibling|child|undefined/);
  assert.equal(compilePrompt(p).fingerprint, fingerprint);
  const pruned = compilePrompt(partitionContext('question', nodes, edges.filter(e => e.source !== 'left')));
  assert.doesNotMatch(pruned.fullText, /left answer|return 0/);
  assert.match(pruned.fullText, /right answer/);
});

test('pending answers and explicitly emptied excerpts never revive old content', () => {
  const nodes = [
    node('a', { response: 'old answer', status: 'pending' }),
    node('b', { response: 'old answer', status: 'generating' }),
    node('c', { kind: 'material', excerpt: '', content: 'old excerpt' }), node('d')
  ];
  const p = partitionContext('d', nodes, [edge('a', 'd'), edge('b', 'd', 'r', 'dashed'), edge('c', 'd')]);
  assert.doesNotMatch(compilePrompt(p).fullText, /old answer|old excerpt/);
});

test('system prompts require specific keywords or connected systems evidence', () => {
  const prompt = q => compilePrompt(partitionContext('a', [node('a', { question: q })], [])).fullText;
  for (const q of ['evaluation', 'retrieval', 'forklift', '光学中的微观机理', '微观机制']) {
    assert.doesNotMatch(prompt(q), /底层微观机制与时序深度推导要求/);
  }
  for (const q of ['fork()', 'SIGCHLD', '寄存器', 'race conditions']) {
    assert.match(prompt(q), /底层微观机制与时序深度推导要求/);
  }
});

test('layout respects measured dimensions and independent parallel nodes', () => {
  const nodes = [node('a'), node('b'), node('c'), node('__proto__')];
  const edges = [edge('a', 'c'), edge('b', 'c'), edge('c', '__proto__')];
  const { positions: p, bounds } = calculateSugiyamaLayout(nodes, edges, {
    domHeightsMap: { a: 450 }, domWidthsMap: { a: 720 }, vGap: 12, hGap: 20
  });
  assert.ok(p.b.y >= p.a.y + 450 + 12);
  assert.ok(p.c.x >= p.a.x + 720 + 20);
  assert.ok(p.__proto__.x >= p.c.x + p.c.width + 20);
  assert.equal(bounds.maxX, p.__proto__.x + p.__proto__.width);
  assert.equal(bounds.width, bounds.maxX - bounds.minX);
});

test('deep reverse-ordered graphs have no recursion or repeated relaxation limit', () => {
  const nodes = Array.from({ length: 20_000 }, (_, i) => node(String(i)));
  const edges = nodes.slice(1).map((n, i) => edge(String(i), n.id)).reverse();
  const { ordered } = walkUpAncestors('19999', nodes, edges);
  assert.deepEqual(ids(ordered), ids(nodes));
  const { positions } = calculateSugiyamaLayout(nodes, edges);
  assert.ok(positions['19999'].x > positions['19998'].x);
  assert.throws(() => buildDag(nodes, [...edges, edge('19999', '0')]), /循环/);
});
