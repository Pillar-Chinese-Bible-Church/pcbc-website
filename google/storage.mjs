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
export const activeProject = "pcbc-production";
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
    const response = await get("https://firestore.googleapis.com/v1/projects/" + activeProject + "/databases/" + db + "/documents/website/active");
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

// Share only outstanding reads. Failed lookups and integrity checks must
// never be cached. The active pointer is still checked for every request.
function inFlight(pending, key, read) {
  if (!pending.has(key)) {
    pending.set(key, Promise.resolve().then(read).finally(() => pending.delete(key)));
  }
  return pending.get(key);
}

function objectReader(source, manifest) {
  const pending = new Map(), objects = new Map();
  let size = 0;
  return async path => {
    if (!Object.hasOwn(manifest.files, path)) throw new Error("Unlisted file");
    if (objects.has(path)) return objects.get(path);
    return inFlight(pending, path, async () => {
      const entry = manifest.files[path];
      const bytes = await source.get(manifest.releaseId, "files/" + path);
      if (bytes.length !== entry.size || digest(bytes) !== entry.sha256) throw new Error("Invalid object");
      if (size + bytes.length <= 32 << 20) {
        size += bytes.length;
        objects.set(path, bytes);
      }
      return bytes;
    });
  };
}

export function releaseReader(source) {
  const pending = new Map();
  let cache, latest;
  return async selected => {
    const releaseId = selected === undefined ? await source.active() : selected;
    assert.match(releaseId, id);
    latest = releaseId;
    if (cache?.manifest.releaseId === releaseId) return cache;
    return inFlight(pending, releaseId, async () => {
      const raw = await source.get(releaseId, "manifest.json");
      const manifest = verifyManifest(JSON.parse(raw), releaseId);
      const release = { manifest, bytes: objectReader(source, manifest) };
      // An older slow read may complete after the next release is already warm.
      if (latest === releaseId) cache = release;
      return release;
    });
  };
}
