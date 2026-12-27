// Text offsets are relative to the rendered document. They survive reflow,
// reopening the drawer, and repeated occurrences of the same quotation.
export function markdownQuote(container, range) {
  if (!container.contains(range.commonAncestorContainer)) return null;
  const raw = range.toString();
  const text = raw.trim();
  if (!text) return null;
  const prefix = document.createRange();
  prefix.selectNodeContents(container);
  prefix.setEnd(range.startContainer, range.startOffset);
  return { text, textStart: prefix.toString().length + raw.indexOf(text) };
}

export function renderMarkdownAnnotations(container, annotations, onOpen) {
  const old = container.querySelectorAll('mark.md-ann-highlight');
  for (const mark of old) mark.replaceWith(...mark.childNodes);
  if (old.length) container.normalize();
  if (!annotations.length) return;

  const source = container.textContent;
  const ranges = [];
  for (const ann of annotations) {
    if (!ann.text) continue;
    let start = ann.textStart;
    if (!Number.isInteger(start) || start < 0 || !source.startsWith(ann.text, start)) {
      // Legacy annotations have no offset. Don't guess among repeated matches.
      start = source.indexOf(ann.text);
      if (start < 0 || start !== source.lastIndexOf(ann.text)) continue;
    }
    ranges.push({ start, end: start + ann.text.length, ann });
  }
  if (!ranges.length) return;
  ranges.sort((a, b) => a.start - b.start);

  // Split only text nodes. Never reparse captured text as HTML or replace the
  // surrounding links, emphasis, code block controls, or formula structure.
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const fragments = [];
  let offset = 0, next = 0;
  let active = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const end = offset + node.length;
    while (next < ranges.length && ranges[next].start < end) active.push(ranges[next++]);
    active = active.filter(r => r.end > offset);
    if (active.length && !node.parentElement.closest('button, textarea, .katex, svg, math')) {
      fragments.push({ node, offset, end, ranges: [...active] });
    }
    offset = end;
    if (!active.length && next === ranges.length) break;
  }
  for (const part of fragments) {
    const cuts = new Set([part.offset, part.end]);
    for (const range of part.ranges) {
      cuts.add(Math.max(range.start, part.offset));
      cuts.add(Math.min(range.end, part.end));
    }
    const boundaries = [...cuts].sort((a, b) => a - b);
    const output = document.createDocumentFragment();
    for (let i = 1; i < boundaries.length; i++) {
      const from = boundaries[i - 1], to = boundaries[i];
      let el = document.createTextNode(part.node.data.slice(from - part.offset, to - part.offset));
      for (const { start, end, ann } of part.ranges) {
        if (from < start || to > end) continue;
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
        mark.appendChild(el);
        el = mark;
      }
      output.appendChild(el);
    }
    part.node.replaceWith(output);
  }
}
