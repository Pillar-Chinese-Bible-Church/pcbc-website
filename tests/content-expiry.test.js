import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readEvents } from "../lib/content.js";
import { publishExpiry } from "../scripts/publish-content-expiry.mjs";

const sample = readEvents().find(event => event.sample);
const event = { ...sample, published: true, sample: false, start: "2020-01-01T10:00:00-08:00", end: "2020-01-01T12:00:00-08:00" };

function fixture(t, scenario = "") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pcbc-expiry-"));
  const previous = process.cwd();
  const original = { ...process.env };
  t.after(() => {
    process.chdir(previous);
    process.env = original;
    fs.rmSync(root, { recursive: true, force: true });
  });
  Object.assign(process.env, { GITHUB_REPOSITORY: "church/site", GITHUB_RUN_ID: "10", GITHUB_RUN_ATTEMPT: "1",
    EXPIRY_APP_SLUG: "expiry", EXPIRY_PR_TOKEN: "test" });
  process.chdir(root);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "--bare", "remote.git");
  git("init", "-b", "main");
  git("remote", "add", "origin", path.join(root, "remote.git"));
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Expiry test");
  fs.mkdirSync("content");
  fs.mkdirSync("scripts");
  fs.copyFileSync(path.join(previous, "scripts/publish.sh"), "scripts/publish.sh");
  fs.writeFileSync("content/events.yml", JSON.stringify({ version: 1, items: scenario === "empty" ? [sample] : [event] }));
  git("add", "content", "scripts");
  git("commit", "-m", "initial");
  const base = git("rev-parse", "HEAD");
  git("push", "origin", "main", "main:refs/heads/live");
  const ref = name => git("--git-dir=remote.git", "rev-parse", name);
  let pr, merge, checked = false;
  const request = async (method, route, body) => {
    if (method === "POST" && route === "pulls") {
      assert.equal(body.base, "main");
      assert.equal(ref("main"), base);
      pr = { html_url: "https://example.invalid/pull/3", number: 3, state: "open", user: { login: "expiry[bot]" }, base: { ref: "main", sha: base },
        head: { ref: body.head, sha: ref(body.head), repo: { full_name: "church/site" } } };
      return pr;
    }
    if (route === "pulls/3") return scenario === "changed" ? { ...pr, head: { ...pr.head, sha: base } } : pr;
    if (route.startsWith("actions/")) {
      assert.equal(route, `actions/workflows/check.yml/runs?event=pull_request&head_sha=${pr.head.sha}`);
      checked = true;
      if (scenario === "advanced") {
        const other = git("commit-tree", base + "^{tree}", "-p", base, "-m", "Concurrent release");
        git("--git-dir=remote.git", "fetch", root, other);
        git("--git-dir=remote.git", "update-ref", "refs/heads/main", other, base);
      }
      return { workflow_runs: [{ html_url: "https://example.invalid/check", head_branch: pr.head.ref, head_sha: pr.head.sha,
        status: "completed", conclusion: scenario === "failed" ? "failure" : "success" }] };
    }
    assert.equal(method, "PUT");
    assert.equal(route, "pulls/3/merge");
    assert.ok(checked);
    assert.equal(body.sha, pr.head.sha);
    assert.equal(body.merge_method, "merge");
    const tree = git("rev-parse", (scenario === "wrongTree" ? base : body.sha) + "^{tree}");
    merge = git("commit-tree", tree, "-p", base, "-p", body.sha, "-m", body.commit_title);
    git("--git-dir=remote.git", "fetch", root, merge);
    git("--git-dir=remote.git", "update-ref", "refs/heads/main", merge, base);
    Object.assign(pr, { merged: true, merge_commit_sha: merge, state: "closed" });
    return { merged: true, sha: merge };
  };
  return { base, ref, git, merged: () => merge, run: () => publishExpiry(request, async sha => {
    assert.equal(sha, base);
    if (scenario === "stale") throw new Error("Production mismatch");
  }) };
}

test("expiry waits for CI, requests a pinned merge and publishes only the merge SHA", async t => {
  const f = fixture(t);
  await f.run();
  assert.notEqual(f.merged(), f.base);
  assert.equal(f.ref("main"), f.merged());
  assert.equal(f.ref("live"), f.merged());
  assert.equal(f.git("ls-remote", "origin", "refs/heads/maintenance/*"), "");
  assert.deepEqual(readEvents(), []);
});

for (const [scenario, error] of [["empty"], ["stale", /Production mismatch/], ["changed", /PR changed/],
  ["advanced", /branches changed/], ["failed", /checks failed/], ["wrongTree", /Unexpected merge/]]) {
  test(`expiry leaves production unchanged for ${scenario}`, async t => {
    const f = fixture(t, scenario);
    if (error) await assert.rejects(f.run(), error);
    else await f.run();
    if (!["advanced", "wrongTree"].includes(scenario)) assert.equal(f.ref("main"), f.base);
    assert.equal(f.ref("live"), f.base);
    assert.equal(f.git("ls-remote", "origin", "refs/heads/maintenance/*"), "");
  });
}

test("retry a verified pending expiry merge, but defer unrelated unpublished work", async t => {
  const f = fixture(t);
  await f.run();
  // Simulate a fresh checkout after the merge succeeded but the live push failed.
  f.git("--git-dir=remote.git", "update-ref", "refs/heads/live", f.base);
  f.git("update-ref", "refs/remotes/origin/live", f.base);
  await f.run();
  assert.equal(f.ref("live"), f.merged());
  f.git("commit", "--allow-empty", "-m", "unreleased website work");
  f.git("push", "origin", "HEAD:main");
  await f.run();
  assert.equal(f.ref("live"), f.merged());
  assert.notEqual(f.ref("main"), f.ref("live"));
});
