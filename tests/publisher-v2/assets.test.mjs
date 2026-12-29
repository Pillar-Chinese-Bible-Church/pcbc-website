import assert from "node:assert/strict";
import test from "node:test";
import { dataFields, dataIdentity, verifiedIndex, bindAssets } from "../../google/approved-assets.mjs";
import { digest, overlapLimit } from "../../google/release.mjs";
import { at } from "../rendering-pilot/fixture.mjs";

const build = "b".repeat(64);
const values = { sourceSha: "a".repeat(40), websiteBuild: build, rendererDigest: build,
  contentRevision: "e".repeat(64), assetDigest: "c".repeat(64), staticReleaseId: "d".repeat(64),
  calendarAt: new Date(at).toISOString() };

test("v2 identity binds all immutable fields to the release ID", () => {
  const fields = dataFields(values);
  assert.deepEqual(dataIdentity(fields), values);
  for (const key of Object.keys(fields)) {
    const altered = structuredClone(fields);
    altered[key] = { stringValue: "0".repeat(64) };
    assert.throws(() => dataIdentity(altered), key);
  }
});

test("only indexed immutable public images and bounded retired variants can be served", async () => {
  const bytes = Buffer.from("synthetic");
  const entry = { size: bytes.length, sha256: digest(bytes) };
  const path = "img/example123-480.webp";
  const name = "images/event-test-" + entry.sha256.slice(0,16) + ".jpg";
  const index = { version: 1, files: { [name]: entry, [path]: entry }, posters: { [name]: [path] }, expires: {} };
  const check = value => verifiedIndex(value, {});
  assert.deepEqual(check(index), index);
  for (const privatePath of ["publisher-media/" + build, "images/private.jpg", "img/../secret.jpeg", "assets/contact.js"])
    assert.throws(() => check({ ...index, files: { ...index.files, [privatePath]: entry } }));
  assert.throws(() => check({ ...index, expires: { [path]: at } }));
  assert.throws(() => check({ ...index, posters: {} }));
  assert.throws(() => check({ ...index, posters: {}, expires: { [path]: at },
    files: { [path]: { ...entry, size: overlapLimit.bytes + 1 } } }));
  const view = { summary: {}, content: { sermons: { items: [] }, events: { items: [] } }, media: {} };
  const base = { manifest: { files: { "images/bulletins/2026-12-27/cover.jpg": entry } } };
  const release = bindAssets({ asset: async () => bytes }, { fields: dataFields(values) }, view, base, index, at);
  assert.deepEqual(await release.bytes(path), bytes);
  await assert.rejects(release.bytes("images/bulletins/2026-12-27/cover.jpg"));
});
