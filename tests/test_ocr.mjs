import test from 'node:test';
import assert from 'node:assert/strict';
import { compilePrompt, partitionContext } from '../public/context_compiler.js';
import { generationContext } from '../public/dag.js';
import { editSlice, materialText, setTranscription, sliceImage } from '../public/ocr.js';

const image = 'data:image/png;base64,Zm9ybXVsYQ==';
const inline = '![公式切片](' + image + ')';
const question = { id: 'q', kind: 'question', question: 'Evaluate' };
const edge = { id: 'mq', source: 'm', target: 'q' };
const slice = { id: 'm', kind: 'material', title: 'Figure', imageUrl: image, citation: 'source P.5' };

function prompt(m, target = question) {
  return compilePrompt(partitionContext('q', [m, target], [edge])).fullText;
}

test('legacy placeholders and failed attempts cannot supply evidence or encoded images', () => {
  for (const ocrStatus of ['pending', 'failed', undefined]) {
    const m = { ...slice, ocrStatus, content: inline, excerpt: inline };
    assert.equal(materialText(m), '');
    assert.equal(prompt(m), compilePrompt(partitionContext('q', [question], [])).fullText);
    assert.doesNotMatch(prompt({ ...m, excerpt: 'unconfirmed' }), /unconfirmed/);
    assert.equal(m.content, inline);
  }
  const legacy = { ...slice, imageUrl: undefined, excerpt: inline };
  assert.equal(sliceImage(legacy), image);
  editSlice(legacy, 'hand copy');
  assert.equal(legacy.imageUrl, image);
  assert.match(prompt(legacy), /hand copy/);
  const paper = { id: 'm', kind: 'material', excerpt: 'PAPER_TEXT ' + inline };
  assert.match(prompt(paper), /PAPER_TEXT/);
  assert.doesNotMatch(prompt(paper), /data:image|Zm9ybXVsYQ/);
});

test('model transcriptions and manual edits have distinct provenance without leaking drafts', () => {
  const m = { ...slice, ocrSource: { doc_name: 'source.pdf', target_page: 5 } };
  setTranscription(m, 'FIRST_OUTPUT', 'vision-1');
  const result = prompt(m, { ...question, question: 'Q ' + inline });
  assert.match(result, /视觉模型转录与解读.*未核验.*vision-1.*source.pdf P.5/);
  assert.match(result, /FIRST_OUTPUT/);
  assert.doesNotMatch(result, /客观文献|data:image|Zm9ybXVsYQ/);
  editSlice(m, 'MY_CORRECTION');
  assert.equal(m.ocrDraft, 'FIRST_OUTPUT');
  assert.match(prompt(m), /人工编辑.*\nMY_CORRECTION/);
  assert.doesNotMatch(prompt(m), /FIRST_OUTPUT|vision-1/);
  editSlice(m, '');
  assert.doesNotMatch(prompt(m), /人工编辑|FIRST_OUTPUT|MY_CORRECTION/);
  setTranscription(m, 'NEW_OUTPUT', 'vision-2');
  assert.equal(m.ocrDraft, undefined);
  assert.match(prompt(m), /vision-2/);
});

test('legacy corrections and source changes are reflected in input snapshots', () => {
  const m = { ...slice, ocrStatus: 'done', content: 'MODEL', excerpt: 'CORRECTION' };
  assert.match(prompt(m), /人工编辑.*\nCORRECTION/);
  assert.doesNotMatch(prompt(m), /MODEL/);
  const snapshot = () => generationContext({ nodes: [m, question], edges: [edge] }, 'q');
  const before = snapshot();
  m.ocrDraft = 'draft';
  assert.equal(snapshot(), before);
  for (const [key, value] of Object.entries({
    ocrModel: 'other', ocrSource: { doc_name: 'source', target_page: 6 }, ocrStatus: 'pending'
  })) {
    const old = snapshot();
    m[key] = value;
    assert.notEqual(snapshot(), old);
  }
});
