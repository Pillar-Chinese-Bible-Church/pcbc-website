import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { start, call } from "./fixture.mjs";
import { changes, end } from "../rendering-pilot/fixture.mjs";
import { inspectCollections } from "../../google/inspect-collections.mjs";
import { inspectRecordHistory } from "../../google/inspect-record-history.mjs";
import { jobConversion } from "../../google/collection-plan.mjs";
import { canonical } from "../../google/release.mjs";

function job(f, mode, settings) {
  return f.app(mode, { env: { ...f.env, PUBLISHER_MODE: mode, ...settings } });
}

async function publish(f, input) {
  const portal = f.app();
  const proof = await call(portal, "preview", input);
  const request = { ...input, previewDigest: proof.previewDigest, approvalId: randomUUID() };
  f.flags.lost = true;
  const result = await call(portal, "publish", request);
  assert.deepEqual(await call(portal, "publish", request), result);
  return result;
}

test("only a fully pinned rebuild can request conversion", () => {
  const pins = { COLLECTION_BUILD: "b".repeat(64), COLLECTION_RELEASE: "a".repeat(64),
    COLLECTION_PLAN_SHA: "4".repeat(64), COLLECTION_UPDATE_TIME: new Date().toISOString() };
  for (const PUBLISHER_MODE of ["recover", "portal", "expire", "history"])
    assert.throws(() => jobConversion({ ...pins, PUBLISHER_MODE }));
  for (const key of Object.keys(pins)) {
    const partial = { ...pins, PUBLISHER_MODE: "rebuild" };
    delete partial[key];
    assert.throws(() => jobConversion(partial));
  }
  assert.throws(() => jobConversion({ PUBLISHER_MODE: "rebuild", COLLECTION_HOLD: "b".repeat(64) }));
});

test("convert a frozen approval, serve both formats, publish, recover the edit and expire only the event", async t => {
  const f = await start();
  t.after(f.close);
  const portal = f.app(), history = f.app("history");
  const original = await call(portal, "active");
  const { lesson, bulletin } = await changes(f.data, original.releaseId);
  const first = await publish(f, lesson);
  const before = await call(history, "revision/" + first.sourceSha);
  const counts = (await inspectCollections(f.store, "preflight")).counts;
  await assert.rejects(inspectCollections(f.store, "plan"));
  const frozen = await job(f, "recover", { RECOVERY_RELEASE_ID: first.releaseId }).rebuild();
  const oldRelease = f.docs.get("websiteReleases/" + frozen.releaseId);
  const plan = await inspectCollections(f.store, "plan");
  assert.equal(plan.releaseId, frozen.releaseId);
  const pins = { COLLECTION_RELEASE: plan.releaseId, COLLECTION_PLAN_SHA: plan.planSha,
    COLLECTION_BUILD: plan.build, COLLECTION_UPDATE_TIME: plan.updateTime };
  await assert.rejects(job(f, "rebuild", { ...pins, COLLECTION_PLAN_SHA: "0".repeat(64) }).rebuild());
  f.set("events/unexpected", { published: { booleanValue: true } });
  await assert.rejects(job(f, "rebuild", pins).rebuild());
  f.docs.delete("events/unexpected");
  assert.equal(f.commits.length, 2);
  // The ordinary rebuild job has cleanup enabled in production. Neither the
  // initial handoff nor an exact replay should run its external cleanup tool.
  const job3 = job(f, "rebuild", { ...pins, RELEASE_CLEANUP: "active" });
  const result = await job3.rebuild();
  assert.notEqual(result.releaseId, frozen.releaseId);
  assert.equal(result.contentRevision, first.contentRevision);
  assert.equal(result.sourceSha, first.sourceSha);
  assert.equal(f.docs.get("websiteReleases/" + frozen.releaseId), oldRelease);
  assert.equal((await job3.rebuild()).unchanged, true);
  assert.equal(f.commits.length, 3);
  assert(f.commits.at(-1).includes("website/collectionMigration"));
  assert(!f.commits.at(-1).some(p => /^website(Approvals|Revisions)/.test(p)));
  assert.deepEqual((await inspectCollections(f.store, "verify")).counts, counts);
  assert.deepEqual(await call(history, "revision/" + first.sourceSha), before);
  assert.deepEqual((await call(portal, "active")).content, before.content);
  const marker = await f.read("/assets/release.json");
  assert.equal(marker.headers.get("x-pcbc-storage-format"), "3");
  assert.equal(marker.headers.get("x-pcbc-storage-capability"), "3");
  for (const lang of ["/", "/en/", "/zh-hant/"]) {
    assert.equal((await f.read(lang + "sermons/")).status, 200);
    assert.match(await (await f.read(lang + "sunday-school/lift-my-eyes/")).text(), /example1234/);
  }
  const edit = await publish(f, { ...bulletin, baseReleaseId: result.releaseId });
  assert.equal(edit.previousSha, first.sourceSha);
  const approved = await call(history, "revision/" + edit.sourceSha);
  assert.equal(canonical(approved.content.sermons.items[1]), canonical(bulletin.row));
  assert.equal(approved.storageFormat, undefined);
  assert.equal(approved.mediaRoot, undefined);
  assert.deepEqual(approved, await call(history, "active"));
  assert.equal((await f.read("/en/sermons/")).status, 200);
  await assert.rejects(job3.rebuild());
  const rescue = await job(f, "recover", { RECOVERY_RELEASE_ID: edit.releaseId }).rebuild();
  assert.equal(rescue.sourceSha, edit.sourceSha);
  assert.equal((await f.read("/assets/release.json")).headers.get("x-pcbc-publication-frozen"), "1");
  const enabled = await f.app("rebuild").rebuild();
  assert.equal(enabled.contentRevision, edit.contentRevision);
  assert.deepEqual((await call(portal, "active")).content, approved.content);
  assert.deepEqual((await inspectCollections(f.store, "verify")).counts, counts);
  f.time.now = Date.parse(end) + 7 * 86400000 + 1;
  const expired = await call(f.app("expire"), "expire", {});
  assert.equal(expired.previousSha, edit.sourceSha);
  assert.equal(expired.approvalId, null);
  assert.deepEqual((await inspectCollections(f.store, "verify")).counts, { ...counts, events: 0 });
  assert.deepEqual(await call(history, "revision/" + edit.sourceSha), approved);
  assert.deepEqual(await call(history, "revision/" + first.sourceSha), before);
});

function assertRecordRelease(f, result) {
  const live = f.docs.get("website/active").fields;
  const release = f.docs.get("websiteReleases/" + result.releaseId).fields;
  for (const fields of [live, release]) {
    assert.equal(fields.releaseId.stringValue, result.releaseId);
    assert.equal(fields.sourceSha.stringValue, result.sourceSha);
    assert.equal(fields.contentRevision.stringValue, result.contentRevision);
    assert.deepEqual(fields.storageFormat, { integerValue: "3" });
    assert.deepEqual(fields.recordVersion, { integerValue: "1" });
    assert.equal(fields.contentJson, undefined);
    assert.equal(fields.contentRoots, undefined);
    assert.equal(fields.readRoot.stringValue, live.readRoot.stringValue);
  }
  assert(f.docs.has("websiteReadIndexes/" + live.readRoot.stringValue));
}

test("pinned record conversion preserves prior approvals and supports page-free publication, correction and recovery", async t => {
  const f = await start();
  t.after(f.close);
  const portal = f.app(), history = f.app("history");
  const revision = sha => call(history, "revision/" + sha);
  const recover = releaseId => job(f, "recover", { RECOVERY_RELEASE_ID: releaseId }).rebuild();
  const pins = plan => ({ COLLECTION_BUILD: plan.build, COLLECTION_RELEASE: plan.releaseId,
    COLLECTION_UPDATE_TIME: plan.updateTime, COLLECTION_PLAN_SHA: plan.planSha });
  // Reuse a frozen synthetic starting release. Exercise real page-backed and
  // record-backed approvals on opposite sides of the authority change.
  const { dataPublisher, ...base } = (await f.store.active()).fields;
  f.set("website/active", { ...base, publicationFrozen: { booleanValue: true } });
  const seed = await job(f, "rebuild", pins(await inspectCollections(f.store, "plan"))).rebuild();
  const { lesson, bulletin } = await changes(f.data, seed.releaseId);
  const first = await publish(f, lesson);
  const before = await revision(first.sourceSha);
  const priorApproval = structuredClone(f.docs.get("websiteApprovals/" + first.approvalId));
  await assert.rejects(inspectCollections(f.store, "records-plan"));
  const frozen = await recover(first.releaseId);
  const priorFields = f.docs.get("websiteReleases/" + frozen.releaseId).fields;
  priorFields.readRoot = { stringValue: "0".repeat(64) };
  await assert.rejects(inspectCollections(f.store, "records-plan"));
  delete priorFields.readRoot; // A reused pre-index release has a root on the pointer only.
  const oldRelease = structuredClone(f.docs.get("websiteReleases/" + frozen.releaseId));
  const plan = await inspectCollections(f.store, "records-plan");
  assert.equal(plan.releaseId, frozen.releaseId);
  const settings = { ...pins(plan), COLLECTION_RECORDS: "1" };
  assert.throws(() => job(f, "portal", settings));
  assert.throws(() => job(f, "rebuild", { COLLECTION_RECORDS: "1" }));
  assert.throws(() => job(f, "rebuild", { ...settings, COLLECTION_RECORDS: "2" }));
  const convert = job(f, "rebuild", { ...settings, RELEASE_CLEANUP: "active" });
  const held = await f.store.active();
  const lessonPath = "sundaySchoolLessons/" + lesson.key;
  const original = f.docs.get(lessonPath);
  await assert.rejects(job(f, "rebuild", { ...settings, COLLECTION_PLAN_SHA: "0".repeat(64) }).rebuild());
  f.docs.delete(lessonPath);
  await assert.rejects(convert.rebuild());
  f.docs.set(lessonPath, original);
  const rootPath = "websiteReadIndexes/" + plan.readRoot;
  const index = f.docs.get(rootPath);
  f.set(rootPath, { payload: { stringValue: "{}" } });
  await assert.rejects(convert.rebuild());
  f.docs.set(rootPath, index);
  assert.deepEqual(await f.store.active(), held);
  assert(!f.docs.has("website/recordMigration"));
  const pages = () => [...f.docs].filter(([key]) => key.startsWith("websiteContentPages/"));
  const snapshots = structuredClone(pages());
  assert(snapshots.length);
  const activated = await convert.rebuild();
  assert.notEqual(activated.releaseId, frozen.releaseId);
  assert.equal(activated.sourceSha, first.sourceSha);
  assert.equal(activated.contentRevision, first.contentRevision);
  assertRecordRelease(f, activated);
  const commits = f.commits.length;
  assert(f.commits.at(-1).includes("website/recordMigration"));
  assert(!f.commits.at(-1).some(k => /^(website(Approvals|Revisions|ContentHistory)|sermons|events|sundaySchoolLessons)\//.test(k)));
  assert.equal((await convert.rebuild()).unchanged, true);
  const receipt = f.docs.get("website/recordMigration");
  f.set("website/recordMigration", { ...receipt.fields, readRoot: { stringValue: "f".repeat(64) } });
  await assert.rejects(convert.rebuild());
  f.docs.set("website/recordMigration", receipt);
  assert.equal(f.commits.length, commits);
  assert.deepEqual(f.docs.get("websiteReleases/" + frozen.releaseId), oldRelease);
  assert.deepEqual(f.docs.get("websiteApprovals/" + first.approvalId), priorApproval);
  assert.deepEqual(await revision(first.sourceSha), before);
  assert.deepEqual(pages(), snapshots);
  assert.equal((await f.read("/assets/release.json")).headers.get("X-PCBC-Record-Version"), "1");
  // Never read an older paged release in response to a damaged record pointer.
  const pointer = f.docs.get("website/active");
  f.set("website/active", { ...pointer.fields, recordVersion: { integerValue: "2" } });
  await call(portal, "active", undefined, 503);
  assert.equal((await f.read("/assets/release.json")).status, 503);
  f.docs.set("website/active", pointer);
  await assert.rejects(f.store.exclusive(f.manifest.releaseId, lease =>
    f.store.activate(pointer, f.manifest, "{}", { build: f.build, create: [], lease })), /downgrade/);

  // Old immutable pages become unreachable. A request for an old snapshot
  // fails safely while private current reads and new history stay available.
  for (const [key] of snapshots) f.docs.delete(key);
  await call(history, "revision/" + first.sourceSha, undefined, 503);
  f.reads.length = 0;
  assert.deepEqual((await call(portal, "active")).content, before.content);
  const edit = await publish(f, { ...bulletin, baseReleaseId: activated.releaseId });
  assertRecordRelease(f, edit);
  await assert.rejects(convert.rebuild());
  assert.equal(edit.previousSha, first.sourceSha);
  assert.equal((await f.store.active()).fields.rollbackId.stringValue, activated.releaseId);
  const approved = await revision(edit.sourceSha);
  assert.deepEqual(approved, await call(history, "active"));
  assert.deepEqual(approved.content.sermons.items[1], bulletin.row);
  for (const key of ["storageFormat", "readRoot", "recordVersion", "mediaRoot", "history"])
    assert(!Object.hasOwn(approved, key));
  // Undo via another reviewed row, preserving both receipts and the media
  // belonging to the original bulletin, without rewinding the active pointer.
  const corrected = await publish(f, { ...bulletin, baseReleaseId: edit.releaseId,
    media: {}, row: before.content.sermons.items[1] });
  assertRecordRelease(f, corrected);
  assert.equal(corrected.previousSha, edit.sourceSha);
  assert.notEqual(corrected.sourceSha, first.sourceSha);
  assert.equal(corrected.contentRevision, first.contentRevision);
  assert.deepEqual(await revision(edit.sourceSha), approved);
  const [name, bytes] = Object.entries(bulletin.media)[0];
  assert.equal((await call(history, "media/" + name + "?revision=" + edit.sourceSha)).content, bytes);
  const head = await f.store.active();
  // A pointer change during the last read must discard the in-flight view.
  let selected = false;
  const racedPointer = () => {
    if (selected) return { ...head, updateTime: new Date(f.clock() + 1).toISOString() };
    selected = true;
    return head;
  };
  const raced = f.app("history", { store: { ...f.store, active: racedPointer,
    doc: path => path === "website/active" ? racedPointer() : f.store.doc(path) } });
  await call(raced, "active", undefined, 503);
  const changeset = JSON.parse(f.docs.get("websiteRevisions/" + corrected.sourceSha).fields.history.stringValue);
  const body = "websiteContentHistory/" + changeset.rows[0].keyHash;
  const saved = f.docs.get(body);
  f.set(body, { payload: { stringValue: "null" } });
  await call(history, "revision/" + edit.sourceSha, undefined, 503);
  f.docs.set(body, saved);
  const corrupt = structuredClone(original.fields);
  corrupt.youtube_id.stringValue = "unapproved1";
  f.set(lessonPath, corrupt);
  await call(portal, "active", undefined, 503);
  await call(f.app("expire"), "expire", {}, 503);
  await assert.rejects(recover(corrected.releaseId));
  f.docs.set(lessonPath, original);
  assert.deepEqual(await f.store.active(), head);
  f.time.now = Date.parse(end) + 7 * 86400000 + 1;
  const expired = await call(f.app("expire"), "expire", {});
  assertRecordRelease(f, expired);
  assert.equal(expired.approvalId, null);
  assert.equal(expired.previousSha, corrected.sourceSha);
  assert.equal((await call(portal, "active")).content.events.items.length, 0);
  assert.equal((await call(f.app("expire"), "expire", {})).unchanged, true);
  assert.deepEqual(await revision(edit.sourceSha), approved);
  await assert.rejects(recover(corrected.releaseId), /stale/);
  const rescue = await recover(expired.releaseId);
  assertRecordRelease(f, rescue);
  assert.equal(rescue.sourceSha, expired.sourceSha);
  assert.equal((await call(portal, "active")).publishingPaused, true);
  const other = "d".repeat(64);
  const rebuilt = await f.app("rebuild", { build: other }).rebuild();
  assertRecordRelease(f, rebuilt);
  assert.equal(rebuilt.contentRevision, expired.contentRevision);
  const marker = await f.read("/assets/release.json");
  assert.equal(marker.headers.get("X-PCBC-Build"), other);
  assert.match(await (await f.read("/en/sunday-school/lift-my-eyes/")).text(), /example1234/);
  assert.deepEqual(await revision(edit.sourceSha), approved);
  assert.deepEqual(pages(), []);
  assert(!f.reads.some(key => key.startsWith("websiteContentPages/")));
  for (const [key, doc] of snapshots) f.docs.set(key, doc);
  assert.deepEqual(await revision(first.sourceSha), before);
  assert.equal((await inspectCollections(f.store, "records-verify")).contentRevision, expired.contentRevision);
  const report = await inspectRecordHistory(f.store, f.clock() + 91 * 86400000);
  assert.equal(report.head, expired.sourceSha);
  assert.equal(report.changeSets, 4); // lesson, bulletin, correction and expiry
  assert.equal(report.candidateBodies, 0); // No hold inventory supplied.
});
