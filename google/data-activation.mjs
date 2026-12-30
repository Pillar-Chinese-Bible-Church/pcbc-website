import assert from "node:assert/strict";
import { privatePilot } from "../pilot/preview.mjs";
import { posterVariants } from "../pilot/media.mjs";
import { windowFor } from "../pilot/window.mjs";
import { processCandidate } from "./direct-activation.mjs";
import { retainMedia } from "./direct-render.mjs";
import { hydrate, expire, image, indexedCandidate, mediaIndex, requireInput, capacitySignal } from "./direct-content.mjs";
import { bindAssets, dataFields, original, priorIndex, staticBase, staticVariants, verifiedIndex } from "./approved-assets.mjs";
import { canonical, digest, id, overlapMs } from "./release.mjs";
import { editorial } from "./workspace.mjs";
import { fresh, sameWindow, slot } from "./preview-cache.mjs";
import { batch } from "./release-store.mjs";
import { stageCollections, usesCollections, usesRecords } from "./collection-writes.mjs";

// Reserve the final lease verification, token refresh and conditional commit.
const commitMargin = 20000;
const enabled = fields => fields.dataPublisher?.booleanValue === true;
function dataSource(store) {
  return {
    get: (pin, name) => store.read("releases/" + pin + "/" + name),
    asset: hash => store.read("published-assets/" + hash),
  };
}

async function rebuild(context, recover, expected) {
  const { store, pointer, view, build, clock } = context;
  const { fields } = pointer;
  const isData = fields.directVersion.integerValue === "2";
  const sameBuild = fields.websiteBuild.stringValue === build;
  const unchanged = { ...view.summary, unchanged: true };
  if (recover) {
    requireInput(sameBuild, 409, "buildChanged");
    if (fields.publicationFrozen) {
      requireInput(!expected || expected === view.summary.releaseId ||
        expected === fields.rollbackId?.stringValue, 409, "stale");
      return unchanged;
    }
    requireInput(isData || enabled(fields), 409, "writerDisabled");
    requireInput(!expected || expected === view.summary.releaseId, 409, "stale");
  } else {
    requireInput(!isData, 409, "recoveryRequired");
    if (enabled(fields)) {
      requireInput(sameBuild, 409, "recoveryRequired");
      return unchanged;
    }
  }
  // An approved data release must be materialized with its own renderer,
  // preserving editorial IDs and all live links before changing builds.
  if (isData) {
    const source = dataSource(store);
    const base = await staticBase(source, pointer);
    const index = await priorIndex(source, pointer, view, base);
    const current = bindAssets(source, pointer, view, base, index, clock());
    context = { ...context, retention: (_, pin, dir, manifest, key, now) => {
      assert.equal(pin, view.summary.releaseId);
      return retainMedia(current.manifest.files, current.bytes, dir, manifest, key, now);
    } };
  }
  return processCandidate({ ...context, transition: recover ? "freeze" : "enable" });
}

async function planAssets({ store, pointer, view }, data, now) {
  const source = dataSource(store);
  const base = await staticBase(source, pointer);
  const index = await priorIndex(source, pointer, view, base);
  const uploads = new Map();
  const { files, expires } = index;
  // Preserve exact immutable originals indefinitely. New public bytes are
  // independently addressed even when the publisher received the same hash.
  function include(name, bytes) {
    const entry = { size: bytes.length, sha256: digest(bytes) };
    const prior = files[name] ?? base.manifest.files[name];
    if (prior) assert.deepEqual(entry, prior);
    else uploads.set("published-assets/" + entry.sha256, bytes);
    files[name] = entry;
  }
  const media = data.hashes ?? mediaIndex(data);
  for (const [name, bytes] of Object.entries(data.media)) {
    assert.equal(digest(bytes), media[name]);
    if (view.media[name] !== media[name]) uploads.set("publisher-media/" + media[name], bytes);
    if (name.startsWith("bulletin-")) include("images/" + name, bytes);
  }
  for (const [name, hash] of Object.entries(media))
    if (name.startsWith("bulletin-")) assert.equal(files["images/" + name]?.sha256, hash);
  const previous = index.posters;
  index.posters = {};
  for (const row of data.content.events.items) {
    if (!row.image || Date.parse(row.end) <= now) continue;
    const path = row.image.slice(1);
    assert(original.test(path) && path.startsWith("images/event-" + row.slug + "-"));
    const name = path.slice(7);
    if (previous[path]) {
      assert.equal(files[path].sha256, media[name]);
      index.posters[path] = previous[path];
      continue;
    }
    // A rescheduled event may need its previously expired poster again.
    const bytes = data.media[name] ?? await image(store, view, name);
    include(path, bytes);
    const paths = [];
    for (const file of await posterVariants(bytes)) {
      const name = file.url.slice(1);
      include(name, Buffer.from(file.buffer));
      paths.push(name);
    }
    index.posters[path] = paths.sort();
  }
  const active = new Set(Object.values(index.posters).flat());
  const retired = Object.values(previous).flat().filter(name => !active.has(name));
  if (retired.some(name => Object.hasOwn(base.manifest.files, name))) {
    for (const name of await staticVariants(base)) active.add(name);
  }
  for (const name of retired) if (!active.has(name)) expires[name] ??= now + overlapMs;
  for (const [name, until] of Object.entries(expires)) {
    if (active.has(name)) delete expires[name];
    else if (until <= now) {
      delete expires[name];
      delete files[name];
    }
  }
  verifiedIndex(index, base.manifest.files);
  const bytes = Buffer.from(canonical(index));
  const assetDigest = digest(bytes);
  if (pointer.fields.assetDigest?.stringValue !== assetDigest) uploads.set("published-assets/" + assetDigest, bytes);
  return { uploads, media, assetDigest, staticReleaseId: base.manifest.releaseId };
}

function reviewProof({ pointer, build, view, key }, input, data, now, rendered) {
  const { week, ends, until } = windowFor(data.content, now);
  const validUntil = until - commitMargin;
  const reviewed = digest(canonical(["website-review-v2", pointer.updateTime, build, key,
    view.summary, input, data.content.sourceSha, data.contentRevision, week, ends, validUntil, rendered]));
  return { reviewed, validUntil };
}

// The existing eight private slots hold only a server-generated render hash,
// proof and freshness fields. Neither HTML nor a caller-supplied render hash
// can substitute for a review. Collisions, outages and eviction are misses.
async function remember({ store, pointer }, input, now, reviewed, rendered) {
  try {
    const target = slot(store, input);
    const prior = await target.read();
    await target.save({ baseVersion: { stringValue: pointer.updateTime }, at: { integerValue: String(now) },
      proof: { stringValue: reviewed }, rendered: { stringValue: rendered } }, prior);
  } catch { /* Publication can always reproduce the reviewed pages. */ }
}

async function reviewedCandidate(context, input) {
  const { request, pointer, store, clock, view, build } = context;
  let rendered;
  try {
    const doc = await slot(store, input).read();
    if (doc?.fields.proof?.stringValue !== request.previewDigest || !fresh(doc, pointer, clock())) return;
    rendered = doc.fields.rendered?.stringValue;
    if (typeof rendered !== "string" || !id.test(rendered)) return;
  } catch { return; }
  const now = clock();
  const data = indexedCandidate(view, input, now, build);
  const { reviewed, validUntil } = reviewProof(context, input, data, now, rendered);
  if (reviewed !== request.previewDigest) return;
  requireInput(clock() < validUntil, 409, "previewChanged");
  return { data, now };
}

async function prepare(context) {
  const { request, pointer, key, store, clock, build, action } = context;
  const { approvalId, previewDigest, path, ...input } = request;
  if (action === "publish") {
    const cached = await reviewedCandidate(context, input);
    if (cached) return cached;
  }
  const preview = privatePilot({ store, clock, build, calendarAt: Date.parse(pointer.updateTime), contactKey: key });
  const result = await preview.prepare(input);
  const { data, now, proof } = result;
  requireInput(canonical(result.pointer) === canonical(pointer), 409, "stale");
  const rendered = digest(canonical(proof.pages));
  const { validUntil, reviewed } = reviewProof(context, input, data, now, rendered);
  requireInput(clock() < validUntil, 409, "previewChanged");
  requireInput(previewDigest === undefined || previewDigest === reviewed, 409, "previewChanged");
  if (action === "render") {
    requireInput(Object.hasOwn(proof.pages, path), 404, "path");
    return { baseReleaseId: input.baseReleaseId, sourceSha: proof.sourceSha, previewDigest: reviewed, html: proof.pages[path] };
  }
  if (action === "preview") {
    await remember(context, input, now, reviewed, rendered);
    requireInput(clock() < validUntil, 409, "previewChanged");
    return { ...proof, previewDigest: reviewed, previewVersion: 2, previewEpoch: digest(pointer.updateTime), validUntil };
  }
  return { data, now };
}

export async function processData(context, recover, expected) {
  const { action, request, requestHash, pointer, view, store, clock, build, deadline } = context;
  if (context.conversion !== undefined) {
    assert(action === "rebuild" && !recover && !usesCollections(pointer) &&
      pointer.fields.publicationFrozen?.booleanValue === true, "Conversion requires a frozen legacy release");
  }
  if (context.recordConversion !== undefined) {
    assert(context.recordConversion && !context.conversion && action === "rebuild" && !recover &&
      usesCollections(pointer) && !usesRecords(pointer) && pointer.fields.directVersion.integerValue === "1" &&
      pointer.fields.publicationFrozen?.booleanValue === true && !pointer.fields.dataPublisher,
      "Record conversion requires a frozen paged release");
  }
  if (action === "rebuild") return rebuild(context, recover, expected);
  requireInput(enabled(pointer.fields) || pointer.fields.directVersion.integerValue === "2", 409, "buildChanged");
  if (action === "preview" || action === "render") return prepare(context);
  const publish = action === "publish";
  assert(publish || action === "expire");
  const current = view.summary.releaseId;
  let data, now;
  if (publish) ({ data, now } = await prepare(context));
  else {
    now = clock();
    data = expire(await hydrate(store, view), current, now, build);
    if (!data) return { ...view.summary, unchanged: true };
  }
  const { uploads, media, staticReleaseId, assetDigest } = await planAssets(context, data, now);
  const { contentRevision, content } = data;
  const sourceSha = content.sourceSha;
  const fields = dataFields({ sourceSha, contentRevision, rendererDigest: build, websiteBuild: build,
    staticReleaseId, assetDigest, calendarAt: new Date(now).toISOString() });
  const releaseId = fields.releaseId.stringValue;
  const result = { releaseId, sourceSha, contentRevision, previousSha: view.summary.sourceSha,
    approvalId: publish ? request.approvalId : null, expiredAt: publish ? null : now };
  const create = [["websiteRevisions/" + sourceSha, { ...result, media, contentVersion: 2 }]];
  if (publish) create.push(["websiteApprovals/" + result.approvalId, { requestHash, result }]);
  const serialized = canonical(editorial(content));
  let maxDocumentBytes;
  const receipt = await store.exclusive(releaseId, async lease => {
    requireInput(canonical(await store.active()) === canonical(pointer), 409, "stale");
    requireInput(sameWindow(data, now, clock()), 409, "previewChanged");
    const collections = await stageCollections({ store, pointer, view, content, media, lease });
    maxDocumentBytes = collections?.maxDocumentBytes;
    await batch([...uploads], ([name, bytes]) => store.create(name, bytes, lease), lease);
    await lease.verify();
    const final = clock();
    requireInput(sameWindow(data, now, final) && sameWindow(data, now, final + commitMargin), 409, "previewChanged");
    requireInput(await store.activateData(pointer, fields, serialized, create, lease, collections), 409, "stale");
    return result;
  }, deadline);
  // Report committed data only. Neither preview requests nor rejected writes
  // should page operators. The daily expiry also checks the active snapshot.
  const contentBytes = Buffer.byteLength(serialized);
  const pcbcPublishing = capacitySignal(maxDocumentBytes ?? contentBytes);
  if (pcbcPublishing || maxDocumentBytes !== undefined)
    console.log(JSON.stringify({ pcbcPublishing: pcbcPublishing ?? "capacityOK", contentBytes, maxDocumentBytes }));
  return receipt;
}
