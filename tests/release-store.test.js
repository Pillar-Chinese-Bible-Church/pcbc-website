import test from "node:test";
import assert from "node:assert/strict";
import { googleStore } from "../google/release-store.mjs";

const source="a".repeat(40), pin="1".repeat(64);
const active=async()=>({fields:{releaseId:{stringValue:pin},sourceSha:{stringValue:source},
  directVersion:{integerValue:"1"}},updateTime:"previous"});
const lease={candidate:pin,check:()=>{},release:{delete:"lease"},verify:async()=>{},done:()=>{}};
const direct=candidate=>({lease:{...lease,candidate},build:pin,create:[]});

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
