// Deliberately separate entry. Never select a writer through a Portal field,
// query parameter, preview proof or an environment flag in the v1 image.
import assert from "node:assert/strict";
import { publisher } from "./direct.mjs";
import { activeView, processData } from "./data-activation.mjs";
import { serve } from "./server.mjs";

export function publisherV2({ env = process.env, ...options } = {}) {
  const recover = env.PUBLISHER_MODE === "recover";
  const expected = env.RECOVERY_RELEASE_ID;
  if (expected !== undefined) {
    assert(recover);
    assert.match(expected, /^[a-f0-9]{64}$/);
  }
  return publisher({ ...options, env: recover ? { ...env, PUBLISHER_MODE: "rebuild", RELEASE_CLEANUP: undefined, RELEASE_ASSET_CLEANUP: undefined } : env,
    publication: { activeView, process: context => processData(context, recover, expected) } });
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
