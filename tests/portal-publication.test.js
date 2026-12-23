import { assertLessonUpdate, lessonScope } from "../lib/lesson-publication.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicationInput, assertPublicationProvenance, assertPublicationDiff } from "../lib/portal-publication.js";
import { planPublication, writeOutput } from "../scripts/portal-publish.mjs";
import deployment from "../src/_data/deployment.js";

const contract = JSON.parse(readFileSync(new URL("../schemas/portal-publishing.json", import.meta.url), "utf8"));
const repository = "Pillar-Chinese-Bible-Church/pcbc-website";
const id = "123e4567-e89b-42d3-a456-426614174000";
const p = { id, kind: "event", base: "a".repeat(40), head: "b".repeat(40), target: "c".repeat(40), pr: 12 };
const event = { action: "portal-publish", repository: { full_name: repository },
  sender: { ...contract.actor, type: "Bot" }, client_payload: p };
const pull = { merged: true, merge_commit_sha: p.target, user: contract.actor,
  base: { ref: "main" }, head: { sha: p.head, ref: `content/event-${id}-r12`, repo: { full_name: repository } } };
const commit = { sha: p.target, tree: { sha: "tree" }, parents: [{ sha: p.base }, { sha: p.head }] };
const preview = { tree: { sha: "tree" } };
const checks = { total_count: 2, check_runs: ["github-actions", "cloudflare-workers-and-pages"].map(app => ({
  head_sha: p.head, name: "check", status: "completed", conclusion: "success", app: { slug: app },
})) };
const comparison = { merge_base_commit: { sha: p.base }, total_commits: 3,
  files: [{ filename: "content/events.yml", status: "modified" }] };

test("only the real authenticated portal bot can request an enabled publication kind", () => {
  assert.deepEqual(publicationInput(event, contract, repository), p);
  const sermon = { ...p, kind: "sermon" };
  assert.deepEqual(publicationInput({ ...event, client_payload: sermon }, contract, repository), sermon);
  for (const change of [{ sender: { id: 1, login: contract.actor.login, type: "Bot" } },
    { sender: { ...contract.actor, type: "User" } }, { repository: { full_name: "other/repo" } },
    { client_payload: { ...p, kind: "__proto__" } },
    { client_payload: { ...p, target: "main" } }, { client_payload: { ...p, actor: contract.actor } },
    { client_payload: { ...p, id: "../../bad" } }]) {
    assert.throws(() => publicationInput({ ...event, ...change }, contract, repository));
  }
});
test("sermon approval accepts only the reviewed sermon branch and collection", () => {
  const sermon = { ...p, kind: "sermon" };
  const sermonPull = { ...pull, head: { ...pull.head, ref: `content/sermon-${id}-r12` } };
  const files = [{ filename: "content/sermons.yml", status: "modified" }];
  assert.doesNotThrow(() => assertPublicationProvenance(sermon, contract, repository, sermonPull, commit, preview, checks));
  assert.throws(() => assertPublicationProvenance(sermon, contract, repository, pull, commit, preview, checks), /unreviewed/);
  assert.doesNotThrow(() => assertPublicationDiff(sermon, contract, { ...comparison, files }));
  for (const additional of [comparison.files[0], { filename: "src/images/event-test-0123456789abcdef.jpg", status: "added" }]) {
    assert.throws(() => assertPublicationDiff(sermon, contract, { ...comparison, files: [...files, additional] }), /unreleasedWebsiteChanges/);
  }
});
test("publication is bound to the merged portal PR's exact head, two parents, tree and passing preview checks", () => {
  const check = (a = pull, b = commit, c = preview, d = checks) => assertPublicationProvenance(p, contract, repository, a, b, c, d);
  assert.doesNotThrow(() => check());
  for (const changed of [{ ...pull, merged: false }, { ...pull, merge_commit_sha: p.head },
    { ...pull, user: { id: 1 } }, { ...pull, base: { ref: "live" } },
    { ...pull, head: { ...pull.head, ref: "content/event--------------------------------------r1" } },
    { ...pull, head: { ...pull.head, sha: p.base } }]) assert.throws(() => check(changed), /unreviewed/);
  assert.throws(() => check(pull, { ...commit, parents: [{ sha: p.base }] }), /unreviewed/);
  assert.throws(() => check(pull, commit, { tree: { sha: "unreviewed" } }), /unreviewed/);
  assert.throws(() => check(pull, commit, preview, { ...checks, total_count: 101 }), /previewChecks/);
  assert.throws(() => check(pull, commit, preview, { ...checks, check_runs: checks.check_runs.slice(1) }), /previewChecks/);
});
test("the whole release diff allows only the collection and an added content-addressed event JPEG", () => {
  assert.doesNotThrow(() => assertPublicationDiff(p, contract, comparison));
  const image = { filename: "src/images/event-test-0123456789abcdef.jpg", status: "added" };
  assert.doesNotThrow(() => assertPublicationDiff(p, contract, { ...comparison, files: [...comparison.files, image] }));
  for (const files of [[], [{ filename: "content/sermons.yml", status: "modified" }],
    [...comparison.files, { filename: "scripts/publish.sh", status: "modified" }],
    [...comparison.files, { ...image, status: "modified" }], [...comparison.files, { ...image, filename: "src/images/logo-pillar.svg" }],
    [{ ...comparison.files[0], status: "renamed", previous_filename: ".github/workflows/publish.yml" }],
    [...comparison.files, image, { ...image, filename: "src/images/event-second-0123456789abcdef.jpg" }]]) {
    assert.throws(() => assertPublicationDiff(p, contract, { ...comparison, files }), /unreleasedWebsiteChanges/);
  }
});
test("a queued release rechecks live; already-included targets are idempotent and cannot roll it backward", async () => {
  const old = process.env.GITHUB_REPOSITORY;
  process.env.GITHUB_REPOSITORY = repository;
  try {
    let live = p.base;
    const request = async (_method, path) => {
      if (path === `pulls/${p.pr}`) return pull;
      if (path === `git/commits/${p.target}`) return commit;
      if (path === `git/commits/${p.head}`) return preview;
      if (path.includes("check-runs")) return checks;
      if (path === "git/ref/heads/main") return { object: { sha: p.target } };
      if (path === "git/ref/heads/live") return { object: { sha: live } };
      if (path === `compare/${p.base}...${p.target}`) return comparison;
      if (path === `compare/${p.target}...${p.target}`) return { merge_base_commit: { sha: p.target } };
      if (path === `compare/${p.target}...${live}`) return { merge_base_commit: { sha: live === "d".repeat(40) ? p.target : p.base } };
      throw Error(path);
    };
    assert.deepEqual(await planPublication(p, request), { alreadyLive: false });
    live = "e".repeat(40);
    await assert.rejects(planPublication(p, request), /unreleasedWebsiteChanges/);
    live = "d".repeat(40);
    assert.deepEqual(await planPublication(p, request), { alreadyLive: true });
  } finally { if (old === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = old; }
});
test("the public release marker uses build-provided revision and branch, never preview success", () => {
  const oldSha = process.env.CF_PAGES_COMMIT_SHA, oldBranch = process.env.CF_PAGES_BRANCH;
  try {
    process.env.CF_PAGES_COMMIT_SHA = p.target; process.env.CF_PAGES_BRANCH = "live";
    assert.deepEqual(deployment().release, { version: 1, revision: p.target, branch: "live" });
    process.env.CF_PAGES_BRANCH = "main";
    assert.equal(deployment().release.branch, "main");
    process.env.CF_PAGES_COMMIT_SHA = "invalid";
    assert.equal(deployment().release.revision, null);
  } finally {
    for (const [key, value] of [["CF_PAGES_COMMIT_SHA", oldSha], ["CF_PAGES_BRANCH", oldBranch]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
test("workflow outputs are separate newline-terminated records for dependent jobs", () => {
  const directory = mkdtempSync(join(tmpdir(), "portal-output-"));
  try {
    const file = join(directory, "output");
    writeOutput(file, "sha", p.target); writeOutput(file, "check_id", 42); writeOutput(file, "already_live", false);
    assert.deepEqual(readFileSync(file, "utf8").trimEnd().split("\n"), [`sha=${p.target}`, "check_id=42", "already_live=false"]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a sermon change can add 31 bulletin JPEGs but cannot change old files or event assets", () => {
  const sermon = { ...p, kind: "sermon" };
  const collection = { filename: "content/sermons.yml", status: "modified" };
  const asset = i => ({ filename: "src/images/bulletin-" + String(i).padStart(64, "0") + ".jpg", status: "added" });
  const check = files => assertPublicationDiff(sermon, contract, { ...comparison, files });
  const batch = Array.from({ length: 31 }, (_, i) => asset(i));
  check([collection, asset(0)]);
  check([collection, ...batch]);
  for (const files of [[...batch], [collection, ...batch, asset(31)],
    [collection, { ...asset(0), previous_filename: "other.jpg" }],
    [collection, { ...asset(0), status: "modified" }], [collection, { ...asset(0), status: "removed" }],
    [collection, { ...asset(0), filename: "src/images/bulletin-123.jpg" }]]) {
    assert.throws(() => check(files), /unreleasedWebsiteChanges/);
  }
  assert.throws(() => assertPublicationDiff(p, contract, { ...comparison, files: [...comparison.files, asset(0)] }));
});

test("lesson dispatch requires the trusted portal, lesson branch and only the lesson collection", () => {
  const lesson = { ...p, kind: "lesson" };
  assert.equal(Object.hasOwn(contract.kinds, "lesson"), false);
  assert.throws(() => publicationInput({ ...event, client_payload: lesson }, contract, repository));
  const scoped = { ...contract, kinds: { ...contract.kinds, lesson: lessonScope } };
  assert.equal(publicationInput({ ...event, client_payload: lesson }, scoped, repository), lesson);
  assert.throws(() => publicationInput({ ...event, sender: {}, client_payload: lesson }, scoped, repository));
  assert.throws(() => publicationInput({ ...event, client_payload: { ...lesson, kind: ["lesson"] } }, scoped, repository));
  const files = [{ filename: "content/sunday-school.yml", status: "modified" }];
  assertPublicationDiff(lesson, scoped, { ...comparison, files });
  assert.throws(() => assertPublicationDiff(lesson, scoped, comparison));
  assert.throws(() => assertPublicationDiff(lesson, scoped, { ...comparison, files: [...files, ...comparison.files] }));
  assert.throws(() => assertPublicationProvenance(lesson, scoped, repository, pull, commit, preview, checks));
  const lessonPull = { ...pull, head: { ...pull.head, ref: `content/lesson-${id}-r12` } };
  assertPublicationProvenance(lesson, scoped, repository, lessonPull, commit, preview, checks);
  assert.throws(() => assertPublicationProvenance(lesson, scoped, repository, lessonPull, commit, preview,
    { total_count: 0, check_runs: [] }), /previewChecksFailed/);
});

test("lesson publication allows one published append or in-place edit, preserving every other row", () => {
  const first = { id: "l-123", title: { zh: "诗篇", en: "Psalms" }, speaker: { zh: "林", en: "Lin" },
    date: "2026-12-15", recording: "pending", slides_url: "https://docs.google.com/presentation/d/e/DEMO123/pub", published: true };
  const ready = { ...first, recording: "ready", youtube_id: "DEMO_L123xx" };
  const second = { ...first, id: "l-124" };
  const draft = { ...second, published: false };
  const file = (...items) => JSON.stringify({ version: 1, items });
  assert.equal(assertLessonUpdate(file(first), file(first, second)), second.id);
  assert.equal(assertLessonUpdate(file(first, second), file(ready, second)), first.id);
  assert.throws(() => assertLessonUpdate(file(draft), file(second)));
  for (const next of [file(), file(first), file(second), file(first, first), file(first, draft),
    file(ready, second), file({ ...ready, unknown: true }), file({ ...first, published: false })]) {
    assert.throws(() => assertLessonUpdate(file(first), next));
  }
});

import { checkLessonTrees } from "../scripts/check-lesson-trees.mjs";
test("lesson validation reads regular files at the approved revisions only", () => {
  const item = { id: "l-a", title: { zh: "诗篇", en: "Psalms" }, speaker: { zh: "林", en: "Lin" },
    date: "2026-12-15", recording: "ready", youtube_id: "DEMO_L184xx", published: true };
  const git = ([command, ref]) => {
    if (command === "ls-tree") return "100644 blob abc";
    assert.ok([p.base, p.target].some(sha => ref === sha + ":content/sunday-school.yml"));
    return JSON.stringify({ version: 1, items: ref.startsWith(p.base) ? [] : [item] });
  };
  assert.equal(checkLessonTrees(p, git), "l-a");
  assert.throws(() => checkLessonTrees(p, () => "120000 blob abc"), /invalidLessonFile/);
  assert.throws(() => checkLessonTrees({ ...p, base: "main" }, git), /invalidRevision/);
});
