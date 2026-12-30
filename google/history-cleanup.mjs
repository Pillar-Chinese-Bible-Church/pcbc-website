import assert from "node:assert/strict";
import { id, sha } from "./release.mjs";
import { keys, readPublished, readRevision, requireInput } from "./direct-read.mjs";
import { pruneRecordHistory } from "./record-history.mjs";

function enabled(policy) {
  if (!policy || policy.fields.enabled?.booleanValue === false) return false;
  assert.equal(policy.fields.enabled.booleanValue, true);
  assert.equal(policy.fields.days.integerValue, "90");
  assert.match(policy.fields.planSha.stringValue, id);
  return true;
}

function published(pointer) {
  const f = pointer.fields;
  return f.recordVersion?.integerValue === "1" && !f.publicationFrozen &&
    (f.directVersion.integerValue === "2" || f.dataPublisher?.booleanValue === true);
}

// Only the private Portal service may attest to a settled Dashboard.
// Attestation never authorizes pruning a later revision, even after a quiet
// period. The public reader, history endpoint and expiry caller cannot set it.
export async function acknowledgeHistory(store, data) {
  keys(data, ["sourceSha", "releaseId"]);
  requireInput(typeof data.sourceSha === "string" && sha.test(data.sourceSha) &&
    typeof data.releaseId === "string" && id.test(data.releaseId));
  const [pointer, policy, previous] = await Promise.all([
    store.active(), store.doc("website/historyPolicy"), store.doc("website/historyClearance"),
  ]);
  requireInput(enabled(policy) && published(pointer) &&
    data.sourceSha === pointer.fields.sourceSha.stringValue &&
    data.releaseId === pointer.fields.releaseId.stringValue, 409, "stale");
  if (previous?.fields.sourceSha.stringValue !== data.sourceSha ||
      previous?.fields.releaseId.stringValue !== data.releaseId)
    await store.acknowledge(pointer, previous, policy);
  return { accepted: true };
}

// A bounded pass under the same exclusive lease as release cleanup. A
// checkpoint may protect older history indefinitely. Never infer that an
// unavailable Dashboard has advanced to the current revision.
export async function cleanHistory(store, lease, clock, releasePins) {
  const policy = await store.doc("website/historyPolicy");
  if (!enabled(policy)) return { state: "disabled" };
  const [pointer, evidence] = await Promise.all([store.active(), store.doc("website/historyClearance")]);
  if (!published(pointer) || !evidence) return { state: "held" };
  const held = JSON.parse(policy.fields.holds.stringValue);
  assert(Array.isArray(held) && held.every(value => typeof value === "string" && sha.test(value)));
  const protectedRevisions = [...held, evidence.fields.sourceSha.stringValue];
  // The release cleanup worker also honors emergency pins stored in
  // Firestore. Stop if its previous pass was paused or left unfinished.
  const control = await store.doc("website/retention");
  if (!control || control.fields.armed?.booleanValue !== true ||
      control.fields.paused?.booleanValue !== false || control.fields.pending?.stringValue !== "")
    return { state: "held" };
  assert.deepEqual(Object.keys(control.fields).sort(), ["armed", "paused", "pending", "pins"]);
  const pinIds = [releasePins, control.fields.pins.stringValue].flatMap(raw => {
    const values = JSON.parse(raw);
    assert(Array.isArray(values) && values.every(value => typeof value === "string" && id.test(value)));
    return values;
  });
  const pins = [];
  for (const pin of new Set([...pinIds, pointer.fields.rollbackId?.stringValue, evidence.fields.releaseId.stringValue])) {
    assert.match(pin, id);
    const release = await store.doc("websiteReleases/" + pin);
    assert.equal(release.fields.releaseId.stringValue, pin);
    const source = release.fields.sourceSha.stringValue;
    assert.match(source, sha);
    if (pin === evidence.fields.releaseId.stringValue)
      assert.equal(source, evidence.fields.sourceSha.stringValue);
    // Revisions from the old inline store are independently recoverable.
    const revision = await readRevision(store, source);
    assert.equal(revision.contentRevision, release.fields.contentRevision.stringValue);
    if (revision.storageFormat === 3) protectedRevisions.push(source);
    pins.push(release);
  }
  pins.push(control); // Fence concurrent pin changes in every deletion transaction.
  const view = await readPublished(store, pointer, pointer.fields.directVersion.integerValue);
  const guarded = { ...store, pruneHistory: plan => store.pruneHistory({ ...plan, policy, pins }) };
  let sets = 0, bodies = 0;
  while (sets < 12 && lease.remaining() > 30000) {
    const result = await pruneRecordHistory(guarded, view, {
      now: clock(), protectedRevisions, pointer, lease, evidence,
    });
    if (!result.pruned) return { state: "checked", sets, bodies };
    sets += result.pruned;
    bodies += result.bodies;
  }
  return { state: "bounded", sets, bodies };
}
