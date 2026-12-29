import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inspect } from "../../google/canonical.mjs";
import { approved } from "../../pilot/snapshot.mjs";
import assert from "node:assert/strict";
import { posterVariants } from "../../pilot/media.mjs";
import { canonical, digest, id, safePath, imageOverlap, overlapIndex, variant, overlapMs, overlapLimit } from "../../google/release.mjs";
import { mediaIndex, requireInput, uuid, keys, hydrate } from "../../google/direct-content.mjs";
import { sameWindow } from "../../google/preview-cache.mjs";
import { render } from "../../google/direct-render.mjs";
import { publicPosters } from "../../google/posters.mjs";
import { LeaseConflict } from "../../google/writer-lease.mjs";

const string = stringValue => ({ stringValue });
const record = value => ({ record: string(canonical(value)) });
const hash = value => digest(canonical(value));

async function assetIndex(store, pointer) {
  if (pointer.fields.directVersion.integerValue === "1") return {};
  const index = pointer.fields.assetDigest.stringValue;
  assert.match(index, id);
  const bytes = await store.read("pilot-assets/" + index);
  assert.equal(digest(bytes), index);
  return JSON.parse(bytes);
}

// Git assets and historical images stay available from the verified base
// release. Never serve an uncommitted object by guessing its hash.
export function publishedAssets(store, base) {
  return async (releaseId, pointer, view) => {
    if (pointer.fields.directVersion.integerValue === "1") {
      assert.equal(releaseId, base.manifest.releaseId);
      return base;
    }
    assert.equal(pointer.fields.staticReleaseId.stringValue, base.manifest.releaseId);
    const files = { ...base.manifest.files };
    const aliases = new Map();
    const overlap = await imageOverlap(files, base.bytes);
    for (const path of Object.keys(files)) if (/^images\/bulletins\/\d/.test(path)) delete files[path];
    const index = await assetIndex(store, pointer);
    for (const [name, sha256] of Object.entries(index)) {
      assert.match(name, safePath);
      assert.match(sha256, id);
      // Old v2 indexes included dated cover aliases. They cannot determine
      // the current cover after a removal or a return to the base artwork.
      if (name.startsWith("images/bulletins/")) continue;
      if (files[name]) assert.equal(files[name].sha256, sha256);
      files[name] = { sha256 };
      delete overlap[name];
    }
    // A re-approved variant in v2 no longer inherits an obsolete deadline
    // from the frozen base. All other carried URLs keep their original TTL.
    const deadlines = Buffer.from(canonical(overlap));
    if (files[overlapIndex]) files[overlapIndex] = { size: deadlines.length, sha256: digest(deadlines) };
    for (const row of view.content.sermons.items) {
      if (!row.bulletin) continue;
      const name = "images/bulletins/" + row.date + "/cover.jpg";
      const cover = row.bulletin.email_cover;
      const target = cover ? "images/bulletin-" + cover.sha256 + ".jpg" : "images/bulletins/default.jpg";
      assert(files[target] && (!cover || files[target].sha256 === cover.sha256));
      aliases.set(name, target);
      files[name] = files[target];
    }
    return {
      manifest: { ...view.summary, rendererDigest: pointer.fields.rendererDigest.stringValue, files },
      async bytes(name) {
        assert(Object.hasOwn(files, name));
        if (name === overlapIndex) return deadlines;
        name = aliases.get(name) ?? name;
        if (!Object.hasOwn(index, name)) return base.bytes(name);
        const bytes = await store.read("pilot-assets/" + index[name]);
        assert.equal(digest(bytes), index[name]);
        return bytes;
      },
    };
  };
}

async function stage(store, { data, view, pointer, now }, assets) {
  const current = await assets?.(view.summary.releaseId, pointer, view);
  const overlap = current ? await imageOverlap(current.manifest.files, current.bytes) : {};
  const index = await assetIndex(store, pointer);
  for (const path of Object.keys(index)) if (path.startsWith("images/bulletins/")) delete index[path];
  // Resolve against the exact active snapshot and verify bytes before
  // reusing a base or previously indexed asset. A hash collision or corrupt
  // activated object must stop publication, even if the input is unchanged.
  async function include(path, bytes) {
    const sha = digest(bytes);
    const existing = current?.manifest.files[path];
    if (existing) {
      assert.equal(existing.sha256, sha);
      assert.equal(digest(await current.bytes(path)), sha);
      if (!Object.hasOwn(overlap, path)) return;
    }
    if (Object.hasOwn(index, path)) {
      assert.equal(index[path], sha);
      assert.equal(digest(await store.read("pilot-assets/" + sha)), sha);
      return;
    }
    assert.equal(await store.put("pilot-assets", bytes), sha);
    index[path] = sha;
  }
  const media = mediaIndex(data);
  for (const [name, bytes] of Object.entries(data.media)) {
    if (view.media[name] !== media[name]) assert.equal(await store.put("publisher-media", bytes), media[name]);
    if (name.startsWith("bulletin-")) await include("images/" + name, bytes);
  }
  for (const [path, bytes] of await publicPosters(data, now, [])) {
    await include(path, bytes);
    for (const file of await posterVariants(bytes))
      await include(file.url.slice(1), Buffer.from(file.buffer));
  }
  const bytes = Buffer.from(canonical(index));
  const sha = digest(bytes);
  if (pointer.fields.directVersion.integerValue === "2" && pointer.fields.assetDigest.stringValue === sha)
    return sha;
  assert.equal(await store.put("pilot-assets", bytes), sha);
  return sha;
}

export function dataPublisher({ store, clock, build, preview, mode, assets }) {
  assert.equal(mode, "local-data-v2");
  async function publish(request) {
    keys(request, ["approvalId", "previewDigest", "input"]);
    const { approvalId, previewDigest, input } = request;
    requireInput(typeof approvalId === "string" && uuid.test(approvalId) && typeof previewDigest === "string" && id.test(previewDigest));
    const requestHash = hash(request);
    const receiptPath = "websiteApprovals/" + approvalId;
    async function receipt() {
      const doc = await store.doc(receiptPath);
      if (!doc) return null;
      const saved = JSON.parse(doc.fields.record.stringValue);
      requireInput(saved.requestHash === requestHash && saved.result.approvalId === approvalId, 409, "approvalConflict");
      return saved.result;
    }
    const prior = await receipt();
    if (prior) return prior;
    try {
      const prepared = await preview.prepare(input);
      const { pointer, data, view, now, proof } = prepared;
      requireInput(proof.previewDigest === previewDigest && proof.build === build, 409, "previewChanged");
      requireInput(pointer.fields.websiteBuild?.stringValue === build, 409, "buildChanged");
      const { contentRevision, content } = data;
      const sourceSha = content.sourceSha;
      const releaseId = hash(["local-data-v2", build, approvalId, requestHash, contentRevision]);
      return await store.exclusive(releaseId, async lease => {
        const assetDigest = await stage(store, prepared, assets);
        const result = { releaseId, sourceSha, contentRevision, previousSha: view.summary.sourceSha, approvalId, expiredAt: null };
        const fields = { releaseId: string(releaseId), sourceSha: string(sourceSha), contentRevision: string(contentRevision),
          staticReleaseId: pointer.fields.staticReleaseId ?? pointer.fields.releaseId,
          rendererDigest: string(build), assetDigest: string(assetDigest), calendarAt: string(pointer.updateTime) };
        const revision = { ...result, contentVersion: 2, media: mediaIndex(data) };
        const writes = [
          store.write("websiteReleases/" + releaseId, { ...fields, contentJson: string(canonical(content)) }),
          store.write("websiteRevisions/" + sourceSha, record(revision)),
          store.write(receiptPath, record({ requestHash, result })),
          store.write("website/active", { ...fields, directVersion: { integerValue: "2" }, websiteBuild: string(build),
            rollbackId: string(view.summary.releaseId) }, pointer),
          lease.release,
        ];
        await lease.verify();
        const final = clock();
        requireInput(sameWindow(data, now, final) && sameWindow(data, now, final + 10000), 409, "previewChanged");
        requireInput(await store.commit(writes), 409, "stale");
        lease.done();
        return result;
      });
    } catch (error) {
      const saved = await receipt();
      if (saved) return saved;
      if (error instanceof LeaseConflict) requireInput(false, 409, "writerBusy");
      throw error;
    }
  }
  return publish;
}

// Recovery creates a separate, verified full release from the latest approval.
// No pointer move, second approval, subscriber action or source commit.
export async function recover({ store, dir, contactKey, clock, build, assets }) {
  const pointer = await store.doc("website/active");
  const view = await approved(store, pointer, build);
  assert.equal(view.summary.releaseId, pointer.fields.releaseId.stringValue);
  const data = await hydrate(store, view);
  const now = clock();
  const { manifest } = render(data, dir, now, contactKey, undefined, undefined, Date.parse(pointer.fields.calendarAt.stringValue));
  assert.equal(manifest.sourceSha, view.summary.sourceSha);
  assert.equal(manifest.contentRevision, view.summary.contentRevision);
  // Restore historical poster links from both the static pin and every
  // activated v2 index. Never enumerate or copy unapproved staged media.
  const release = await assets(view.summary.releaseId, pointer, view);
  const out = join(dir, "output");
  const { releaseId, ...body } = manifest;
  // Previously linked versions may still be in cached HTML when switching
  // back to a full release. Keep existing deadlines and never silently cut
  // a live URL if the cumulative pilot index exceeds the v1 overlap budget.
  const prior = await imageOverlap(release.manifest.files, release.bytes);
  const deadlines = {};
  let retainedBytes = 0;
  for (const [name, entry] of Object.entries(release.manifest.files)) {
    const resized = variant.test(name);
    if (!resized && !/^images\/(?:bulletin-[a-f0-9]{64}\.jpg|event-[a-z0-9-]+-[a-f0-9]{16}\.(?:jpe?g|png|webp))$/.test(name)) continue;
    if (body.files[name]) {
      assert.equal(body.files[name].sha256, entry.sha256);
      continue;
    }
    if (resized) {
      const until = prior[name] ?? now + overlapMs;
      if (until <= now) continue;
      deadlines[name] = until;
      assert(Object.keys(deadlines).length <= overlapLimit.count, "Recovery overlap count exceeded");
    }
    const bytes = await release.bytes(name);
    assert.equal(digest(bytes), entry.sha256);
    if (resized) {
      retainedBytes += bytes.length;
      assert(retainedBytes <= overlapLimit.bytes, "Recovery overlap bytes exceeded");
    }
    await writeFile(join(out, "files", name), bytes, { flag: "wx" });
    body.files[name] = { size: bytes.length, sha256: entry.sha256 };
  }
  if (Object.keys(deadlines).length) {
    const file = join(out, "files", overlapIndex);
    const bytes = Buffer.from(canonical(deadlines));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes, { flag: "wx" });
    body.files[overlapIndex] = { size: bytes.length, sha256: digest(bytes) };
  }
  const next = hash(body);
  if (next !== releaseId) await writeFile(join(out, "manifest.json"), canonical({ ...body, releaseId: next }));
  const recovered = inspect(out, next, "production", contactKey).manifest;
  assert.equal((await store.doc("website/active")).updateTime, pointer.updateTime);
  return recovered;
}
