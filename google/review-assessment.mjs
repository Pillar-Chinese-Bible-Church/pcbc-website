// Verification-only review endpoint. No delivery client or mail credentials.
import { reviewAssessment } from "./assessment.mjs";
import { authorizedRequest } from "./credentials.mjs";
import { serve } from "./server.mjs";
const origin="https://pcbc-web-review-562809889891.web.app";
const reply=(status,code,extra={})=>Response.json({code,...extra},{status,headers:{"Cache-Control":"no-store"}});
export function verifyOnly(assessment,clock=Date.now) {
  // Global per-instance guard for a one-instance review. Never trust visitor IP headers.
  let recent=[];
  return async request=>{
    if(new URL(request.url).pathname!=="/api/contact") return reply(404,"invalid");
    if(request.method==="GET") return reply(200,"ready",{siteKey:assessment.siteKey,mode:"verify-only"});
    if(request.method!=="POST") return reply(405,"invalid");
    if(request.headers.get("Origin")!==origin) return reply(403,"forbidden");
    if(request.headers.get("content-type")!=="application/json"||!request.body) return reply(400,"invalid");
    let token;
    try {
      const reader=request.body.getReader();
      let bytes=Buffer.alloc(0);
      for(;;) {
        const {done,value}=await reader.read();
        if(done)break;
        if(bytes.length+value.length>4096){await reader.cancel();return reply(413,"invalid");}
        bytes=Buffer.concat([bytes,value]);
      }
      const data=JSON.parse(bytes);
      if(Object.keys(data).length!==1||typeof data.token!=="string"||!data.token.trim()||data.token.length>3500)
        return reply(400,"invalid");
      token=data.token;
    } catch {return reply(400,"invalid");}
    const now=clock();
    recent=recent.filter(t=>t>now-3600000);
    if(recent.length>=12||recent.filter(t=>t>now-60000).length>=5) return reply(429,"rate_limited");
    recent.push(now);
    try {
      const res=await assessment.verify(token);
      if(!res.ok)return reply(503,"unavailable");
      return (await res.json()).success===true ? reply(200,"verified") : reply(403,"verification_failed");
    }catch{return reply(503,"unavailable");}
  };
}
if(import.meta.main) serve(verifyOnly(reviewAssessment(process.env.RECAPTCHA_SITE_KEY,authorizedRequest(fetch))));
