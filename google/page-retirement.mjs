// One-time, workstation-only migration. Never packaged into a serving image.
// Normal inspections are GET-only. Apply requires a separately reviewed plan,
// a verified subscriber checkpoint and the exact deployed clean checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { authorizedRequest } from "./credentials.mjs";
import { googleStore } from "./release-store.mjs";
import { historical, readPublished } from "./direct-read.mjs";
import { checkCurrent } from "./collection-plan.mjs";
import { canonical, id, sha, digest } from "./release.mjs";
import { planRetirement } from "./retire-content-pages.mjs";
import { database, guardedCommit, replace } from "./history-transaction.mjs";

const base = "https://firestore.googleapis.com/v1/" + database;
const str = stringValue => ({ stringValue });
const run = (cmd, ...args) => execFileSync(cmd, args, {
  encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "ignore"],
}).trim();

export function retirementStore(request) {
  const store = googleStore(request);
  const call = authorizedRequest(request);
  async function listLegacy(name) {
    assert(["websiteReleases", "websiteContentPages", "websiteRevisions"].includes(name));
    const docs = [], seen = new Set();
    const url = new URL(base + "/" + name);
    url.searchParams.set("pageSize", "50");
    for (;;) {
      const response = await call(url.href);
      assert(response.ok, "Incomplete legacy inventory");
      const { documents = [], nextPageToken } = await response.json();
      docs.push(...documents);
      if (!nextPageToken) return docs;
      assert(!seen.has(nextPageToken));
      seen.add(nextPageToken);
      url.searchParams.set("pageToken", nextPageToken);
    }
  }
  return { ...store, listLegacy, call };
}

function workstation(write) {
  const token = run("gcloud", "auth", "print-access-token", "--quiet", "--project=pcbc-production");
  assert(token);
  return retirementStore((url, options) => {
    if (url === "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token")
      return Response.json({ access_token: token, expires_in: 300 }, { headers: { "Metadata-Flavor": "Google" } });
    assert(url.startsWith(base + "/") || (write && [":commit", ":beginTransaction", ":batchGet", ":rollback"].includes(url.slice(base.length))
      && url.startsWith(base)));
    assert(write || !options.method || options.method === "GET");
    return fetch(url, options);
  });
}

async function current(store) {
  const pointer = await store.active(), f = pointer.fields;
  assert.equal(f.recordVersion.integerValue, "1");
  assert(!f.publicationFrozen && (f.dataPublisher?.booleanValue || f.directVersion.integerValue === "2"));
  const view = await readPublished(store, pointer, f.directVersion.integerValue);
  await checkCurrent(store, view.content, true);
  return { pointer, view };
}

// Replay each original editorial revision through both implementations.
// The simulated reader has no page access, even for previously shared trees.
export async function prepareRetirement(store) {
  assert(!await store.doc("website/historyPolicy") && !await store.doc("website/historyClearance") &&
    !await store.doc("website/historyBoundary"), "Inspect prior retirement");
  const { pointer, view } = await current(store);
  const control = await store.doc("website/retention");
  assert.equal(control.fields.armed.booleanValue, true);
  assert.equal(control.fields.paused.booleanValue, false);
  assert.equal(control.fields.pending.stringValue, "");
  assert.deepEqual(JSON.parse(control.fields.pins.stringValue), []);
  const plan = await planRetirement(store, pointer, view);
  const { planSha: inventoryPlan, ...summary } = plan.report;
  const pinned = { ...summary, inventoryPlan, controlTime: control.updateTime };
  plan.report = { ...pinned, planSha: digest(canonical(pinned)) };
  const replacements = new Map(plan.releases.map(({ doc, fields }) => [doc.name, { ...doc, fields }]));
  const simulated = { ...store, doc(path) {
    assert(!path.startsWith("websiteContentPages/"));
    return replacements.get(database + "/" + path) ?? store.doc(path);
  } };
  let count = 0;
  for (let key = view.summary.sourceSha; key;) {
    const before = await historical(store, key), after = await historical(simulated, key);
    assert(canonical(before) === canonical(after), "Historical replay failed");
    key = before.summary.previousSha;
    count++;
  }
  assert.equal(count, plan.report.revisions);
  assert.deepEqual(await store.active(), pointer);
  return { ...plan, pointer, control };
}

export async function applyRetirement(store, planSha, checkpoint, build) {
  assert.match(planSha, id);
  assert.match(checkpoint, sha);
  assert.match(build, id);
  return store.exclusive("cleanup", async lease => {
    const { report, releases, pages, pointer, control } = await prepareRetirement(store);
    assert.equal(report.build, build);
    assert.equal(report.planSha, planSha);
    assert.equal(report.sourceSha, checkpoint);
    const writes = releases.map(({ doc, fields }) => {
      const key = fields.releaseId.stringValue;
      assert.match(key, id);
      assert.equal(fields.retiredPages.stringValue, digest(doc.fields.contentRoots.stringValue));
      return replace("websiteReleases/" + key, fields, doc);
    });
    for (const doc of pages) {
      const hash = digest(doc.fields.payload.stringValue);
      assert.equal(doc.name, database + "/websiteContentPages/" + hash);
      writes.push({ delete: doc.name, currentDocument: { updateTime: doc.updateTime } });
    }
    writes.push(replace("website/historyClearance", {
      sourceSha: str(checkpoint), releaseId: str(report.releaseId),
    }), replace("website/historyPolicy", {
      enabled: { booleanValue: true }, days: { integerValue: "90" }, holds: str("[]"),
      planSha: str(planSha), report: str(canonical(report)),
    }), lease.release);
    await lease.verify();
    await guardedCommit(store.call, [pointer, control], writes, lease.check);
    lease.done();
    return report;
  });
}

export async function verifyRetirement(store) {
  const { pointer, view } = await current(store);
  const policy = await store.doc("website/historyPolicy");
  const { planSha, ...report } = JSON.parse(policy.fields.report.stringValue);
  assert.equal(planSha, digest(canonical(report)));
  assert.equal(planSha, policy.fields.planSha.stringValue);
  assert.equal((await store.listLegacy("websiteContentPages")).length, 0);
  const releases = await store.listLegacy("websiteReleases");
  assert(!releases.some(doc => doc.fields.contentRoots));
  assert.equal(releases.filter(doc => doc.fields.retiredPages).length, report.releases);
  const active = await historical(store, view.summary.sourceSha);
  assert(canonical(active.content) === canonical(view.content));
  assert(canonical(active.media) === canonical(view.media));
  assert.deepEqual(await store.active(), pointer);
  return { planSha, retired: report.pages, migrated: report.releases,
    enabled: policy.fields.enabled.booleanValue, days: policy.fields.days.integerValue,
    releaseId: view.summary.releaseId, sourceSha: view.summary.sourceSha };
}

if (import.meta.main) {
  try {
    const [mode, pin, checkpoint] = process.argv.slice(2);
    assert(["plan","apply","verify"].includes(mode) && !process.env.GITHUB_ACTIONS && !process.env.RELEASE_ID);
    assert.equal(process.argv.length, mode === "apply" ? 5 : 3);
    const store = workstation(mode === "apply");
    if (mode === "apply") {
      assert.equal(run("git", "status", "--porcelain"), "");
      assert.equal(run("git", "ls-remote", "origin", "refs/heads/main").split(/\s/)[0], run("git","rev-parse","HEAD"));
      await applyRetirement(store, pin, checkpoint, run("node","google/check-source.mjs","--print"));
    }
    console.log(JSON.stringify(mode === "plan" ? (await prepareRetirement(store)).report : await verifyRetirement(store)));
  } catch (error) {
    console.error("Retirement stopped. Verify the receipt, deployed build, inventory and lease before retrying.",
      error.code ?? error.name);
    process.exitCode = 1;
  }
}
