// Operator workstation only. The transport allows GETs to the website database
// only. Never print a token, content, personal details or Firestore responses.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { googleStore } from "./release-store.mjs";
import { readPublished } from "./direct-read.mjs";
import { checkCurrent, conversionPlan, recordConversionPlan } from "./collection-plan.mjs";
import { editorial } from "./workspace.mjs";
import { currentRecords, packContent, unpackContent } from "./content-pages.mjs";
import { id } from "./release.mjs";

export function operatorStore() {
  const token = execFileSync("gcloud", ["auth", "print-access-token", "--quiet", "--project=pcbc-production"],
    { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  assert(token);
  return googleStore((url, options) => {
    assert(!options.method || options.method === "GET");
    if (url === "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token")
      return Response.json({ access_token: token, expires_in: 300 }, { headers: { "Metadata-Flavor": "Google" } });
    assert(url.startsWith("https://firestore.googleapis.com/v1/projects/pcbc-production/databases/pcbc-website/documents/"));
    return fetch(url, options);
  });
}

export async function inspectCollections(store, mode) {
  assert(["preflight", "plan", "verify", "records-plan", "records-verify"].includes(mode));
  const pointer = await store.active();
  const view = await readPublished(store, pointer, pointer.fields.directVersion.integerValue);
  const build = pointer.fields.websiteBuild.stringValue;
  if (mode === "records-plan") return recordConversionPlan(store, pointer, view, build);
  if (mode === "records-verify") {
    assert.equal(pointer.fields.recordVersion.integerValue, "1");
    const { fields } = await store.doc("website/recordMigration");
    const migration = Object.fromEntries(Object.entries(fields).map(([k,v]) => [k,v.stringValue]));
    const { baseline, readRoot, contentRevision, activatedRelease, releaseId } = migration;
    const [prior, active] = await Promise.all([releaseId, activatedRelease].map(key => {
      assert.match(key, id);
      return store.doc("websiteReleases/" + key);
    }));
    assert(!prior.fields.recordVersion && !active.fields.contentRoots);
    if (prior.fields.retiredPages) {
      assert.match(prior.fields.retiredPages.stringValue, id);
      assert.equal(prior.fields.contentRoots, undefined);
    } else assert(prior.fields.contentRoots);
    assert.equal(active.fields.recordVersion.integerValue, "1");
    for (const doc of [prior, active]) {
      assert.equal(doc.fields.sourceSha.stringValue, baseline);
      // A deterministic rebuild can reuse an immutable release from before
      // indexing. Only the old release may have its root solely on the pointer.
      if (doc === active || doc.fields.readRoot !== undefined)
        assert.equal(doc.fields.readRoot.stringValue, readRoot);
      assert.equal(doc.fields.contentRevision.stringValue, contentRevision);
    }
    await checkCurrent(store, view.content, true);
    assert.deepEqual(await store.active(), pointer);
    return { build, migration, releaseId: view.summary.releaseId, sourceSha: view.summary.sourceSha,
      contentRevision: view.summary.contentRevision, readRoot: pointer.fields.readRoot.stringValue,
      storage: view.storageFormat, recordVersion: 1 };
  }
  let migration;
  if (mode !== "verify") {
    assert(!view.storageFormat && !(await store.doc("website/collectionMigration")));
    if (mode === "plan") return conversionPlan(store, pointer, view, build);
  } else {
    assert.equal(view.storageFormat, 3);
    const { fields } = await store.doc("website/collectionMigration");
    migration = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value.stringValue]));
    assert.deepEqual(Object.keys(migration).sort(), ["activatedRelease", "build", "planSha", "releaseId", "updateTime"]);
    for (const key of ["activatedRelease", "build", "planSha", "releaseId"]) assert.match(migration[key], id);
    assert(Number.isFinite(Date.parse(migration.updateTime)));
    const original = await store.doc("websiteReleases/" + migration.releaseId);
    const converted = await store.doc("websiteReleases/" + migration.activatedRelease);
    assert(!original.fields.storageFormat && converted.fields.storageFormat.integerValue === "3");
    for (const key of ["sourceSha", "contentRevision"])
      assert.deepEqual(original.fields[key], converted.fields[key]);
  }
  const content = editorial(view.content);
  const { roots, pages, maxDocumentBytes } = packContent(content, view.media);
  const decoded = await unpackContent(roots, content.sourceSha, path => ({ fields: pages.get(path.split("/")[1]) }));
  assert.deepEqual(decoded, { content, media: view.media });
  await checkCurrent(store, content, mode === "verify");
  assert.deepEqual(await store.active(), pointer, "Active release changed");
  return { build, migration, releaseId: view.summary.releaseId, sourceSha: content.sourceSha,
    contentRevision: view.summary.contentRevision, storage: view.storageFormat ?? "legacy",
    records: currentRecords(content).size, pages: pages.size, maxDocumentBytes,
    counts: Object.fromEntries(["sermons", "lessons", "events"].map(k => [k, content[k].items.length])) };
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 3);
    console.log(JSON.stringify(await inspectCollections(operatorStore(), process.argv[2]), null, 2));
  } catch (error) {
    console.error("Website inspection failed. Check operator access, frozen state and destination parity.", error.code ?? error.name);
    process.exitCode = 1;
  }
}
