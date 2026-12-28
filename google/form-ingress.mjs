import { isIP } from "node:net";

export const formOrigin="https://pcbc-website-form-562809889891.us-west1.run.app";
// Select exactly one approved website per revision. Never infer it from the request.
export function deliveryOrigin(mode) {
  if(mode==="production") return "https://pillarcbc.org";
  if(mode==="review-delivery") return "https://pcbc-web-review-562809889891.web.app";
  throw new Error("Invalid contact delivery mode");
}
const path="/api/contact";

// Direct HTTPS only. On the tested Cloud Run endpoint Google adds one hop to
// each chain, even when callers provide values. Never pick a position in a
// multi-hop chain, including one from Firebase Hosting.
export function directAddress(headers) {
  const address=headers.get("x-forwarded-for");
  if(!address || !isIP(address) || address.includes("%") ||
    headers.get("x-forwarded-proto")!=="https") return;
  for(const h of ["fastly-client-ip","x-real-ip","x-forwarded-host","x-firebase-hosting-channel","x-fah-client-ip"])
    if(headers.has(h)) return;
  const forwarded=headers.get("forwarded");
  if(!forwarded || forwarded.includes(",")) return;
  const fields=forwarded.split(";").map(part=>part.trim());
  const peers=fields.filter(part=>/^for=/i.test(part));
  if(peers.length!==1) return;
  const value=peers[0].slice(4);
  const literal=isIP(address)===6?"["+address+"]":address;
  if([address,literal,'"'+address+'"','"'+literal+'"'].includes(value)) return address;
}

export function directForm(handle, mode="production") {
  const site=deliveryOrigin(mode);
  return async request=>{
    const headers={"Cache-Control":"no-store","Vary":"Origin","X-Content-Type-Options":"nosniff"};
    const reject=()=>Response.json({code:"forbidden"},{status:403,headers});
    if(request.url!==formOrigin+path || request.headers.get("origin")!==site) return reject();
    headers["Access-Control-Allow-Origin"]=site;
    const ip=directAddress(request.headers);
    if(!ip) return reject();
    if(request.method==="OPTIONS"){
      if(request.headers.get("access-control-request-method")!=="POST" ||
          request.headers.get("access-control-request-headers")?.toLowerCase()!=="content-type") return reject();
      return new Response(null,{status:204,headers:{...headers,
        "Access-Control-Allow-Methods":"POST","Access-Control-Allow-Headers":"Content-Type"}});
    }
    if(!["GET","POST"].includes(request.method)) return reject();
    // The shared handler expects the configured site URL. Hand it only the
    // validated origin, body metadata and independently checked transport.
    const safe=new Headers({origin:site});
    for(const name of ["content-type","content-length"])
      if(request.headers.has(name)) safe.set(name,request.headers.get(name));
    const inner=new Request(site+path,{method:request.method,headers:safe,
      ...(request.body?{body:request.body,duplex:"half"}:{})});
    const result=await handle(inner,ip);
    const reply=new Headers(result.headers);
    for(const [k,v] of Object.entries(headers)) reply.set(k,v);
    return new Response(result.body,{status:result.status,headers:reply});
  };
}
