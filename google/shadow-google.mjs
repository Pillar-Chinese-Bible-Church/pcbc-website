import assert from "node:assert/strict";
import { authorizedRequest } from "./credentials.mjs";
import { productionConfig } from "./canonical.mjs";
import { id, sha, safePath, canonical } from "./release.mjs";

export function shadowSettings(env, build) {
  productionConfig(env);
  for (const key of ["GOOGLE_APPLICATION_CREDENTIALS", "PUBLISHER_MODE", "PREVIOUS_CONTACT_SHA", "STORAGE_EMULATOR_HOST"])
    assert(!env[key]);
  const { WEBSITE_PROJECT: project, WEBSITE_DATABASE: database, WEBSITE_BUCKET: bucket,
    SHADOW_EXPECTED_RELEASE: pin, SHADOW_EXPECTED_BUILD: baseBuild, RECAPTCHA_SITE_KEY: contactKey } = env;
  assert.match(project ?? "", /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
  assert.match(database ?? "", /^[a-z][a-z0-9-]{2,61}[a-z0-9]$/);
  assert.match(bucket ?? "", /^[a-z0-9][a-z0-9-]{2,61}[a-z0-9]$/);
  for (const field of [pin, baseBuild, build]) assert.match(field ?? "", id);
  assert.equal(build, env.SHADOW_BUILD);
  return Object.freeze({ project, database, bucket, build, pin, baseBuild, contactKey });
}

// This capability can only GET the exact pointer, its immutable documents,
// and the selected static release. It never accepts an origin or a raw URL.
export function shadowSource(settings, request = fetch) {
  const { project, database, bucket, pin, baseBuild } = settings;
  const authorized = authorizedRequest(request);
  const root = "projects/" + project + "/databases/" + database + "/documents/";
  let revision, identity;
  const reads = { documents: 0, objects: 0, objectBytes: 0 };
  async function get(url) {
    const response = await authorized(url, { method: "GET" });
    assert(response.status === 200 && !response.redirected);
    return response;
  }
  async function doc(path) {
    assert(path === "website/active" || (revision && (path === "websiteReleases/" + pin ||
      path === "websiteRevisions/" + revision)));
    reads.documents++;
    const value = await (await get("https://firestore.googleapis.com/v1/" + root + path)).json();
    assert.equal(value.name, root + path);
    assert(Number.isFinite(Date.parse(value.updateTime)));
    if (path === "website/active") {
      const { fields } = value;
      assert.equal(fields.directVersion.integerValue, "1");
      assert.equal(fields.websiteBuild.stringValue, baseBuild);
      assert.equal(fields.releaseId.stringValue, pin);
      assert.match(fields.sourceSha.stringValue, sha);
      assert.match(fields.rendererDigest.stringValue, id);
      assert.match(fields.contentRevision.stringValue, id);
      const current = canonical([value.updateTime, fields]);
      identity ??= current;
      assert.equal(current, identity);
      revision = fields.sourceSha.stringValue;
    }
    return value;
  }
  return {
    reads, doc,
    async get(release, name) {
      assert(revision && release === pin);
      assert(name === "manifest.json" || (name.startsWith("files/") && safePath.test(name)));
      const path = encodeURIComponent("releases/" + pin + "/" + name);
      reads.objects++;
      const response = await get("https://storage.googleapis.com/storage/v1/b/" + bucket + "/o/" + path + "?alt=media");
      const bytes = Buffer.from(await response.arrayBuffer());
      reads.objectBytes += bytes.length;
      return bytes;
    },
  };
}
