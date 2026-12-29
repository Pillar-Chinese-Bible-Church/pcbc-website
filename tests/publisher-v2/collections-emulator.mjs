// Opt-in, loopback-only rehearsal. Firestore runs locally. Object storage and
// metadata are fixture transports. No SDK credentials or external endpoints.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { googleStore } from "../../google/release-store.mjs";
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
  // Start from the frozen full layout written by a previous recovery.
  const fields = initial.find(w => w.update.name.endsWith("/website/active")).update.fields;
  delete fields.dataPublisher;
  fields.publicationFrozen = { booleanValue: true };
  const seed = await fetch(base + ":commit", { method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ writes: initial }) });
  assert.equal(seed.status, 200, await seed.text());
  const store = googleStore(async (url, options) => {
    if (!url.startsWith("https://firestore.googleapis.com/")) return f.request(url, options);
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
  console.log("Emulated native reads, history, hold checks, approval, replay and recovery passed", audit.counts);
} finally { f.close(); }
