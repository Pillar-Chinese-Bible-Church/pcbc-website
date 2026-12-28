import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { parse } from "yaml";
import { configHash, releaseStore, sync } from "../google/mirror-job.mjs";
import { digest, canonical } from "../google/release.mjs";

const source="a".repeat(40), pin="1".repeat(64);
const fields={releaseId:{stringValue:pin},sourceSha:{stringValue:source},
  mirrorConfig:{stringValue:configHash()}};
const active=async()=>({fields,updateTime:"previous"});
const live=async url=>url.startsWith("https://api.github.com/") ?
  Response.json({ref:"refs/heads/live",object:{sha:source,type:"commit"}}):
  Response.json({version:1,branch:"live",revision:source},{headers:{"Cache-Control":"no-store"}});

test("the verified Pages revision starts the fixed mirror before the public subscriber check",()=>{
  const {jobs:{verify,wake}}=parse(readFileSync(".github/workflows/subscriber-wake.yml","utf8"));
  assert.equal(wake.needs,"verify");
  assert.equal(wake.if,"needs.verify.outputs.requested == 'true'");
  const step=verify.steps.find(s=>s.id==="copy");
  assert.equal(step.if,undefined);
  assert.match(verify.steps[0].run,/pillarcbc\.pages\.dev/);
  assert.doesNotMatch(verify.steps[0].run,/pillarcbc\.org/);
  assert.match(wake.steps[0].run,/matches pillarcbc\.org && matches pillarcbc\.pages\.dev/);
  assert.match(wake.steps.find(s=>s.id==="notify").run,/pcbc-subscriber-worker:run/);
  const command=step.run.replace(' >> "$GITHUB_OUTPUT"', '');
  const args=execFileSync("bash",["-e","-c",'function curl() { printf "%s\\n" "$@"; }\n'+command],
    {env:{FEDERATED_TOKEN:"test"},encoding:"utf8"}).trim().split("\n");
  assert.equal(args.at(-2),"https://run.googleapis.com/v2/projects/pcbc-production/locations/us-west1/jobs/website-mirror:run");
  assert.equal(args.at(-1),"requested=true");
  assert.equal(args[args.indexOf("--data")+1],"{}");
  assert.doesNotMatch(step.run,/--retry|subscriber-worker/);
});

test("duplicate releases skip rendering, stale markers stop and configuration changes rebuild",async()=>{
  const store={active};
  assert.equal((await sync({store,request:live})).status,"unchanged");
  await assert.rejects(sync({store,request:async url=>url.includes("github")?live(url):
    Response.json({version:1,revision:"b".repeat(40),branch:"live"},{headers:{"cache-control":"no-store"}})}),/mismatch/);
  await assert.rejects(sync({store:{active:async()=>({fields:{...fields,mirrorConfig:{stringValue:"older"}}}),
    recover:async()=>{throw Error("restore retained files");}},request:live}),/restore retained/);
});

function mock(handler) {
  return releaseStore(async (url,opts)=>{
    assert.equal(opts.redirect,"error");
    if(url.startsWith("http://metadata.google.internal/"))return Response.json({access_token:"fixture",expires_in:500},
      {headers:{"metadata-flavor":"Google"}});
    assert.equal(opts.headers.Authorization,"Bearer fixture");
    return handler(url,opts);
  });
}

test("an existing object must match exactly, and cannot be overwritten",async()=>{
  let written,damage=false;
  const store=mock((url,options)=>{
    if(url.includes("websiteReleases/")) return new Response(null,{status:404});
    if(options.method==="POST"){
      assert.match(url,/ifGenerationMatch=0/);
      written=options.body;
      return new Response(null,{status:412});
    }
    return new Response(damage?"wrong":written);
  });
  await store.stage({releaseId:pin,files:{}});
  damage=true;
  await assert.rejects(store.stage({releaseId:pin,files:{}}),/file mismatch/);
});

test("history and pointer commit together with a precondition, no retry on conflict",async()=>{
  let commits=0;
  const store=mock((url,opts)=>{
    if(url.endsWith("/website/active")) return new Response(null,{status:404});
    if(url.includes("websiteReleases/")) return new Response(null,{status:404});
    assert.match(url,/databases\/pcbc-website\/documents:commit$/);
    const {writes}=JSON.parse(opts.body);
    assert.equal(writes.length,2);
    assert.equal(writes[0].currentDocument.exists,false);
    assert.equal(writes[0].update.fields.contentJson.stringValue,"{}");
    assert.equal(writes[1].currentDocument.updateTime,"previous");
    assert.equal(writes[1].update.fields.contentJson,undefined);
    assert.ok(writes[1].update.name.endsWith("/website/active"));
    commits++;
    return new Response(null,{status:409});
  });
  await assert.rejects(store.activate(await active(),{releaseId:pin,sourceSha:source},"{}"),/superseded/);
  assert.equal(commits,1);
});

test("activation preserves a distinct rollback pointer and refuses retired release history",async()=>{
  const other="2".repeat(64);
  let captured;
  const store=mock((url,opts)=>{
    if(url.endsWith("/websiteReleases/"+other)) return new Response(null,{status:404});
    if(url.endsWith(":commit")) {
      captured=JSON.parse(opts.body).writes;
      return Response.json({});
    }
    const retired=url.endsWith("/websiteReleases/"+pin);
    return Response.json({name:url.split("/v1/")[1],updateTime:"v2",
      fields:retired ? {retiredInventory:{stringValue:"retired"}} : captured[1].update.fields});
  });
  await store.activate(await active(),{releaseId:other,sourceSha:source,rendererDigest:pin,contentRevision:other},"{}");
  assert.equal(captured[1].update.fields.rollbackId.stringValue,pin);
  assert.equal(captured[0].update.fields.rollbackId,undefined);
  await assert.rejects(store.activate(await active(),{releaseId:pin,sourceSha:source},"{}"),/retired/);
});

test("previously published IDs cannot be recreated during garbage collection",async()=>{
  for (const state of ["retired","missing-object"]) {
    let writes=0;
    const store=mock((url,options)=>{
      if(options.method==="POST")writes++;
      if(url.includes("websiteReleases/"))return Response.json({name:url.split("/v1/")[1],updateTime:"t",
        fields:state==="retired"?{retiredInventory:{stringValue:"ok"}}:{}});
      return new Response(null,{status:404});
    });
    await assert.rejects(store.stage({releaseId:pin,files:{}}));
    assert.equal(writes,0);
  }
});

test("switching review form modes forces a new render even with an unchanged public source",()=>{
  const env={RECAPTCHA_SITE_KEY:"test",MIRROR_BUILD:"same"};
  const full={...env,CONTACT_MODE:"review-delivery"};
  assert.notEqual(configHash(env),configHash(full));
  assert.equal(configHash(env),configHash({...env,CONTACT_MODE:"verify-only"}));
  assert.throws(()=>configHash({...full,RECAPTCHA_SITE_KEY:""}));
  assert.throws(()=>configHash({...env,CONTACT_MODE:"production"}));
});

test("production render requires the apex origin and changes the configuration even at the same live head",async()=>{
  const review={CONTACT_MODE:"review-delivery",RECAPTCHA_SITE_KEY:"site-key",MIRROR_BUILD:"same"};
  const production={...review,CONTACT_MODE:"production",WEBSITE_ORIGIN:"https://pillarcbc.org"};
  assert.notEqual(configHash(review),configHash(production));
  assert.notEqual(configHash(production),configHash({...production,RECAPTCHA_SITE_KEY:"new-key"}));
  for(const bad of [{WEBSITE_ORIGIN:undefined},{WEBSITE_ORIGIN:"https://www.pillarcbc.org"},
    {RECAPTCHA_SITE_KEY:""},{CONTACT_MODE:"review-delivery"},{LIMITER_SALT:"fixture"}])
    assert.throws(()=>configHash({...production,...bad}));
  const store={active:async()=>({fields:{...fields,mirrorConfig:{stringValue:configHash(review)}}}),
    recover:async()=>{throw Error("production rebuild");}};
  await assert.rejects(sync({env:production,store,request:live}),/production rebuild/);
});

test("a review mirror cannot downgrade an active production release",async()=>{
  const {mkdir,writeFile}=await import("node:fs/promises");
  const store={active,async recover(_,dir){
    await mkdir(dir+"/files/contact",{recursive:true});
    await writeFile(dir+"/files/contact/index.html",'<form data-contact-mode="production"></form>');
  }};
  await assert.rejects(sync({env:{CONTACT_MODE:"review-delivery",RECAPTCHA_SITE_KEY:"review"},store,request:live}),
    /Review job cannot replace/);
});
