import { authorizedRequest } from "./credentials.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { id, verifyManifest, digest } from "./release.mjs";

export function localSource(dir) {
  return {
    async active() { return JSON.parse(await readFile(join(dir, "manifest.json"))).releaseId; },
    async get(_, name) { return readFile(join(dir, name)); },
  };
}

// No storage or Firestore write dependency in the public reader. The pinned
// benchmark reader needs access only to its isolated approved object prefix.
export function googleSource({ WEBSITE_BUCKET: bucket, RELEASE_ID: pin, WEBSITE_DATABASE: db }, request = fetch) {
  assert.match(bucket || "", /^[a-z0-9][a-z0-9-]{2,61}[a-z0-9]$/);
  assert.ok(Boolean(pin) !== Boolean(db), "Choose one release source");
  if (pin) assert.match(pin, id);
  else assert.match(db || "", /^pcbc-website(?:-[a-z0-9-]+)?$/);
  const authenticated = authorizedRequest(request);
  async function get(url) {
    const response = await authenticated(url);
    if (!response.ok) throw new Error("Published release unavailable");
    return response;
  }
  async function activeFields() {
    assert.ok(db);
    const response = await get("https://firestore.googleapis.com/v1/projects/pcbc-production/databases/" + db + "/documents/website/active");
    return (await response.json()).fields;
  }
  return {
    activeFields,
    async active() {
      if (pin) return pin;
      return (await activeFields()).releaseId.stringValue;
    },
    async get(release, name) {
      const path = encodeURIComponent("releases/" + release + "/" + name);
      const response = await get("https://storage.googleapis.com/storage/v1/b/" + bucket + "/o/" + path + "?alt=media");
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

export function releaseReader(source) {
  let cache;
  return async selected => {
    const releaseId = selected === undefined ? await source.active() : selected;
    assert.match(releaseId, id);
    if (cache?.manifest.releaseId === releaseId) return cache;
    const manifest = verifyManifest(JSON.parse(await source.get(releaseId, "manifest.json")), releaseId);
    const objects = new Map();
    let size = 0;
    const release = {
      manifest,
      async bytes(path) {
        const entry = manifest.files[path];
        if (!Object.hasOwn(manifest.files, path)) throw new Error("Unlisted file");
        if (objects.has(path)) return objects.get(path);
        const bytes = await source.get(releaseId, "files/" + path);
        if (bytes.length !== entry.size || digest(bytes) !== entry.sha256) throw new Error("Invalid object");
        if (size + bytes.length <= 32 << 20 && !objects.has(path)) {
          size += bytes.length;
          objects.set(path, bytes);
        }
        return bytes;
      },
    };
    cache = release;
    return release;
  };
}
