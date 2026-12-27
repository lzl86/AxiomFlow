// Legacy slices stored the same image both in imageUrl and as Markdown text.
// Keep the saved graph intact and separate image bytes from text at read time.
const INLINE_IMAGE = /data:image\/[\w.+-]+(?:;[\w.-]+=[\w.-]+)*;base64,[a-z0-9+/=_-]+/i;

export function withoutImageData(text) {
  if (!INLINE_IMAGE.test(text)) return text;
  return text.replace(new RegExp(INLINE_IMAGE.source, 'gi'), '')
    .replace(/!\[[^\]\n]*\]\(\s*\)/g, '').trim();
}

export function isSlice(node) {
  if (node.kind !== 'material') return false;
  if (node.ocrStatus || node.imageUrl || node.ocrSource || node.id?.startsWith('n_snip_')) return true;
  // A regular paper may embed a figure alongside useful paragraphs.
  return INLINE_IMAGE.test(node.excerpt ?? node.content ?? '') && !materialText(node);
}

export function sliceImage(node) {
  const url = node.imageUrl || node.content?.match(INLINE_IMAGE)?.[0] || node.excerpt?.match(INLINE_IMAGE)?.[0];
  return /^data:image\/(?:png|jpe?g|webp);base64,[a-z0-9+/]+=*$/i.test(url) ? url : '';
}

export function materialText(node) {
  return withoutImageData(node.excerpt ?? node.content ?? '');
}

// Older versions only edited excerpt, leaving the first transcription in content.
export function isManual(node) {
  return node.ocrStatus === 'manual' || (typeof node.excerpt === 'string' &&
    typeof node.content === 'string' && node.excerpt !== node.content &&
    !INLINE_IMAGE.test(node.excerpt));
}

export function sliceLabel(node) {
  if (node.ocrStatus === 'failed') return '识别失败 · 未纳入上下文';
  if (!sliceTranscription(node)) return '暂无可用转录 · 未纳入上下文';
  if (isManual(node)) return '人工编辑的切片转录 · 请对照截图';
  return '视觉模型转录与解读 · 未核验' + (node.ocrModel ? ' · ' + node.ocrModel : '');
}

export function sliceTranscription(node) {
  if (!['done', 'manual'].includes(node.ocrStatus)) return '';
  return materialText(node).trim();
}

export function editSlice(node, text) {
  if (!isManual(node) && node.ocrStatus === 'done' && materialText(node)) {
    node.ocrDraft = materialText(node);
    node.ocrDraftModel = node.ocrModel || '';
  }
  // Recover old images before replacing a Markdown-only placeholder.
  if (!node.imageUrl) node.imageUrl = sliceImage(node);
  node.ocrStatus = 'manual';
  node.excerpt = node.content = text;
  delete node.ocrModel;
}

export function setTranscription(node, text, model) {
  node.ocrStatus = 'done';
  node.ocrModel = model;
  node.excerpt = node.content = text;
  delete node.ocrDraft;
  delete node.ocrDraftModel;
}
