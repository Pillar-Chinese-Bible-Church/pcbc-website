// One-time operator plan only. The writer must compare the reviewed plan
// again under its lease and condition every mutation on the listed generation.
import assert from "node:assert/strict";
import { canonical, digest, id, sha } from "./release.mjs";
import { packContent, unpackContent } from "./content-pages.mjs";
import { checkIndex, historical, parseRevision } from "./direct-read.mjs";
import { packReadIndex } from "./read-index.mjs";
import { reconstructHistory } from "./record-history.mjs";

function generation(doc) {
  assert(doc?.fields && typeof doc.name === "string" && Number.isFinite(Date.parse(doc.updateTime)),
    "Incomplete retirement inventory");
  return [doc.name, doc.updateTime, digest(canonical(doc.fields))];
}

async function inventory(store, prefix, name, pattern) {
  const docs = new Map();
  const collection = prefix + name + "/";
  for (const doc of await store.listLegacy(name)) {
    generation(doc);
    assert(doc.name.startsWith(collection));
    const key = doc.name.slice(collection.length);
    assert.match(key, pattern);
    assert(!docs.has(key), "Repeated inventory entry");
    docs.set(key, doc);
  }
  return new Map([...docs].sort(([a], [b]) => a < b ? -1 : 1));
}

function recordRelease(releases, key) {
  assert.match(key, id);
  const { fields } = releases.get(key);
  assert.equal(fields.releaseId.stringValue, key);
  assert.equal(fields.storageFormat.integerValue, "3");
  assert.equal(fields.recordVersion?.integerValue, "1", "Release still requires legacy storage");
  assert(!fields.contentRoots && !fields.retiredPages && !fields.contentJson && !fields.retiredInventory);
  assert.match(fields.readRoot.stringValue, id);
  return fields;
}

export async function planRetirement(store, pointer, view) {
  generation(pointer);
  assert(pointer.name.endsWith("/documents/website/active"));
  const prefix = pointer.name.slice(0, -"website/active".length);
  const { fields, updateTime } = pointer;
  const build = fields.websiteBuild.stringValue, rollbackId = fields.rollbackId.stringValue;
  const { sourceSha, releaseId, contentRevision } = view.summary;
  assert.match(build, id);
  assert.equal(fields.recordVersion.integerValue, "1");
  assert.equal(fields.storageFormat.integerValue, "3");
  assert(!fields.contentRoots && !fields.contentJson);
  assert.equal(sourceSha, view.content.sourceSha);
  checkIndex(view.content, contentRevision, view.media);

  const [all, revisions, pages, migration] = await Promise.all([
    inventory(store, prefix, "websiteReleases", id),
    inventory(store, prefix, "websiteRevisions", sha),
    inventory(store, prefix, "websiteContentPages", id),
    store.doc("website/recordMigration"),
  ]);
  generation(migration);
  assert.equal(migration.name, prefix + "website/recordMigration");
  const receipt = migration.fields;
  const baseline = receipt.baseline.stringValue;
  assert.match(baseline, sha);
  const active = recordRelease(all, releaseId);
  for (const key of ["releaseId", "sourceSha", "contentRevision", "readRoot"])
    assert.deepEqual(fields[key], active[key]);
  assert.equal(active.sourceSha.stringValue, sourceSha);
  assert.equal(active.contentRevision.stringValue, contentRevision);
  assert.notEqual(rollbackId, releaseId);
  const rollback = recordRelease(all, rollbackId);
  const switched = recordRelease(all, receipt.activatedRelease.stringValue);
  assert.equal(switched.sourceSha.stringValue, baseline);
  assert.deepEqual(switched.contentRevision, receipt.contentRevision);
  assert.deepEqual(switched.readRoot, receipt.readRoot);
  const prior = all.get(receipt.releaseId.stringValue).fields;
  assert(prior.contentRoots && prior.sourceSha.stringValue === baseline);
  assert.deepEqual(prior.contentRevision, receipt.contentRevision);

  // Verify the whole editorial chain. A paged original must be reachable
  // through verified inverse changes, never through the pages being removed.
  const records = new Map();
  let key = sourceSha;
  while (key) {
    assert(!records.has(key), "Cyclic editorial chain");
    const revision = parseRevision(revisions.get(key), key);
    records.set(key, revision);
    key = revision.previousSha;
  }
  assert(records.has(baseline) && records.size === revisions.size, "Disconnected editorial history");
  const target = rollback.sourceSha.stringValue;
  assert.equal(records.get(target).contentRevision, rollback.contentRevision.stringValue);
  const recovered = await reconstructHistory(store, view, target);
  const index = packReadIndex(recovered.content, recovered.media);
  assert.equal(index.root, rollback.readRoot.stringValue, "Rollback index mismatch");
  for (const [hash, expected] of index.pages) {
    const stored = await store.doc("websiteReadIndexes/" + hash);
    assert(stored && canonical(stored.fields) === canonical(expected), "Rollback index incomplete");
  }
  const expected = new Map();
  for (const [source, revision] of records) {
    if (revision.recordVersion) continue;
    const original = all.get(revision.releaseId).fields;
    assert.equal(original.sourceSha.stringValue, source);
    assert.equal(original.contentRevision.stringValue, revision.contentRevision);
    if (revision.storageFormat === 3) {
      assert(original.contentRoots && revision.contentVersion === 2 && !revision.media);
      const restored = source === target ? recovered : await reconstructHistory(store, view, source);
      checkIndex(restored.content, revision.contentRevision, restored.media);
      expected.set(source, restored);
    } else {
      assert(revision.storageFormat === undefined && original.contentJson && !original.contentRoots);
    }
  }

  const used = new Set(), releases = [];
  for (const [release, doc] of all) {
    const { contentRoots, ...metadata } = doc.fields;
    assert(!metadata.retiredPages, "Retirement already started");
    if (!contentRoots) {
      assert(metadata.storageFormat?.integerValue !== "3" || metadata.recordVersion?.integerValue === "1",
        "Unknown paged release");
      continue;
    }
    assert.equal(metadata.releaseId.stringValue, release);
    assert.equal(metadata.storageFormat.integerValue, "3");
    assert(!metadata.recordVersion && !metadata.contentJson);
    const source = metadata.sourceSha.stringValue;
    const revision = records.get(source);
    assert(revision && !revision.recordVersion, "Unknown paged source");
    assert.equal(metadata.contentRevision.stringValue, revision.contentRevision);
    const roots = JSON.parse(contentRoots.stringValue);
    assert(contentRoots.stringValue === canonical(roots));
    if (revision.storageFormat === 3) assert.equal(revision.mediaRoot, roots.media);
    const decoded = await unpackContent(roots, source, path => {
      const hash = path.split("/")[1];
      used.add(hash);
      return pages.get(hash);
    });
    // An earlier conversion rebuild may share the SHA of an inline
    // original. Its own verified inline revision remains independent.
    if (!expected.has(source)) {
      const { content, media } = await historical(store, source);
      expected.set(source, { content, media });
    }
    assert(canonical(decoded) === canonical(expected.get(source)), "Replacement differs from legacy snapshot");
    // Readers regenerate this exact tree to validate the retired-page digest.
    const restored = expected.get(source);
    assert.equal(canonical(packContent(restored.content, restored.media).roots), contentRoots.stringValue);
    releases.push({ doc, fields: { ...metadata, retiredPages: { stringValue: digest(contentRoots.stringValue) } } });
  }
  assert(used.size && used.size === pages.size, "Unreferenced or missing content pages");
  assert.deepEqual(await store.active(), pointer, "Publication changed during retirement planning");
  const inventorySha = digest(canonical({
    documents: [pointer, migration, ...all.values(), ...revisions.values(), ...pages.values()].map(generation),
    replacements: releases.map(({ fields }) => digest(canonical(fields))),
  }));
  const summary = { build, releaseId, updateTime, sourceSha, contentRevision, rollbackId, pages: pages.size,
    releases: releases.length, revisions: revisions.size, inventorySha };
  return { report: { ...summary, planSha: digest(canonical(summary)) }, releases, pages: [...pages.values()] };
}
