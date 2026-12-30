import assert from "node:assert/strict";
import { id, sha } from "./release.mjs";

export const database = "projects/pcbc-production/databases/pcbc-website/documents";
const url = "https://firestore.googleapis.com/v1/" + database;

export function replace(path, fields, doc) {
  const name = database + "/" + path;
  if (doc) assert(doc.name === name && doc.updateTime);
  return { update: { name, fields },
    currentDocument: doc ? { updateTime: doc.updateTime } : { exists: false } };
}

// Verify read-only witnesses inside the same transaction as the conditional
// writes. Do not rewrite the active pointer or invalidate preview proofs.
export async function guardedCommit(call, witnesses, writes, remaining) {
  assert(writes.length && writes.length <= 500);
  assert(Buffer.byteLength(JSON.stringify(writes)) < 8 * 1024 * 1024);
  const post = (method, data) => call(url + ":" + method, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  }, { remaining, timeoutMs: 15000 });
  const start = await post("beginTransaction", { options: { readWrite: {} } });
  assert(start.ok, "Transaction unavailable");
  const { transaction } = await start.json();
  assert(typeof transaction === "string" && transaction);
  let submitted = false;
  try {
    const reads = new Map();
    for (const doc of witnesses) {
      assert(doc?.updateTime && doc.name.startsWith(database + "/"));
      reads.set(doc.name, doc.updateTime);
    }
    const response = await post("batchGet", { transaction, documents: [...reads.keys()],
      mask: { fieldPaths: ["__name__"] } });
    assert(response.ok, "Cannot verify witnesses");
    for (const { found } of await response.json()) {
      assert(found?.updateTime && reads.get(found.name) === found.updateTime, "Stale witness");
      reads.delete(found.name);
    }
    assert.equal(reads.size, 0, "Missing witness");
    remaining?.();
    submitted = true;
    const result = await post("commit", { transaction, writes });
    assert(result.ok, "Conditional commit failed, inspect state before retrying");
    assert.equal((await result.json()).writeResults.length, writes.length);
    return true;
  } finally {
    if (!submitted) await post("rollback", { transaction }).catch(() => {});
  }
}

export function historyWriter(call) {
  return {
    async acknowledge(pointer, previous, policy) {
      const { sourceSha, releaseId } = pointer.fields;
      assert.match(sourceSha.stringValue, sha);
      assert.match(releaseId.stringValue, id);
      return guardedCommit(call, [pointer, policy],
        [replace("website/historyClearance", { sourceSha, releaseId }, previous)]);
    },
    async pruneHistory({ pointer, lease, evidence, policy, boundary, fields, bodies, revision, pins }) {
      assert.equal(lease.candidate, "cleanup");
      assert.equal(pointer.name, database + "/website/active");
      assert.equal(evidence.name, database + "/website/historyClearance");
      assert.equal(policy.name, database + "/website/historyPolicy");
      assert.match(fields.sourceSha.stringValue, sha);
      assert.equal(revision.name, database + "/websiteRevisions/" + fields.sourceSha.stringValue);
      assert.equal(lease.release.update.name, database + "/website/publisherLease");
      const writes = [replace("website/historyBoundary", fields, boundary)];
      for (const { keyHash, updateTime } of bodies) {
        assert.match(keyHash, id);
        assert(updateTime);
        writes.push({ delete: database + "/websiteContentHistory/" + keyHash, currentDocument: { updateTime } });
      }
      assert(bodies.length > 0);
      const owner = { name: lease.release.update.name, updateTime: lease.release.currentDocument.updateTime };
      return guardedCommit(call, [owner, pointer, evidence, policy, revision, ...pins], writes, lease.check);
    },
  };
}
