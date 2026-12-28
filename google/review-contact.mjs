// Transform only the private staged mirror output. Keep the upstream website
// and previously approved release directories unchanged.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest, canonical, verifyManifest } from "./release.mjs";
import { contactPolicy, documentHeaders, deliveryPolicy } from "./review-headers.mjs";
import { formOrigin } from "./form-ingress.mjs";

const locales = [
  ["","zh-Hans","提交留言时，Google reCAPTCHA 会自动进行安全验证。"],
  ["zh-hant/","zh-Hant","提交留言時，Google reCAPTCHA 會自動進行安全驗證。"],
  ["en/","en","Google reCAPTCHA checks your submission for spam when you send your message."],
];

export function reviewContact(output, release, key) {
  return renderContact(output,release,key,"verify-only",{contactPolicy,documentHeaders});
}

export function reviewDeliveryContact(output, release, key) {
  return renderContact(output,release,key,"review-delivery",deliveryPolicy(formOrigin));
}

// Canonical delivery remains separate. The review mirror cannot select it.
export function productionContact(output, release, key) {
  return renderContact(output,release,key,"production",deliveryPolicy(formOrigin));
}

function fingerprint(renderer,mode,documentHeaders,script,key) {
  return digest(canonical({renderer,mode,documentHeaders,
    adapter:digest(readFileSync(new URL(import.meta.url))),script:digest(script),publicSiteKey:key}));
}

export function productionFingerprint(renderer,key) {
  return fingerprint(renderer,"production",deliveryPolicy(formOrigin).documentHeaders,
    readFileSync(new URL("review-contact.js",import.meta.url)),key);
}

function renderContact(output,release,key,mode,{contactPolicy,documentHeaders}) {
  assert.ok(typeof key==="string" && /^[A-Za-z0-9_-]{1,128}$/.test(key),"Invalid public reCAPTCHA site key");
  const path=join(output,"manifest.json");
  const {releaseId,...body}=verifyManifest(JSON.parse(readFileSync(path)),release);
  const script=readFileSync(new URL("review-contact.js",import.meta.url));
  const asset=digest(script).slice(0,16);
  const write=(name,bytes)=>{
    const file=join(output,"files",name);
    assert.equal(digest(readFileSync(file)),body.files[name].sha256);
    writeFileSync(file,bytes);
    body.files[name]={size:bytes.length,sha256:digest(bytes)};
  };
  for (const [prefix,lang,notice] of locales) {
    const name=prefix+"contact/index.html";
    const input=readFileSync(join(output,"files",name),"utf8");
    function once(pattern,replacement) {
      assert.equal(html.match(pattern)?.length,1,"Review contact markup drift");
      html=html.replace(pattern,replacement);
    }
    let html=input;
    assert.ok(html.includes('action="/api/contact" data-language="'+lang+'"'));
    once(/<meta charset="utf-8">/g,'$&\n<meta http-equiv="Content-Security-Policy" content="'+contactPolicy+'">');
    once(/<link rel="preconnect" href="https:\/\/challenges\.cloudflare\.com">/g,"");
    once(/data-verification="[^"]*"/g,'data-contact-mode="'+mode+'" data-recaptcha-site-key="'+key+'" data-verification="'+notice+'"');
    once(/<div id="contact-verification"><\/div>/g,"");
    once(/\/assets\/contact\.js\?v=[a-f0-9]{16}/g,"/assets/contact.js?v="+asset);
    assert.doesNotMatch(html,/challenges\.cloudflare\.com|turnstile|Cloudflare/i);
    write(name,Buffer.from(html));
  }
  write("assets/contact.js",script);
  body.rendererDigest=fingerprint(body.rendererDigest,mode,documentHeaders,script,key);
  const next=digest(canonical(body));
  assert.notEqual(releaseId,next);
  writeFileSync(path,canonical({...body,releaseId:next}));
  return next;
}
