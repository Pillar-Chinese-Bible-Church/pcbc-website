// Local generation only. No default target and no Hosting proxy to the mail endpoint.
import assert from "node:assert/strict";
import { mkdirSync,readFileSync,writeFileSync } from "node:fs";
import { join,dirname } from "node:path";
import { parseArgs } from "node:util";
import { parseHTML } from "linkedom";
import { documentHeaders } from "../lib/security-headers.js";
import { inspect,locales } from "./canonical.mjs";
import { digest } from "./release.mjs";

const target="pcbc-live";
export function canonicalHosting({site,reader,emergency}) {
  assert.equal(site,"pcbc-web-live-562809889891");
  assert.equal(reader,"pcbc-website-live");
  // Cloud Run sets the policy per route. A global policy here could either
  // block verification or grant its extra origins on unrelated pages.
  const headers={...documentHeaders};
  if(emergency) Object.assign(headers,{"Cache-Control":"no-store","X-Robots-Tag":"noindex, nofollow"});
  else delete headers["Content-Security-Policy"];
  return {target,public:"public",headers:[{source:"**",headers:Object.entries(headers).map(([key,value])=>({key,value}))}],
    rewrites:emergency?[]:[{source:"**",run:{serviceId:reader,region:"us-west1"}}]};
}

export function writeCanonicalHosting(args, key=process.env.RECAPTCHA_SITE_KEY) {
  const config=canonicalHosting(args);
  const {emergency,pin,out,site}=args;
  assert.ok(out && Boolean(emergency)===Boolean(pin));
  const snapshot=emergency?inspect(emergency,pin,"production",key).manifest:null;
  mkdirSync(out);
  const write=(name,value)=>{
    const file=join(out,name);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,value,{flag:"wx"});
  };
  if(snapshot){
    const checked=name=>{
      const bytes=readFileSync(join(emergency,"files",name));
      assert.equal(digest(bytes),snapshot.files[name].sha256);
      return bytes;
    };
    for(const [prefix] of locales){
      const {document}=parseHTML(checked(prefix+"contact/index.html").toString());
      for(const el of document.querySelectorAll("form, script, nav, [data-events-nav], [data-upcoming-events], body > header, .contact-form-section, .contact-back, [href^='/']")){
        if(el.matches("link[rel=stylesheet]")) continue;
        if(el.matches("a")) el.removeAttribute("href");
        else el.remove();
      }
      assert.ok(!document.querySelector("form,script") && document.querySelector('a[href^="mailto:"]'));
      for(const name of ["index.html","contact/index.html","404.html"]) write("public/"+prefix+name,document.toString());
    }
    write("public/assets/site.css",checked("assets/site.css"));
    write("public/robots.txt","User-agent: *\nDisallow: /\n");
  }else write("public/.gitkeep","");
  write(".firebaserc",JSON.stringify({targets:{"pcbc-production":{hosting:{[target]:[site]}}}},null,2)+"\n");
  write("firebase.json",JSON.stringify({hosting:[config]},null,2)+"\n");
}

if(import.meta.main){
  const {values}=parseArgs({options:Object.fromEntries(["site","reader","out","emergency","pin"].map(k=>[k,{type:"string"}]))});
  writeCanonicalHosting(values);
}
