// Read-only comparison from a trusted operator workstation. Neither the
// transport nor this program has an apply mode. No record content in output.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { operatorStore } from "./inspect-collections.mjs";
import { historical, readPublished, readRevision } from "./direct-read.mjs";
import { checkCurrent } from "./collection-plan.mjs";
import { retentionReport, reconstructHistory } from "./record-history.mjs";
import { sha } from "./release.mjs";

export async function inspectRecordHistory(store, now, holds) {
  const pointer = await store.active();
  const view = await readPublished(store, pointer, pointer.fields.directVersion.integerValue);
  assert.equal(view.storageFormat, 3);
  await checkCurrent(store, view.content, true);
  let protectedRevisions;
  if (holds) {
    assert.equal(holds.releaseId, view.summary.releaseId);
    assert.equal(holds.updateTime, pointer.updateTime);
    assert(!pointer.fields.publicationFrozen);
    assert.match(holds.subscriber, sha);
    protectedRevisions = [holds.subscriber];
    for (const group of ["pending", "recovery", "jobs"]) {
      assert(Array.isArray(holds[group]));
      protectedRevisions.push(...holds[group]);
    }
    const previous = pointer.fields.rollbackId?.stringValue;
    if (previous) {
      assert.match(previous, /^[a-f0-9]{64}$/);
      const rollback = await store.doc("websiteReleases/" + previous);
      protectedRevisions.push(rollback.fields.sourceSha.stringValue);
    }
  }
  const report = await retentionReport(store, view, { now, protectedRevisions });
  for (const source of new Set([report.baseline, report.oldestRetained])) {
    // The report verified every ordered digest against its immutable
    // revision. For legacy entries also check their snapshot or retired tree digest.
    const record = await readRevision(store, source);
    if (record.recordVersion === 1) continue;
    const { content, media } = await historical(store, source);
    assert.deepEqual(await reconstructHistory(store, view, source), { content, media });
  }
  const boundary = await store.doc("website/historyBoundary");
  assert.equal(boundary?.updateTime, report.prunedThrough?.updateTime, "History changed during inspection");
  assert.deepEqual(await store.active(), pointer, "Publication changed during inspection");
  return { releaseId: view.summary.releaseId, updateTime: pointer.updateTime, ...report };
}

if (import.meta.main) {
  try {
    const [, , command, path] = process.argv;
    assert(command === "report" && process.argv.length <= 4);
    const holds = path ? JSON.parse(readFileSync(path, "utf8")) : undefined;
    const report = await inspectRecordHistory(operatorStore(), Date.now(), holds);
    console.log(JSON.stringify(report, null, 2));
  } catch {
    console.error("History comparison failed. Check access, holds, the release generation and record integrity.");
    process.exitCode = 1;
  }
}
