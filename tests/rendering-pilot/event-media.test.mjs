import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { localSource, releaseReader } from "../../google/storage.mjs";
import { websiteFromRelease } from "../../google/reader.mjs";
import { digest, variant, overlapMs, overlapIndex } from "../../google/release.mjs";
import { candidate } from "../../google/direct-content.mjs";
import { recover } from "../../pilot/publication.mjs";
import { start } from "./local.mjs";
import { at, fixture } from "./fixture.mjs";

const jpeg = (background, width, height) =>
  sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer();
const coverInfo = bytes => ({ width: 1240, height: 530, sha256: digest(bytes) });
const coverFile = bytes => "bulletin-" + digest(bytes) + ".jpg";

test("text edits reuse a verified unrelated poster and cover from v1 and v2", async t => {
  const seed = fixture(), build = "b".repeat(64), baseReleaseId = "d".repeat(64);
  const poster = await jpeg("teal", 640, 360), cover = await jpeg("olive", 1240, 530);
  const name = "event-outing-" + digest(poster).slice(0,16) + ".jpg";
  const other = { ...seed.content.events.items[0], slug: "outing", image: "/images/" + name,
    image_alt: { zh: "海报", en: "Poster" } };
  const withPoster = candidate(seed, { collection: "events", key: "outing", row: other, baseReleaseId,
    media: { [name]: poster.toString("base64") } }, at, build);
  const sermon = structuredClone(seed.content.sermons.items[1]);
  sermon.bulletin.email_cover = coverInfo(cover);
  const withCover = candidate(withPoster, { collection: "sermons", key: sermon.date, row: sermon, baseReleaseId,
    media: { [coverFile(cover)]: cover.toString("base64") } }, at, build);
  const app = await start({ data: withCover, mode: "local-data-v2", port: Number(process.env.PCBC_PILOT_PORT || 18876) });
  t.after(app.close);
  const { base, connection, store, directory, config } = app;
  const dated = "images/bulletins/" + sermon.date + "/cover.jpg";
  const html = (await base.bytes("en/events/outing/index.html")).toString();
  const variants = Object.keys(base.manifest.files).filter(path => variant.test(path) && html.includes(path));
  assert.equal(variants.length, 4);
  const get = async path => {
    const res = await fetch(connection.web + "/" + path, { redirect: "error" });
    assert.equal(res.status, 200, path);
    return Buffer.from(await res.arrayBuffer());
  };
  const post = async (action, input, expected = 200) => {
    const res = await fetch(connection.service + "/v2/" + action, { method: "POST", redirect: "error",
      headers: { Authorization: "Bearer " + connection.token, "Content-Type": "application/json" },
      body: JSON.stringify(input) });
    assert.equal(res.status, expected, action);
    return res.json();
  };
  let pin = base.manifest.releaseId;
  store.stage = () => assert.fail("Full release staging blocked");
  const put = store.put, writes = [];
  const storeRead = store.read, baseRead = base.bytes;
  let reads = { publisher: 0, indexOrMedia: 0, baseMedia: 0 };
  store.read = path => {
    if (path.startsWith("publisher-media/")) reads.publisher++;
    if (path.startsWith("pilot-assets/")) reads.indexOrMedia++;
    return storeRead(path);
  };
  base.bytes = path => {
    if (path.startsWith("images/") || variant.test(path)) reads.baseMedia++;
    return baseRead(path);
  };
  store.put = async (prefix, bytes) => {
    const kind = prefix === "publisher-media" ? "publisher" : bytes[0] === 123 ? "index" : "media";
    writes.push({ kind, size: bytes.length });
    return put(prefix, bytes);
  };
  async function change(collection, key, row, media = {}) {
    const input = { collection, key, row, baseReleaseId: pin, media };
    const { previewDigest } = await post("preview", input);
    const request = { input, approvalId: randomUUID(), previewDigest };
    reads = { publisher: 0, indexOrMedia: 0, baseMedia: 0 };
    const result = await post("publish", request);
    const duringPublish = reads;
    reads = { publisher: 0, indexOrMedia: 0, baseMedia: 0 };
    assert.deepEqual(await post("publish", request), result);
    pin = result.releaseId;
    assert.equal((await store.doc("website/active")).fields.releaseId.stringValue, pin);
    return duringPublish;
  }
  async function edit(sequence, expectedCover = cover) {
    const title = { en: "Gathering " + sequence, zh: "聚会 " + sequence };
    const row = { ...seed.content.events.items[0], title };
    writes.length = 0;
    const before = store.stats.objects;
    const readCalls = await change("events", row.slug, row);
    assert((await get("en/events/welcome/")).includes(title.en));
    assert((await get("en/")).includes(title.en));
    assert.deepEqual(await get(dated), expectedCover);
    for (const path of [other.image.slice(1), "images/" + coverFile(cover), ...variants])
      assert.deepEqual(await get(path), await base.bytes(path));
    const report = { sequence, readCalls, puts: [...writes], created: store.stats.objects - before };
    t.diagnostic(JSON.stringify(report));
    return report;
  }
  const first = await edit(1);
  const second = await edit(2);
  assert.deepEqual(first.puts, [{ kind: "index", size: 2 }]);
  assert.deepEqual(second.puts, []);
  assert.equal(first.created, 1);
  assert.equal(second.created, 0);

  // Zero writes still requires checking the already activated bytes.
  const bytes = base.bytes;
  const input = { collection: "events", key: "welcome", baseReleaseId: pin, media: {},
    row: { ...seed.content.events.items[0], title: { en: "Blocked", zh: "暂停" } } };
  const proof = await post("preview", input);
  const approvalId = randomUUID();
  base.bytes = path => path === variants[0] ? Buffer.from("torn") : bytes(path);
  await post("publish", { input, approvalId, previewDigest: proof.previewDigest }, 503);
  base.bytes = bytes;
  assert.equal((await store.doc("website/active")).fields.releaseId.stringValue, pin);
  assert.equal(await store.doc("websiteApprovals/" + approvalId), null);

  const replacement = await jpeg("navy", 1240, 530);
  const revised = structuredClone(sermon);
  revised.bulletin.email_cover = coverInfo(replacement);
  await change("sermons", sermon.date, revised, { [coverFile(replacement)]: replacement.toString("base64") });
  assert.deepEqual(await get(dated), replacement);
  assert.deepEqual((await edit(3, replacement)).puts, []);
  delete revised.bulletin.email_cover;
  await change("sermons", sermon.date, revised);
  assert.deepEqual(await get(dated), await base.bytes("images/bulletins/default.jpg"));
  await change("sermons", sermon.date, sermon, { [coverFile(cover)]: cover.toString("base64") });
  assert.deepEqual(await get(dated), cover);
  assert.deepEqual((await edit(4)).puts, []);
  await change("sermons", sermon.date, null);
  assert.equal((await fetch(connection.web + "/" + dated)).status, 404);
  const fresh = await jpeg("navy", 640, 360);
  const freshName = "event-outing-" + digest(fresh).slice(0, 16) + ".jpg";
  await change("events", other.slug, { ...other, image: "/images/" + freshName },
    { [freshName]: fresh.toString("base64") });
  const revisedHtml = (await get("en/events/outing/")).toString();
  const changed = new Set([...revisedHtml.matchAll(/\/(img\/[A-Za-z0-9_-]{10}-\d+\.(?:jpeg|webp))/g)].map(m => m[1]));
  assert.equal(changed.size, 4);
  const historic = new Map();
  for (const path of [...variants, ...changed]) historic.set(path, await get(path));
  assert.equal(historic.size, 8);
  await change("events", other.slug, null);
  assert.equal((await fetch(connection.web + "/en/events/outing/")).status, 404);
  assert(!(await get("en/")).includes(variants[0]));
  for (const path of variants) assert.deepEqual(await get(path), await base.bytes(path));
  const recovered = await recover({ ...config, dir: join(directory, "recovery") });
  assert(!recovered.files[dated]);
  const read = websiteFromRelease(releaseReader(localSource(join(directory, "recovery/output"))),
    () => app.time.now, config);
  const request = path => new Request("https://pillarcbc.org/" + path);
  assert.equal((await read(request(overlapIndex))).status, 404);
  for (const [path, bytes] of historic) {
    assert.equal(recovered.files[path].sha256, digest(bytes));
    const response = await read(request(path));
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  app.time.now += overlapMs;
  for (const path of historic.keys()) assert.equal((await read(request(path))).status, 404);
  for (const file of [name, freshName]) assert.equal((await read(request("images/" + file))).status, 200);
  assert.equal(recovered.files[other.image.slice(1)].sha256, digest(poster));
  for (const image of [cover, replacement]) {
    const path = "images/" + coverFile(image);
    assert.deepEqual(await get(path), image);
    assert.equal(recovered.files[path].sha256, digest(image));
  }
});
