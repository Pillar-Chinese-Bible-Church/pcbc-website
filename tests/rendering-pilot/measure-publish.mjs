// Compare verified v1 reuse with v2 using independent, in-memory stores.
// Only fixture URLs reach the injected transport. Never call fetch.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { googleStore } from "../../google/release-store.mjs";
import { processCandidate } from "../../google/direct-activation.mjs";
import { render, retain } from "../../google/direct-render.mjs";
import { readPublished, candidate } from "../../google/direct-content.mjs";
import { canonical, digest } from "../../google/release.mjs";
import { previewProof, savePreview } from "../../google/preview-cache.mjs";
import { dataPublisher } from "../../pilot/publication.mjs";
import { privatePilot, templateBuild } from "../../pilot/preview.mjs";
import { at, changes, fixture, memory } from "./fixture.mjs";

const data = fixture(), clock = () => at, contactKey = "fixture-only", build = templateBuild(data, contactKey);
const dir = mkdtempSync(join(tmpdir(), "pcbc-publish-"));
const database = "projects/pcbc-production/databases/pcbc-website/documents";
const stamp = new Date(at).toISOString();
function setup(manifest, objects) {
  const { docs } = memory(data, manifest.releaseId, manifest.rendererDigest);
  docs.get("website/active").fields.websiteBuild = { stringValue: build };
  let tick = 0, writes = 0;
  for (const [path, entry] of docs) Object.assign(entry, { name: database + "/" + path, updateTime: stamp });
  function commit(batch) {
    if (!batch.every(w => {
      const saved = docs.get(w.update.name.slice(database.length + 1));
      return w.currentDocument.exists === false ? !saved : saved?.updateTime === w.currentDocument.updateTime;
    })) return null;
    return { writeResults: batch.map(w => {
      const updateTime = new Date(at + ++tick).toISOString();
      docs.set(w.update.name.slice(database.length + 1), { ...w.update, updateTime });
      return { updateTime };
    }) };
  }
  function put(name, bytes) {
    if (!objects.has(name)) { objects.set(name, Buffer.from(bytes)); writes++; }
    assert.equal(digest(objects.get(name)), digest(bytes));
  }
  const store = googleStore(async (url, options = {}) => {
    const u = new URL(url);
    if (u.hostname === "metadata.google.internal")
      return Response.json({ access_token: "fixture", expires_in: 3600 }, { headers: { "Metadata-Flavor": "Google" } });
    if (u.hostname === "storage.googleapis.com") {
      if (options.method === "POST") {
        put(u.searchParams.get("name"), options.body);
        return new Response();
      }
      const bytes = objects.get(decodeURIComponent(u.pathname.split("/o/")[1]));
      assert(bytes);
      return new Response(bytes);
    }
    assert.equal(u.hostname, "firestore.googleapis.com");
    if (options.method === "POST") {
      const result = commit(JSON.parse(options.body).writes);
      return result ? Response.json(result) : new Response(null, { status: 409 });
    }
    const entry = docs.get(url.split(database + "/")[1]);
    return entry ? Response.json(entry) : new Response(null, { status: 404 });
  }, undefined, clock);
  return Object.assign(store, {
    writes: () => writes, commit,
    write: (path, fields, previous) => ({ update: { name: database + "/" + path, fields },
      currentDocument: previous ? { updateTime: previous.updateTime } : { exists: false } }),
    async put(prefix, bytes) { const hash = digest(bytes); put(prefix + "/" + hash, bytes); return hash; },
  });
}

try {
  const { manifest } = render(data, dir, at, contactKey);
  const baseReleaseId = manifest.releaseId;
  const prefix = "releases/" + baseReleaseId + "/";
  const base = new Map([[prefix + "manifest.json", Buffer.from(canonical(manifest))]]);
  for (const name of Object.keys(manifest.files))
    base.set(prefix + "files/" + name, readFileSync(join(dir, "output/files", name)));
  for (const [kind, input] of Object.entries(await changes(data, baseReleaseId))) {
    const prepared = candidate(data, input, at, build), path = join(dir, kind);
    const old = render(prepared, path, at, contactKey).manifest;
    for (let pair = 1; pair <= 20; pair++) {
      const result = { kind, pair };
      for (const selected of pair % 2 ? [false, true] : [true, false]) {
        const store = setup(manifest, new Map(base)), approvalId = randomUUID();
        const config = { store, build, clock, calendarAt: at, contactKey, mode: "local-data-v2" };
        const preview = privatePilot(config);
        let run;
        if (selected) {
          const { previewDigest } = await preview.preview(input);
          const publish = dataPublisher({ ...config, preview });
          run = () => publish({ input, approvalId, previewDigest });
        } else {
          const request = { ...input, approvalId, previewDigest: previewProof(baseReleaseId, build, old) };
          await savePreview({ store, request, pointer: await store.active(), build, data: prepared, dir: path, now: at }, old);
          run = async () => {
            const pointer = await store.active(), view = await readPublished(store, pointer);
            return processCandidate({ action: "publish", request, requestHash: digest(canonical(request)), pointer, view, store,
              clock, build, key: contactKey, renderer: () => assert.fail("Missing verified v1 reuse"), retention: retain });
          };
        }
        const start = performance.now();
        const receipt = await run();
        const label = selected ? "selected" : "static";
        result[label + "Ms"] = performance.now() - start;
        result[label + "Writes"] = store.writes();
        assert.equal(receipt.sourceSha, prepared.content.sourceSha);
        assert.equal(receipt.approvalId, approvalId);
        assert.equal((await store.active()).fields.sourceSha.stringValue, receipt.sourceSha);
      }
      console.log(JSON.stringify(result));
    }
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
