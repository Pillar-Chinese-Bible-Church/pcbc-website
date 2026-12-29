import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { start, call } from "./fixture.mjs";
import { at, fixture } from "../rendering-pilot/fixture.mjs";
import { candidate } from "../../google/direct-content.mjs";
import { canonical, digest, overlapIndex, overlapMs, variant } from "../../google/release.mjs";

const jpg = (background, width = 640, height = 360) =>
  sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer();
function poster(row, bytes) {
  const name = "event-" + row.slug + "-" + digest(bytes).slice(0,16) + ".jpg";
  return { collection: "events", key: row.slug, media: { [name]: bytes.toString("base64") },
    row: { ...row, image: "/images/" + name, image_alt: { zh: "海报", en: "Poster" } } };
}
function bulletin(service, bytes) {
  const row = structuredClone(service);
  const media = {};
  if (bytes) {
    const sha256 = digest(bytes);
    media["bulletin-" + sha256 + ".jpg"] = bytes.toString("base64");
    row.bulletin.email_cover = { sha256, width: 1240, height: 530 };
  } else delete row.bulletin.email_cover;
  return { collection: "sermons", key: row.date, row, media };
}
function verifyRetention(f, index) {
  const folder = process.env.PCBC_DATA_RETENTION_DIR;
  if (!folder) return;
  const fields = f.docs.get("website/active").fields;
  const object = { size: String(Buffer.byteLength(canonical(index))) };
  // Large manifests can stall a synchronous stdin pipe on macOS. Keep the
  // synthetic payload inside the fixture's disposable workspace instead.
  const path = join(f.dir, "retention-fixture.json");
  writeFileSync(path, JSON.stringify([fields,index,f.manifest.files,object]));
  execFileSync("python3", ["-I","-B","-c", [
    "import json,sys", "sys.path.insert(0,sys.argv[1])", "import plan",
    "with open(sys.argv[2]) as source: fields,index,base,obj=json.load(source)", "values=plan.data_identity(fields)",
    "obj['md5Hash']=plan.gcs_md5(plan.canonical(index))",
    "plan.verify_index(index,values['assetDigest'],obj,base)",
  ].join("\n"), folder, path], { timeout: 10000 });
}

test("verified media reuse, interrupted upload, immutable subscriber links, dated aliases, pruning and recovery", async t => {
  const initial = fixture(), firstPoster = await jpg("olive"), firstCover = await jpg("red",1240,530);
  const baseReleaseId = "c".repeat(64), build = "b".repeat(64);
  const other = poster({ ...initial.content.events.items[0], slug: "outing" }, firstPoster);
  const service = initial.content.sermons.items[1];
  const withPoster = candidate(initial, { ...other, baseReleaseId }, at, build);
  const data = candidate(withPoster, { ...bulletin(service,firstCover), baseReleaseId }, at, build);
  const f = await start({ data });
  t.after(f.close);
  const app = f.app(), history = f.app("history");
  let pin = f.manifest.releaseId;
  const get = async (url, status = 200) => {
    const response = await f.read(url);
    assert.equal(response.status, status, url);
    return Buffer.from(await response.arrayBuffer());
  };
  const index = () => {
    const digest = f.docs.get("website/active").fields.assetDigest.stringValue;
    const value = JSON.parse(f.objects.get("published-assets/" + digest));
    verifyRetention(f,value);
    return value;
  };
  async function prepare(change) {
    const input = { ...change, baseReleaseId: pin };
    const proof = await call(app, "preview", input);
    return { ...input, previewDigest: proof.previewDigest, approvalId: randomUUID() };
  }
  async function publish(request) {
    const result = await call(app, "publish", request);
    assert.deepEqual(await call(app,"publish",request), result);
    pin = result.releaseId;
    assert.equal((await f.read("/assets/release.json")).headers.get("X-PCBC-Release"), pin);
    return result;
  }
  let transforms = 0;
  const send = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function (message, ...args) {
    if (message?.html || message?.bytes) transforms++;
    return send.call(this, message, ...args);
  });
  async function text(number) {
    const row = { ...data.content.events.items[0], title: { zh: "聚会", en: "Edit " + number } };
    transforms = 0;
    const approval = await prepare({ collection:"events", key:row.slug, row, media:{} });
    if (number < 3) assert.equal(transforms, 6, "only the private review transforms six pages");
    const reads = f.reads.length;
    const uploads = f.uploads.length;
    transforms = 0;
    const start = performance.now();
    const result = await call(f.app(), "publish", approval);
    const requests = f.reads.slice(reads);
    const objects = requests.filter(path => /^(releases|published-assets|publisher-media)\//.test(path));
    const originals = objects.filter(path => path.startsWith("publisher-media/")).length;
    t.diagnostic(JSON.stringify({ edit: number, ms: +(performance.now() - start).toFixed(2),
      reads: requests.length, objects: objects.length, originals, transforms, uploads: f.uploads.length - uploads }));
    assert.equal(originals, 0);
    assert.equal(transforms, 0);
    if (number === 2) {
      assert.deepEqual(objects.sort(), [
        "published-assets/" + f.docs.get("website/active").fields.assetDigest.stringValue,
        "releases/" + f.manifest.releaseId + "/manifest.json",
      ]);
      assert.equal(f.uploads.length, uploads);
    }
    assert.deepEqual(await publish(approval), result);
    assert((await get("/en/events/welcome/")).includes(row.title.en));
    return result;
  }
  f.flags.block = name => name.startsWith("releases/");
  const original = await get("/en/events/outing/");
  const old = Object.keys(f.manifest.files).filter(path => variant.test(path) && original.includes(path));
  assert.equal(old.length, 4);
  await text(1);
  assert.equal(f.uploads.length, 1);
  assert.deepEqual(index().posters[other.row.image.slice(1)], old.sort());
  await text(2);
  assert.equal(f.uploads.length, 1);
  const coverPath = "/images/bulletins/" + service.date + "/cover.jpg";
  assert.deepEqual(await get(coverPath), firstCover);
  const nextPoster = await jpg("teal");
  const edit = poster(other.row, nextPoster);
  const approval = await prepare(edit);
  await call(app, "publish", { ...approval, media: {} }, 400);
  assert.equal(f.uploads.length, 1);
  f.flags.block = name => name.startsWith("published-assets/");
  await call(app, "publish", approval, 503);
  assert.equal((await call(app,"active")).releaseId, pin);
  assert(!f.docs.has("websiteApprovals/" + approval.approvalId));
  await get(edit.row.image, 404);
  f.flags.block = undefined;
  const result = await publish(approval);
  const newPaths = index().posters[edit.row.image.slice(1)];
  assert.equal(newPaths.length,4);
  const rendered = await get("/en/events/outing/");
  for (const name of newPaths) {
    assert(rendered.includes(name));
    assert.equal(digest(await get("/" + name)), index().files[name].sha256);
  }
  assert.deepEqual(await get(edit.row.image), nextPoster);
  const revision = await call(history, "revision/" + result.sourceSha);
  assert.equal(revision.approvalId, result.approvalId);
  assert.equal(revision.content.events.items.find(r=>r.slug==="outing").image, edit.row.image);
  const payload = await call(history, "media/" + edit.row.image.slice(8) + "?revision=" + result.sourceSha);
  assert.deepEqual(Buffer.from(payload.content, "base64"), nextPoster);
  const nextCover = await jpg("blue",1240,530);
  const changed = await publish(await prepare(bulletin(service,nextCover)));
  assert.deepEqual(await get(coverPath), nextCover);
  assert.equal((await call(history,"revision/" + changed.sourceSha)).approvalId, changed.approvalId);
  await publish(await prepare(bulletin(service,null)));
  assert.deepEqual(await get(coverPath), await get("/images/bulletins/default.jpg"));
  await publish(await prepare(bulletin(service, firstCover)));
  assert.deepEqual(await get(coverPath), firstCover);
  await publish(await prepare({ collection:"sermons", key:service.date, row:null, media:{} }));
  await get(coverPath,404);
  f.time.now += 1000;
  await publish(await prepare({ collection:"events", key:"outing", row:null, media:{} }));
  await get("/en/events/outing/",404);
  for (const name of [...old,...newPaths]) await get("/"+name);
  f.time.now = at + overlapMs;
  for (const name of old) await get("/"+name,404);
  await text(3);
  for (const name of old) assert(!index().files[name]);
  for (const name of newPaths) {
    assert.equal(index().expires[name],at+1000+overlapMs);
    await get("/"+name);
  }
  const full = await f.app("recover").rebuild();
  assert.equal(full.sourceSha, (await call(history,"active")).sourceSha);
  await get("/"+overlapIndex,404);
  for (const name of newPaths) await get("/"+name);
  f.time.now += 1000;
  for (const name of newPaths) await get("/"+name,404);
  for (const [url,bytes] of [[other.row.image,firstPoster],[edit.row.image,nextPoster],
    ...[firstCover,nextCover].map(value=>["/images/bulletin-"+digest(value)+".jpg",value])])
    assert.deepEqual(await get(url),bytes);
  await get(coverPath,404);
});
