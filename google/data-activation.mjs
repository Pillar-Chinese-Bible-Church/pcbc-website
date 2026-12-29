import assert from "node:assert/strict";
import { privatePilot } from "../pilot/preview.mjs";
import { posterVariants } from "../pilot/media.mjs";
import { windowFor } from "../pilot/window.mjs";
import { processCandidate } from "./direct-activation.mjs";
import { retainMedia } from "./direct-render.mjs";
import { readPublished, hydrate, expire, mediaIndex, requireInput } from "./direct-content.mjs";
import { bindAssets, dataFields, dataIdentity, original, priorIndex, staticBase, verifiedIndex } from "./approved-assets.mjs";
import { canonical, digest, overlapMs } from "./release.mjs";
import { editorial } from "./workspace.mjs";
import { sameWindow } from "./preview-cache.mjs";
import { batch } from "./release-store.mjs";

// Reserve the final lease verification, token refresh and conditional commit.
const commitMargin = 20000;
const enabled = fields => fields.dataPublisher?.booleanValue === true;
function dataSource(store) {
  return {
    get: (pin, name) => store.read("releases/" + pin + "/" + name),
    asset: hash => store.read("published-assets/" + hash),
  };
}

export async function activeView(store, pointer) {
  const { fields } = pointer;
  if (fields.directVersion.integerValue === "1") {
    if (fields.dataPublisher) assert(enabled(fields) && !fields.publicationFrozen);
    if (fields.publicationFrozen) assert.equal(fields.publicationFrozen.booleanValue, true);
    return readPublished(store, pointer);
  }
  dataIdentity(fields);
  assert(!fields.publicationFrozen && !fields.dataPublisher);
  return readPublished({ async doc(path) {
    const doc = await store.doc(path);
    if (path.startsWith("websiteReleases/")) {
      assert.deepEqual(doc.fields.directVersion, fields.directVersion);
      assert.deepEqual(doc.fields.websiteBuild, fields.websiteBuild);
    }
    return doc;
  } }, pointer, "2");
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
  const media = mediaIndex(data);
  for (const [name, bytes] of Object.entries(data.media)) {
    if (view.media[name] !== media[name]) uploads.set("publisher-media/" + media[name], bytes);
    if (name.startsWith("bulletin-")) include("images/" + name, bytes);
  }
  const previous = index.posters;
  index.posters = {};
  for (const row of data.content.events.items) {
    if (!row.image || Date.parse(row.end) <= now) continue;
    const path = row.image.slice(1);
    assert(original.test(path) && path.startsWith("images/event-" + row.slug + "-"));
    const bytes = data.media[path.slice(7)];
    include(path, bytes);
    if (previous[path]) {
      index.posters[path] = previous[path];
      continue;
    }
    const paths = [];
    for (const file of await posterVariants(bytes)) {
      const name = file.url.slice(1);
      include(name, Buffer.from(file.buffer));
      paths.push(name);
    }
    index.posters[path] = paths.sort();
  }
  const active = new Set(Object.values(index.posters).flat());
  for (const name of Object.values(previous).flat()) if (!active.has(name)) expires[name] ??= now + overlapMs;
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

async function prepare(context) {
  const { request, pointer, key, store, clock, build, action } = context;
  const { approvalId, previewDigest, path, ...input } = request;
  const preview = privatePilot({ store, clock, build, calendarAt: Date.parse(pointer.updateTime), contactKey: key });
  const result = await preview.prepare(input);
  const { data, now, proof } = result;
  requireInput(canonical(result.pointer) === canonical(pointer), 409, "stale");
  const validUntil = windowFor(data.content, now).until - commitMargin;
  requireInput(clock() < validUntil, 409, "previewChanged");
  const reviewed = digest(canonical(["website-review-v2", pointer.updateTime, proof.previewDigest, validUntil]));
  requireInput(previewDigest === undefined || previewDigest === reviewed, 409, "previewChanged");
  if (action === "render") {
    requireInput(Object.hasOwn(proof.pages, path), 404, "path");
    return { baseReleaseId: input.baseReleaseId, sourceSha: proof.sourceSha, previewDigest: reviewed, html: proof.pages[path] };
  }
  if (action === "preview") return { ...proof, previewDigest: reviewed, previewVersion: 2, previewEpoch: digest(pointer.updateTime), validUntil };
  return { data, now };
}

export async function processData(context, recover, expected) {
  const { action, request, requestHash, pointer, view, store, clock, build, deadline } = context;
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
    staticReleaseId, assetDigest, calendarAt: new Date(pointer.updateTime).toISOString() });
  const releaseId = fields.releaseId.stringValue;
  const result = { releaseId, sourceSha, contentRevision, previousSha: view.summary.sourceSha,
    approvalId: publish ? request.approvalId : null, expiredAt: publish ? null : now };
  const create = [["websiteRevisions/" + sourceSha, { ...result, media, contentVersion: 2 }]];
  if (publish) create.push(["websiteApprovals/" + result.approvalId, { requestHash, result }]);
  return store.exclusive(releaseId, async lease => {
    requireInput(canonical(await store.active()) === canonical(pointer), 409, "stale");
    requireInput(sameWindow(data, now, clock()), 409, "previewChanged");
    await batch([...uploads], ([name, bytes]) => store.create(name, bytes, lease), lease);
    await lease.verify();
    const final = clock();
    requireInput(sameWindow(data, now, final) && sameWindow(data, now, final + commitMargin), 409, "previewChanged");
    requireInput(await store.activateData(pointer, fields, canonical(editorial(content)), create, lease), 409, "stale");
    return result;
  }, deadline);
}
