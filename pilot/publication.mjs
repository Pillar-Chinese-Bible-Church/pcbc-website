import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspect } from "../google/canonical.mjs";
import { approved } from "./snapshot.mjs";
import assert from "node:assert/strict";
import Image from "@11ty/eleventy-img";
import { imageOptions } from "../eleventy.config.js";
import { canonical, digest, id, safePath } from "../google/release.mjs";
import { mediaIndex, requireInput, uuid, keys, hydrate } from "../google/direct-content.mjs";
import { sameWindow } from "../google/preview-cache.mjs";
import { render } from "../google/direct-render.mjs";
import { publicPosters } from "../google/posters.mjs";
import { LeaseConflict } from "../google/writer-lease.mjs";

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
    for (const path of Object.keys(files)) if (/^images\/bulletins\/\d/.test(path)) delete files[path];
    const index = await assetIndex(store, pointer);
    for (const [name, sha256] of Object.entries(index)) {
      assert.match(name, safePath);
      assert.match(sha256, id);
      files[name] = { sha256 };
    }
    for (const row of view.content.sermons.items) {
      if (!row.bulletin) continue;
      const name = "images/bulletins/" + row.date + "/cover.jpg";
      files[name] = files[name] || files["images/bulletins/default.jpg"];
    }
    return {
      manifest: { ...view.summary, rendererDigest: pointer.fields.rendererDigest.stringValue, files },
      async bytes(name) {
        if (!Object.hasOwn(index, name))
          return base.bytes(/^images\/bulletins\/\d/.test(name) ? "images/bulletins/default.jpg" : name);
        const bytes = await store.read("pilot-assets/" + index[name]);
        assert.equal(digest(bytes), index[name]);
        return bytes;
      },
    };
  };
}

async function stage(store, { data, view, pointer, now }) {
  const index = await assetIndex(store, pointer);
  for (const path of Object.keys(index)) if (path.startsWith("images/bulletins/")) delete index[path];
  const media = mediaIndex(data);
  for (const [name, bytes] of Object.entries(data.media)) {
    if (view.media[name] !== media[name]) assert.equal(await store.put("publisher-media", bytes), media[name]);
    if (name.startsWith("bulletin-")) index["images/" + name] = await store.put("pilot-assets", bytes);
  }
  for (const row of data.content.sermons.items) {
    const cover = row.bulletin?.email_cover;
    if (cover) index["images/bulletins/" + row.date + "/cover.jpg"] = cover.sha256;
  }
  for (const [path, bytes] of await publicPosters(data, now, [])) {
    if (index[path] === digest(bytes)) continue;
    index[path] = await store.put("pilot-assets", bytes);
    const variants = await Image(bytes, { ...imageOptions(), dryRun: true, useCache: false });
    for (const file of Object.values(variants).flat()) {
      const key = file.url.slice(1);
      const sha = await store.put("pilot-assets", file.buffer);
      assert(!Object.hasOwn(index, key) || index[key] === sha);
      index[key] = sha;
    }
  }
  return store.put("pilot-assets", Buffer.from(canonical(index)));
}

export function dataPublisher({ store, clock, build, preview, mode }) {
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
        const assetDigest = await stage(store, prepared);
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
  const { manifest } = render(data, dir, clock(), contactKey, undefined, undefined, Date.parse(pointer.fields.calendarAt.stringValue));
  assert.equal(manifest.sourceSha, view.summary.sourceSha);
  assert.equal(manifest.contentRevision, view.summary.contentRevision);
  // Restore historical poster links from both the static pin and every
  // activated v2 index. Never enumerate or copy unapproved staged media.
  const release = await assets(view.summary.releaseId, pointer, view);
  const out = join(dir, "output");
  const { releaseId, ...body } = manifest;
  for (const [name, entry] of Object.entries(release.manifest.files)) {
    if (!/^images\/(?:bulletin-[a-f0-9]{64}\.jpg|event-[a-z0-9-]+-[a-f0-9]{16}\.(?:jpe?g|png|webp))$/.test(name)) continue;
    if (body.files[name]) {
      assert.equal(body.files[name].sha256, entry.sha256);
      continue;
    }
    const bytes = await release.bytes(name);
    assert.equal(digest(bytes), entry.sha256);
    await writeFile(join(out, "files", name), bytes, { flag: "wx" });
    body.files[name] = { size: bytes.length, sha256: entry.sha256 };
  }
  const next = hash(body);
  if (next !== releaseId) await writeFile(join(out, "manifest.json"), canonical({ ...body, releaseId: next }));
  const recovered = inspect(out, next, "production", contactKey).manifest;
  assert.equal((await store.doc("website/active")).updateTime, pointer.updateTime);
  return recovered;
}
