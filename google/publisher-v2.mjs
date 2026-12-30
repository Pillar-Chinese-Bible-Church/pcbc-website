// Deliberately separate entry. Never select a writer through a Portal field,
// query parameter, preview proof or an environment flag in the v1 image.
import assert from "node:assert/strict";
import { publisher } from "./direct.mjs";
import { readPublished } from "./direct-read.mjs";
import { dataIdentity } from "./approved-assets.mjs";
import { serve } from "./server.mjs";
import { jobConversion, verifyConversion, verifyRecordConversion, checkCurrent } from "./collection-plan.mjs";
export const storageCapability = 3;

async function activeView(store, pointer) {
  const { fields } = pointer;
  if (fields.directVersion.integerValue === "1") {
    if (fields.dataPublisher) assert(fields.dataPublisher.booleanValue === true && !fields.publicationFrozen);
    if (fields.publicationFrozen) assert.equal(fields.publicationFrozen.booleanValue, true);
    return readPublished(store, pointer);
  }
  dataIdentity(fields);
  assert(!fields.publicationFrozen && !fields.dataPublisher);
  return readPublished({ async doc(path) {
    const doc = await store.doc(path);
    if (path.startsWith("websiteReleases/")) {
      assert.deepEqual(doc.fields.directVersion, fields.directVersion);
      assert.deepEqual(doc.fields.websiteBuild, fields.websiteBuild);
    }
    return doc;
  } }, pointer, "2");
}

export function publisherV2({ env = process.env, ...options } = {}) {
  const { COLLECTION_RECORDS: records, ...pins } = env;
  const conversion = jobConversion(pins);
  if (records !== undefined) assert(records === "1" && conversion, "Invalid record conversion settings");
  const recover = env.PUBLISHER_MODE === "recover";
  const expected = env.RECOVERY_RELEASE_ID;
  if (expected !== undefined) {
    assert(recover);
    assert.match(expected, /^[a-f0-9]{64}$/);
  }
  // Retention has its own scheduled pass. A cleanup failure after a committed
  // storage handoff must not turn its job result into an ambiguous failure.
  return publisher({ ...options, env: recover || conversion ? { ...env, PUBLISHER_MODE: "rebuild", RELEASE_CLEANUP: undefined, RELEASE_ASSET_CLEANUP: undefined } : env,
    publication: { activeView, async process(context) {
      if (conversion) {
        const { store, pointer, view, build } = context;
        assert.equal(context.action, "rebuild");
        assert.equal(conversion.build, build);
        const receipt = await store.doc(records ? "website/recordMigration" : "website/collectionMigration");
        if (receipt) {
          assert.equal(view.storageFormat, 3);
          if (records) {
            assert.equal(pointer.fields.recordVersion.integerValue, "1");
            assert.equal(receipt.fields.baseline.stringValue, view.summary.sourceSha);
            assert.equal(receipt.fields.contentRevision.stringValue, view.summary.contentRevision);
            assert.deepEqual(receipt.fields.readRoot, pointer.fields.readRoot);
          } else assert(!pointer.fields.recordVersion);
          for (const [key, value] of Object.entries(conversion))
            assert.equal(receipt.fields[key].stringValue, value);
          assert.equal(receipt.fields.activatedRelease.stringValue, view.summary.releaseId);
          await checkCurrent(store, view.content, true);
          assert.deepEqual(await store.active(), pointer);
          return { ...view.summary, unchanged: true };
        }
        if (records) {
          await verifyRecordConversion(store, pointer, view, build, conversion);
          context = { ...context, recordConversion: conversion };
        } else {
          await verifyConversion(store, pointer, view, build, conversion);
          context = { ...context, conversion };
        }
      }
      const { processData } = await import("./data-activation.mjs");
      return processData(context, recover, expected);
    } } });
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 2);
    assert.match(process.env.MIRROR_BUILD ?? "", /^sha256:[a-f0-9]{64}$/);
    if (process.env.PUBLISHER_MODE === "recover")
      assert.match(process.env.RECOVERY_RELEASE_ID ?? "", /^[a-f0-9]{64}$/);
    const app = publisherV2();
    if (["rebuild", "recover"].includes(process.env.PUBLISHER_MODE)) {
      const { releaseId, sourceSha, contentRevision } = await app.rebuild();
      console.log(JSON.stringify({ releaseId, sourceSha, contentRevision }));
    } else serve(app.handle);
  } catch {
    console.error("Private website operation failed");
    process.exitCode = 1;
  }
}
