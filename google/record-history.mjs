// Inverse changes recover record-only revisions and verify the transition
// against earlier snapshots. Never depend on pages during reconstruction.
import assert from "node:assert/strict";
import { canonical, collections, digest, id, sha } from "./release.mjs";
import { checkIndex, filename, parseRevision, Rejection } from "./direct-read.mjs";
import { pageLimit } from "./content-pages.mjs";

const days90 = 90 * 86400000;
const pathOf = (kind, key) => (kind === "lessons" ? "sundaySchoolLessons" : kind) + "/" + key;
const changeId = (source, path) => digest(canonical(["pcbc-record-v1", source, path]));
const rowHash = row => row === null ? null : digest(canonical(row));

// Each before-image is a single canonical row. The revision contains all
// change references, including order, prior publication stamp and media
// hashes. A new record has an explicit null prior body. A reused key also
// retains the prior tombstone's stamp. Firestore createTime is the clock.
export function prepareHistory(view, next, media, priorStamps) {
  const { sourceSha } = next, previousSha = view.content.sourceSha;
  assert.equal(view.content.version, 2);
  assert.notEqual(previousSha, sourceSha);
  const rows = [], bodies = new Map();
  let maxBytes = 0;
  for (const [kind, field] of Object.entries(collections)) {
    const before = view.content[kind].items, after = next[kind].items;
    const unchanged = row => !priorStamps.has(pathOf(kind, row[field]));
    // A move without a replacement body must never go unrecorded.
    assert.deepEqual(before.filter(unchanged).map(r => r[field]), after.filter(unchanged).map(r => r[field]));
    const positions = new Map(before.map((row, i) => [row[field], i]));
    const targets = new Map(after.map(row => [row[field], row]));
    for (const key of new Set([...positions.keys(), ...targets.keys()])) {
      const path = pathOf(kind, key);
      if (!priorStamps.has(path)) continue;
      const index = positions.get(key) ?? null;
      const row = index === null ? null : before[index];
      const priorStamp = priorStamps.get(path);
      if (row || priorStamp !== null) assert.match(priorStamp, sha);
      const payload = canonical(row), bytes = Buffer.byteLength(payload) + 160;
      // Covers Firestore name, fixed 64-byte id, payload field and overhead.
      assert(bytes < pageLimit, "History body exceeds document budget");
      maxBytes = Math.max(maxBytes, bytes);
      const keyHash = changeId(sourceSha, path);
      bodies.set(keyHash, payload);
      rows.push({ path, keyHash, index, priorStamp, before: rowHash(row), after: rowHash(targets.get(key) ?? null) });
    }
  }
  assert(rows.length && rows.length === priorStamps.size && bodies.size === rows.length);
  const names = new Set([...Object.keys(view.media), ...Object.keys(media)]);
  const assets = [...names].sort().filter(name => view.media[name] !== media[name])
    .map(name => [name, view.media[name] ?? null, media[name] ?? null]);
  const audit = canonical({ version: 1, sourceSha, previousSha, rows, assets });
  assert(Buffer.byteLength(audit) < pageLimit - 4096, "History references exceed document budget");
  return { sourceSha, previousSha, bodies, audit, maxBytes };
}

async function revision(store, source) {
  assert.match(source, sha);
  const doc = await store.doc("websiteRevisions/" + source);
  assert(doc, "Missing history revision");
  return { doc, record: parseRevision(doc, source) };
}

function metadata({ doc, record }) {
  const value = doc.fields.history.stringValue;
  const audit = JSON.parse(value);
  assert.equal(canonical(audit), value);
  assert.equal(audit.version, 1);
  assert.equal(audit.sourceSha, record.sourceSha);
  assert.equal(audit.previousSha, record.previousSha);
  assert.match(audit.previousSha, sha);
  assert(Array.isArray(audit.rows) && audit.rows.length > 0 && Array.isArray(audit.assets));
  return audit;
}

async function reverse(store, state, audit, bodies) {
  const changed = new Map();
  for (const row of audit.rows) {
    assert(!changed.has(row.path) && row.before !== row.after);
    assert.equal(changeId(audit.sourceSha, row.path), row.keyHash);
    if (row.before !== null || row.priorStamp !== null) assert.match(row.priorStamp, sha);
    const doc = await store.doc("websiteContentHistory/" + row.keyHash);
    assert(doc, "Missing record history");
    const payload = doc.fields.payload.stringValue, prior = JSON.parse(payload);
    assert.equal(canonical(prior), payload);
    assert.equal(rowHash(prior), row.before);
    assert.equal(prior === null, row.index === null);
    if (bodies) bodies.push({ keyHash: row.keyHash, updateTime: doc.updateTime });
    changed.set(row.path, { ...row, prior });
  }
  for (const [kind, field] of Object.entries(collections)) {
    const current = state.content[kind].items;
    const rows = current.filter(row => !changed.has(pathOf(kind, row[field])));
    const entries = new Map(current.map(row => [row[field], row]));
    const restore = [];
    for (const [path, change] of changed) {
      const key = path.slice(path.indexOf("/") + 1);
      if (path !== pathOf(kind, key)) continue;
      assert.equal(rowHash(entries.get(key) ?? null), change.after);
      if (change.prior !== null) {
        assert.equal(change.prior[field], key);
        restore.push(change);
      }
      changed.delete(path);
    }
    let last = -1;
    for (const { index, prior } of restore.sort((a, b) => a.index - b.index)) {
      assert(Number.isSafeInteger(index) && index > last && index <= rows.length);
      rows.splice(index, 0, prior);
      last = index;
    }
    state.content[kind].items = rows;
  }
  assert.equal(changed.size, 0);
  for (const [name, before, after] of audit.assets) {
    assert.match(name, filename);
    assert.equal(state.media[name] ?? null, after);
    if (before === null) delete state.media[name];
    else {
      assert.match(before, id);
      state.media[name] = before;
    }
  }
  state.content.sourceSha = audit.previousSha;
}

// The marker advances in the same conditional commit as all the bodies
// for one superseding revision. That revision itself remains recoverable.
const checkpoint = "website/historyBoundary";

function boundaryFields(entry, removedAt) {
  const { doc, record } = entry;
  const committed = Date.parse(doc.createTime);
  assert(doc.createTime === doc.updateTime && Number.isSafeInteger(removedAt) &&
    committed < removedAt - days90, "Invalid record history boundary");
  return {
    sourceSha: { stringValue: record.sourceSha },
    previousSha: { stringValue: record.previousSha },
    revisionTime: { stringValue: doc.createTime },
    historyHash: { stringValue: digest(doc.fields.history.stringValue) },
    removedAt: { integerValue: String(removedAt) },
  };
}

// An expired response is a statement about a known member of this chain.
// Check ancestry using immutable revision metadata only. Missing evidence,
// a detached target or a cycle must remain an integrity failure.
async function expired(store, target, previous, seen) {
  while (previous) {
    assert(!seen.has(previous), "Cyclic revision history");
    seen.add(previous);
    const { record } = await revision(store, previous);
    if (previous === target) throw new Rejection(410, "historyExpired");
    previous = record.previousSha;
  }
  assert.fail("Revision outside approved history");
}

async function walk(store, view, target, boundary, visit) {
  const state = structuredClone({ content: view.content, media: view.media });
  const seen = new Set();
  const floor = boundary?.fields.sourceSha.stringValue;
  if (boundary) assert.match(floor, sha);
  for (;;) {
    const source = state.content.sourceSha;
    assert(!seen.has(source), "Cyclic revision history");
    seen.add(source);
    const entry = await revision(store, source);
    checkIndex(state.content, entry.record.contentRevision, state.media);
    if (source === floor) {
      metadata(entry);
      assert.deepEqual(boundary.fields, boundaryFields(entry, Number(boundary.fields.removedAt.integerValue)));
      if (target === null) return source;
      if (source !== target) return expired(store, target, entry.record.previousSha, seen);
    }
    if (source === target) {
      if (entry.record.recordVersion) metadata(entry);
      return state;
    }
    if (!entry.doc.fields.history) {
      assert(!boundary, "Unreachable history boundary");
      assert.equal(target, null, "Revision precedes record history");
      return source;
    }
    const audit = metadata(entry);
    const bodies = visit ? [] : undefined;
    await reverse(store, state, audit, bodies);
    visit?.(entry, audit, bodies);
  }
}

export async function reconstructHistory(store, currentView, targetSha) {
  assert.match(targetSha, sha);
  const boundary = await store.doc(checkpoint);
  return walk(store, currentView, targetSha, boundary);
}

// Keep every inverse change needed to reach the earliest protected state.
// The report and the writer must evaluate exactly the same chain and cutoff.
async function scan(store, currentView, { now, protectedRevisions }, boundary) {
  assert(Number.isSafeInteger(now) && now > 0);
  const sets = [];
  let newest = now, oldest;
  const baseline = await walk(store, currentView, null, boundary, (entry, audit, bodies) => {
    const { doc } = entry;
    const committed = Date.parse(doc.createTime);
    assert(doc.createTime === doc.updateTime && Number.isFinite(committed) && committed <= newest,
      "Unverified revision timestamp");
    newest = committed;
    sets.push({ source: audit.sourceSha, previous: audit.previousSha, committed,
      bodies: audit.rows.length, hash: digest(doc.fields.history.stringValue) });
    oldest = { entry, bodies };
  });
  if (boundary) {
    assert(Date.parse(boundary.fields.revisionTime.stringValue) <= newest &&
      Number(boundary.fields.removedAt.integerValue) <= now, "Unverified boundary timestamp");
  }
  const head = currentView.content.sourceSha;
  const unresolved = new Set(protectedRevisions);
  for (const source of unresolved) assert.match(source, sha);
  const candidates = [];
  let oldestRetained = head, held = 0;
  for (const set of sets) {
    unresolved.delete(set.source);
    if (set.committed >= now - days90 || unresolved.size || !protectedRevisions) {
      oldestRetained = set.previous;
      if (set.committed < now - days90) held++;
    } else candidates.push(set);
  }
  unresolved.delete(baseline);
  assert.equal(unresolved.size, 0, "Hold outside verified history");
  candidates.reverse();
  const report = {
    mode: "report-only", head, baseline, oldestRetained, changeSets: sets.length,
    retentionDays: 90, holdsProvided: Boolean(protectedRevisions), heldPastWindow: held,
    candidates: candidates.length, candidateBodies: candidates.reduce((sum, set) => sum + set.bodies, 0),
    candidateDigest: digest(canonical(candidates)),
  };
  return { report, oldest };
}

export async function retentionReport(store, currentView, options) {
  const boundary = await store.doc(checkpoint);
  const { report } = await scan(store, currentView, options, boundary);
  assert.deepEqual(await store.doc(checkpoint), boundary, "History boundary changed");
  if (boundary) {
    report.prunedThrough = {
      sourceSha: report.baseline,
      committedAt: boundary.fields.revisionTime.stringValue,
      historyHash: boundary.fields.historyHash.stringValue,
      updateTime: boundary.updateTime,
    };
  }
  return report;
}

// One whole oldest change set per conditional commit. A retry after an
// ambiguous response always starts from the persisted boundary. The active
// pointer, evidence, revision, lease and body generations fence the commit.
export async function pruneRecordHistory(store, view, options) {
  const { protectedRevisions, lease, pointer, evidence } = options;
  assert.equal(lease.candidate, "cleanup");
  await lease.verify();
  // Never use an operator clock ahead of Firestore's lease acquisition time.
  const now = Math.min(options.now, Date.parse(lease.release.currentDocument.updateTime));
  assert.equal(pointer.fields.recordVersion.integerValue, "1");
  assert(!pointer.fields.publicationFrozen && pointer.updateTime);
  assert.equal(pointer.fields.sourceSha.stringValue, view.content.sourceSha);
  assert.equal(pointer.fields.releaseId.stringValue, view.summary.releaseId);
  assert(evidence?.updateTime && Array.isArray(protectedRevisions) &&
    protectedRevisions.includes(evidence.fields.sourceSha.stringValue), "Missing history clearance");
  const reader = { doc: path => store.doc(path, lease.check) };
  const boundary = await reader.doc(checkpoint);
  const { report, oldest } = await scan(reader, view, { now, protectedRevisions }, boundary);
  if (!report.candidates) return { pruned: 0, bodies: 0, oldestRetained: report.baseline };
  const { entry, bodies } = oldest;
  assert.equal(entry.record.previousSha, report.baseline);
  assert(bodies.every(body => body.updateTime && Date.parse(body.updateTime) < now - days90),
    "Unverified history body timestamp");
  const fields = boundaryFields(entry, now);
  assert.deepEqual(await store.active(), pointer, "Active publication changed");
  await lease.verify();
  assert(await store.pruneHistory({ pointer, lease, evidence, boundary, fields, bodies, revision: entry.doc }),
    "History cleanup conflict");
  return { pruned: 1, bodies: bodies.length, oldestRetained: entry.record.sourceSha };
}
