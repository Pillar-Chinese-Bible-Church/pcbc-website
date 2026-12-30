// Synthetic authoritative store. All URLs terminate here, including metadata.
// No listener, external network, credentials, mail or real project access.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { at as initial, fixture, memory } from "../rendering-pilot/fixture.mjs";
import { canonical, digest } from "../../google/release.mjs";
import { render } from "../../google/direct-render.mjs";
import { googleStore } from "../../google/release-store.mjs";
import { activeBucket, activeDatabase } from "../../google/canonical-active.mjs";
import { activeProject } from "../../google/storage.mjs";
import { productionReader } from "../../google/shadow-reader.mjs";
import { publisherV2 } from "../../google/publisher-v2.mjs";

// Only the default starting release is identical across tests in this process.
// Keep its bytes private. Tests can corrupt or remove their own copies.
let baseline;
function startingRelease(data, dir, at, key, useBaseline) {
  if (useBaseline && baseline) return baseline;
  const { manifest } = render(data, dir, at, key);
  const files = Object.keys(manifest.files).map(path =>
    [path, readFileSync(join(dir, "output/files", path))]);
  const release = { manifest, files };
  if (useBaseline) baseline = release;
  return release;
}

export async function start({ data, at = initial, build = "b".repeat(64) } = {}) {
  const useBaseline = data === undefined && at === initial;
  if (data === undefined) data = fixture();
  const dir = mkdtempSync(join(tmpdir(), "pcbc-publisher-v2-"));
  const close = () => rmSync(dir, { recursive: true, force: true });
  const key = "fixture-only";
  const env = { CONTACT_MODE: "production", WEBSITE_ORIGIN: "https://pillarcbc.org", RECAPTCHA_SITE_KEY: key };
  const time = { now: at }, clock = () => time.now;
  const root = "projects/" + activeProject + "/databases/" + activeDatabase + "/documents/";
  const objects = new Map(), docs = new Map(), uploads = [], commits = [], reads = [], flags = {};
  let tick = 0;
  function set(path, fields) {
    const updateTime = new Date(clock()).toISOString().replace("Z", String(++tick).padStart(6,"0") + "Z");
    const createTime = docs.get(path)?.createTime ?? updateTime;
    docs.set(path, { name: root + path, fields: structuredClone(fields), createTime, updateTime });
  }
  let manifest;
  try {
    const release = startingRelease(data, dir, at, key, useBaseline);
    manifest = structuredClone(release.manifest);
    const prefix = "releases/" + manifest.releaseId + "/";
    objects.set(prefix + "manifest.json", Buffer.from(canonical(manifest)));
    for (const [path, bytes] of release.files)
      objects.set(prefix + "files/" + path, Buffer.from(bytes));
    for (const bytes of Object.values(data.media)) objects.set("publisher-media/" + digest(bytes), bytes);
    for (const [name, doc] of memory(data, manifest.releaseId, manifest.rendererDigest).docs) {
      if (name === "website/active") {
        doc.fields.websiteBuild = { stringValue: build };
        doc.fields.dataPublisher = { booleanValue: true };
      }
      set(name, doc.fields);
    }
  } catch (error) { close(); throw error; }
  async function request(url, options = {}) {
    const u = new URL(url);
    assert.equal(options.redirect, "error");
    if (u.hostname === "metadata.google.internal")
      return Response.json({ access_token: "local", expires_in: 3600 }, { headers: { "Metadata-Flavor": "Google" } });
    assert.equal(options.headers.Authorization, "Bearer local");
    if (u.hostname === "storage.googleapis.com") {
      assert(u.pathname.includes("/b/" + activeBucket + "/o"));
      if (options.method === "POST") {
        assert.equal(u.searchParams.get("ifGenerationMatch"), "0");
        const name = u.searchParams.get("name");
        uploads.push(name);
        if (flags.block?.(name)) return new Response(null, { status: 403 });
        if (objects.has(name)) return new Response(null, { status: 412 });
        objects.set(name, Buffer.from(options.body));
        return Response.json({});
      }
      const path = decodeURIComponent(u.pathname.split("/o/")[1]);
      reads.push(path);
      return objects.has(path) ? new Response(objects.get(path)) : new Response(null, { status: 404 });
    }
    assert.equal(u.hostname, "firestore.googleapis.com");
    if (options.method === "POST") {
      assert(url.endsWith(":commit"));
      const writes = JSON.parse(options.body).writes;
      const path = w => (w.delete ?? w.update.name).slice(root.length);
      const activation = writes.some(w => path(w) === "website/active");
      if (activation) await flags.beforeActivate?.(writes);
      if (!writes.every(w => w.currentDocument.exists === false ? !docs.has(path(w)) :
        docs.get(path(w))?.updateTime === w.currentDocument.updateTime)) return new Response(null, { status: 409 });
      if (activation) commits.push(writes.map(path));
      for (const w of writes) w.delete ? docs.delete(path(w)) : set(path(w), w.update.fields);
      if (activation && flags.lost) { flags.lost = false; throw Error("Lost activation reply"); }
      return Response.json({ writeResults: writes.map(w => ({ updateTime: docs.get(path(w))?.updateTime })) });
    }
    const path = url.split(root)[1].split("?")[0];
    if (["sermons", "sundaySchoolLessons", "events"].includes(path) && u.searchParams.has("pageSize"))
      return Response.json({ documents: [...docs.values()].filter(doc => doc.name.startsWith(root + path + "/")) });
    reads.push(path);
    return docs.has(path) ? Response.json(docs.get(path)) : new Response(null, { status: 404 });
  }
  const store = googleStore(request, undefined, clock);
  const settings = { project: activeProject, database: activeDatabase, bucket: activeBucket, contactKey: key, build };
  const app = (mode = "portal", options = {}) => publisherV2({ env: { ...env, PUBLISHER_MODE: mode }, store, clock, build, ...options });
  let live;
  async function read(path) {
    const handle = await (live ??= productionReader(settings, request, clock));
    return handle(new Request(env.WEBSITE_ORIGIN + path));
  }
  return { app, env, store, request, settings, build, clock, time, data, manifest, docs, objects,
    flags, uploads, reads, commits, read, set, dir, close };
}

export async function call(app, path, input, status = 200) {
  const response = await app.handle(new Request("https://publisher.invalid/v1/" + path,
    input === undefined ? {} : { method: "POST", body: JSON.stringify(input), headers: { "Content-Type": "application/json" } }));
  const body = await response.json();
  assert.match(response.headers.get("Cache-Control"), /private, no-store/);
  assert.equal(response.status, status, JSON.stringify(body).slice(0, 180));
  return body;
}
