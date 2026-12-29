// Synthetic incident rehearsal. The only allowed network destination is
// loopback. No Portal subscriber records, delivery client or live source.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { start } from "./local.mjs";
import { at } from "./fixture.mjs";
import { processCandidate } from "../../google/direct-activation.mjs";
import { candidate, readPublished } from "../../google/direct-content.mjs";
import { render, retain } from "../../google/direct-render.mjs";
import { previewProof } from "../../google/preview-cache.mjs";
import { canonical, digest } from "../../google/release.mjs";
import { dataPublisher } from "../../pilot/publication.mjs";

test("text-only event approval works locally while unrelated full release uploads are blocked", async t => {
  const send = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, ...rest) => {
    assert.equal(new URL(url).hostname, "127.0.0.1");
    return send(url, ...rest);
  });
  const app = await start({ mode: "local-data-v2", port: Number(process.env.PCBC_PILOT_PORT || 18876) });
  t.after(app.close);
  const { config, store, data, base, directory, connection } = app;
  const { build, clock, contactKey } = config;
  const pointer = await store.doc("website/active");
  const baseReleaseId = base.manifest.releaseId;
  const row = structuredClone(data.content.events.items[0]);
  row.title = { en: "Updated gathering 372", zh: "聚会 372" };
  const input = { baseReleaseId, collection: "events", key: row.slug, row, media: {} };
  const page = "/en/events/welcome/";
  const get = path => fetch(connection.web + path, { redirect: "error" });
  const original = await (await get(page)).text();
  assert.doesNotMatch(original, /Updated gathering 372/);
  const next = candidate(data, input, at, build);
  const old = render(next, join(directory, "v1-preview"), at, contactKey, undefined, undefined,
    Date.parse(pointer.updateTime)).manifest;
  const approvalId = randomUUID();
  const request = { ...input, approvalId, previewDigest: previewProof(baseReleaseId, build, old) };
  let attempts = 0;
  store.stage = async manifest => {
    attempts++;
    const unrelated = "images/giving-zelle.webp";
    assert.deepEqual(manifest.files[unrelated], base.manifest.files[unrelated]);
    throw Error("Synthetic unrelated upload timeout");
  };
  const v1 = { ...store, active: () => store.doc("website/active"),
    async read(name) {
      assert.equal(name, "releases/" + baseReleaseId + "/manifest.json");
      return Buffer.from(canonical(base.manifest));
    },
    // The fixture clock is fixed. Keep the emulator's real lease and
    // fencing token, mapping its write window onto the fixture day.
    exclusive: (pin, run) => store.exclusive(pin, lease => run({ ...lease, writeUntil: at + 540000 })),
  };
  await assert.rejects(processCandidate({ action: "publish", request, requestHash: digest(canonical(request)),
    pointer, view: await readPublished(v1, pointer), store: v1, clock, build, key: contactKey,
    renderer: render, retention: retain }), /Synthetic unrelated upload timeout/);
  assert.equal(attempts, 1);
  assert.deepEqual(await store.doc("website/active"), pointer);
  assert.equal(await store.doc("websiteApprovals/" + approvalId), null);
  assert.equal(await (await get(page)).text(), original);
  assert.throws(() => dataPublisher({ ...config, mode: "production" }));
  const puts = [], put = store.put;
  store.put = (bucket, bytes) => {
    puts.push([bucket, bytes.length]);
    assert.equal(bucket, "pilot-assets");
    assert.equal(bytes.toString(), "{}");
    return put(bucket, bytes);
  };
  async function post(path, value, status = 200) {
    const res = await fetch(connection.service + "/v2/" + path, { method: "POST", redirect: "error",
      headers: { Authorization: "Bearer " + connection.token, "Content-Type": "application/json" },
      body: JSON.stringify(value) });
    assert.equal(res.status, status);
    return res.json();
  }
  const proof = await post("preview", input);
  assert.match(proof.pages[page], /Updated gathering 372/);
  const approval = { approvalId, input, previewDigest: proof.previewDigest };
  await post("publish", { ...approval, previewDigest: request.previewDigest }, 409);
  assert.deepEqual(await store.doc("website/active"), pointer);
  const receipt = await post("publish", approval);
  assert.deepEqual(await post("publish", approval), receipt);
  assert.equal(receipt.sourceSha, next.content.sourceSha);
  assert.equal(receipt.approvalId, approvalId);
  assert.deepEqual(JSON.parse((await store.doc("websiteApprovals/" + approvalId)).fields.record.stringValue).result, receipt);
  assert.equal((await store.doc("website/active")).fields.releaseId.stringValue, receipt.releaseId);
  for (const path of [page, "/en/", "/events/welcome/", "/zh-hant/events/welcome/"]) {
    const response = await get(path);
    assert.equal(response.headers.get("X-PCBC-Release"), receipt.releaseId);
    assert.match(await response.text(), path.startsWith("/en/") ? /Updated gathering 372/ : /372/);
  }
  const marker = await get("/assets/release.json");
  assert.equal((await marker.json()).revision, receipt.sourceSha);
  assert.equal(marker.headers.get("x-pcbc-release"), receipt.releaseId);
  assert.equal(attempts, 1);
  assert.deepEqual(puts, [["pilot-assets", 2]]);
  t.diagnostic(JSON.stringify({ v1Files: Object.keys(old.files).length, v1StageAttempts: attempts,
    v2StageAttempts: 0, v2ObjectWrites: puts.length, v2Bytes: puts[0][1], v2Receipts: 1 }));
});
