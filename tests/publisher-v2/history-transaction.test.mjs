import test from "node:test";
import assert from "node:assert/strict";
import { database, historyWriter } from "../../google/history-transaction.mjs";

test("the deletion transaction checks every witness and conditionally removes only the named history bodies", async () => {
  const root = "https://firestore.googleapis.com/v1/" + database;
  const updateTime = "2026-01-01T00:00:00Z";
  const stamp = path => ({ name: database + "/" + path, updateTime });
  const source = "a".repeat(40);
  const hash = "b".repeat(64);
  const fields = { sourceSha: { stringValue: source } };
  const leaseDoc = stamp("website/publisherLease");
  const lease = { candidate: "cleanup", check: () => 10000,
    release: { update: { name: leaseDoc.name }, currentDocument: { updateTime } } };
  const plan = { pointer: stamp("website/active"), evidence: stamp("website/historyClearance"),
    policy: stamp("website/historyPolicy"), pins: [stamp("websiteReleases/" + hash)],
    revision: stamp("websiteRevisions/" + source), boundary: null, lease, fields,
    bodies: [{ keyHash: hash, updateTime }] };
  const docs = [leaseDoc, plan.pointer, plan.evidence, plan.policy, plan.revision, ...plan.pins];
  const calls = [];
  let stale;
  const writer = historyWriter(async (url, options) => {
    const payload = JSON.parse(options.body);
    assert.equal(options.method, "POST");
    calls.push(url.slice(root.length));
    if (url === root + ":beginTransaction") return Response.json({ transaction: "fixture" });
    assert.equal(payload.transaction, "fixture");
    if (url === root + ":batchGet") {
      assert.deepEqual(payload.documents.sort(), docs.map(d => d.name).sort());
      return Response.json(docs.map(d => ({ found: d === stale ? { ...d, updateTime: "changed" } : d })).reverse());
    }
    if (url === root + ":rollback") return Response.json({});
    assert.equal(url, root + ":commit");
    assert.deepEqual(payload.writes, [
      { update: { name: database + "/website/historyBoundary", fields },
        currentDocument: plan.boundary ? { updateTime } : { exists: false } },
      { delete: database + "/websiteContentHistory/" + hash, currentDocument: { updateTime } },
    ]);
    return Response.json({ writeResults: [{}, {}] });
  });
  assert.equal(await writer.pruneHistory(plan), true);
  plan.boundary = stamp("website/historyBoundary");
  assert.equal(await writer.pruneHistory(plan), true);
  for (stale of docs) {
    await assert.rejects(writer.pruneHistory(plan), /Stale witness/);
    assert.equal(calls.at(-1), ":rollback");
  }
  await assert.rejects(writer.pruneHistory({ ...plan, bodies: [{ keyHash: "../website/active", updateTime }] }));
  assert.equal(calls.filter(c => c === ":commit").length, 2);
});
