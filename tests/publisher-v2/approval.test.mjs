import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { render } from "../../google/direct-render.mjs";
import { start, call } from "./fixture.mjs";
import { changes, at, end } from "../rendering-pilot/fixture.mjs";
import { productionReader } from "../../google/shadow-reader.mjs";
import { publisher } from "../../google/direct.mjs";

const marker = "/assets/release.json";
const path = "/en/events/welcome/";
const other = "d".repeat(64);
function change(active, title) {
  const row = structuredClone(active.content.events.items[0]);
  row.title = { zh: "聚会", en: title };
  return { collection: "events", row, key: row.slug, media: {}, baseReleaseId: active.releaseId };
}
async function review(app, input) {
  const proof = await call(app, "preview", input);
  assert.equal(proof.previewVersion, 2);
  assert.equal(proof.previewEpoch, (await call(app,"active")).previewEpoch);
  assert.equal(proof.validUntil, Date.parse(end) - 20000);
  return { ...input, approvalId: randomUUID(), previewDigest: proof.previewDigest };
}
async function proof(f, version, pin, frozen = false, read = f.read) {
  const res = await read(marker);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("X-PCBC-Release"), pin);
  assert.equal(res.headers.get("X-PCBC-Direct-Version"), version);
  assert.equal(res.headers.get("X-PCBC-Writer-Version"), frozen ? null : "2");
  assert.equal(res.headers.get("X-PCBC-Publication-Frozen"), frozen ? "1" : null);
  assert.equal((await res.json()).branch, "live");
}
function job(f, mode, pin, build = f.build, renderer) {
  return f.app(mode, { build, renderer, env: { ...f.env, PUBLISHER_MODE: mode, RECOVERY_RELEASE_ID: pin } });
}

test("corrupting one publisher's starting release cannot affect the next", async t => {
  const first = await start();
  t.after(first.close);
  const path = "releases/" + first.manifest.releaseId + "/files/en/index.html";
  const expected = Buffer.from(first.objects.get(path));
  first.objects.get(path).fill(0);
  delete first.manifest.files["en/index.html"];
  const second = await start();
  t.after(second.close);
  assert.equal(second.manifest.files["en/index.html"].size, expected.length);
  assert.deepEqual(second.objects.get(path), expected);
});

test("flat Portal approval survives blocked bulk upload and a lost response, with exact subscriber history", async t => {
  const f = await start();
  t.after(f.close);
  f.flags.block = name => name.startsWith("releases/");
  const portal = f.app(), history = f.app("history");
  const initial = await call(portal, "active");
  assert.equal(initial.previewVersion, 2);
  assert.match(initial.previewEpoch, /^[a-f0-9]{64}$/);
  assert.match(f.docs.get("website/active").updateTime, /\.\d{9}Z$/);
  await proof(f, "1", initial.releaseId);
  const edit = change(initial, "Genuine update");
  const request = await review(portal, edit);
  const rendered = await call(portal, "render", { ...edit, previewDigest: request.previewDigest, path });
  assert.match(rendered.html, /Genuine update/);
  assert.doesNotMatch(rendered.html, /<script|<form|<iframe/);
  await call(portal, "render", { ...edit, path: "/contact/" }, 404);
  await call(history, "preview", edit, 404);
  await call(portal, "publish", { ...request, previewDigest: other }, 409);
  await call(portal, "publish", { ...request, row: { ...edit.row, title: { zh: "修改", en: "Altered" } } }, 409);
  assert.equal(f.uploads.length, 0);
  f.flags.lost = true;
  const first = await call(portal, "publish", request);
  assert.deepEqual(await call(portal, "publish", request), first);
  await call(portal, "publish", { ...request, previewDigest: other }, 409);
  assert.equal(f.commits.length, 1);
  assert.deepEqual(f.commits[0].map(k => k.split("/")[0]).sort(),
    ["website", "website", "websiteApprovals", "websiteReleases", "websiteRevisions"]);
  assert.equal(f.uploads.length, 1);
  assert.match(f.uploads[0], /^published-assets\/[a-f0-9]{64}$/);
  assert.equal(first.previousSha, initial.sourceSha);
  const active = await call(history, "active");
  assert(!active.previewVersion && !active.build);
  assert.equal(active.approvalId, request.approvalId);
  assert.equal(active.content.sourceSha, first.sourceSha);
  assert.deepEqual(await call(history, "revision/" + first.sourceSha), active);
  await proof(f, "2", first.releaseId);
  assert.match(await (await f.read(path)).text(), /Genuine update/);
  await assert.rejects(productionReader({ ...f.settings, build: other }, f.request, f.clock));
  const legacy = publisher({ store: f.store, build: f.build, clock: f.clock, env: { ...f.env, PUBLISHER_MODE: "portal" } });
  await call(legacy, "active", undefined, 503);
  const inputs = await changes(f.data, first.releaseId);
  const lesson = await review(portal, inputs.lesson);
  const second = await call(portal, "publish", lesson);
  assert.equal(f.uploads.length, 1);
  assert.deepEqual(await call(portal, "publish", request), first);
  await proof(f, "2", second.releaseId);
  assert.equal((await call(history, "revision/" + second.sourceSha)).previousSha, first.sourceSha);
  assert.match(await (await f.read("/en/sunday-school/lift-my-eyes/")).text(), /example1234/);
  f.time.now = Date.parse(end) + 7 * 86400000 + 1;
  const expiry = await call(f.app("expire"), "expire", {});
  assert.equal(expiry.previousSha, second.sourceSha);
  assert.equal(expiry.expiredAt, f.time.now);
  assert.equal(expiry.approvalId, null);
  assert.equal((await f.read(path)).status, 404);
  assert.equal((await call(f.app("expire"), "expire", {})).unchanged, true);
  assert.equal(f.uploads.length, 1);
});

test("a race, a stale proof, an unavailable asset or a failed conditional activation cannot publish", async t => {
  const f = await start();
  t.after(f.close);
  const portal = f.app(), initial = await call(portal, "active");
  const req = await review(portal, change(initial, "Time boundary"));
  f.time.now = Date.parse(end) - 20000;
  await call(portal, "publish", req, 409);
  f.time.now = at;
  f.flags.block = () => true;
  await call(portal, "publish", req, 503);
  f.flags.block = undefined;
  f.flags.beforeActivate = () => f.set("website/active", f.docs.get("website/active").fields);
  await call(portal, "publish", req, 409);
  f.flags.beforeActivate = undefined;
  await call(portal, "publish", req, 409);
  assert(!f.docs.has("websiteApprovals/" + req.approvalId));
  const requests = await Promise.all(["A", "B"].map(value => review(portal, change(initial, "Winner " + value))));
  const outcomes = await Promise.all(requests.map(input => portal.handle(new Request("https://local/v1/publish",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) }))));
  assert.deepEqual(outcomes.map(r => r.status).sort(), [200,409]);
  const result = await outcomes.find(r => r.ok).json();
  assert.equal(f.commits.length, 1);
  await proof(f, "2", result.releaseId);
  const current = f.docs.get("website/active").fields;
  const key = "published-assets/" + current.assetDigest.stringValue;
  const body = f.objects.get(key);
  f.objects.set(key, Buffer.from("{}"));
  f.set("website/active", current);
  for (const p of [marker, path]) {
    const res = await f.read(p);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("X-PCBC-Release"), null);
  }
  f.objects.set(key, body);
  await proof(f, "2", result.releaseId);
});

test("a private review hash is disposable, generation-bound and never supplied by the caller", async t => {
  const f = await start();
  t.after(f.close);
  const app = f.app();
  const initial = await call(app, "active");
  const slots = () => [...f.docs.keys()].filter(name => name.startsWith("websitePreviewBuilds/"));
  const first = await review(app, change(initial, "Reviewed"));
  const [path] = slots();
  assert.match(path, /^websitePreviewBuilds\/[0-7]$/);
  const saved = structuredClone(f.docs.get(path));
  assert.deepEqual(Object.keys(saved.fields).sort(), ["at", "baseVersion", "proof", "rendered"]);
  assert(Buffer.byteLength(JSON.stringify(saved.fields)) < 350);
  assert.equal(saved.fields.proof.stringValue, first.previewDigest);
  assert.match(saved.fields.rendered.stringValue, /^[0-9a-f]{64}$/);
  await call(app, "publish", { ...first, rendered: saved.fields.rendered.stringValue }, 400);
  await call(app, "publish", { ...first, ...change(initial, "Not reviewed") }, 409);
  assert.equal(f.commits.length, 0);
  assert.equal(f.uploads.length, 0);

  // Same row, competing reviews. A collision must not consume the newer
  // proof, and replacing the proof field alone cannot authorize a digest.
  const second = await review(app, change(initial, "Competing review"));
  assert.deepEqual(slots(), [path]);
  assert.notEqual(second.previewDigest, first.previewDigest);
  f.docs.get(path).fields.proof.stringValue = other;
  await call(app, "publish", { ...first, previewDigest: other }, 409);
  assert.equal(f.commits.length, 0);
  await review(app, change(initial, "Competing review"));
  const before = f.reads.length;
  const result = await call(f.app(), "publish", first);
  assert(f.reads.slice(before).filter(p => p === "website/active").length >= 4, "miss re-renders the original");
  assert.equal(f.docs.get(path).fields.proof.stringValue, second.previewDigest);
  assert.equal(result.approvalId, first.approvalId);
  assert.deepEqual(await call(app, "publish", first), result);
  await call(app, "publish", second, 409);

  const broken = f.app("portal", { store: { ...f.store, previewSlot() { throw Error("cache unavailable"); } } });
  const latest = await call(broken, "active");
  const retry = await review(broken, change(latest, "No preview cache"));
  const next = await call(broken, "publish", retry);
  assert.equal(next.previousSha, result.sourceSha);
  assert.equal(f.commits.length, 2);
});

test("recovery materializes only the latest approved version and freezes until a separate rebuild", async t => {
  const f = await start();
  t.after(f.close);
  const portal = f.app(), initial = await call(portal, "active");
  assert.equal((await f.app("rebuild").rebuild()).unchanged, true);
  await assert.rejects(job(f, "rebuild", undefined, other).rebuild(), /recoveryRequired/);
  const req = await review(portal, change(initial, "Keep through rescue"));
  const first = await call(portal, "publish", req);
  const pending = await review(portal, change(await call(portal, "active"), "Later"));
  await assert.rejects(f.app("rebuild").rebuild(), /recoveryRequired/);
  await assert.rejects(job(f,"recover",initial.releaseId).rebuild(), /stale/);
  await assert.rejects(job(f,"recover",first.releaseId,other).rebuild(), /buildChanged/);
  // These transitions use identical approved pages and timestamps. Render
  // once and give every staging attempt a fresh copy before retention runs.
  const source = join(f.dir, "recovery");
  let inputs, output;
  function renderer(data, dir, ...args) {
    if (!output) {
      inputs = structuredClone([data, ...args]);
      output = render(data, source, ...args);
    } else {
      assert.deepEqual([data, ...args], inputs);
    }
    cpSync(join(source, "output"), join(dir, "output"), { recursive: true });
    return structuredClone(output);
  }
  const recover = job(f, "recover", first.releaseId, f.build, renderer);
  f.flags.block = name => name.startsWith("releases/");
  await assert.rejects(recover.rebuild());
  assert(f.uploads.some(name => name.startsWith("releases/")));
  await proof(f, "2", first.releaseId);
  f.flags.block = undefined;
  const full = await recover.rebuild();
  assert.equal(full.sourceSha, first.sourceSha);
  assert.equal(full.approvalId, first.approvalId);
  assert.equal(full.contentRevision, first.contentRevision);
  assert.equal((await recover.rebuild()).unchanged, true);
  await proof(f, "1", full.releaseId, true);
  const frozenActive = await call(portal, "active");
  assert(!frozenActive.previewVersion && !frozenActive.previewEpoch);
  assert.equal(frozenActive.publishingPaused, true);
  assert.equal((await call(f.app("history"), "active")).publishingPaused, undefined);
  await call(portal, "publish", pending, 409);
  await call(f.app("expire"), "expire", {}, 409);
  assert.deepEqual(await call(portal, "publish", req), first);
  assert.match(await (await f.read(path)).text(), /Keep through rescue/);
  const rebuilt = await job(f, "rebuild", undefined, other, renderer).rebuild();
  assert.equal(rebuilt.sourceSha, first.sourceSha);
  const mixed = await f.read(marker);
  assert.equal(mixed.headers.get("X-PCBC-Build"), other);
  assert.match(await (await f.read(path)).text(), /Keep through rescue/);
  const current = await productionReader({ ...f.settings, build: other }, f.request, f.clock);
  await proof(f, "1", rebuilt.releaseId, false, path => current(new Request(f.env.WEBSITE_ORIGIN + path)));
  await call(f.app("portal", { build: other }), "publish", pending, 409);
  const frozen = await job(f, "recover", rebuilt.releaseId, other, renderer).rebuild();
  assert.equal(frozen.sourceSha, first.sourceSha);
  await proof(f, "1", frozen.releaseId, true);
  const reversed = await job(f, "rebuild", undefined, other, renderer).rebuild();
  await proof(f, "1", reversed.releaseId, false);
});

test("legacy writer cannot mutate enabled or frozen v1, including scheduled maintenance", async t => {
  const f = await start();
  t.after(f.close);
  for (const frozen of [false,true]) {
    const fields = f.docs.get("website/active").fields;
    if (frozen) {
      delete fields.dataPublisher;
      fields.publicationFrozen = { booleanValue: true };
      f.set("website/active", fields);
    }
    const old = mode => publisher({ store: f.store, build: f.build, clock: f.clock,
      env: { ...f.env, PUBLISHER_MODE: mode } });
    const portal = old("portal");
    const active = await call(portal,"active");
    assert.equal(active.publishingPaused,true);
    assert.equal((await call(old("history"),"active")).releaseId, active.releaseId);
    await call(portal,"preview",change(active,"Blocked"),409);
    await call(portal,"publish",{ ...change(active,"Blocked"),approvalId:randomUUID(),previewDigest:other },409);
    await call(old("expire"),"expire",{},409);
    await assert.rejects(old("rebuild").rebuild(), /buildChanged/);
    assert.equal(f.uploads.length,0);
    assert.equal(f.commits.length,0);
  }
});

test("cleanup receives only its exact lease token and explicitly enabled asset mode", async () => {
  const { cleanupEnvironment } = await import("../../google/direct.mjs");
  const updateTime = "2026-12-28T10:00:00.123456Z";
  const lease = { candidate:"cleanup",release:{currentDocument:{updateTime}} };
  const env = { PUBLISHER_MODE:"expire",RELEASE_CLEANUP:"dry-run",RELEASE_PINS:"[]",UNRELATED:"secret" };
  assert.deepEqual(cleanupEnvironment(env,lease), { RELEASE_CLEANUP:"dry-run",RELEASE_PINS:"[]",RELEASE_CLEANUP_LEASE:updateTime });
  assert.equal(cleanupEnvironment({ ...env, PUBLISHER_MODE:"rebuild", RELEASE_ASSET_CLEANUP:"active" },lease).RELEASE_ASSET_CLEANUP,"active");
  assert.throws(() => cleanupEnvironment({ ...env,PUBLISHER_MODE:"portal" },lease));
  assert.throws(() => cleanupEnvironment(env,{ ...lease, candidate:other }));
});

test("calendar changes use this approval's time and survive lost replies and recovery", async t => {
  const f = await start();
  t.after(f.close);
  const portal = f.app();
  const calendar = async () => {
    const res = await f.read("/events/welcome/calendar.ics");
    assert.equal(res.status, 200);
    return res.text();
  };
  const original = await calendar();
  assert.match(original, /DTSTAMP:20261227T180000Z/);
  f.time.now += 3600000;
  const request = await review(portal, change(await call(portal, "active"), "Updated meeting"));
  f.time.now += 45000;
  f.flags.lost = true;
  const first = await call(portal, "publish", request);
  const updated = await calendar();
  assert.match(updated, /SUMMARY:.*Updated meeting/);
  assert.match(updated, /DTSTAMP:20261227T190045Z/);
  assert.equal(f.docs.get("website/active").fields.calendarAt.stringValue, new Date(f.clock()).toISOString());
  f.time.now += 60000;
  assert.deepEqual(await call(portal, "publish", request), first);
  assert.equal(await calendar(), updated);
  await job(f, "recover", first.releaseId).rebuild();
  assert.equal(await calendar(), updated);
});

for (const mixed of [false, true]) test("the final active read respects expiry and Sunday rollover on " +
    (mixed ? "the frozen previous build" : "the current release"), async t => {
  const f = await start();
  t.after(f.close);
  const portal = f.app();
  const request = await review(portal, change(await call(portal, "active"), "Window change"));
  const receipt = await call(portal, "publish", request);
  if (mixed) await job(f, "recover", receipt.releaseId).rebuild();
  let reads = 0, advanceTo;
  const transport = async (url, options) => {
    const result = await f.request(url, options);
    if (advanceTo && url.endsWith("/website/active") && ++reads === 2) f.time.now = advanceTo;
    return result;
  };
  const handler = await productionReader(mixed ? { ...f.settings, build: other } : f.settings, transport, f.clock);
  async function advance(url, from, to) {
    reads = 0;
    advanceTo = to;
    f.time.now = from;
    const res = await handler(new Request(f.env.WEBSITE_ORIGIN + url));
    assert.equal(f.clock(), to);
    advanceTo = undefined;
    return res;
  }
  const expires = Date.parse(end);
  const warm = await advance(path, expires - 5000, expires - 1500);
  assert.equal(warm.status, 200);
  assert.match(warm.headers.get("Cache-Control"), /s-maxage=1,/);
  const expired = await advance(path, expires - 10, expires + 2);
  assert.equal(expired.status, 404);
  assert.equal(expired.headers.get("Cache-Control"), "no-store");
  const monday = Date.parse("2026-12-28T00:00:00-08:00");
  const bulletin = await advance("/en/bulletin/", monday - 10, monday + 2);
  assert.equal(bulletin.status, 302);
  assert.equal(bulletin.headers.get("Location"), "/en/sermons/2027-01-03/bulletin/");
});
