// A distinct executable, never selected by a flag in the private job or in
// canonical-active. The production fingerprint is baked into the image.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { activeConfiguration } from "./canonical-active.mjs";
import { activeProject } from "./storage.mjs";
import { id } from "./release.mjs";
import { verifyImage } from "./shadow-source.mjs";
import { productionReader } from "./shadow-reader.mjs";
import { serve } from "./server.mjs";
export const storageCapability = 3;

export function verifyProduction() {
  return verifyImage(readFileSync(new URL("../website-build.sha256", import.meta.url), "utf8").trim());
}

export function canonicalRendered(env, request = fetch, clock = Date.now) {
  activeConfiguration(env);
  const build = verifyProduction();
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "PUBLISHER_MODE", "STORAGE_EMULATOR_HOST"])
    assert(!env[name]);
  assert(!Object.keys(env).some(name => name.startsWith("SHADOW_")));
  if (env.WEBSITE_BUILD) assert.equal(env.WEBSITE_BUILD, build);
  if (env.WEBSITE_PROJECT) assert.equal(env.WEBSITE_PROJECT, activeProject);
  if (env.PREVIOUS_CONTACT_SHA) assert.match(env.PREVIOUS_CONTACT_SHA, id);
  return productionReader(Object.freeze({ build, project: activeProject, database: env.WEBSITE_DATABASE,
    bucket: env.WEBSITE_BUCKET, contactKey: env.RECAPTCHA_SITE_KEY, PREVIOUS_CONTACT_SHA: env.PREVIOUS_CONTACT_SHA }),
    request, clock);
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 2);
    serve(await canonicalRendered(process.env));
  } catch {
    console.error("Canonical reader unavailable");
    process.exitCode = 1;
  }
}
