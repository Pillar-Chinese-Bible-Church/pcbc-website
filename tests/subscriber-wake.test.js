import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

const workflow = name => parse(readFileSync(new URL("../.github/workflows/" + name + ".yml", import.meta.url), "utf8"));
const { jobs: { verify, wake } } = workflow("subscriber-wake");
const sha = "a".repeat(40);

test("only successful promotions signal the worker, without passing release credentials", () => {
  for (const name of ["publish", "portal-publish", "expire-published-content"]) {
    const { jobs } = workflow(name);
    const notify = jobs["notify-subscriber"];
    assert.equal(notify.uses, "./.github/workflows/subscriber-wake.yml");
    assert.deepEqual(notify.permissions, { "id-token": "write" });
    assert.equal(notify.secrets, undefined);
    if (name === "expire-published-content") {
      assert.equal(notify.needs, "expire");
      assert.equal(notify.if, "needs.expire.outputs.revision != ''");
      assert.equal(notify.with.revision, "${{ needs.expire.outputs.revision }}");
      assert.equal(jobs.expire.outputs.revision, "${{ steps.promote.outputs.revision }}");
    } else {
      assert.deepEqual(notify.needs, ["validate", "publish"]);
      assert.equal(notify.with.revision, "${{ needs.validate.outputs.sha }}");
    }
  }
  assert.equal(wake.needs, "verify");
  assert.equal(wake.if, "needs.verify.outputs.live == 'true'");
  assert.equal(wake["continue-on-error"], true);
});

test("only the exact live production marker allows the notification", () => {
  const script = verify.steps.find(s => s.id === "marker").run;
  function probe(marker) {
    return execFileSync("bash", ["-eo", "pipefail", "-c", [
      'function curl() { printf "%s" "$MARKER"; }',
      'function sleep() { :; }', script.replace(' >> "$GITHUB_OUTPUT"', ''),
    ].join("\n")], { encoding: "utf8", env: {
      PATH: process.env.PATH, MARKER: JSON.stringify(marker), REVISION: sha,
    } });
  }
  const marker = { branch: "live", version: 1, revision: sha };
  assert.match(probe(marker), /live=true/);
  for (const bad of [{ ...marker, branch: "main" }, { ...marker, revision: "b".repeat(40) }, { ...marker, version: 2 }])
    assert.doesNotMatch(probe(bad), /live=true/);
});

test("the wake job has no checkout, stored key, payload override or POST retry", () => {
  assert.deepEqual(wake.permissions, { "id-token": "write" });
  const actions = wake.steps.filter(s => s.uses);
  assert.equal(actions.length, 1);
  assert.match(actions[0].uses, /^google-github-actions\/auth@[a-f0-9]{40}$/);
  assert.equal(actions[0].with.project_id, "pcbc-production");
  assert.equal(actions[0].with.workload_identity_provider, "projects/562809889891/locations/global/workloadIdentityPools/pcbc-website-release/providers/github");
  assert.equal(actions[0].with.create_credentials_file, false);
  assert.equal(actions[0].with.service_account, undefined);
  const command = wake.steps.find(s => s.env?.FEDERATED_TOKEN).run;
  const args = execFileSync("bash", ["-e", "-c", 'function curl() { printf "%s\\n" "$@"; }\n' + command],
    { env: { FEDERATED_TOKEN: "test" }, encoding: "utf8" }).trim().split("\n");
  assert.equal(args.at(-1), "https://run.googleapis.com/v2/projects/pcbc-production/locations/us-west1/jobs/pcbc-subscriber-worker:run");
  assert.equal(args[args.indexOf("--data") + 1], "{}");
  assert.ok(!args.some(a => a.startsWith("--retry")));
});
