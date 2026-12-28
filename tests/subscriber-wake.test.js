import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  assert.equal(wake.if, "needs.verify.outputs.requested == 'true'");
  assert.equal(verify.outputs.requested, "${{ steps.copy.outputs.requested }}");
  assert.equal(wake.steps.find(s => s.id === "notify")["continue-on-error"], true);
});

const staged = { branch: "live", version: 1, revision: sha };
const stale = { ...staged, revision: "b".repeat(40) };
function probe(job, pages, publicMarker, revision=sha, google=revision, http=200) {
  const script = job.steps[0].run;
  const stub = [
    'function curl() {',
    '  case "${!#}" in',
    '    https://pillarcbc.pages.dev/assets/release.json?check=*) printf "%s" "$PAGES" ;;',
    '    https://pillarcbc.org/assets/release.json?check=*) printf "%s" "$PUBLIC" ;;',
    '    https://pcbc-web-review-562809889891.web.app/assets/release.json?check=*) printf "%s" "$GOOGLE" ;;',
    '    *) return 99 ;;',
    '  esac',
    '  printf "\\n%s" "$HTTP"',
    '}',
    'function sleep() { :; }',
  ].join("\n");
  return spawnSync("bash", ["-eo","pipefail","-c", stub+"\n"+script], {encoding:"utf8",env:{
    PATH:process.env.PATH, GOOGLE:JSON.stringify({version:2,sourceSha:google,releaseId:"e".repeat(64)}),HTTP:String(http), PAGES:JSON.stringify(pages), PUBLIC:JSON.stringify(publicMarker), REVISION:revision
  }}).status;
}

test("only Pages gates the copy, then both sites gate the wake", () => {
  assert.equal(probe(verify,staged,stale),0);
  assert.equal(probe(wake,staged,staged),0);
  assert.equal(probe(wake,staged,staged,sha,stale.revision),1);
  for (const bad of [stale,{...staged,version:2},{...staged,branch:"main"},{}]) {
    assert.equal(probe(verify,bad,staged),1);
    assert.equal(probe(wake,bad,staged),1);
    assert.equal(probe(wake,staged,bad),1);
  }
  for (const job of [verify,wake]) {
    assert.equal(probe(job,staged,staged,"invalid"),1);
    assert.equal(probe(job,staged,staged,sha,sha,302),1);
    assert.equal(job.steps[0].env.REVISION,"${{ inputs.revision }}");
    assert.equal(job.steps[0]["continue-on-error"],undefined);
  }
});

test("both promotions survive two successive releases and a delayed copy without waking on a stale revision",()=>{
  for (const [prior,next] of [[stale,staged],[staged,stale]]) {
    assert.equal(probe(verify,next,prior,next.revision),0);
    assert.equal(probe(wake,next,prior,next.revision),1);
    assert.equal(probe(wake,next,next,next.revision),0);
  }
});

for(const [job,target] of [[verify,"website-mirror"],[wake,"pcbc-subscriber-worker"]]) {
  test(target+" uses one no-override POST, with no checkout, stored key or retries", () => {
    assert.deepEqual(job.permissions, { "id-token": "write" });
    const actions = job.steps.filter(s => s.uses);
    assert.equal(actions.length,1);
    assert.match(actions[0].uses,/^google-github-actions\/auth@[a-f0-9]{40}$/);
    assert.equal(actions[0].with.project_id,"pcbc-production");
    assert.equal(actions[0].with.workload_identity_provider,"projects/562809889891/locations/global/workloadIdentityPools/pcbc-website-release/providers/github");
    assert.equal(actions[0].with.create_credentials_file,false);
    assert.equal(actions[0].with.export_environment_variables,false);
    assert.equal(actions[0].with.service_account,undefined);
    const posts = job.steps.filter(s => s.env?.FEDERATED_TOKEN);
    assert.equal(posts.length,1);
    assert.equal(posts[0].if,undefined);
    assert.equal(job.steps[1],actions[0]);
    assert.equal(job.steps[2],posts[0]);
    const command = posts[0].run.replace(' >> "$GITHUB_OUTPUT"', '');
    const run = code => spawnSync("bash",["-eo","pipefail","-c","function curl() { "+code+"; }\n"+command],
      {env:{PATH:process.env.PATH,FEDERATED_TOKEN:"test",GITHUB_OUTPUT:"/dev/stdout"},encoding:"utf8"});
    const result=run('printf "%s\\n" "$@"');
    assert.equal(result.status,0);
    const args=result.stdout.trim().split("\n");
    assert.deepEqual(args.filter(s=>s.startsWith("https://")),["https://run.googleapis.com/v2/projects/pcbc-production/locations/us-west1/jobs/"+target+":run"]);
    assert.equal(args[args.indexOf("--data")+1],"{}");
    assert.ok(!args.some(a=>a.startsWith("--retry")));
    assert.equal(args.includes("requested=true"),job===verify);
    const failure=run("return 7");
    assert.equal(failure.status,7);
    assert.doesNotMatch(failure.stdout,/requested=true/);
  });
}
