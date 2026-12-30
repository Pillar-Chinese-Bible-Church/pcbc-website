import test from "node:test";
import assert from "node:assert/strict";
import { fixture, memory, at } from "../rendering-pilot/fixture.mjs";
import { index } from "./index-fixture.mjs";
import { canonical, digest } from "../../google/release.mjs";
import { snapshot } from "../../google/workspace.mjs";
import { historical, readPublished } from "../../google/direct-read.mjs";
import { packContent } from "../../google/content-pages.mjs";
import { planRetirement } from "../../google/retire-content-pages.mjs";

const prefix = "projects/demo/databases/test/documents/";
const str = stringValue => ({ stringValue });
const current = "1".repeat(64), rollback = "2".repeat(64);
const inline = "3".repeat(64), converted = "4".repeat(64), paged = "5".repeat(64);
const path = id => "websiteReleases/" + id;

async function setup() {
  const first = fixture(), store = memory(first, inline);
  const { docs } = store;
  const content = structuredClone(first.content);
  content.sourceSha = "f".repeat(40);
  content.lessons.items[0].title.en = "Corrected lesson";
  const data = snapshot(content);
  const set = (key, fields) => docs.set(key, { fields });
  function pages(version, key) {
    const { roots, pages } = packContent(version.content, {});
    for (const [hash, fields] of pages) set("websiteContentPages/" + hash, fields);
    set(path(key), { sourceSha: str(version.content.sourceSha), contentRevision: str(version.contentRevision),
      releaseId: str(key), storageFormat: { integerValue: "3" }, contentRoots: str(canonical(roots)) });
    return roots;
  }
  // A conversion rebuild shares an inline original. A later approval has
  // pages as its original, reused by the last frozen pre-record release.
  pages(first, converted);
  const roots = pages(data, paged);
  const frozen = "6".repeat(64);
  pages(data, frozen);
  set("websiteRevisions/" + content.sourceSha, { record: str(canonical({
    sourceSha: content.sourceSha, previousSha: first.content.sourceSha, releaseId: paged,
    contentRevision: data.contentRevision, contentVersion: 2, storageFormat: 3, mediaRoot: roots.media,
    approvalId: "8f17163a-d54a-4912-b512-2807ce5781bd", expiredAt: null,
  })) });
  const pointer = docs.get("website/active");
  Object.assign(pointer.fields, { releaseId: str(current), websiteBuild: str("d".repeat(64)),
    sourceSha: str(content.sourceSha), contentRevision: str(data.contentRevision), recordVersion: { integerValue: "1" } });
  set(path(current), { ...pointer.fields });
  const root = index({ docs, set, data });
  set(path(rollback), { ...pointer.fields, releaseId: str(rollback) });
  pointer.fields.rollbackId = str(rollback);
  set("website/recordMigration", { releaseId: str(frozen), activatedRelease: str(rollback),
    contentRevision: str(data.contentRevision), baseline: str(content.sourceSha), readRoot: str(root) });
  for (const [key, doc] of docs) Object.assign(doc, { name: prefix + key, updateTime: new Date(at).toISOString() });
  store.active = async () => docs.get("website/active");
  store.listLegacy = async name => [...docs.values()].filter(doc => doc.name.startsWith(prefix + name + "/"));
  const view = await readPublished(store, pointer);
  return { store, pointer, view, plan: () => planRetirement(store, pointer, view) };
}

test("retire shared trees and recover original inline and paged approvals without a single page read", async () => {
  const { store, pointer, view, plan } = await setup();
  const before = structuredClone(store.docs);
  const history = () => Promise.all([view.summary.sourceSha, view.summary.previousSha].map(s => historical(store, s)));
  const approvals = await history();
  const { report, releases, pages } = await plan();
  assert.deepEqual(store.docs, before);
  assert.equal(report.releases, 3);
  assert.equal(pages.length, 5);
  assert.equal(report.revisions, 2);
  assert.equal(report.planSha, (await plan()).report.planSha);
  for (const { doc, fields } of releases) {
    const { contentRoots, ...prior } = doc.fields;
    assert.deepEqual(fields, { ...prior, retiredPages: str(digest(contentRoots.stringValue)) });
    doc.fields = fields;
  }
  for (const page of pages) store.docs.delete(page.name.slice(prefix.length));
  store.reads.length = 0;
  assert.deepEqual(await history(), approvals);
  assert.deepEqual(await readPublished(store, pointer), view);
  assert(!store.reads.some(key => key.startsWith("websiteContentPages/")));
  await assert.rejects(plan());
  store.docs.get(path(paged)).fields.retiredPages = str("b".repeat(64));
  await assert.rejects(history());
});

test("retirement rejects stale, incomplete and corrupt inventories and pins the retry to the new generation", async () => {
  const { store, pointer, plan } = await setup();
  const { report, pages } = await plan();
  const { docs } = store;
  pointer.fields.rollbackId = str(paged);
  await assert.rejects(plan(), /requires legacy storage/);
  pointer.fields.rollbackId = str(rollback);
  const root = "websiteReadIndexes/" + pointer.fields.readRoot.stringValue;
  const priorIndex = docs.get(root);
  docs.delete(root);
  await assert.rejects(plan(), /Rollback index incomplete/);
  docs.set(root, priorIndex);
  docs.set("website/active", { ...pointer, updateTime: new Date(at + 1).toISOString() });
  await assert.rejects(plan(), /Publication changed/);
  docs.set("website/active", pointer);
  const page = pages[0], original = page.fields;
  page.fields = { payload: str("{}") };
  await assert.rejects(plan(), /page digest/);
  page.fields = original;
  const orphan = "websiteContentPages/" + "7".repeat(64);
  docs.set(orphan, { ...page, name: prefix + orphan });
  await assert.rejects(plan(), /Unreferenced/);
  docs.delete(orphan);
  const release = docs.get(path(converted)).fields;
  const valid = release.contentRoots;
  release.contentRoots = docs.get(path(paged)).fields.contentRoots;
  await assert.rejects(plan(), /Replacement differs/);
  release.contentRoots = valid;
  assert.equal((await plan()).report.planSha, report.planSha);
  page.updateTime = new Date(at + 1).toISOString();
  assert.notEqual((await plan()).report.planSha, report.planSha);
  docs.delete(page.name.slice(prefix.length));
  await assert.rejects(plan(), /Missing content page/);
});
