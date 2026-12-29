import test from "node:test";
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import { LeaseConflict,writerLease } from "../google/writer-lease.mjs";
import { googleStore } from "../google/release-store.mjs";

const source="a".repeat(40), pin="1".repeat(64);
const active=async()=>({fields:{releaseId:{stringValue:pin},sourceSha:{stringValue:source},
  directVersion:{integerValue:"1"}},updateTime:"previous"});
const lease={candidate:pin,check:()=>540000,remaining:()=>540000,release:{delete:"lease"},verify:async()=>{},done:()=>{}};
const direct=candidate=>({lease:{...lease,candidate},build:pin,create:[]});

// The store imports setTimeout by name. Update that binding on both install
// and cleanup, leaving AbortSignal deadlines and the lease clock independent.
function recordBackoff(t) {
  const waits = [];
  const delay = t.mock.method(timers, "setTimeout", async ms => { waits.push(ms); });
  syncBuiltinESMExports();
  t.after(() => {
    delay.mock.restore();
    syncBuiltinESMExports();
  });
  return waits;
}

function mock(handler) {
  return googleStore(async (url,opts)=>{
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
    if(url.includes("websiteReleases/")||url.includes("websiteStaging/"))return new Response(null,{status:404});
    if(url.endsWith(":commit")){
      const [write]=JSON.parse(options.body).writes;
      assert.ok(write.update.name.endsWith("websiteStaging/"+pin));
      assert.equal(write.currentDocument.exists,false);
      return Response.json({});
    }
    if(options.method==="POST"){
      assert.match(url,/ifGenerationMatch=0/);
      written=options.body;
      return new Response(null,{status:412});
    }
    return new Response(damage?"wrong":written);
  });
  await store.stage({releaseId:pin,sourceSha:source,contentRevision:pin,rendererDigest:pin,files:{}},".",lease);
  damage=true;
  await assert.rejects(store.stage({releaseId:pin,sourceSha:source,contentRevision:pin,rendererDigest:pin,files:{}},".",lease),/file mismatch/);
});

test("a timed-out staging write can finish late without overwriting or activating twice",async t=>{
  const waits=recordBackoff(t);
  const timeout=t.mock.method(AbortSignal,"timeout");
  const warn=t.mock.method(console,"warn",()=>{});
  let stored,posts=0,reads=0,checks=0;
  const store=mock((url,options)=>{
    if(url.includes("websiteReleases/")||url.includes("websiteStaging/"))return new Response(null,{status:404});
    if(url.endsWith(":commit")){
      const [write]=JSON.parse(options.body).writes;
      assert.ok(write.update.name.endsWith("websiteStaging/"+pin));
      return Response.json({});
    }
    if(options.method==="POST"){
      assert.match(url,/ifGenerationMatch=0/);
      assert.equal(timeout.mock.calls.at(-1).arguments[0],30000);
      if(++posts===1){
        stored=options.body;
        throw new DOMException("private object path","TimeoutError");
      }
      assert.equal(checks,3);
      assert.deepEqual(options.body,stored);
      return new Response(null,{status:412});
    }
    assert.equal(timeout.mock.calls.at(-1).arguments[0],5000);
    if(++reads===1)return new Response(null,{status:503});
    return new Response(stored);
  });
  await store.stage({releaseId:pin,sourceSha:source,contentRevision:pin,rendererDigest:pin,files:{}},".",
    {...lease,verify:async()=>{checks++;}});
  assert.deepEqual([posts,reads,checks],[2,2,4]);
  assert.deepEqual(waits,[250,250]);
  assert.deepEqual(warn.mock.calls.map(c=>{
    const {durationMs,sizeBytes,...details}=JSON.parse(c.arguments[0]).websiteStaging;
    assert.equal(sizeBytes,stored.length);
    assert(Number.isInteger(durationMs)&&durationMs>=0);
    return {websiteStaging:details};
  }),[
    {websiteStaging:{operation:"create",reason:"timeout",attempt:1,retry:true}},
    {websiteStaging:{operation:"read",reason:"http",status:503,attempt:1,retry:true}},
  ]);
});

test("after three lost upload replies only a matching stored object can succeed",async t=>{
  const waits=recordBackoff(t);
  const warnings=t.mock.method(console,"warn",()=>{});
  const info=t.mock.method(console,"log",()=>{});
  const bytes=Buffer.from("private bytes");
  for(const scenario of ["same","different","absent","lost lease"]){
    let posts=0,reads=0,checks=0;
    const store=mock((url,options)=>{
      if(options.method==="POST"){
        assert.match(url,/ifGenerationMatch=0/);
        posts++;
        throw new DOMException("private path","TimeoutError");
      }
      reads++;
      return scenario==="absent" ? new Response(null,{status:404}) :
        new Response(scenario==="same" ? bytes : "other");
    });
    const guarded={...lease,verify:async()=>{
      if(++checks===3 && scenario==="lost lease")throw new LeaseConflict();
    }};
    const result=store.create("private path",bytes,guarded);
    if(scenario==="same")await result;
    else await assert.rejects(result,scenario==="absent"?/Storage request failed/:
      scenario==="different"?/file mismatch/:LeaseConflict);
    assert.deepEqual([posts,reads,checks],[3,scenario==="lost lease"?0:1,3]);
    assert.deepEqual(waits.splice(0),[250,500],scenario);
  }
  const logs=warnings.mock.calls.map(c=>JSON.parse(c.arguments[0]).websiteStaging);
  const uploads=logs.filter(r=>r.operation==="create");
  assert.equal(uploads.length,12);
  for(const row of uploads){
    assert.equal(row.retry,row.attempt<3);
    assert.equal(row.sizeBytes,bytes.length);
    assert.equal(row.reason,"timeout");
  }
  assert.doesNotMatch(JSON.stringify(logs),/private/);
  assert.deepEqual(info.mock.calls.map(c=>JSON.parse(c.arguments[0]).websiteStaging),
    [{operation:"verifiedAfterFailure",sizeBytes:bytes.length}]);
});

test("a clipped timeout is logged and cannot start another upload or read",async t=>{
  const waits=recordBackoff(t);
  const timeout=t.mock.method(AbortSignal,"timeout");
  const warn=t.mock.method(console,"warn",()=>{});
  let left=4000,posts=0;
  const guarded={...lease,remaining:()=>left,check:()=>{
    if(!left)throw new LeaseConflict();
    return left;
  }};
  const store=mock((_url,opts)=>{
    assert.equal(opts.method,"POST");
    assert.equal(timeout.mock.calls.at(-1).arguments[0],left);
    posts++;
    left=posts===1?1200:0;
    throw new DOMException("upload","TimeoutError");
  });
  await assert.rejects(store.create("file",Buffer.from("x"),guarded),{name:"TimeoutError"});
  assert.equal(posts,2);
  assert.deepEqual(waits,[250]);
  const logs=warn.mock.calls.map(c=>JSON.parse(c.arguments[0]).websiteStaging);
  assert.deepEqual(logs.map(row=>[row.reason,row.retry]),[["timeout",true],["timeout",false]]);
});

test("an initial lease read that consumes the budget cannot acquire the lock",async()=>{
  let now=0,commits=0;
  const exclusive=writerLease({clock:()=>now,doc:async(_path,remaining)=>{
    assert.equal(remaining(),100);
    now=100;
    return null;
  },commit:async()=>{commits++;}});
  await assert.rejects(exclusive(pin,()=>assert.fail(),100),LeaseConflict);
  assert.equal(commits,0);
});

test("a slow successful upload logs duration and byte count without its name",async t=>{
  const info=t.mock.method(console,"log",()=>{});
  let now=0;
  t.mock.method(performance,"now",()=>now);
  const bytes=Buffer.from("private");
  const store=mock((_url,opts)=>{
    if(opts.method==="POST"){
      now+=18000;
      return new Response(null,{status:200});
    }
    return new Response(bytes);
  });
  await store.create("private",bytes,lease);
  assert.deepEqual(info.mock.calls.map(c=>JSON.parse(c.arguments[0]).websiteStaging),
    [{operation:"create",attempt:1,status:200,durationMs:18000,sizeBytes:bytes.length}]);
});

test("staging never retries a denied upload or writes again after losing its lease",async t=>{
  const waits=recordBackoff(t);
  for(const status of [403,429]){
    let writes=0;
    const store=mock((url,options)=>{
      if(url.includes("websiteReleases/")||url.includes("websiteStaging/"))return new Response(null,{status:404});
      if(url.endsWith(":commit"))return Response.json({});
      assert.equal(options.method,"POST");
      writes++;
      return new Response(null,{status});
    });
    const guarded={...lease,verify:async()=>{if(writes)throw Error("Lease lost");}};
    await assert.rejects(store.stage({releaseId:pin,sourceSha:source,contentRevision:pin,rendererDigest:pin,files:{}},".",guarded),
      status===403?/Storage request failed/:/Lease lost/);
    assert.equal(writes,1);
    assert.deepEqual(waits.splice(0),status===403?[]:[250]);
  }
});

test("history and pointer commit together with a precondition, no retry on conflict",async()=>{
  let commits=0;
  const store=mock((url,opts)=>{
    if(url.endsWith("/website/active")) return new Response(null,{status:404});
    if(url.includes("websiteReleases/")||url.includes("websiteStaging/"))return new Response(null,{status:404});
    assert.match(url,/databases\/pcbc-website\/documents:commit$/);
    const {writes}=JSON.parse(opts.body);
    assert.equal(writes.length,3);
    assert.deepEqual(writes[1],lease.release);
    assert.equal(writes[0].currentDocument.exists,false);
    assert.equal(writes[0].update.fields.contentJson.stringValue,"{}");
    assert.equal(writes[2].currentDocument.updateTime,"previous");
    assert.equal(writes[2].update.fields.contentJson,undefined);
    assert.ok(writes[2].update.name.endsWith("/website/active"));
    commits++;
    return new Response(null,{status:409});
  });
  await assert.rejects(store.activate(await active(),{releaseId:pin,sourceSha:source},"{}",direct(pin)),/superseded/);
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
      fields:retired ? {retiredInventory:{stringValue:"retired"}} : captured[2].update.fields});
  });
  await store.activate(await active(),{releaseId:other,sourceSha:source,rendererDigest:pin,contentRevision:other},"{}",direct(other));
  assert.equal(captured[2].update.fields.rollbackId.stringValue,pin);
  assert.equal(captured[0].update.fields.rollbackId,undefined);
  await assert.rejects(store.activate(await active(),{releaseId:pin,sourceSha:source},"{}",direct(pin)),/retired/);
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
    await assert.rejects(store.stage({releaseId:pin,sourceSha:source,contentRevision:pin,rendererDigest:pin,files:{}},".",lease));
    assert.equal(writes,0);
  }
});
