// Offline fixture for the legacy cross-repository provenance contract.
// No external transport or writable GitHub workflow remains.
import { readFileSync } from "node:fs";
import { assertPublicationProvenance, assertPublicationDiff } from "../../lib/portal-publication.js";
const contract = JSON.parse(readFileSync(new URL("../../schemas/portal-publishing.json", import.meta.url), "utf8"));
// Add the lesson scope separately so older portals can still verify the
// unchanged event and sermon contract while the two services roll out.
contract.kinds.lesson = JSON.parse(readFileSync(new URL("../../schemas/lesson-publishing.json", import.meta.url), "utf8"));
export async function planPublication(p, request) {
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
