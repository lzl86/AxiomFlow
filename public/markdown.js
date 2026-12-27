// Only document markup crosses this boundary. UI controls, styles and KaTeX
// trees are constructed afterwards from text nodes, never from attributes.
const markdownPolicy = {
  ALLOWED_TAGS: [
    'p', 'br', 'hr', 'div', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'strong', 'em', 'b', 'i', 'u', 'del', 's', 'sub', 'sup', 'mark', 'kbd',
    'pre', 'code', 'blockquote', 'ol', 'ul', 'li', 'a', 'img', 'figure',
    'figcaption', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th'
  ],
  ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'align', 'colspan', 'rowspan', 'start'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  RETURN_DOM_FRAGMENT: true
};

function codeBlock(code, lang, highlightCode) {
  const wrapper = document.createElement('div');
  wrapper.className = 'code-block-wrapper';
  wrapper.innerHTML = `
    <div class="code-block-header">
      <span class="code-lang-tag"></span>
      <button type="button" class="code-copy-btn" data-copy-markdown>复制</button>
    </div>
    <pre class="code-pre"><code></code></pre>
    <span class="raw-code-stash" hidden></span>`;
  wrapper.querySelector('.code-lang-tag').textContent = lang.toUpperCase();
  wrapper.querySelector('.raw-code-stash').textContent = code;
  wrapper.querySelector('code').append(window.DOMPurify.sanitize(
    highlightCode(code.trimEnd(), lang),
    { ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'], RETURN_DOM_FRAGMENT: true }
  ));
  return wrapper;
}

function equation(literal, expression, displayMode) {
  const wrapper = document.createElement(displayMode ? 'div' : 'span');
  // Preserve the exact source delimiters for copying and annotations.
  wrapper.dataset.equation = literal;
  if (displayMode) wrapper.className = 'math-display';
  try {
    window.katex.render(expression.trim(), wrapper, {
      displayMode, throwOnError: false, trust: false
    });
  } catch {
    wrapper.textContent = literal;
  }
  return wrapper;
}

export function renderSafeMarkdown(input, highlightCode) {
  if (!input) return '';
  const text = String(input);
  const root = document.createElement('div');
  if (!window.DOMPurify?.isSupported || !window.marked?.parse) {
    root.textContent = text;
    return root.innerHTML;
  }

  // Preserve literal code and mathematical syntax through Markdown parsing.
  // An input containing a matching token must not rewrite earlier output.
  let prefix = '@@AXIOM';
  while (text.includes(prefix)) prefix += 'X';
  const parts = [];
  const token = makePart => prefix + (parts.push(makePart) - 1) + '@@';
  const inline = (literal, expr) => token(() => equation(literal, expr, false));
  const display = (literal, expr) => token(() => equation(literal, expr, true));
  const processed = text
    .replace(/```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g, (_, lang, code) =>
      token(() => codeBlock(code, lang || 'c', highlightCode)))
    .replace(/`([^`\n]+?)`/g, (_, code) => token(() => {
      const el = document.createElement('code');
      el.className = 'inline-code-badge';
      el.textContent = code;
      return el;
    }))
    .replace(/\$\$([\s\S]+?)\$\$/g, display)
    .replace(/\\\[([\s\S]+?)\\\]/g, display)
    .replace(/\\\(([\s\S]+?)\\\)/g, inline)
    .replace(/(?<!\\)\$([^$\n]+?)(?<!\\)\$/g, (literal, expr) =>
      /^\s*\d+([.,]\d+)?\s*$/.test(expr) ? literal : inline(literal, expr));

  try {
    const html = window.marked.parse(processed, { breaks: true, gfm: true });
    root.append(window.DOMPurify.sanitize(html, markdownPolicy));
  } catch {
    root.textContent = processed;
  }
  if (!parts.length) return root.innerHTML;

  // Do not substitute HTML into links, image URLs or a previously restored block.
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let el = walk.nextNode(); el; el = walk.nextNode()) {
    if (el.data.includes(prefix)) nodes.push(el);
  }
  const pattern = new RegExp(prefix + '(\\d+)@@', 'g');
  for (const node of nodes) {
    const fragment = document.createDocumentFragment();
    let offset = 0;
    for (const match of node.data.matchAll(pattern)) {
      const makePart = parts[Number(match[1])];
      if (!makePart) continue;
      fragment.append(node.data.slice(offset, match.index), makePart());
      offset = match.index + match[0].length;
    }
    fragment.append(node.data.slice(offset));
    node.replaceWith(fragment);
  }
  return root.innerHTML;
}
