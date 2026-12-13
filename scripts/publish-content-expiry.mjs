import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import contract from "../schemas/portal-publishing.json" with { type: "json" };
import { pruneEvents } from "./prune-published-content.mjs";

const env = process.env;
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const title = "Remove expired published events";
const file = "content/events.yml";

async function api(method, path, body) {
  // Only PR creation needs the separate App identity so pull_request CI runs unattended.
  const token = method === "POST" ? env.EXPIRY_PR_TOKEN : env.GH_TOKEN;
  const response = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/${path}`, {
    method, signal: AbortSignal.timeout(20000), redirect: "error",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json",
      "Content-Type": "application/json", "X-GitHub-Api-Version": "2026-03-10" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path} failed (${response.status}): ${await response.text()}`);
  return response.json();
}

async function requireProduction(base) {
  const { origin, marker, branch } = contract.production;
  const response = await fetch(`${origin}${marker}?check=${Date.now()}`, {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Could not verify the production website.");
  const release = await response.json();
  if (release.version !== 1 || release.branch !== branch || release.revision !== base) {
    throw new Error("Wait for the existing production release before cleaning up published content.");
  }
}

function refresh() {
  git("fetch", "origin", "main:refs/remotes/origin/main", "live:refs/remotes/origin/live");
  return { main: git("rev-parse", "origin/main"), live: git("rev-parse", "origin/live") };
}

function verifyPull(pr, branch, head, base) {
  if (pr.user.login !== `${env.EXPIRY_APP_SLUG}[bot]` || pr.head.repo?.full_name !== env.GITHUB_REPOSITORY ||
      pr.head.ref !== branch || pr.head.sha !== head || pr.base.ref !== "main" || pr.base.sha !== base ||
      pr.state !== "open" || pr.draft) throw new Error("Cleanup PR changed before merge.");
}

async function waitForChecks(request, branch, head) {
  const path = `actions/workflows/check.yml/runs?event=pull_request&head_sha=${head}`;
  const deadline = Date.now() + 16 * 60000;
  while (Date.now() < deadline) {
    const { workflow_runs } = await request("GET", path);
    const run = workflow_runs.find(r => r.head_branch === branch && r.head_sha === head);
    if (run?.status === "completed") {
      if (run.conclusion !== "success") throw new Error(`Website checks failed: ${run.html_url}`);
      console.log(`Website checks passed: ${run.html_url}`);
      return;
    }
    await sleep(10000);
  }
  throw new Error("Timed out waiting for the cleanup PR's Website checks.");
}

function promote(base, head, sha) {
  const { main, live } = refresh();
  if (main !== sha || live !== base || git("show", "-s", "--format=%P", sha) !== `${base} ${head}` ||
      git("show", "-s", "--format=%P", head) !== base ||
      git("rev-parse", `${sha}^{tree}`) !== git("rev-parse", `${head}^{tree}`) ||
      git("diff", "--name-only", base, sha) !== file) {
    throw new Error("Unexpected merge or release branch movement. Refusing to publish.");
  }
  git("checkout", "--detach", sha);
  execFileSync("bash", ["scripts/publish.sh"], { stdio: "inherit",
    env: { ...env, REVISION: sha, GH_TOKEN: env.WEBSITE_RELEASE_TOKEN || env.GH_TOKEN } });
}

// A merge and a live push are separate operations. Only retry our exact pending merge.
async function resume(request, production, main, live) {
  const match = /^Remove expired published events \(#(\d+)\)$/.exec(git("show", "-s", "--format=%s", main));
  if (!match || !env.EXPIRY_APP_SLUG) {
    console.log("Expiry deferred because main has unpublished changes.");
    return;
  }
  const pr = await request("GET", `pulls/${match[1]}`);
  if (!pr.merged || pr.merge_commit_sha !== main || pr.base.ref !== "main" ||
      pr.user.login !== `${env.EXPIRY_APP_SLUG}[bot]` || pr.head.repo?.full_name !== env.GITHUB_REPOSITORY ||
      !/^maintenance\/content-expiry-\d+-\d+$/.test(pr.head.ref)) throw new Error("Unverified expiry merge.");
  await production(live);
  git("restore", "--source", live, "--worktree", "--", file);
  const timestamp = Number(git("show", "-s", "--format=%ct", pr.head.sha)) * 1000;
  if (!pruneEvents(true, timestamp)) throw new Error("No matching cleanup to resume.");
  git("diff", "--exit-code", "--quiet", main, "--", file);
  promote(live, pr.head.sha, main);
}

export async function publishExpiry(request = api, production = requireProduction) {
  const { main: base, live } = refresh();
  if (git("rev-parse", "HEAD") !== base) throw new Error("Main changed since checkout.");
  if (base !== live) return resume(request, production, base, live);
  if (!pruneEvents(true)) return;
  if (!env.EXPIRY_PR_TOKEN || !env.EXPIRY_APP_SLUG) throw new Error("Configure the expiry App in production-release.");
  await production(base);
  const branch = `maintenance/content-expiry-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  git("-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
    "commit", "--only", "-m", title, "--", file);
  const head = git("rev-parse", "HEAD");
  git("push", "origin", `${head}:refs/heads/${branch}`);
  try {
    const pr = await request("POST", "pulls", { title, head: branch, base: "main",
      body: "Scheduled removal of published events at least seven days past their end time. Merges after Website checks pass." });
    console.log(`Cleanup PR: ${pr.html_url}`);
    verifyPull(pr, branch, head, base);
    await waitForChecks(request, branch, head);
    await production(base);
    const current = refresh();
    if (current.main !== base || current.live !== base) throw new Error("Release branches changed during checks.");
    verifyPull(await request("GET", `pulls/${pr.number}`), branch, head, base);
    const result = await request("PUT", `pulls/${pr.number}/merge`, {
      sha: head, merge_method: "merge", commit_title: `${title} (#${pr.number})`,
    });
    if (!result.merged) throw new Error("GitHub did not merge the cleanup PR.");
    promote(base, head, result.sha);
  } finally {
    // Never delete a branch someone else updated. GitHub may already have removed it.
    const ref = `refs/heads/${branch}`;
    if (git("ls-remote", "origin", ref).startsWith(`${head}\t`)) {
      git("push", `--force-with-lease=${ref}:${head}`, "origin", `:${ref}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  publishExpiry().catch(error => { console.error(error.message); process.exitCode = 1; });
}
