import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import sharp from "sharp";
import { digest } from "../../google/release.mjs";
import { privatePilot } from "../../pilot/preview.mjs";
import { dataPublisher, recover } from "../../pilot/publication.mjs";
import { pilotReader } from "../../pilot/reader.mjs";
import { start } from "./local.mjs";
import { changes } from "./fixture.mjs";

test("loopback v2 approval, receipts, conflict, media, rollover, rollback and recovery", async t => {
  const app = await start({ mode: "local-data-v2" });
  t.after(app.close);
  const { config, store, connection, data, directory, base } = app;
  const get = path => fetch(connection.web + path, { redirect: "manual" });
  const service = privatePilot(config);
  const publish = dataPublisher({ ...config, preview: service });
  async function review(input) {
    const { previewDigest } = await service.preview(input);
    return { approvalId: randomUUID(), input, previewDigest };
  }
  assert.equal((await fetch(connection.service + "/v2/active")).status, 404);
  const original = await service.readActive();
  assert.equal((await (await get("/assets/release.json")).json()).revision, original.sourceSha);
  for (const name of ["assets/site.css", "assets/contact.js"]) {
    const broken = structuredClone(base.manifest);
    delete broken.files[name];
    const read = pilotReader({ ...config, assets: async () => ({ ...base, manifest: broken }) });
    assert.equal((await read(new Request("https://pillarcbc.org/assets/release.json"))).status, 503);
  }
  const inputs = await changes(data, original.releaseId);
  const lesson = await review(inputs.lesson);
  const stale = await review(inputs.bulletin);
  const commit = store.commit;
  let dropped = 0;
  store.commit = async writes => {
    const result = await commit(writes);
    if (writes.length > 1) { dropped++; throw Error("Simulated lost reply"); }
    return result;
  };
  const first = await publish(lesson);
  store.commit = commit;
  assert.equal(dropped, 1);
  assert.deepEqual(await publish(lesson), first);
  await assert.rejects(publish({ ...lesson, input: inputs.bulletin }), /approvalConflict/);
  await assert.rejects(publish(stale), /stale/);
  assert.equal(await store.doc("websiteApprovals/" + stale.approvalId), null);
  assert.match(await (await get("/en/sunday-school/lift-my-eyes/")).text(), /example1234/);
  const poster = await sharp({ create: { width: 660, height: 420, channels: 3, background: "teal" } }).jpeg().toBuffer();
  const name = "event-welcome-" + digest(poster).slice(0, 16) + ".jpg";
  const row = { ...data.content.events.items[0], image: "/images/" + name, image_alt: { en: "Poster", zh: "海报" } };
  const change = await review({ baseReleaseId: first.releaseId, collection: "events", key: row.slug, row,
    media: { [name]: poster.toString("base64") } });
  const put = store.put;
  store.put = async (prefix, bytes) => {
    if (prefix === "pilot-assets") throw Error("Interrupted upload");
    return put(prefix, bytes);
  };
  await assert.rejects(publish(change), /Interrupted upload/);
  assert.equal((await service.readActive()).releaseId, first.releaseId);
  assert.equal((await get(row.image)).status, 404);
  store.put = put;
  const second = await publish(change);
  assert.deepEqual(Buffer.from(await (await get(row.image)).arrayBuffer()), poster);
  for (const path of ["/events/welcome/", "/", "/en/", "/zh-hant/events/welcome/"]) {
    const html = await (await get(path)).text();
    const variants = [...html.matchAll(/\/img\/[a-zA-Z0-9_-]{10}-\d+\.(?:jpeg|webp)/g)];
    assert(variants.length, path);
    for (const url of new Set(variants.map(m => m[0]))) assert.equal((await get(url)).status, 200, url);
  }
  const firstCalendar = await (await get("/events/welcome/calendar.ics")).text();
  const stamp = Date.parse((await store.doc("website/active")).fields.calendarAt.stringValue);
  assert.ok(firstCalendar.includes("DTSTAMP:" + new Date(stamp).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z/, "Z")));
  const bulletin = await review({ ...inputs.bulletin, baseReleaseId: second.releaseId });
  const latest = await publish(bulletin);
  assert.match(await (await get("/en/sermons/2026-12-27/bulletin/")).text(), /Private meeting/);
  assert.equal((await get("/images/" + Object.keys(inputs.bulletin.media)[0])).status, 200);
  assert.equal((await (await get("/assets/release.json")).json()).revision, latest.sourceSha);
  assert.deepEqual(await publish(lesson), first);
  for (const field of ["assetDigest", "calendarAt", "websiteBuild", "rendererDigest", "staticReleaseId"]) {
    const bad = { ...config, store: { ...store, async doc(path) {
      const doc = await store.doc(path);
      if (path === "website/active") doc.fields[field].stringValue = "0".repeat(64);
      return doc;
    } } };
    const res = await pilotReader(bad)(new Request("https://pillarcbc.org/assets/release.json"));
    assert.equal(res.status, 503, field);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    await assert.rejects(recover({ ...bad, dir: join(directory, "invalid") }));
  }
  const noEvent = await publish(await review({ ...change.input, baseReleaseId: latest.releaseId, row: null, media: {} }));
  const noBulletin = await publish(await review({ ...inputs.bulletin, baseReleaseId: noEvent.releaseId, row: null, media: {} }));
  assert.equal((await get("/events/welcome/")).status, 404);
  assert.equal((await get("/sermons/2026-12-27/bulletin/")).status, 404);
  assert.equal((await get(row.image)).status, 200);
  const recovered = await recover({ ...config, dir: join(directory, "restore") });
  assert.equal(recovered.sourceSha, noBulletin.sourceSha);
  assert.equal(recovered.files[row.image.slice(1)].sha256, digest(poster));
  const photo = Object.keys(inputs.bulletin.media)[0];
  assert.equal(recovered.files["images/" + photo].sha256, digest(Buffer.from(inputs.bulletin.media[photo], "base64")));
  assert.equal((await service.readActive()).releaseId, noBulletin.releaseId);
});
