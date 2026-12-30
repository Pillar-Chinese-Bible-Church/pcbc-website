// Opt-in, loopback-only rehearsal. Firestore runs locally. Object storage and
// metadata are fixture transports. No SDK credentials or external endpoints.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { applyRetirement, prepareRetirement, retirementStore, verifyRetirement } from "../../google/page-retirement.mjs";
import { cleanHistory } from "../../google/history-cleanup.mjs";
import { publisherV2 } from "../../google/publisher-v2.mjs";
import { inspectRecordHistory } from "../../google/inspect-record-history.mjs";
import { indexedView } from "../../google/read-index.mjs";
import { inspectCollections } from "../../google/inspect-collections.mjs";
import { start, call } from "./fixture.mjs";
import { changes } from "../rendering-pilot/fixture.mjs";

const host = process.env.FIRESTORE_EMULATOR_HOST;
assert.match(host ?? "", /^127\.0\.0\.1:\d{4,5}$/);
const local = "projects/demo-pcbc-collections/databases/test-" + randomUUID();
const website = "projects/pcbc-production/databases/pcbc-website";
const base = "http://" + host + "/v1/" + local + "/documents";
const f = await start();
try {
  const initial = [...f.docs].map(([path, doc]) => ({
    update: { name: local + "/documents/" + path, fields: doc.fields },
    currentDocument: { exists: false },
  }));
  initial.push({ update: { name: local + "/documents/website/retention", fields: {
    armed: { booleanValue: true }, pending: { stringValue: "" },
    paused: { booleanValue: false }, pins: { stringValue: "[]" },
  } }, currentDocument: { exists: false } });
  // Start from the frozen full layout written by a previous recovery.
  const fields = initial.find(w => w.update.name.endsWith("/website/active")).update.fields;
  delete fields.dataPublisher;
  fields.publicationFrozen = { booleanValue: true };
  const seed = await fetch(base + ":commit", { method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ writes: initial }) });
  assert.equal(seed.status, 200, await seed.text());
  let recordsOnly = false;
  const store = retirementStore(async (url, options) => {
    if (!url.startsWith("https://firestore.googleapis.com/")) return f.request(url, options);
    if (recordsOnly) {
      assert(!url.includes("/websiteContentPages/"));
      assert(!options.body?.includes("/websiteContentPages/"));
    }
    const prefix = "https://firestore.googleapis.com/v1/" + website + "/documents";
    assert(url.startsWith(prefix));
    const response = await fetch(base + url.slice(prefix.length), { ...options,
      headers: { "Content-Type": "application/json" }, body: options.body?.replaceAll(website, local) });
    const text = (await response.text()).replaceAll(local, website);
    if (![200, 404, 409].includes(response.status)) console.error(text.slice(0, 450));
    return new Response(text, { status: response.status });
  });
  const app = (mode, extra = {}) => publisherV2({ store, build: f.build,
    env: { ...f.env, PUBLISHER_MODE: mode, ...extra } });
  const plan = await inspectCollections(store, "plan");
  const pins = { COLLECTION_RELEASE: plan.releaseId, COLLECTION_PLAN_SHA: plan.planSha,
    COLLECTION_BUILD: plan.build, COLLECTION_UPDATE_TIME: plan.updateTime };
  const converted = await app("rebuild", pins).rebuild();
  assert.equal((await app("rebuild", pins).rebuild()).unchanged, true);
  const history = app("history");
  assert.deepEqual((await call(history, "revision/" + plan.sourceSha)).content, f.data.content);
  const portal = app("portal");
  async function verifyNative(expected) {
    const pointer = await store.active();
    const view = await indexedView({
      doc(path) {
        assert(!path.startsWith("websiteContentPages/"));
        return store.doc(path);
      },
      record: store.doc,
    }, pointer);
    for (const kind of ["events", "lessons", "sermons"]) {
      const rows = view.content[kind].items;
      assert.deepEqual(await Promise.all(rows.map(row => view.records.row(kind, row))), expected[kind].items);
    }
    assert.deepEqual(await store.active(), pointer);
  }
  await verifyNative(f.data.content);
  const { lesson, bulletin } = await changes(f.data, converted.releaseId);
  const proof = await call(portal, "preview", lesson);
  const request = { ...lesson, previewDigest: proof.previewDigest, approvalId: randomUUID() };
  const saved = await call(portal, "publish", request);
  assert.deepEqual(await call(portal, "publish", request), saved);
  assert.equal((await call(history, "revision/" + saved.sourceSha)).previousSha, plan.sourceSha);
  const first = (await call(history, "revision/" + saved.sourceSha)).content;
  await verifyNative(first);
  const next = { ...bulletin, baseReleaseId: saved.releaseId };
  const preview = await call(portal, "preview", next);
  const second = await call(portal, "publish", { ...next, previewDigest: preview.previewDigest, approvalId: randomUUID() });
  const approved = (await call(history, "revision/" + second.sourceSha)).content;
  await verifyNative(approved);
  const frozen = await app("recover", { RECOVERY_RELEASE_ID: second.releaseId }).rebuild();
  assert.equal(frozen.contentRevision, second.contentRevision);
  const restored = await app("rebuild").rebuild();
  assert.equal(restored.sourceSha, second.sourceSha);
  await verifyNative(approved);
  const report = await inspectRecordHistory(store, Date.now());
  assert.equal(report.changeSets, 2);
  assert.equal(report.head, second.sourceSha);
  assert.equal(report.baseline, plan.sourceSha);
  assert.equal(report.candidates, 0);
  const future = await inspectRecordHistory(store, Date.now() + 91 * 86400000, {
    releaseId: restored.releaseId, updateTime: report.updateTime,
    subscriber: saved.sourceSha, pending: [], jobs: [], recovery: [],
  });
  assert.equal(future.oldestRetained, saved.sourceSha);
  assert.equal(future.candidateBodies, 1);
  assert.equal(future.heldPastWindow, 1);
  const audit = await inspectCollections(store, "verify");
  assert.equal(audit.contentRevision, second.contentRevision);

  // The same database now contains real paged approvals, including media.
  // Freeze that release and explicitly switch authority without changing an approval.
  const held = await app("recover", { RECOVERY_RELEASE_ID: restored.releaseId }).rebuild();
  const recordsPlan = await inspectCollections(store, "records-plan");
  assert.equal(recordsPlan.releaseId, held.releaseId);
  const enableRecords = app("rebuild", { COLLECTION_RECORDS: "1", COLLECTION_RELEASE: recordsPlan.releaseId,
    COLLECTION_PLAN_SHA: recordsPlan.planSha, COLLECTION_BUILD: recordsPlan.build,
    COLLECTION_UPDATE_TIME: recordsPlan.updateTime });
  const switched = await enableRecords.rebuild();
  assert.equal(switched.contentRevision, second.contentRevision);
  assert.equal(switched.sourceSha, second.sourceSha);
  recordsOnly = true;
  assert.equal((await enableRecords.rebuild()).unchanged, true);
  await verifyNative(approved);
  const correction = { ...bulletin, baseReleaseId: switched.releaseId, row: first.sermons.items[1], media: {} };
  const reviewed = await call(portal, "preview", correction);
  const undo = { ...correction, approvalId: randomUUID(), previewDigest: reviewed.previewDigest };
  const reverted = await call(portal, "publish", undo);
  assert.deepEqual(await call(portal, "publish", undo), reverted);
  assert.equal(reverted.previousSha, second.sourceSha);
  assert.equal(reverted.contentRevision, saved.contentRevision);
  const corrected = (await call(history, "revision/" + reverted.sourceSha)).content;
  assert.deepEqual(corrected, { ...first, sourceSha: reverted.sourceSha });
  const lessonEdit = { ...lesson, baseReleaseId: reverted.releaseId, row: f.data.content.lessons.items[1] };
  const review = await call(portal, "preview", lessonEdit);
  const latest = await call(portal, "publish", { ...lessonEdit, approvalId: randomUUID(), previewDigest: review.previewDigest });
  assert.equal(latest.previousSha, reverted.sourceSha);
  assert.deepEqual((await call(history, "revision/" + reverted.sourceSha)).content, corrected);
  const final = await app("recover", { RECOVERY_RELEASE_ID: latest.releaseId }).rebuild();
  assert.equal(final.sourceSha, latest.sourceSha);
  await app("rebuild").rebuild();
  await verifyNative({ ...f.data.content, sourceSha: latest.sourceSha });
  const verified = await inspectCollections(store, "records-verify");
  assert.equal(verified.contentRevision, latest.contentRevision);
  for (const result of [switched, reverted, latest, final, verified]) {
    const release = await store.doc("websiteReleases/" + result.releaseId);
    assert.equal(release.fields.recordVersion.integerValue, "1");
    assert(!release.fields.contentRoots && !release.fields.contentJson);
  }
  recordsOnly = false;
  assert.deepEqual((await call(history, "revision/" + second.sourceSha)).content, approved);
  const { report: retirement } = await prepareRetirement(store);
  assert(retirement.pages > 0);
  await assert.rejects(applyRetirement(store, "0".repeat(64), latest.sourceSha, f.build));
  assert.equal((await prepareRetirement(store)).report.planSha, retirement.planSha);
  await applyRetirement(store, retirement.planSha, latest.sourceSha, f.build);
  assert.equal((await verifyRetirement(store)).retired, retirement.pages);
  recordsOnly = true;
  assert.deepEqual((await call(history, "revision/" + second.sourceSha)).content, approved);
  assert.deepEqual((await call(history, "revision/" + reverted.sourceSha)).content, corrected);
  await inspectCollections(store, "records-verify");
  const { releaseId } = await app("recover", { RECOVERY_RELEASE_ID: verified.releaseId }).rebuild();
  await call(portal, "history-clearance", { releaseId, sourceSha: latest.sourceSha }, 409);
  const back = await app("rebuild").rebuild();
  assert.equal(back.sourceSha, latest.sourceSha);
  assert.equal(back.contentRevision, latest.contentRevision);
  const ack = { releaseId: back.releaseId, sourceSha: back.sourceSha };
  await call(history, "history-clearance", ack, 404);
  await call(portal, "history-clearance", { ...ack, sourceSha: reverted.sourceSha }, 409);
  const more = { ...lesson, baseReleaseId: back.releaseId };
  const newProof = await call(portal, "preview", more);
  const newResult = await call(portal, "publish", { ...more, approvalId: randomUUID(), previewDigest: newProof.previewDigest });
  assert.deepEqual(await call(portal, "history-clearance", { sourceSha: newResult.sourceSha, releaseId: newResult.releaseId }),
    { accepted: true });
  await store.exclusive("cleanup", async lease => {
    const result = await cleanHistory(store, lease, Date.now, "[]");
    assert.equal(result.sets, 0);
    assert.equal(result.state, "checked");
  });
  assert.deepEqual((await call(history, "revision/" + second.sourceSha)).content, approved);
  console.log("Page retirement, history, post-removal recovery, publication and guarded cleanup passed");
  console.log("Emulated native reads, history, holds, approval, replay, correction and recovery passed", audit.counts);
} finally { f.close(); }
