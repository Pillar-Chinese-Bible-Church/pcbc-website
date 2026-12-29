import assert from "node:assert/strict";
import test from "node:test";
import { dataFields } from "../../google/approved-assets.mjs";
import { stageCollections } from "../../google/collection-writes.mjs";
import { currentRecords, packContent } from "../../google/content-pages.mjs";
import { indexedCandidate } from "../../google/direct-content.mjs";
import { historical, indexRevision, readPublished } from "../../google/direct-read.mjs";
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
  const content = structuredClone(view.content), media = view.media;
  content.sourceSha = sourceSha;
  change(content);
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
  f.flags.onCommit = undefined;
  assert(await update(f, source, edit, approvalId));
  const receipt = JSON.parse(f.docs.get("websiteApprovals/" + approvalId).fields.record.stringValue);
  assert.equal(receipt.result.sourceSha, source);
  assert(!receipt.result.storageFormat);
  assert.deepEqual(f.commits.at(-1).sort(), ["website/publisherLease", "website/active", event,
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
