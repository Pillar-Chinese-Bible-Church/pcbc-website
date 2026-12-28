// Separate executable. A single fully verified image backs this hostname.
import assert from "node:assert/strict";
import { isIP } from "node:net";
import { apex,inspect,publicRobots } from "./canonical.mjs";
import { directEndpoint,deliveryPolicy } from "./review-headers.mjs";
import { documentHeaders } from "../lib/security-headers.js";
import { localSource } from "./storage.mjs";
import { website,captions } from "./reader.mjs";
import { serve } from "./server.mjs";

const headers=documentHeaders;
const formHeaders=deliveryPolicy(directEndpoint).documentHeaders;
const privateHeaders={...headers,"Cache-Control":"no-store","X-Robots-Tag":"noindex, nofollow"};
const www="https://www.pillarcbc.org";
const aliases=new Set(["https://pcbc-web-live-562809889891.web.app","https://pcbc-web-live-562809889891.firebaseapp.com"]);
const service=/^pcbc-website-live-(?:562809889891\.us-west1|[a-z0-9]+-[a-z0-9]+\.a)\.run\.app$/;

// Only choose among fixed public SEO policies. Never use forwarded values to
// grant access, construct links, or authorize a contact submission.
function requestedOrigin(url,headers) {
  if(aliases.has(url.origin)) return url.origin;
  const forwarded=headers.get("x-forwarded-host");
  if(url.origin===apex || url.origin===www)
    return !forwarded || forwarded===url.host ? url.origin : null;
  if(!service.test(url.host) || !forwarded || headers.get("x-forwarded-proto")!=="https") return null;
  const origin="https://"+forwarded;
  if(aliases.has(origin)) return origin;
  if(origin!==apex && origin!==www) return null;
  // The previously sampled Hosting path had an extra hop. This is a routing
  // check only. Fail closed on single-hop requests and ambiguous chains.
  const hops=(headers.get("x-forwarded-for")||"").split(",").map(s=>s.trim());
  if(hops.length!==2 || !hops.every(ip=>isIP(ip))) return null;
  return origin;
}

export function canonicalReader(env,clock=Date.now) {
  const {RELEASE_DIR:dir,RELEASE_ID:pin,RECAPTCHA_SITE_KEY:key}=env;
  assert.ok(dir && pin && key);
  for(const name of ["WEBSITE_BUCKET","WEBSITE_DATABASE","CONTACT_MODE","RESEND_API_KEY","LIMITER_SALT","TURNSTILE_SECRET_KEY"])
    assert.ok(!env[name],"Unexpected production reader configuration");
  const {manifest}=inspect(dir,pin,"production",key);
  const render=website({...localSource(dir),active:()=>pin},clock,{RECAPTCHA_SITE_KEY:key});
  return canonicalHandler(async()=>({manifest,render}));
}

export function canonicalHandler(resolve) {
  return async request=>{
    const url=new URL(request.url),path=url.pathname;
    const head=request.method==="HEAD";
    const unavailable=(status,extra={})=>new Response(null,{status,headers:{...privateHeaders,...extra}});
    if(!head && request.method!=="GET") return unavailable(405,{Allow:"GET, HEAD"});
    if(url.protocol!=="https:" || url.username || url.password) return unavailable(400);
    const origin=requestedOrigin(url,request.headers);
    if(!origin) return unavailable(404);
    if(origin===www)
      return new Response(null,{status:301,headers:{...headers,"Cache-Control":"no-store",Location:apex+path+url.search}});
    const publicHost=origin===apex;
    if(path==="/robots.txt"){
      const robots=publicHost?publicRobots:"User-agent: *\nDisallow: /\n";
      return new Response(head?null:robots,{headers:{...(publicHost?headers:privateHeaders),
        "Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store"}});
    }
    if(path==="/captions" || path==="/captions/") return new Response(null,{status:302,
      headers:{...(publicHost?headers:privateHeaders),"Cache-Control":"no-store",Location:captions}});
    if(path.startsWith("/api/") || path.includes("//")) return unavailable(404);
    let snapshot;
    try { snapshot=await resolve(); } catch { return unavailable(503); }
    const {manifest,render}=snapshot;
    if(path==="/assets/release.json"){
      const proof=JSON.stringify({version:1,revision:manifest.sourceSha,branch:"live"});
      return new Response(head?null:proof,{headers:{
        ...privateHeaders,...(snapshot.build?{"X-PCBC-Build":snapshot.build}:{}),"X-PCBC-Release":manifest.releaseId,"Content-Type":"application/json; charset=utf-8"}});
    }
    const response=await render(request);
    const policy = /^\/(?:en\/|zh-hant\/)?contact\/$/.test(path) ? formHeaders : headers;
    for(const [name,value] of Object.entries(policy)) response.headers.set(name,value);
    if(policy===headers)response.headers.delete("Content-Security-Policy-Report-Only");
    if(publicHost && response.status<400 && !/\/404(?:\.html)?$/.test(path))
      response.headers.delete("X-Robots-Tag");
    else response.headers.set("X-Robots-Tag","noindex, nofollow");
    return response;
  };
}

if(import.meta.main){
  const handler=canonicalReader(process.env);
  if(!process.argv.includes("--verify-only")) serve(handler);
}
