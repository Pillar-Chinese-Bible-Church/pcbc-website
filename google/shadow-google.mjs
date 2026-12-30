import assert from "node:assert/strict";
import { setTimeout as delay, setImmediate as tick } from "node:timers/promises";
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

// Read-only transport. One retry for a transient failure, including response
// body interruption, within a single deadline. Never retry validation errors,
// authorization failures, explicit retry delays or any publisher operation.
async function read(authorized, url, decode) {
  const deadline = performance.now() + 5500;
  const remaining = () => Math.max(0, Math.floor(deadline - performance.now()));
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await authorized(url, { method: "GET" }, { remaining });
      if (response.status === 200 && !response.redirected) return await decode(response);
      await response.body?.cancel();
      if (response.redirected || response.headers.has("Retry-After") ||
          ![408, 429, 500, 502, 503, 504].includes(response.status)) throw Error("Unavailable");
    } catch (error) {
      if (!(error?.name === "TimeoutError" || error instanceof TypeError && error.cause)) throw error;
    }
    if (attempt || remaining() < 300) throw Error("Unavailable");
    await delay(80);
  }
}

// One bounded pool per reader, including concurrent cold requests and complete
// response bodies. A selected release has immutable, path-scoped capabilities.
function transport(settings, request, allowMixed = false) {
  const { project, database, bucket, baseBuild } = settings;
  const authorized = authorizedRequest(request);
  const root = "projects/" + project + "/databases/" + database + "/documents/";
  const reads = { documents: 0, objects: 0, objectBytes: 0 };
  let active = 0;
  const waiting = [];
  async function get(url, decode) {
    if (active < 6) active++;
    else {
      assert(waiting.length < 256);
      await new Promise(resolve => waiting.push(resolve));
    }
    try {
      return await read(authorized, url, decode);
    } finally {
      if (waiting.length) waiting.shift()();
      else active--;
    }
  }
  async function doc(path) {
    reads.documents++;
    const value = await get("https://firestore.googleapis.com/v1/" + root + path, res => res.json());
    assert.equal(value.name, root + path);
    assert(Number.isFinite(Date.parse(value.updateTime)));
    return value;
  }
  async function select() {
    const pointer = await doc("website/active");
    const { fields } = pointer;
    if (fields.recordVersion) {
      assert.deepEqual(fields.recordVersion, { integerValue: "1" });
      assert.equal(fields.storageFormat.integerValue, "3");
      assert.match(fields.readRoot.stringValue, id);
    }
    const data = allowMixed && fields.directVersion.integerValue === "2";
    if (fields.publicationFrozen) assert(fields.publicationFrozen.booleanValue === true && !fields.dataPublisher);
    if (fields.dataPublisher) assert(fields.dataPublisher.booleanValue === true);
    if (data) {
      assert(!fields.publicationFrozen && !fields.dataPublisher);
      assert.match(fields.staticReleaseId.stringValue, id);
      assert.equal(fields.websiteBuild.stringValue, settings.build);
    } else assert.equal(fields.directVersion.integerValue, "1");
    assert.match(fields.websiteBuild.stringValue, id);
    if (!allowMixed) assert.equal(fields.websiteBuild.stringValue, baseBuild);
    const pin = fields.releaseId.stringValue;
    assert.match(pin, id);
    const revision = fields.sourceSha.stringValue;
    assert.match(revision, sha);
    assert.match(fields.rendererDigest.stringValue, id);
    assert.match(fields.contentRevision.stringValue, id);
    const identity = canonical([pointer.updateTime, fields]);
    const source = {
      reads,
      async doc(path) {
        assert(path === "websiteReleases/" + pin || path === "websiteRevisions/" + revision ||
          (!fields.recordVersion && fields.storageFormat?.integerValue === "3" && /^websiteContentPages\/[0-9a-f]{64}$/.test(path)) ||
          (fields.readRoot && /^websiteReadIndexes\/[0-9a-f]{64}$/.test(path)));
        return doc(path);
      },
      async record(path) {
        assert(fields.readRoot && fields.storageFormat?.integerValue === "3");
        assert(/^(?:sermons\/\d{4}-\d{2}-\d{2}|(?:sundaySchoolLessons|events)\/[a-z0-9-]{1,80})$/.test(path));
        return doc(path);
      },
      async get(release, name) {
        assert(release === (data ? fields.staticReleaseId.stringValue : pin));
        assert(name === "manifest.json" || (name.startsWith("files/") && safePath.test(name)));
        return object("releases/" + release + "/" + name);
      },
      async asset(hash) {
        assert(data);
        assert.match(hash, id);
        return object("published-assets/" + hash);
      },
    };
    async function object(key) {
      const path = encodeURIComponent(key);
      reads.objects++;
      const bytes = await get("https://storage.googleapis.com/storage/v1/b/" + bucket + "/o/" + path + "?alt=media",
        async res => Buffer.from(await res.arrayBuffer()));
      reads.objectBytes += bytes.length;
      return bytes;
    }
    return { source, pin, pointer, identity };
  }
  return { reads, select };
}

// Only the private HTTP service follows approved v1 switches. An incompatible
// build must never receive a marker or an old page from the previous cache.
export function followSource(settings, request = fetch) {
  const { select } = transport(settings, request);
  let renderer;
  return async () => {
    const selected = await select();
    const digest = selected.pointer.fields.rendererDigest.stringValue;
    if (!renderer) {
      assert.equal(selected.pin, settings.pin);
      renderer = digest;
    }
    assert.equal(digest, renderer);
    return selected;
  };
}

// Comparison mode stays pinned, including timestamp changes and ABA switches.
export function shadowSource(settings, request = fetch) {
  const { reads, select } = transport(settings, request);
  let initial;
  return {
    reads,
    identity: () => initial?.identity,
    async doc(path) {
      if (path === "website/active") {
        const selected = await select();
        assert.equal(selected.pin, settings.pin);
        initial ??= selected;
        assert.equal(initial.identity, selected.identity);
        return selected.pointer;
      }
      assert(initial);
      return initial.source.doc(path);
    },
    async record(path) {
      assert(initial);
      return initial.source.record(path);
    },
    async get(release, name) {
      assert(initial);
      return initial.source.get(release, name);
    },
  };
}


// Used by the separately selected canonical reader. The caller must
// route every nonmatching code build through the verified static handler.
export function activeSelections(settings, request) {
  const { select } = transport(settings, request, true);
  // Batch only requests already waiting *before* the Firestore GET starts.
  // A later recheck must never join an older in-flight pointer read.
  let pending;
  return () => pending ??= tick().then(() => {
    pending = undefined;
    return select();
  });
}
