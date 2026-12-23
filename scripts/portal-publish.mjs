import { readFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { publicationInput, assertPublicationProvenance, assertPublicationDiff } from "../lib/portal-publication.js";

const contract = JSON.parse(readFileSync(new URL("../schemas/portal-publishing.json", import.meta.url), "utf8"));
// Add the lesson scope separately so older portals can still verify the
// unchanged event and sermon contract while the two services roll out.
contract.kinds.lesson = JSON.parse(readFileSync(new URL("../schemas/lesson-publishing.json", import.meta.url), "utf8"));
export const writeOutput = (file, key, value) => appendFileSync(file, `${key}=${value}\n`);
const output = (key, value) => writeOutput(process.env.GITHUB_OUTPUT, key, value);
async function api(method, path, body) {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
    method, headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json",
      "Content-Type": "application/json", "X-GitHub-Api-Version": "2022-11-28" },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`publicationApi:${response.status}`);
  return response.status === 204 ? null : response.json();
}
export async function planPublication(p, request = api) {
  const [pull, commit, preview, checks, main, live] = await Promise.all([
    request("GET", `pulls/${p.pr}`), request("GET", `git/commits/${p.target}`),
    request("GET", `git/commits/${p.head}`), request("GET", `commits/${p.head}/check-runs?per_page=100`),
    request("GET", "git/ref/heads/main"), request("GET", "git/ref/heads/live"),
  ]);
  assertPublicationProvenance(p, contract, process.env.GITHUB_REPOSITORY, pull, commit, preview, checks);
  const onMain = await request("GET", `compare/${p.target}...${main.object.sha}`);
  if (onMain.merge_base_commit?.sha !== p.target) throw new Error("publicationNotOnMain");
  // Verify the entire approved tree, including retries after live has advanced.
  assertPublicationDiff(p, contract, await request("GET", `compare/${p.base}...${p.target}`));
  const included = await request("GET", `compare/${p.target}...${live.object.sha}`);
  if (included.merge_base_commit?.sha === p.target) return { alreadyLive: true };
  if (live.object.sha !== p.base) throw new Error("unreleasedWebsiteChanges");
  // With live==base the full live..target tree contains only this approved operation.
  return { alreadyLive: false };
}
async function main() {
  const mode = process.argv[2];
  if (mode === "report") {
    const success = process.env.VALIDATION_RESULT === "success" && process.env.PUBLICATION_RESULT === "success";
    await api("PATCH", `check-runs/${process.env.PUBLICATION_CHECK_ID}`, {
      status: "completed", conclusion: success ? "success" : "failure",
      output: { title: success ? "Live branch updated; waiting for production deployment" : "Publication failed; retry from the portal",
        summary: "The portal confirms Live separately using the revision marker served by the production website." },
    });
    return;
  }
  if (!["plan", "verify", "lesson"].includes(mode)) throw new Error("Invalid publication command");
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const p = publicationInput(event, contract, process.env.GITHUB_REPOSITORY);
  if (mode === "lesson") {
    if (p.kind !== "lesson") throw new Error("invalidPublication");
    const { checkLessonTrees } = await import("./check-lesson-trees.mjs");
    checkLessonTrees(p);
    return;
  }
  if (mode === "plan") {
    const check = await api("POST", "check-runs", { name: contract.checkName, head_sha: p.target,
      external_id: p.id, status: "in_progress",
      details_url: `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` });
    output("check_id", check.id);
    output("sha", p.target);
  }
  const result = await planPublication(p);
  output("already_live", result.alreadyLive);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
