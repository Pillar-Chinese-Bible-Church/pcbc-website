// A plan authorizes one storage-only rebuild of a specific frozen generation.
// No plan, content or release identifiers are taken from an HTTP caller.
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { canonical, digest, id, verifyManifest } from "./release.mjs";
import { currentRecords, packContent, unpackContent } from "./content-pages.mjs";
import { currentFieldsMatch } from "./collection-writes.mjs";
import { editorial } from "./workspace.mjs";

const names = ["events", "sermons", "sundaySchoolLessons"];
const pins = ["COLLECTION_BUILD", "COLLECTION_RELEASE", "COLLECTION_UPDATE_TIME", "COLLECTION_PLAN_SHA"];

export function jobConversion(env) {
  const keys = Object.keys(env).filter(name => name.startsWith("COLLECTION_"));
  if (!keys.length) return;
  assert.deepEqual(keys.sort(), [...pins].sort(), "Incomplete pins or migration on hold");
  assert.equal(env.PUBLISHER_MODE, "rebuild");
  const [build, releaseId, updateTime, planSha] = pins.map(name => env[name]);
  for (const hash of [build, releaseId, planSha]) assert.match(hash, id);
  assert(Number.isFinite(Date.parse(updateTime)));
  return Object.freeze({ build, releaseId, updateTime, planSha });
}

export async function checkCurrent(store, content, migrated, remaining) {
  const expected = migrated ? currentRecords(content) : new Map();
  const seen = new Set();
  for (const name of names) {
    for (const doc of await store.listCurrent(name, remaining)) {
      assert(migrated, "Destination collection is not empty");
      const path = doc.name.split("/").slice(-2).join("/");
      assert(!seen.has(path) && currentFieldsMatch(doc.fields, expected.get(path)), "Published record drift");
      seen.add(path);
      expected.delete(path);
    }
  }
  assert.equal(expected.size, 0, "Missing current records");
}

export async function conversionPlan(store, pointer, view, build, remaining) {
  const { fields, updateTime } = pointer;
  assert.match(build, id);
  assert.equal(fields.websiteBuild.stringValue, build);
  assert.equal(fields.directVersion.integerValue, "1");
  assert(fields.publicationFrozen?.booleanValue === true && !fields.dataPublisher && !fields.storageFormat);
  assert.equal(view.content.version, 2, "Complete the legacy settings handoff first");
  const { sourceSha, releaseId, contentRevision } = view.summary;
  for (const [key, value] of Object.entries({ sourceSha, releaseId, contentRevision }))
    assert.equal(fields[key].stringValue, value);
  const content = editorial(view.content);
  const { roots, pages, maxDocumentBytes } = packContent(content, view.media);
  const rebuilt = await unpackContent(roots, sourceSha, path => ({ fields: pages.get(path.split("/")[1]) }));
  assert.deepEqual(rebuilt, { content, media: view.media }, "Storage round-trip mismatch");
  const records = currentRecords(content);
  const writes = [...records];
  assert(records.size <= 495 && Buffer.byteLength(canonical(writes)) + records.size * 512 < 7 * 1024 * 1024,
    "Initial seed exceeds the atomic commit budget");
  await checkCurrent(store, content, false, remaining);
  assert.deepEqual(await store.active(), pointer, "Release changed during inspection");
  const summary = { build, releaseId, updateTime, sourceSha, contentRevision, roots,
    documents: records.size, pages: pages.size, maxDocumentBytes, recordsDigest: digest(canonical(writes)) };
  return { ...summary, planSha: digest(canonical(summary)) };
}

export async function verifyConversion(store, pointer, view, build, conversion, remaining) {
  const plan = await conversionPlan(store, pointer, view, build, remaining);
  for (const field of ["build", "releaseId", "updateTime", "planSha"])
    assert.equal(plan[field], conversion[field], "Stale or mismatched storage migration");
}

// A frozen rebuild can otherwise produce the very same manifest ID. Retain
// the exact historic document and give format 3 its own deterministic ID.
export function markCollectionManifest(dir, manifest) {
  const path = "assets/collection-format.txt";
  const bytes = Buffer.from("3\n");
  const { releaseId, ...body } = manifest;
  verifyManifest(manifest, releaseId);
  assert(!Object.hasOwn(body.files, path));
  body.files = { ...body.files, [path]: { size: bytes.length, sha256: digest(bytes) } };
  const pin = digest(canonical(body));
  const result = verifyManifest({ ...body, releaseId: pin }, pin);
  writeFileSync(join(dir, "output/files", path), bytes, { flag: "wx" });
  writeFileSync(join(dir, "output/manifest.json"), canonical(result));
  return result;
}
