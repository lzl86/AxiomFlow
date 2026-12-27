// Build a single text view for both quotations and highlights. Keep raw DOM
// offsets as well, so old notes after a formula or code block still line up.
function documentText(container) {
  const parts = [];
  let source = '', raw = 0;
  const special = '[data-equation], .raw-code-stash, .code-block-header, button, textarea, svg, math';
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      if (node.parentElement?.matches(special)) return NodeFilter.FILTER_REJECT;
      return node.nodeType === Node.TEXT_NODE || node.matches(special) || node.matches('br, tr, th, td')
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    }
  });
  while (walker.nextNode()) {
    const node = walker.currentNode;
    // Separators belong to the quote, but have no text offsets of their own.
    // Ignore the whitespace Marked inserts between table rows and cells.
    if (node.nodeName === 'BR' || node.nodeName === 'TR') {
      if (node.nodeName === 'BR' || !source.endsWith('\n')) source += '\n';
      continue;
    }
    if (node.nodeName === 'TD' || node.nodeName === 'TH') {
      if (node.previousElementSibling) source += '\t';
      continue;
    }
    if (node.nodeType === Node.TEXT_NODE && node.parentElement.matches('table, thead, tbody, tfoot, tr')) {
      raw += node.length;
      continue;
    }
    const equation = node.dataset?.equation;
    const rawText = node.textContent;
    const text = equation || (node.nodeType === Node.TEXT_NODE ? rawText : '');
    if (text) {
      parts.push({ node, raw, offset: source.length, end: source.length + text.length });
      source += text;
    }
    raw += rawText.length;
  }
  return { parts, source };
}

export function markdownQuote(container, range) {
  if (!container.contains(range.commonAncestorContainer) || range.collapsed) return null;
  const { parts, source } = documentText(container);
  let start, end;
  for (const part of parts) {
    const { node, offset } = part;
    if (!range.intersectsNode(node)) continue;
    // A visual subexpression has no guaranteed one-to-one mapping to TeX.
    // Include the whole formula instead of mixing MathML and visible glyphs.
    const plain = node.nodeType === Node.TEXT_NODE;
    start ??= plain && node === range.startContainer ? offset + range.startOffset : offset;
    end = plain && node === range.endContainer ? offset + range.endOffset : part.end;
  }
  if (start == null) return null;
  const selected = source.slice(start, end);
  const text = selected.trim();
  if (!text) return null;
  start += selected.indexOf(text);
  const first = parts.find(part => part.end > start);
  return { text, textStart: first.raw + start - first.offset };
}

function annotationMark(ann, onOpen) {
  const mark = document.createElement('mark');
  mark.className = `md-ann-highlight ann-status-${ann.status || 'confused'}`;
  mark.dataset.annId = ann.id;
  mark.title = ann.note || '查看批注';
  mark.onclick = event => {
    if (!window.getSelection()?.isCollapsed) return;
    event.preventDefault();
    event.stopPropagation();
    onOpen(ann, mark);
  };
  return mark;
}

export function renderMarkdownAnnotations(container, annotations, onOpen) {
  const old = container.querySelectorAll('mark.md-ann-highlight');
  for (const mark of old) mark.replaceWith(...mark.childNodes);
  if (old.length) container.normalize();
  if (!annotations.length) return;

  const { source, parts } = documentText(container);
  const ranges = [];
  for (const ann of annotations) {
    if (!ann.text) continue;
    const first = Number.isInteger(ann.textStart) && parts.findLast(part => part.raw <= ann.textStart);
    let start = first ? first.offset + ann.textStart - first.raw : -1;
    if (!first || start >= first.end || !source.startsWith(ann.text, start)) {
      // Legacy annotations have no offset. Don't guess among repeated matches.
      start = source.indexOf(ann.text);
      if (start < 0 || start !== source.lastIndexOf(ann.text)) continue;
    }
    ranges.push({ start, end: start + ann.text.length, ann });
  }
  if (!ranges.length) return;
  ranges.sort((a, b) => a.start - b.start);

  let next = 0, active = [];
  for (const part of parts) {
    const { node, offset, end } = part;
    while (next < ranges.length && ranges[next].start < end) active.push(ranges[next++]);
    active = active.filter(r => r.end > offset);
    if (!active.length) continue;
    if (node.nodeType === Node.ELEMENT_NODE) {
      for (const range of active) {
        if (range.start > offset || range.end < end) continue;
        const mark = annotationMark(range.ann, onOpen);
        node.before(mark);
        mark.appendChild(node);
      }
      continue;
    }
    // Only split plain text. Keep links, controls and rendered formulas intact.
    const cuts = new Set([part.offset, part.end]);
    for (const range of active) {
      cuts.add(Math.max(range.start, part.offset));
      cuts.add(Math.min(range.end, part.end));
    }
    const boundaries = [...cuts].sort((a, b) => a - b);
    const output = document.createDocumentFragment();
    for (let i = 1; i < boundaries.length; i++) {
      const from = boundaries[i - 1], to = boundaries[i];
      let el = document.createTextNode(part.node.data.slice(from - part.offset, to - part.offset));
      for (const { start, end, ann } of active) {
        if (from < start || to > end) continue;
        const mark = annotationMark(ann, onOpen);
        mark.appendChild(el);
        el = mark;
      }
      output.appendChild(el);
    }
    part.node.replaceWith(output);
  }
}
