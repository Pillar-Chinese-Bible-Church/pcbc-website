import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { start, call } from "./fixture.mjs";
import { changes, end } from "../rendering-pilot/fixture.mjs";
import { inspectCollections } from "../../google/inspect-collections.mjs";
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
