import assert from "node:assert/strict";
import test from "node:test";
import { call, fake } from "../fixtures/direct.js";
import { cleanHistory } from "../../google/history-cleanup.mjs";
import { fixture, memory } from "../rendering-pilot/fixture.mjs";
import { historical, readPublished } from "../../google/direct-read.mjs";
import { inspectRecordHistory } from "../../google/inspect-record-history.mjs";
import { prepareHistory, pruneRecordHistory, reconstructHistory, retentionReport } from "../../google/record-history.mjs";
import { canonical } from "../../google/release.mjs";
import { snapshot } from "../../google/workspace.mjs";
import { index } from "./index-fixture.mjs";

const day = 86400000, firstEdit = Date.parse("2026-12-29T10:22:33.123Z");
const [initial, first, second, head] = ["a", "1", "2", "3"].map(c => c.repeat(40));
const boundaryPath = "website/historyBoundary", history = "websiteContentHistory/";
const time = n => new Date(n).toISOString();
const revisionKey = sha => "websiteRevisions/" + sha;

// A pre-record baseline, an approval that changed two records, an expiry,
// then an edit. Use real inverse changes, native reads and editorial hashes.
async function sample() {
  const baseline = fixture(), { docs } = memory(baseline);
  const originals = new Map([[initial, baseline.content]]);
  let prior = baseline.content;
  for (const [i, sourceSha] of [first, second, head].entries()) {
    const content = structuredClone(prior);
    content.sourceSha = sourceSha;
    const stamps = new Map();
    if (sourceSha !== second) {
      const sermon = content.sermons.items[1];
      stamps.set("sermons/" + sermon.date, sourceSha === first ? initial : first);
      sermon.title.en = "Corrected message " + i;
    }
    if (sourceSha !== head) {
      stamps.set("events/welcome", prior.sourceSha);
      if (sourceSha === first) content.events.items[0].title.en = "Revised welcome";
      else content.events.items.length = 0;
    }
    const changes = prepareHistory({ content: prior, media: {} }, content, {}, stamps);
    const at = time(firstEdit + i * 10 * day);
    for (const [key, payload] of changes.bodies)
      docs.set(history + key, { fields: { payload: { stringValue: payload } }, updateTime: at, createTime: at });
    const data = snapshot(content), releaseId = sourceSha[0].repeat(64);
    const record = { releaseId, sourceSha, previousSha: prior.sourceSha, contentRevision: data.contentRevision,
      recordVersion: 1, contentVersion: 2, storageFormat: 3, approvalId: null, expiredAt: null };
    docs.set(revisionKey(sourceSha), { createTime: at, updateTime: at,
      fields: { record: { stringValue: canonical(record) }, history: { stringValue: changes.audit } } });
    const pointer = memory(data, releaseId).docs.get("website/active");
    pointer.fields.recordVersion = { integerValue: "1" };
    docs.set("website/active", pointer);
    docs.set("websiteReleases/" + releaseId, structuredClone(pointer));
    if (sourceSha === head) index({ docs, data, set: (key, fields) => docs.set(key, { fields }) });
    prior = content;
    originals.set(sourceSha, content);
  }
  const commits = [];
  const store = {
    doc: async path => docs.get(path) ?? null,
    active: async () => docs.get("website/active"),
    listCurrent: name => [...docs].filter(([key]) => key.startsWith(name + "/"))
      .map(([key, doc]) => ({ ...doc, name: "documents/" + key })),
    async pruneHistory(plan) {
      assert.deepEqual(plan.boundary, docs.get(boundaryPath) ?? null);
      assert.deepEqual(plan.revision, docs.get(revisionKey(plan.fields.sourceSha.stringValue)));
      for (const { keyHash, updateTime } of plan.bodies)
        assert.equal(docs.get(history + keyHash).updateTime, updateTime);
      for (const { keyHash } of plan.bodies) docs.delete(history + keyHash);
      docs.set(boundaryPath, { fields: plan.fields, updateTime: time(+plan.fields.removedAt.integerValue) });
      commits.push(plan);
      return true;
    },
  };
  const pointer = await store.active(), view = await readPublished(store, pointer);
  const at = (now, protectedRevisions = [head]) => ({
    pointer, protectedRevisions, now, evidence: { fields: { sourceSha: { stringValue: head } }, updateTime: time(now) },
    lease: { candidate: "cleanup", verify() {}, release: { currentDocument: { updateTime: time(now) } } },
  });
  const prune = options => pruneRecordHistory(store, view, options);
  return { at, commits, docs, originals, prune, store, view };
}

test("cleanup advances one complete set, protects rollback and reconstructs at the 90-day edge", async () => {
  const { at, commits, docs, originals, prune, store, view } = await sample();
  const edge = firstEdit + 90 * day;
  const before = structuredClone(docs);
  assert.equal((await prune(at(edge))).pruned, 0);
  assert.equal((await prune({ ...at(edge), now: edge + day })).pruned, 0); // Fast operator clock.
  assert.equal((await prune(at(edge + 1, [initial, head]))).pruned, 0);
  assert.deepEqual(docs, before);
  assert.deepEqual(await prune(at(edge + 1)), { pruned: 1, bodies: 2, oldestRetained: first });
  assert.equal((await prune(at(edge + 1))).pruned, 0);
  const later = edge + 40 * day;
  assert.equal((await prune(at(later, [first, head]))).pruned, 0);
  assert.deepEqual((await historical(store, first)).content, originals.get(first));
  assert.deepEqual((await historical(store, second)).content, originals.get(second));
  assert.deepEqual((await readPublished(store, await store.active())).content, originals.get(head));
  const report = await inspectRecordHistory(store, later);
  assert.equal(report.baseline, first);
  assert.equal(report.prunedThrough.sourceSha, first);
  assert.equal(report.prunedThrough.committedAt, time(firstEdit));
  assert.equal(report.prunedThrough.historyHash, docs.get(boundaryPath).fields.historyHash.stringValue);
  assert.equal(report.changeSets, 2);
  assert.equal(report.candidates, 0);
  assert.equal(commits.length, 1);
  for (const [path, doc] of before) if (!path.startsWith(history)) assert.deepEqual(docs.get(path), doc);
  assert.equal((await retentionReport(store, view, at(later))).candidates, 2);
});

test("a lost response resumes from the persisted floor and reports only expired ancestors as gone", async () => {
  const { at, docs, originals, prune, store, view } = await sample();
  const later = firstEdit + 200 * day;
  const apply = store.pruneHistory;
  store.pruneHistory = async () => false;
  await assert.rejects(prune(at(later)), /conflict/);
  assert(!docs.has(boundaryPath));
  store.pruneHistory = async plan => { await apply(plan); throw new Error("lost reply"); };
  await assert.rejects(prune(at(later)), /lost reply/);
  store.pruneHistory = apply;
  assert.deepEqual(await prune(at(later, [second, head])), { pruned: 1, bodies: 1, oldestRetained: second });
  const api = fake().app("history", { store });
  assert.deepEqual(await call(api, "revision/" + first, undefined, 410), { error: "historyExpired" });
  assert.deepEqual(await call(api, "media/cover.jpg?revision=" + first, undefined, 410), { error: "historyExpired" });
  assert.deepEqual(await call(api, "revision/" + "f".repeat(40), undefined, 404), { error: "revision" });
  await assert.rejects(reconstructHistory(store, view, initial), { status: 410, message: "historyExpired" });
  await assert.rejects(reconstructHistory(store, view, "f".repeat(40)), /outside approved history/);
  assert.deepEqual((await historical(store, second)).content, originals.get(second));
  assert.deepEqual(await prune(at(later)), { pruned: 1, bodies: 1, oldestRetained: head });
  assert.equal((await prune(at(later))).pruned, 0);
  assert.deepEqual((await historical(store, head)).content, originals.get(head));
  assert(![...docs.keys()].some(key => key.startsWith(history)));
  docs.delete(boundaryPath);
  // An interrupted restore without its checkpoint is corruption, not expiry.
  assert.deepEqual(await call(api, "revision/" + second, undefined, 503), { error: "unavailable" });
  await assert.rejects(prune(at(later)), /Missing record history/);
});

test("missing clearance, stale holds, damaged bodies and false boundaries fail closed", async () => {
  const { at, commits, docs, prune, store, view } = await sample();
  const later = firstEdit + 200 * day;
  await assert.rejects(prune({ ...at(later), evidence: undefined }), /Missing history clearance/);
  await assert.rejects(prune(at(later, [])), /Missing history clearance/);
  await assert.rejects(prune(at(later, [head, "e".repeat(40)])), /Hold outside/);
  const key = [...docs.keys()].find(k => k.startsWith(history));
  const original = docs.get(key);
  docs.delete(key);
  await assert.rejects(prune(at(later)), /Missing record history/);
  await assert.rejects(reconstructHistory(store, view, initial), /Missing record history/);
  docs.set(key, { ...original, fields: { payload: { stringValue: "null" } } });
  await assert.rejects(prune(at(later)));
  docs.set(key, original);
  assert.equal(commits.length, 0);
  await prune(at(later));
  docs.get(boundaryPath).fields.historyHash.stringValue = "0".repeat(64);
  await assert.rejects(reconstructHistory(store, view, initial), { name: "AssertionError" });
  await assert.rejects(prune(at(later)));
  assert.equal(commits.length, 1);
  docs.delete(boundaryPath);
  await assert.rejects(prune(at(later)), /Missing record history/);
  assert.equal(commits.length, 1);
});

test("daily cleanup requires clearance, keeps deployment and rollback pins and holds back newer decisions", async () => {
  const { at, commits, docs, originals, store } = await sample();
  const now = firstEdit + 200 * day;
  const lease = { ...at(now).lease, remaining: () => 120000 };
  const release = sha => sha[0].repeat(64);
  const active = await store.active();
  active.fields.dataPublisher = { booleanValue: true };
  active.fields.rollbackId = { stringValue: release(second) };
  const sweep = (pins = []) => cleanHistory(store, lease, () => now, JSON.stringify(pins));
  assert.equal((await sweep()).state, "disabled");
  const policy = { fields: {
    enabled: { booleanValue: true }, days: { integerValue: "90" }, planSha: { stringValue: "f".repeat(64) },
    holds: { stringValue: JSON.stringify([initial]) },
  }, updateTime: time(now) };
  docs.set("website/historyPolicy", policy);
  assert.equal((await sweep()).state, "held");
  const acknowledge = source => docs.set("website/historyClearance", { updateTime: time(now),
    fields: { sourceSha: { stringValue: source }, releaseId: { stringValue: release(source) } } });
  acknowledge(first);
  assert.equal((await sweep()).state, "held");
  const control = { fields: { armed: { booleanValue: true }, paused: { booleanValue: false },
    pending: { stringValue: "" }, pins: { stringValue: "[]" } } };
  docs.set("website/retention", control);
  assert.equal((await sweep()).sets, 0);
  policy.fields.holds.stringValue = "[]";
  assert.deepEqual(await sweep(), { state: "checked", sets: 1, bodies: 2 });
  assert.equal((await sweep()).sets, 0); // No subsequent clearance.
  acknowledge(head);
  assert.equal((await sweep([release(first)])).sets, 0);
  control.fields.pins.stringValue = JSON.stringify([release(first)]);
  assert.equal((await sweep()).sets, 0);
  control.fields.pins.stringValue = "[]";
  control.fields.paused.booleanValue = true;
  assert.equal((await sweep()).state, "held");
  control.fields.paused.booleanValue = false;
  control.fields.pending.stringValue = release(first);
  assert.equal((await sweep()).state, "held");
  control.fields.pending.stringValue = "";
  assert.deepEqual(await sweep(), { state: "checked", sets: 1, bodies: 1 });
  assert.equal((await sweep()).sets, 0); // Prior release remains recoverable.
  assert.deepEqual((await historical(store, second)).content, originals.get(second));
  assert.equal(commits.length, 2);
  assert.equal(commits[1].policy, policy);
  assert(commits[1].pins.includes(control));
  assert(commits[1].pins.some(pin => pin.fields.sourceSha.stringValue === second));
});
