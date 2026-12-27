// Read-only decode of the byte differences from the image report.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { live,review,pin,hash,probe,verify } from "./paired.mjs";
import { setTimeout as delay } from "node:timers/promises";
const input=JSON.parse(readFileSync(".cache/images.json"));
const manifest=JSON.parse(readFileSync(".cache/benchmark/manifest.json"));
assert.equal(input.pin,pin);
assert.equal(manifest.releaseId,pin);
const decode=buf=>sharp(buf,{limitInputPixels:30000000}).ensureAlpha().raw().toBuffer({resolveWithObject:true});
const records=[];
await verify(true);
for(const {path,match} of input.rows){
  if(match==="exact")continue;
  assert.match(path,/^\/(?:images|img)\/[a-zA-Z0-9_/-]+\.(?:jpg|jpeg|webp|png)$/);
  const read=async host=>{
    const {body,meta}=await probe(host,path,"identity");
    assert.equal(meta.status,200);
    if(host===review)assert.equal(hash(body),manifest.files[path.slice(1)].sha256);
    await delay(600);
    return decode(body);
  };
  const a=await read(live), b=await read(review);
  for(const key of ["width","height","channels"])assert.equal(a.info[key],b.info[key]);
  let max=0,total=0,over=0;
  for(let i=0;i<a.data.length;i+=4){
    let dist=0;
    for(let j=0;j<4;j++){
      const delta=Math.abs(a.data[i+j]-b.data[i+j]);
      total+=delta;dist=Math.max(dist,delta);
    }
    if(dist>15)over++;
    max=Math.max(max,dist);
  }
  records.push({path,max,mean:total/a.data.length,over15:over,pixels:a.data.length/4});
}
await verify(true);
console.log(JSON.stringify(records));
