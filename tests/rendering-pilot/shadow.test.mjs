import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { at, changes, fixture, memory } from "./fixture.mjs";
import { candidate } from "../../google/direct-content.mjs";
import { digest, canonical, variant, overlapIndex } from "../../google/release.mjs";
import { render } from "../../google/direct-render.mjs";
import { compare } from "../../google/shadow-compare.mjs";
import { shadowReader, privateService, followingReader, productionReader } from "../../google/shadow-reader.mjs";
import { shadowSettings, shadowSource } from "../../google/shadow-google.mjs";

const directory = mkdtempSync(join(tmpdir(), "pcbc-shadow-"));
const root = "projects/demo-shadow/databases/test-site/documents/";
const baseBuild = "b".repeat(64), build = "e".repeat(64);
let docs, manifest, env, settings, objects, initialData;
before(async () => {
  const seed = fixture();
  const poster = await sharp({ create: { width: 640, height: 360, channels: 3, background: "olive" } }).jpeg().toBuffer();
  const name = "event-welcome-" + digest(poster).slice(0,16) + ".jpg";
  const image = { ...seed.content.events.items[0], image: "/images/" + name, image_alt: { en: "Poster", zh: "海报" } };
  const next = candidate(seed, { collection: "events", key: image.slug, baseReleaseId: build, row: image,
    media: { [name]: poster.toString("base64") } }, at, baseBuild);
  const data = candidate(next, (await changes(next, build)).bulletin, at, baseBuild);
  initialData = data;
  ({ manifest } = render(data, directory, at, "test-key", undefined, undefined, at - 1234567));
  docs = memory(data, manifest.releaseId, manifest.rendererDigest).docs;
  docs.get("website/active").fields.websiteBuild = { stringValue: baseBuild };
  for (const [path, doc] of docs) Object.assign(doc, { name: root + path, updateTime: new Date(at).toISOString() });
  objects = new Map([["manifest.json", Buffer.from(canonical(manifest))]]);
  for (const path of Object.keys(manifest.files))
    objects.set("files/" + path, readFileSync(join(directory, "output/files", path)));
  env = { WEBSITE_PROJECT: "demo-shadow", WEBSITE_DATABASE: "test-site", WEBSITE_BUCKET: "demo-objects",
    RECAPTCHA_SITE_KEY: "test-key", CONTACT_MODE: "production", WEBSITE_ORIGIN: "https://pillarcbc.org",
    SHADOW_EXPECTED_BUILD: baseBuild, SHADOW_EXPECTED_RELEASE: manifest.releaseId, SHADOW_BUILD: build };
  settings = shadowSettings(env, build);
});
after(() => rmSync(directory, { recursive: true, force: true }));

function transport(change = (_, result) => result) {
  return async (url, opts) => {
    assert.equal(opts.redirect, "error");
    assert.equal(opts.method ?? "GET", "GET");
    assert.equal(opts.body, undefined);
    if (url === "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token") {
      assert.equal(opts.headers["Metadata-Flavor"], "Google");
      return Response.json({ access_token: "fictional", expires_in: 1800 }, { headers: { "Metadata-Flavor": "Google" } });
    }
    assert.equal(opts.headers.Authorization, "Bearer fictional");
    const doc = "https://firestore.googleapis.com/v1/" + root;
    if (url.startsWith(doc)) {
      const path = url.slice(doc.length);
      assert(docs.has(path));
      return Response.json(change(path, structuredClone(docs.get(path))));
    }
    const gcs = "https://storage.googleapis.com/storage/v1/b/demo-objects/o/" + encodeURIComponent("releases/" + manifest.releaseId + "/");
    assert(url.startsWith(gcs) && url.endsWith("?alt=media"));
    const path = decodeURIComponent(url.slice(gcs.length, -10));
    assert(objects.has(path), path);
    return new Response(change(path, Buffer.from(objects.get(path))));
  };
}
const req = path => new Request("https://pillarcbc.org" + path);

test("v1 read-only job uses actual metadata, Firestore and object contracts with independent readers", async () => {
  const report = await compare(settings, transport(), () => at);
  assert(report.ok, JSON.stringify(report));
  assert(report.paths > 100 && report.images > 20 && report.paths === report.total);
  assert(report.freshRenders > 30 && report.samples.concurrent.renders === 1);
  assert.equal(report.samples.warm.count, 20);
  assert.doesNotMatch(JSON.stringify(report), /https?:|fictional|test-key|welcome|images\/|[a-f0-9]{40}/);
});

test("private service pins v1 and declines API access, submissions and stale markers", async () => {
  let moved = false;
  const source = shadowSource(settings, transport((path, value) => {
    if (moved && path === "website/active") value.updateTime = new Date(at + 1).toISOString();
    return value;
  }));
  const { handle } = await shadowReader(source, settings, () => at);
  const service = privateService(handle);
  const marker = await service(req("/assets/release.json"));
  assert.equal(marker.status, 200);
  assert.equal(marker.headers.get("x-pcbc-build"), null);
  assert.equal(marker.headers.get("x-pcbc-release"), null);
  assert.equal(marker.headers.get("x-pcbc-shadow-build"), build);
  assert.equal(marker.headers.get("x-pcbc-shadow-release"), manifest.releaseId);
  assert.equal((await marker.json()).branch, "shadow");
  assert.equal(marker.headers.get("cache-control"), "private, no-store");
  assert.match(marker.headers.get("x-robots-tag"), /noindex/);
  assert.equal((await service(req("/api/website-preview/fake/"))).status, 404);
  assert.equal((await service(new Request(req("/api/contact"), { method: "POST" }))).status, 405);
  assert.equal((await service(req("/events/welcome/calendar.ics"))).status, 200);
  moved = true;
  assert.equal((await service(req("/assets/release.json"))).status, 503);
  assert.equal((await service(req("/events/welcome/calendar.ics"))).status, 503);
});

test("mismatches never return a successful job or leak debug details", async () => {
  for (const patch of [{ WEBSITE_PROJECT: "host/path" }, { WEBSITE_DATABASE: "../unsafe" }, { WEBSITE_BUCKET: "https://host" },
    { SHADOW_BUILD: baseBuild }, { GOOGLE_APPLICATION_CREDENTIALS: "file" }, { FIRESTORE_EMULATOR_HOST: "127.0.0.1" }])
    assert.throws(() => shadowSettings({ ...env, ...patch }, build));
  for (const broken of ["websiteBuild", "directVersion", "releaseId", "rendererDigest", "files/assets/contact.js",
    "files/assets/site.css", "files/assets/lang.js", "files/events/welcome/calendar.ics", "manifest.json", "contentJson"]) {
    const corrupt = transport((path, value) => {
      if (path === broken) return Buffer.from("private-diagnostic");
      if (path === "website/active" && value.fields[broken]) value.fields[broken] = { stringValue: build };
      if (path.startsWith("websiteReleases/") && broken === "contentJson") value.fields.contentJson.stringValue = "{}";
      return value;
    });
    const report = await compare(settings, corrupt, () => at);
    assert(!report.ok, broken);
    assert.doesNotMatch(JSON.stringify(report), /private-diagnostic|https?:|fictional|welcome|[a-f0-9]{40}/);
  }
  const fake = shadowSource(settings, transport());
  await assert.rejects(fake.doc("websiteApprovals/private"));
  await assert.rejects(fake.get(settings.pin, "files/index.html"));
  await fake.doc("website/active");
  await assert.rejects(fake.doc("websiteRevisions/" + "0".repeat(40)));
  await assert.rejects(fake.get(baseBuild, "files/index.html"));
  await assert.rejects(fake.get(settings.pin, "files/../private"));
});

test("a retained release stays comparable after event expiry and Sunday rollover", async () => {
  const now = at + 86400000;
  const report = await compare(settings, transport(), () => now);
  assert(report.ok, JSON.stringify(report));
});

test("two missing responses cannot certify an omitted published lesson", async () => {
  const { releaseId, ...body } = structuredClone(manifest);
  delete body.files["en/sunday-school/lift-my-eyes/index.html"];
  const pin = digest(canonical(body));
  const broken = { ...body, releaseId: pin };
  const request = transport((path, value) => {
    if (path === "manifest.json") return Buffer.from(canonical(broken));
    if (path === "website/active" || path.startsWith("websiteReleases/")) value.fields.releaseId.stringValue = pin;
    if (path.startsWith("websiteReleases/")) value.name = root + "websiteReleases/" + pin;
    return value;
  });
  const report = await compare({ ...settings, pin }, (url, opts) => request(url.replace(pin, releaseId), opts), () => at);
  assert(!report.ok);
  assert.equal(report.code, "cold");
});

test("the selected image executes its real job and rejects changed packaged code", async t => {
  const { runImage } = await import("./shadow-image.mjs");
  const result = await runImage({ env, docs, at, releaseDir: join(directory, "output") });
  t.diagnostic(JSON.stringify(result));
});

// Both reader tests consume the same immutable second release. Keep the
// readers, document stores and activation histories independent.
let lessonRelease;
async function nextRelease() {
  if (lessonRelease) return lessonRelease;
  const seed = fixture();
  const data = candidate(seed, (await changes(seed, build)).lesson, at, baseBuild);
  const dir = join(directory, "canonical");
  const { manifest: release } = render(data, dir, at, "test-key");
  lessonRelease = { data, dir, release };
  return lessonRelease;
}

test("packaged canonical-rendered starts cold, follows approval, serves mixed v1 and rejects unsafe startup", async () => {
  const { runImage } = await import("./shadow-image.mjs");
  const { data, dir, release: next } = await nextRelease();
  const production = { nextDocs: memory(data, next.releaseId, next.rendererDigest).docs, nextDir: join(dir, "output") };
  await runImage({ env, docs, at, releaseDir: join(directory, "output"), production });
});

function switchable() {
  const documents = new Map(docs);
  const files = new Map([[manifest.releaseId, objects]]);
  let generation = 0, pending = 0, max = 0;
  const reads = [];
  function activate(state, code = baseBuild) {
    const { release, content, entries } = state;
    files.set(release.releaseId, entries);
    const record = memory(content, release.releaseId, release.rendererDigest);
    const updateTime = new Date(at + ++generation).toISOString();
    record.docs.get("website/active").fields.websiteBuild = { stringValue: code };
    for (const [path, value] of record.docs)
      documents.set(path, { ...value, name: root + path, updateTime });
  }
  async function request(url, opts) {
    assert.equal(opts.redirect, "error");
    if (url.startsWith("http://metadata.google.internal/")) return transport()(url, opts);
    assert.equal(opts.method, "GET");
    const path = new URL(url).pathname;
    if (path.includes("/documents/")) {
      const key = path.split("/documents/")[1];
      reads.push(key);
      assert(documents.has(key));
      return Response.json(documents.get(key));
    }
    const [, pin, ...segments] = decodeURIComponent(path.split("/o/")[1]).split("/");
    const name = segments.join("/");
    reads.push(name);
    max = Math.max(max, ++pending);
    await new Promise(resolve => setTimeout(resolve, 2));
    pending--;
    const bytes = files.get(pin).get(name);
    return bytes ? new Response(bytes) : new Response(null, { status: 404 });
  }
  return { request, activate, documents, reads, max: () => max };
}

function recode(data, original, previous) {
  const { releaseId, ...body } = structuredClone(original);
  const entries = new Map(objects);
  for (const [name, bytes] of previous) {
    body.files[name] = { size: bytes.length, sha256: digest(bytes) };
    entries.set("files/" + name, bytes);
  }
  const release = { ...body, releaseId: digest(canonical(body)) };
  entries.set("manifest.json", Buffer.from(canonical(release)));
  return { release, content: data, entries };
}

test("comparison permits only expired overlap images, never missing current variants", async () => {
  const name = Object.keys(manifest.files).find(path => variant.test(path) &&
    objects.get("files/en/events/welcome/index.html").includes(path));
  assert(name);
  const old = "img/oldPosterX-480.jpeg";
  for (const path of [old, name]) {
    const stream = switchable();
    const prior = recode(initialData, manifest, [
      [old, objects.get("files/" + name)], [overlapIndex, Buffer.from(canonical({ [path]: at - 1 }))],
    ]);
    stream.activate(prior);
    const report = await compare({ ...settings, pin: prior.release.releaseId }, stream.request, () => at);
    assert.equal(report.ok, path === old, JSON.stringify(report));
    if (report.ok) {
      assert.equal(report.missing, 4);
      assert.equal(report.images, report.imageTotal);
    }
  }
});

test("cold reads keep CSS and contact checks, verify Git bytes and fetch requested assets from storage", async () => {
  const stream = switchable();
  const handler = await followingReader(settings, stream.request, () => at);
  assert.equal((await handler(req("/sunday-school/"))).status, 200);
  const objects = stream.reads.filter(key => key.startsWith("files/") || key === "manifest.json");
  assert.equal(objects.length, 7 + Object.keys(manifest.eventEnds).length); // manifest, archive, CSS and four contact assets
  assert(objects.includes("files/assets/site.css"));
  assert(objects.includes("files/assets/contact.js"));
  for (const name of ["assets/lang.js", "assets/site.js", "images/favicon.svg"]) {
    assert(!objects.includes("files/" + name));
    const response = await handler(req("/" + name));
    assert.equal(response.status, 200);
    assert.equal(digest(Buffer.from(await response.arrayBuffer())), manifest.files[name].sha256);
    assert(stream.reads.includes("files/" + name));
    const altered = switchable();
    const invalid = recode(initialData, manifest, [[name, Buffer.from("wrong asset")]]);
    altered.activate(invalid);
    await assert.rejects(followingReader({ ...settings, pin: invalid.release.releaseId }, altered.request, () => at));
    const corrupt = transport((path, value) => path === "files/" + name ? Buffer.from("corrupt") : value);
    const broken = await followingReader(settings, corrupt, () => at);
    const failed = await broken(req("/" + name));
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get("cache-control"), "private, no-store");
    assert.equal(failed.headers.get("X-PCBC-Shadow-Release"), null);
    assert(!(await compare(settings, corrupt, () => at)).ok);
  }
});

test("private and production-shaped readers verify A to B to A, cold B, lag and mixed code", async () => {
  const { data, dir, release } = await nextRelease();
  assert.equal(release.rendererDigest, manifest.rendererDigest);
  const entries = new Map([["manifest.json", Buffer.from(canonical(release))]]);
  for (const path of Object.keys(release.files))
    entries.set("files/" + path, readFileSync(join(dir, "output/files", path)));
  const second = { release, content: data, entries };
  const path = "/en/sunday-school/lift-my-eyes/";
  const first = { release: manifest, content: initialData, entries: objects };
  const real = { ...settings, build: baseBuild };
  for (const privateMode of [true, false]) {
    const stream = switchable();
    let switchMidRender = false;
    const run = privateMode ? followingReader : productionReader;
    let duringLoad;
    const request = async (url, options) => {
      const result = await stream.request(url, options);
      if (duringLoad && url.endsWith("websiteReleases/" + release.releaseId)) {
        stream.activate(duringLoad);
        duringLoad = undefined;
      }
      return result;
    };
    const read = await run(privateMode ? settings : real, request, () => at, () => {
      if (switchMidRender) { switchMidRender = false; stream.activate(second); }
    });
    const get = url => read(req(url));
    const header = privateMode ? "x-pcbc-shadow-release" : "x-pcbc-release";
    const a = await get(path);
    assert.equal(a.headers.get(header), manifest.releaseId);
    assert.match(await a.text(), /preview0001/);
    if (privateMode) {
      assert.match(a.headers.get("X-PCBC-Shadow-Cache-Control"), /s-maxage=30/);
      assert.equal(a.headers.get("Cache-Control"), "private, no-store");
      assert.equal((await read(new Request(req(path), { method: "HEAD" }))).body, null);
    }
    switchMidRender = true;
    const changed = await get("/sunday-school/lift-my-eyes/");
    assert.equal(changed.headers.get(header), release.releaseId);
    assert.match(await changed.text(), /example1234/);
    assert.equal((await get("/events/welcome/")).status, 200);
    const many = await Promise.all(Array.from({ length: 8 }, () => get(path)));
    assert(many.every(r => r.headers.get(header) === release.releaseId));
    assert.equal(stream.reads.filter(s => s === "websiteReleases/" + release.releaseId).length, 1);
    assert(stream.max() <= 6 && stream.max() > 1);
    if (privateMode) await assert.rejects(followingReader(settings, stream.request, () => at));
    const coldB = await productionReader(real, stream.request, () => at);
    assert.equal((await coldB(req(path))).headers.get("x-pcbc-release"), release.releaseId);
    stream.activate(first);
    assert.match(await (await get(path)).text(), /preview0001/);
    stream.activate(second);
    duringLoad = first;
    const superseded = await get(path);
    assert.equal(superseded.headers.get(header), manifest.releaseId);
    assert.match(await superseded.text(), /preview0001/);
    stream.activate(second);
    const css = entries.get("files/assets/site.css");
    entries.delete("files/assets/site.css");
    for (const url of [path, "/assets/release.json"]) {
      const missing = await get(url);
      assert.equal(missing.status, 503);
      assert.equal(missing.headers.get(header), null);
    }
    entries.set("files/assets/site.css", css);
    assert.equal((await get(path)).status, 200);
    stream.activate(first, "f".repeat(64));
    const marker = await get("/assets/release.json");
    if (privateMode) assert.equal(marker.status, 503);
    else {
      assert.equal(marker.headers.get("x-pcbc-build"), "f".repeat(64));
      assert.equal(marker.headers.get(header), manifest.releaseId);
      assert.match(await (await get(path)).text(), /preview0001/);
      assert(stream.reads.includes("files" + path + "index.html"));
    }
    stream.activate(second);
    assert.equal((await get(path)).headers.get(header), release.releaseId);
  }
});

test("mixed code accepts only the exact configured prior contact client", async () => {
  const old = Buffer.from("// previously approved contact client");
  const hash = digest(old);
  const changed = new Map([["assets/contact.js", old]]);
  for (const prefix of ["", "en/", "zh-hant/"]) {
    const path = prefix + "contact/index.html";
    const html = objects.get("files/" + path).toString();
    changed.set(path, Buffer.from(html.replace(manifest.files["assets/contact.js"].sha256.slice(0,16), hash.slice(0,16))));
  }
  const prior = recode(initialData, manifest, changed);
  const stream = switchable();
  stream.activate(prior);
  await assert.rejects(productionReader(settings, stream.request, () => at));
  await assert.rejects(productionReader({ ...settings, PREVIOUS_CONTACT_SHA: build }, stream.request, () => at));
  const read = await productionReader({ ...settings, PREVIOUS_CONTACT_SHA: hash }, stream.request, () => at);
  assert.equal((await read(req("/contact/"))).status, 200);
  await assert.rejects(followingReader({ ...settings, pin: prior.release.releaseId,
    PREVIOUS_CONTACT_SHA: hash }, stream.request, () => at));
});

test("concurrent public requests batch before each pointer read, never join one in flight", async () => {
  const stream = switchable();
  const real = { ...settings, build: baseBuild };
  const marker = () => read(req("/assets/release.json"));
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  let stall = false;
  const read = await productionReader(real, async (url, options) => {
    const result = await stream.request(url, options);
    if (stall && url.endsWith("/website/active")) {
      stall = false;
      started.resolve();
      await resume.promise;
    }
    return result;
  }, () => at);
  stream.reads.length = 0;
  assert((await Promise.all(Array.from({ length: 12 }, marker))).every(response => response.ok));
  assert.deepEqual(stream.reads, ["website/active", "website/active"]);
  stall = true;
  const first = marker();
  await started.promise;
  const pointer = structuredClone(stream.documents.get("website/active"));
  pointer.fields.publicationFrozen = { booleanValue: true };
  pointer.updateTime = new Date(at + 1).toISOString();
  stream.documents.set("website/active", pointer);
  const second = marker();
  await new Promise(resolve => setImmediate(resolve));
  resume.resolve();
  assert.equal(stream.reads.filter(value => value === "website/active").length, 4);
  for (const result of await Promise.all([first, second]))
    assert.equal(result.headers.get("X-PCBC-Publication-Frozen"), "1");
});

test("only transient reader GET failures retry once and never retain a failure", async () => {
  const stream = switchable();
  const real = { ...settings, build: baseBuild };
  let faults, calls;
  const read = await productionReader(real, async (url, options) => {
    if (faults && url.endsWith("/website/active")) {
      calls++;
      const error = faults.shift();
      if (error instanceof Error) throw error;
      if (error) return error;
    }
    return stream.request(url, options);
  }, () => at);
  const attempt = async (errors, expected, count) => {
    faults = errors;
    calls = 0;
    const res = await read(req("/assets/release.json"));
    assert.equal(res.status, expected);
    assert.equal(calls, count);
    if (!res.ok) {
      assert.equal(res.headers.get("Cache-Control"), "no-store");
      assert.equal(res.headers.get("X-PCBC-Release"), null);
    }
  };
  const failure = () => new Response(null, { status: 503 });
  await attempt([failure()], 200, 3);
  await attempt([null, failure()], 200, 3);
  await attempt([new TypeError("fetch failed", { cause: Error("socket closed") })], 200, 3);
  await attempt([failure(), failure()], 503, 2);
  await attempt([new Response(null, { status: 429, headers: { "Retry-After": "10" } })], 503, 1);
  for (const status of [401, 403, 404]) await attempt([new Response(null, { status })], 503, 1);
  await attempt([new Response("bad JSON")], 503, 1);
  await attempt([], 200, 2);
});
