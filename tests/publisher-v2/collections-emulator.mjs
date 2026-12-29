// Opt-in, loopback-only rehearsal. Firestore runs locally. Object storage and
// metadata are fixture transports. No SDK credentials or external endpoints.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { googleStore } from "../../google/release-store.mjs";
import { publisherV2 } from "../../google/publisher-v2.mjs";
import { inspectCollections } from "../../google/inspect-collections.mjs";
import { start, call } from "./fixture.mjs";
import { changes } from "../rendering-pilot/fixture.mjs";

const host = process.env.FIRESTORE_EMULATOR_HOST;
assert.match(host ?? "", /^127\.0\.0\.1:\d{4,5}$/);
const local = "projects/demo-pcbc-collections/databases/test-" + randomUUID();
const website = "projects/pcbc-production/databases/pcbc-website";
const base = "http://" + host + "/v1/" + local + "/documents";
const f = await start();
try {
  const initial = [...f.docs].map(([path, doc]) => ({
    update: { name: local + "/documents/" + path, fields: doc.fields },
    currentDocument: { exists: false },
  }));
  // Start from the frozen full layout written by a previous recovery.
  const fields = initial.find(w => w.update.name.endsWith("/website/active")).update.fields;
  delete fields.dataPublisher;
  fields.publicationFrozen = { booleanValue: true };
  const seed = await fetch(base + ":commit", { method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ writes: initial }) });
  assert.equal(seed.status, 200, await seed.text());
  const store = googleStore(async (url, options) => {
    if (!url.startsWith("https://firestore.googleapis.com/")) return f.request(url, options);
    const prefix = "https://firestore.googleapis.com/v1/" + website + "/documents";
    assert(url.startsWith(prefix));
    const response = await fetch(base + url.slice(prefix.length), { ...options,
      headers: { "Content-Type": "application/json" }, body: options.body?.replaceAll(website, local) });
    const text = (await response.text()).replaceAll(local, website);
    if (![200, 404, 409].includes(response.status)) console.error(text.slice(0, 450));
    return new Response(text, { status: response.status });
  });
  const app = (mode, extra = {}) => publisherV2({ store, build: f.build,
    env: { ...f.env, PUBLISHER_MODE: mode, ...extra } });
  const plan = await inspectCollections(store, "plan");
  const pins = { COLLECTION_RELEASE: plan.releaseId, COLLECTION_PLAN_SHA: plan.planSha,
    COLLECTION_BUILD: plan.build, COLLECTION_UPDATE_TIME: plan.updateTime };
  const converted = await app("rebuild", pins).rebuild();
  assert.equal((await app("rebuild", pins).rebuild()).unchanged, true);
  const history = app("history");
  assert.deepEqual((await call(history, "revision/" + plan.sourceSha)).content, f.data.content);
  const portal = app("portal");
  const { lesson } = await changes(f.data, converted.releaseId);
  const proof = await call(portal, "preview", lesson);
  const request = { ...lesson, previewDigest: proof.previewDigest, approvalId: randomUUID() };
  const saved = await call(portal, "publish", request);
  assert.deepEqual(await call(portal, "publish", request), saved);
  assert.equal((await call(history, "revision/" + saved.sourceSha)).previousSha, plan.sourceSha);
  const frozen = await app("recover", { RECOVERY_RELEASE_ID: saved.releaseId }).rebuild();
  assert.equal(frozen.contentRevision, saved.contentRevision);
  const restored = await app("rebuild").rebuild();
  assert.equal(restored.sourceSha, saved.sourceSha);
  const audit = await inspectCollections(store, "verify");
  assert.equal(audit.contentRevision, saved.contentRevision);
  console.log("Emulated Firestore migration, approval, replay and recovery passed", audit.counts);
} finally { f.close(); }
