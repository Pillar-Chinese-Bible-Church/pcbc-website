// Build only immutable pages and conditional current-document writes here.
// The latter become visible together with the release pointer and receipt.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { currentRecords, packContent } from "./content-pages.mjs";
import { sha } from "./release.mjs";
import { batch } from "./release-store.mjs";
import { editorial } from "./workspace.mjs";
import { prepareHistory } from "./record-history.mjs";

export function usesCollections(pointer) {
  const format = pointer.fields.storageFormat;
  if (format === undefined) return false;
  assert.deepEqual(format, { integerValue: "3" }, "Unsupported storage format");
  return true;
}

// Firestore can elide empty repeated fields when serializing its REST response.
function normalized(value) {
  if (value.arrayValue) {
    const items = value.arrayValue.values ?? [];
    return { arrayValue: items.length ? { values: items.map(normalized) } : {} };
  }
  if (value.mapValue) {
    const entries = Object.entries(value.mapValue.fields ?? {});
    return { mapValue: entries.length ? {
      fields: Object.fromEntries(entries.map(([key, item]) => [key, normalized(item)])),
    } : {} };
  }
  return value;
}

function stamped(fields, sourceSha) {
  return { ...fields, _publication: { mapValue: { fields: {
    ...fields._publication.mapValue.fields, lastChangedSha: { stringValue: sourceSha },
  } } } };
}

function removed(sourceSha) {
  return { _publication: { mapValue: { fields: {
    state: { stringValue: "removed" }, lastChangedSha: { stringValue: sourceSha },
  } } } };
}

export function currentFieldsMatch(fields, expected) {
  const sourceSha = fields?._publication?.mapValue?.fields?.lastChangedSha?.stringValue;
  if (typeof sourceSha !== "string" || !sha.test(sourceSha)) return false;
  const target = expected ? stamped(expected, sourceSha) : removed(sourceSha);
  return isDeepStrictEqual(normalized({ mapValue: { fields } }), normalized({ mapValue: { fields: target } }));
}

export async function stageCollections({ store, pointer, view, content, media, lease, conversion }) {
  const active = usesCollections(pointer);
  if (!active && !conversion) return;
  assert(!conversion || (!active && pointer.fields.publicationFrozen?.booleanValue === true));
  const next = editorial(content);
  const { roots, pages, maxDocumentBytes } = packContent(next, media);
  const before = active ? currentRecords(editorial(view.content)) : new Map();
  const after = currentRecords(next);
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter(path => !isDeepStrictEqual(before.get(path), after.get(path)));
  // Reserve room for lease, release, revision, approval and pointer. Never
  // split one activation into separately observable groups of current rows.
  const editorialChange = active && view.content.sourceSha !== next.sourceSha;
  assert(!active || editorialChange || !changed.length, "Rebuild cannot mutate approved content");
  assert(changed.length * (editorialChange ? 2 : 1) <= 495, "Too many current records for one publication");
  const current = new Map(), priorStamps = new Map();
  await batch(changed, async path => {
    const doc = await store.doc(path, lease.check);
    const prior = before.get(path);
    // A new key may replace a previous removal marker but seed writes must
    // always be create-only. Any drift or key collision stops publication.
    if (conversion || !doc) assert(!doc && !prior, "Current record collision or missing record");
    else assert(currentFieldsMatch(doc.fields, prior), "Current record differs from approved base");
    priorStamps.set(path, doc?.fields._publication.mapValue.fields.lastChangedSha.stringValue ?? null);
    const target = after.get(path);
    const fields = target ? stamped(target, next.sourceSha) : removed(next.sourceSha);
    current.set(path, { fields, currentDocument: doc ? { updateTime: doc.updateTime } : { exists: false } });
  }, lease);
  const history = editorialChange ? prepareHistory(view, next, media, priorStamps) : undefined;
  await batch([...pages], ([hash, fields]) => store.stageContentPage(hash, fields, lease), lease);
  let readRoot;
  if (store.stageReadIndex) {
    const { stageReadIndex } = await import("./read-index.mjs");
    readRoot = await stageReadIndex(store, next, media, lease);
  }
  return { roots, current, history, readRoot, maxDocumentBytes: Math.max(maxDocumentBytes, history?.maxBytes ?? 0) };
}
