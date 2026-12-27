// Match the bytes the reader actually opened. A restored filename may now
// identify a different paper, and a re-upload can have a numbered suffix.
export async function documentDigest(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function sourceVersions(nodes) {
  const versions = new Map();
  for (const node of nodes) {
    for (const source of [node.source_anchor, node.annotation_ref, node.ocrSource]) {
      const name = source?.doc_name;
      const hash = source?.doc_sha256;
      if (!name || !hash) continue;
      // Never guess which of two editions a legacy note belongs to.
      if (versions.has(name) && versions.get(name) !== hash) versions.set(name, null);
      else versions.set(name, hash);
    }
  }
  return versions;
}

export function matchesDocument(note, doc, hash, versions) {
  if (!doc || !hash) return false;
  if (note.doc_sha256) return note.doc_sha256 === hash;
  if (note.docUrl) {
    const name = decodeURIComponent(note.docUrl.split('/').pop());
    if (versions.has(name)) return versions.get(name) === hash;
    return note.docUrl === doc.url || name === doc.name;
  }
  // Notes dating from before per-document annotations have only a title.
  return !note.docTitle || note.docTitle === doc.title || note.docTitle === doc.name;
}

export function findSourceDocument(source, catalog, graph, currentHash) {
  const hash = source.doc_sha256;
  if (hash) {
    const active = catalog.find(item => item.url === graph.activeDoc?.url);
    if (active && hash === currentHash) return active;
    const known = catalog.find(item => graph.readingPositions?.[item.url]?.doc_sha256 === hash);
    if (known) return known;
  }
  return catalog.find(item => item.name === source.doc_name);
}
