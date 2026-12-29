import { execFileSync } from "node:child_process";
import { validateContent } from "./validate-content.mjs";
import { checkSite } from "./check-site.mjs";

validateContent();
const tests = (await import("node:fs")).readdirSync("tests").filter(name => name.endsWith(".test.js")).map(name => `tests/${name}`);
// Both the PR and release workflows use this command. Keep the local
// datastore rehearsals opt-in. Packaged readers use the committed tree.
const readers = ["reader", "posters", "overlap", "shadow", "optimized"]
  .map(name => "tests/rendering-pilot/" + name + ".test.mjs");
execFileSync(process.execPath, ["--test", ...tests, ...readers], { stdio: "inherit" });
for (const branch of ["codex/check-preview", "live"]) {
  execFileSync(process.execPath, ["scripts/build.mjs"], { stdio: "inherit", env: { ...process.env, CF_PAGES_BRANCH: branch } });
  checkSite("_site", branch === "live");
}
