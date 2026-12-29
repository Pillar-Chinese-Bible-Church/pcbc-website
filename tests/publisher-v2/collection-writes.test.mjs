import assert from "node:assert/strict";
import test from "node:test";
import { dataFields } from "../../google/approved-assets.mjs";
import { stageCollections } from "../../google/collection-writes.mjs";
import { currentRecords, packContent } from "../../google/content-pages.mjs";
import { indexedCandidate } from "../../google/direct-content.mjs";
import { historical, indexRevision, readPublished } from "../../google/direct-read.mjs";
import { digest, canonical } from "../../google/release.mjs";
import { inspectRecordHistory } from "../../google/inspect-record-history.mjs";
import { reconstructHistory, retentionReport } from "../../google/record-history.mjs";
import { googleStore } from "../../google/release-store.mjs";
import { fake, init, simple, approvalId, uuid2 } from "../fixtures/direct.js";
import { fixture } from "../rendering-pilot/fixture.mjs";

const build = "b".repeat(64), initial = "a".repeat(40), converted = "c".repeat(64);
const event = "events/welcome";
function setup() {
  const f = fake(), data = fixture();
  const { manifest } = simple(data);
  init(f, data, manifest);
  const fields = f.docs.get("website/active").fields;
  f.set("website/active", { ...fields, publicationFrozen: { booleanValue: true }, websiteBuild: { stringValue: build } });
  return { ...f, data, manifest };
}

// Test the Firestore write boundary without a live render. Deployment and
// preview tests separately exercise the trusted conversion plan and handoff.
async function seed({ store, manifest }) {
  const pointer = await store.active(), view = await readPublished(store, pointer);
  return store.exclusive(converted, async lease => {
    const conversion = { planSha: "e".repeat(64), build, releaseId: manifest.releaseId, updateTime: pointer.updateTime };
    const collections = await stageCollections({ store, pointer, view, content: view.content,
      media: view.media, lease, conversion });
    return store.activate(pointer, { ...manifest, releaseId: converted }, undefined,
      { build, create: [], lease, transition: "enable", collections, conversion });
  });
}

async function update({ store }, sourceSha, change, approval = null) {
  const pointer = await store.active();
  const view = await readPublished(store, pointer, pointer.fields.directVersion.integerValue);
  const content = structuredClone(view.content), media = { ...view.media };
  content.sourceSha = sourceSha;
  change(content, media);
  const contentRevision = indexRevision(content, media);
  const fields = dataFields({ sourceSha, contentRevision, rendererDigest: build, websiteBuild: build,
    staticReleaseId: converted, assetDigest: "e".repeat(64), calendarAt: "2026-12-28T00:00:00.000Z" });
  const releaseId = fields.releaseId.stringValue;
  const result = { releaseId, sourceSha, contentRevision, previousSha: view.content.sourceSha,
    approvalId: approval, expiredAt: approval ? null : 1234 };
  const create = [["websiteRevisions/" + sourceSha, { ...result, media, contentVersion: 2 }]];
  if (approval) create.push(["websiteApprovals/" + approval, { requestHash: build, result }]);
  return store.exclusive(releaseId, async lease => {
    const collections = await stageCollections({ store, pointer, view, content, media, lease });
    return store.activateData(pointer, fields, undefined, create, lease, collections);
  });
}

test("interrupted seed stages only immutable pages and rejects collisions before switching", async () => {
  const f = setup(), base = await f.store.active();
  f.flags.conflict = true;
  await assert.rejects(seed(f), /superseded/);
  assert.deepEqual((await f.store.active()).fields, base.fields);
  assert(!f.docs.has("website/collectionMigration"));
  assert(!f.docs.has(event) && !f.docs.has("websiteReleases/" + converted));
  const page = [...f.docs.keys()].find(key => key.startsWith("websiteContentPages/"));
  const index = [...f.docs.keys()].find(key => key.startsWith("websiteReadIndexes/"));
  const stagedIndex = f.docs.get(index);
  f.set(index, { payload: { stringValue: "index collision" } });
  await assert.rejects(seed(f), /page verification/);
  assert.equal(f.docs.get(index).fields.payload.stringValue, "index collision");
  f.docs.set(index, stagedIndex);
  const original = f.docs.get(page);
  f.set(page, { payload: { stringValue: "corrupt" } });
  await assert.rejects(seed(f), /page verification/);
  assert.equal(f.docs.get(page).fields.payload.stringValue, "corrupt");
  f.docs.set(page, original);
  f.set(event, { unexpected: { booleanValue: true } });
  await assert.rejects(seed(f), /collision/);
  assert.equal(f.commits.length, 0);
  f.docs.delete(event);
  await seed(f);
  assert(f.commits[0].includes("website/collectionMigration"));
  assert.equal(f.docs.get("website/collectionMigration").fields.activatedRelease.stringValue, converted);
  assert.deepEqual(f.docs.get(page), original);
  const snapshot = f.docs.get("websiteReleases/" + converted).fields;
  assert.equal(snapshot.readRoot.stringValue, (await f.store.active()).fields.readRoot.stringValue);
  assert(f.docs.has("websiteReadIndexes/" + snapshot.readRoot.stringValue));
  assert(![...f.docs.keys()].some(k => k.startsWith("websiteContentHistory/")));
  assert(!snapshot.contentJson && snapshot.storageFormat.integerValue === "3");
  assert.deepEqual(JSON.parse(snapshot.contentRoots.stringValue), packContent(f.data.content, {}).roots);
  for (const path of currentRecords(f.data.content).keys()) {
    assert(f.commits[0].includes(path));
    assert.equal(f.docs.get(path).fields._publication.mapValue.fields.lastChangedSha.stringValue, initial);
  }
  assert.deepEqual((await historical(f.store, initial)).content, f.data.content);
  const pointer = await f.store.active();
  await assert.rejects(f.store.exclusive(converted, lease => f.store.activate(pointer, f.manifest, "{}",
    { build, create: [], lease })), /downgrade/);
});

test("row drift or a concurrent row write cannot advance an approval or its revision", async () => {
  const f = setup();
  await seed(f);
  const base = await f.store.active();
  const source = "d".repeat(40);
  const edit = content => { content.events.items[0].title.en = "Updated"; };
  const prior = f.docs.get(event);
  const tampered = structuredClone(prior.fields);
  tampered.title.mapValue.fields.en.stringValue = "Unreviewed";
  f.set(event, tampered);
  await assert.rejects(update(f, source, edit, approvalId), /approved base/);
  f.docs.set(event, prior);
  f.flags.onCommit = writes => {
    if (writes.some(w => w.update?.name.endsWith("/" + event))) f.set(event, prior.fields);
  };
  assert.equal(await update(f, source, edit, approvalId), false);
  assert.deepEqual(await f.store.active(), base);
  assert(!f.docs.has("websiteApprovals/" + approvalId));
  assert(!f.docs.has("websiteRevisions/" + source));
  const body = "websiteContentHistory/" + digest(canonical(["pcbc-record-v1", source, event]));
  assert(!f.docs.has(body));
  f.flags.onCommit = undefined;
  f.set(body, { payload: { stringValue: "occupied" } });
  assert.equal(await update(f, source, edit, approvalId), false);
  assert.deepEqual(await f.store.active(), base);
  assert(!f.docs.has("websiteRevisions/" + source));
  assert.equal(f.docs.get(body).fields.payload.stringValue, "occupied");
  f.docs.delete(body);
  assert(await update(f, source, edit, approvalId));
  const receipt = JSON.parse(f.docs.get("websiteApprovals/" + approvalId).fields.record.stringValue);
  assert.equal(receipt.result.sourceSha, source);
  const current = await f.store.active();
  assert.deepEqual(current.fields.readRoot, f.docs.get("websiteReleases/" + receipt.result.releaseId).fields.readRoot);
  assert.notDeepEqual(current.fields.readRoot, base.fields.readRoot);
  const head = await readPublished(f.store, current, "2");
  assert.deepEqual(await reconstructHistory(f.store, head, initial), { content: f.data.content, media: {} });
  assert.equal(head.summary.history, undefined);
  assert.equal(f.docs.get(body).fields.payload.stringValue, canonical(f.data.content.events.items[0]));
  assert(!receipt.result.storageFormat);
  assert.deepEqual(f.commits.at(-1).sort(), ["website/publisherLease", "website/active", event, body,
    "websiteReleases/" + receipt.result.releaseId, "websiteRevisions/" + source,
    "websiteApprovals/" + approvalId].sort());
  const revision = JSON.parse(f.docs.get("websiteRevisions/" + source).fields.record.stringValue);
  assert(!revision.media && revision.storageFormat === 3);
  assert.match(revision.mediaRoot, /^[a-f0-9]{64}$/);
  assert.equal(f.docs.get(event).fields.title.mapValue.fields.en.stringValue, "Updated");
  assert.equal((await historical(f.store, source)).content.events.items[0].title.en, "Updated");
  assert.deepEqual((await historical(f.store, initial)).content, f.data.content);
});

test("expiry removes current content, retains history and permits a reviewed key reuse", async () => {
  const f = setup(), source = "f".repeat(40);
  await seed(f);
  assert(await update(f, source, content => { content.events.items.length = 0; }));
  assert.deepEqual(f.docs.get(event).fields, { _publication: { mapValue: { fields: {
    state: { stringValue: "removed" }, lastChangedSha: { stringValue: source },
  } } } });
  assert(!f.commits.at(-1).some(path => path.startsWith("websiteApprovals/")));
  assert(await update(f, "e".repeat(40), content => {
    content.events.items.push(f.data.content.events.items[0]);
  }, approvalId));
  assert.equal(f.docs.get(event).fields._publication.mapValue.fields.state.stringValue, "active");
  const head = await readPublished(f.store, await f.store.active(), "2");
  const audit = JSON.parse(f.docs.get("websiteRevisions/" + head.content.sourceSha).fields.history.stringValue);
  assert.equal(audit.rows[0].priorStamp, source);
  assert.equal(audit.rows[0].before, null);
  assert.deepEqual(await reconstructHistory(f.store, head, initial), { content: f.data.content, media: {} });
  assert.equal((await reconstructHistory(f.store, head, source)).content.events.items.length, 0);
  assert.equal((await historical(f.store, source)).content.events.items.length, 0);
  assert.deepEqual((await historical(f.store, initial)).content, f.data.content);
});

test("a second bounded bulletin can exceed the legacy aggregate limit but a single oversized row cannot", async () => {
  const f = setup();
  await seed(f);
  for (const [index, approval] of [approvalId, uuid2, null].entries()) {
    const pointer = await f.store.active();
    const view = await readPublished(f.store, pointer, pointer.fields.directVersion.integerValue);
    const program = Array(approval ? 16 : 26).fill({ label: { zh: "讲".repeat(12000), en: "Program" } });
    const row = { ...view.content.sermons.items[index], bulletin: { program, announcements: [] } };
    const input = { baseReleaseId: view.summary.releaseId, collection: "sermons", key: row.date, row };
    const preview = source => indexedCandidate(source, input, f.flags.wall, build);
    if (!approval) {
      assert.throws(() => preview(view), { status: 413, message: "recordLimit" });
      assert.equal(f.commits.length, 3);
      break;
    }
    const next = preview(view).content;
    if (index === 1) {
      assert(Buffer.byteLength(JSON.stringify(next)) > 1024 ** 2);
      assert.throws(() => preview({ ...view, storageFormat: undefined }), { status: 413, message: "contentLimit" });
    }
    assert(await update(f, next.sourceSha, content => { content.sermons.items[index] = row; }, approval));
    assert.deepEqual((await historical(f.store, next.sourceSha)).content, next);
    assert.equal(f.commits.at(-1).filter(path => path.startsWith("sermons/")).length, 1);
  }
});

test("the current-record inventory follows page tokens only for the three published collections", async () => {
  const calls = [];
  const store = googleStore(async url => {
    if (url.startsWith("http://metadata.google.internal/"))
      return Response.json({ access_token: "fixture", expires_in: 600 }, { headers: { "metadata-flavor": "Google" } });
    const u = new URL(url), token = u.searchParams.get("pageToken");
    calls.push(token);
    assert(u.pathname.endsWith("/documents/sermons"));
    const name = u.pathname.slice("/v1/".length) + (token ? "/second" : "/first");
    return Response.json({ documents: [{ name, fields: {}, updateTime: "stamp" }],
      nextPageToken: token ? undefined : "page+2=" });
  });
  await assert.rejects(store.listCurrent("websiteApprovals"));
  assert.equal((await store.listCurrent("sermons")).length, 2);
  assert.deepEqual(calls, [null, "page+2="]);
});

test("history keeps the prior 90 days and any older chain required by a pending decision", async () => {
  const f = setup();
  await seed(f);
  const first = "1".repeat(40), second = "2".repeat(40), third = "3".repeat(40);
  const day = 86400000;
  const prior = structuredClone(f.data.content);
  const rev = source => f.docs.get("websiteRevisions/" + source);
  for (const source of [first, second, third]) {
    assert(await update(f, source, content => {
      if (source === first) content.lessons.items.splice(1, 1);
      else content.sermons.items[1].title.en = source;
    }));
    rev(source).createTime = rev(source).updateTime;
    f.flags.wall += 45 * day;
  }
  const head = await readPublished(f.store, await f.store.active(), "2");
  assert.deepEqual((await reconstructHistory(f.store, head, initial)).content, prior);
  assert.deepEqual((await reconstructHistory(f.store, head, second)).content, (await historical(f.store, second)).content);
  const cutoff = Date.parse(rev(second).createTime) + 90 * day;
  const at = (now, protectedRevisions) => retentionReport(f.store, head, { now, protectedRevisions });
  const boundary = await at(cutoff, []);
  assert.equal(boundary.baseline, initial);
  assert.equal(boundary.oldestRetained, first);
  assert.equal(boundary.candidates, 1);
  assert.equal((await at(cutoff + 1, [])).candidateBodies, 2);
  assert.equal((await at(cutoff + 1, [first])).candidateBodies, 1);
  assert.equal((await at(cutoff + 1, [initial])).heldPastWindow, 2);
  assert.equal((await at(cutoff + 1)).candidateBodies, 0);
  await assert.rejects(at(cutoff, ["e".repeat(40)]), /Hold outside/);
  const audit = JSON.parse(rev(second).fields.history.stringValue);
  const key = "websiteContentHistory/" + audit.rows[0].keyHash;
  const original = f.docs.get(key);
  f.docs.delete(key);
  await assert.rejects(at(cutoff, []), /Missing record history/);
  f.set(key, { payload: { stringValue: "null" } });
  await assert.rejects(reconstructHistory(f.store, head, initial));
  f.docs.set(key, original);
  audit.rows[0].index = 0;
  rev(second).fields.history.stringValue = canonical(audit);
  await assert.rejects(reconstructHistory(f.store, head, initial));
});

test("a deterministic full reactivation binds the index without mutating an older release", async () => {
  const f = setup();
  await seed(f);
  const path = "websiteReleases/" + converted;
  const prior = f.docs.get(path).fields;
  const root = prior.readRoot.stringValue;
  delete prior.readRoot;
  delete f.docs.get("website/active").fields.readRoot;
  const pointer = await f.store.active(), view = await readPublished(f.store, pointer);
  await f.store.exclusive(converted, async lease => {
    const collections = await stageCollections({ store: f.store, pointer, view, content: view.content,
      media: view.media, lease });
    await f.store.activate(pointer, { ...f.manifest, releaseId: converted }, undefined,
      { build, create: [], lease, transition: "freeze", collections });
  });
  assert.equal((await f.store.active()).fields.readRoot.stringValue, root);
  assert.deepEqual(f.docs.get(path).fields, prior);
  assert.equal(f.docs.get(path).fields.readRoot, undefined);
  assert(!f.commits.at(-1).some(k => k.startsWith("websiteContentHistory/")));
});

test("history reverses media and multi-event expiry in order, report never mutates data", async () => {
  const f = setup();
  await seed(f);
  const first = "1".repeat(40), source = "2".repeat(40);
  assert(await update(f, first, (content, media) => {
    const original = content.events.items[0];
    for (const slug of ["first", "second"]) {
      const name = "event-" + slug + ".jpg";
      media[name] = digest(slug);
      content.events.items.push({ ...original, slug, image: "/images/" + name });
    }
  }, approvalId));
  const before = await historical(f.store, first);
  assert(await update(f, source, (content, media) => {
    content.events.items = [content.events.items[1]];
    delete media["event-second.jpg"];
  }));
  const pointer = await f.store.active(), head = await readPublished(f.store, pointer, "2");
  assert.deepEqual(await reconstructHistory(f.store, head, first), { content: before.content, media: before.media });
  assert.deepEqual(await reconstructHistory(f.store, head, initial), { content: f.data.content, media: {} });
  for (const hash of [source, first]) {
    const doc = f.docs.get("websiteRevisions/" + hash);
    doc.createTime = doc.updateTime;
  }
  const reader = { doc: f.store.doc, active: f.store.active, listCurrent: collection =>
    [...f.docs].filter(([key]) => key.startsWith(collection + "/")).map(([, value]) => value) };
  const now = f.flags.wall + 100 * 86400000;
  const holds = { subscriber: source, pending: [], recovery: [], jobs: [],
    releaseId: head.summary.releaseId, updateTime: pointer.updateTime };
  const snapshot = structuredClone(f.docs);
  assert.equal((await inspectRecordHistory(reader, now)).candidateBodies, 0);
  const report = await inspectRecordHistory(reader, now, holds);
  assert.equal(report.candidates, 1);
  assert.equal(report.candidateBodies, 2);
  assert.equal(report.oldestRetained, first); // rollbackId
  await assert.rejects(inspectRecordHistory(reader, now, { ...holds, updateTime: "stale" }));
  assert.equal((await inspectRecordHistory(reader, now, { ...holds, pending: [initial] })).candidateBodies, 0);
  assert.deepEqual(f.docs, snapshot);
  const audit = JSON.parse(f.docs.get("websiteRevisions/" + source).fields.history.stringValue);
  audit.assets[0][1] = "1".repeat(64);
  f.docs.get("websiteRevisions/" + source).fields.history.stringValue = canonical(audit);
  await assert.rejects(reconstructHistory(f.store, head, first));
});
