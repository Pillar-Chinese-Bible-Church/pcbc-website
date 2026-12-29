import assert from "node:assert/strict";
import { readPublished } from "../google/direct-content.mjs";
import { canonical, id } from "../google/release.mjs";

// Only this reader opts into v2. An old publisher or history reader still
// rejects it. Re-check server and immutable identifiers on every cold load.
export async function approved(store, pointer, build) {
  const version = pointer.fields.directVersion.integerValue;
  assert(version === "1" || version === "2");
  if (version === "2") {
    assert.match(build, id);
    assert.equal(pointer.fields.websiteBuild.stringValue, build);
    assert.equal(pointer.fields.rendererDigest.stringValue, build);
  }
  const view = await readPublished(store, pointer, version);
  if (view.storageFormat !== 3) assert(Buffer.byteLength(canonical(view.content)) < 900000);
  return view;
}
