import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { at, changes, fixture, memory } from "./fixture.mjs";
import { candidate } from "../../google/direct-content.mjs";
import { digest, canonical } from "../../google/release.mjs";
import { render } from "../../google/direct-render.mjs";
import { compare } from "../../google/shadow-compare.mjs";
import { shadowReader, privateService, followingReader, productionReader } from "../../google/shadow-reader.mjs";
import { shadowSettings, shadowSource } from "../../google/shadow-google.mjs";

const directory = mkdtempSync(join(tmpdir(), "pcbc-shadow-"));
const root = "projects/demo-shadow/databases/test-site/documents/";
const baseBuild = "b".repeat(64), build = "e".repeat(64);
let docs, manifest, env, settings, objects;
before(async () => {
  const seed = fixture();
  const poster = await sharp({ create: { width: 640, height: 360, channels: 3, background: "olive" } }).jpeg().toBuffer();
  const name = "event-welcome-" + digest(poster).slice(0,16) + ".jpg";
  const image = { ...seed.content.events.items[0], image: "/images/" + name, image_alt: { en: "Poster", zh: "海报" } };
  const next = candidate(seed, { collection: "events", key: image.slug, baseReleaseId: build, row: image,
    media: { [name]: poster.toString("base64") } }, at, baseBuild);
  const data = candidate(next, (await changes(next, build)).bulletin, at, baseBuild);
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
