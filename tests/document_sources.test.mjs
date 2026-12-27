import test from "node:test";
import assert from "node:assert/strict";
import { documentDigest, sourceVersions, matchesDocument, findSourceDocument } from "../public/document_sources.js";

const a = { url: "/materials/a.pdf", name: "a.pdf" };
const b = { url: "/materials/b.pdf", name: "b.pdf" };
const old = { docUrl: a.url };
const anchor = { doc_name: a.name, doc_sha256: "first" };

test("use the bytes the reader opened, including non-text data", async () => {
  const hash = await documentDigest(new Uint8Array([0, 255, 123]));
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hash, await documentDigest(new Uint8Array([0, 254, 123])));
});

test("old notes follow a unique source but never guess between editions", () => {
  const versions = sourceVersions([{ source_anchor: anchor }]);
  assert.equal(matchesDocument(old, a, "changed", versions), false);
  assert.equal(matchesDocument(old, b, "first", versions), true);
  const both = sourceVersions([{ source_anchor: anchor },
    { ocrSource: { doc_name: a.name, doc_sha256: "changed" } }]);
  assert.equal(matchesDocument(old, a, "first", both), false);
  assert.equal(matchesDocument(old, a, "changed", both), false);
  assert.equal(matchesDocument({ ...old, doc_sha256: "changed" }, a, "changed", both), true);
});

test("source jumps prefer a re-upload that matches the saved edition", () => {
  const history = { readingPositions: { [b.url]: { ...b, doc_sha256: "first" } } };
  assert.equal(findSourceDocument(anchor, [a, b], history, "changed"), b);
  assert.equal(findSourceDocument(anchor, [a, b], { activeDoc: b }, "first"), b);
  assert.equal(findSourceDocument({ doc_name: a.name }, [a, b], {}, "first"), a);
});
