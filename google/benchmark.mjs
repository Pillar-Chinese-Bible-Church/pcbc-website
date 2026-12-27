import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { verifyManifest, id, describe } from "./release.mjs";
import { localSource } from "./storage.mjs";
import { website } from "./reader.mjs";
import { serve } from "./server.mjs";

export function benchmark(env) {
  const { RELEASE_DIR: dir, RELEASE_ID: pin } = env;
  assert.ok(dir && !env.WEBSITE_BUCKET && !env.WEBSITE_DATABASE && !env.CONTACT_MODE && !env.RESEND_API_KEY);
  assert.match(pin || "", id);
  assert.deepEqual(readdirSync(dir).sort(), ["files", "manifest.json"]);
  for (const name of readdirSync(dir, { recursive: true })) {
    assert.ok(!lstatSync(join(dir, name)).isSymbolicLink(), "Links forbidden in public bundle");
  }
  const manifest = verifyManifest(JSON.parse(readFileSync(join(dir, "manifest.json"))), pin);
  assert.deepEqual(describe(join(dir, "files")), manifest.files);
  const source = localSource(dir);
  return website({ ...source, active: () => pin });
}

if (import.meta.main) {
  const handle = benchmark(process.env);
  if (!process.argv.includes("--verify-only")) serve(handle);
}
