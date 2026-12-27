// Offline lab only. Intercept every page request before the first navigation.
// There is no route.continue(), real Google script, real form endpoint or email.
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deliveryPolicy } from "../review-headers.mjs";
import { formOrigin } from "../form-ingress.mjs";
import { digest, verifyManifest } from "../release.mjs";

const [dir,pin] = process.argv.slice(2);
const manifest=verifyManifest(JSON.parse(readFileSync(join(dir,"manifest.json"))),pin);
// The script requires the canonical origin. Keep the context offline even if
// the interceptor fails, and fulfill all fixtures from the pinned directory.
const origin="https://pillarcbc.org";
const {documentHeaders}=deliveryPolicy(formOrigin);
const fixture="public-fixture-score-key";
const browser=await chromium.launch({headless:true,...(existsSync("/Applications/Microsoft Edge.app") ? {channel:"msedge"}:{}),
  args:["--disable-background-networking","--disable-component-update","--disable-sync","--no-first-run"]});
try {
  for (const [prefix,lang,hl] of [["","zh-Hans","zh-CN"],["/en","en","en"],["/zh-hant","zh-Hant","zh-TW"]]) {
    const context=await browser.newContext({offline:true,serviceWorkers:"block",locale:hl==="en"?"en-US":hl});
    const page=await context.newPage();
    const posts=[], external=[], errors=[];
    let ready=false, scripts=0;
    page.on("pageerror",error=>errors.push(error.name));
    await context.route("**/*",async route=>{
      const req=route.request(), url=new URL(req.url());
      if (url.origin===formOrigin && url.pathname==="/api/contact") {
        const headers={"Access-Control-Allow-Origin":origin,"Access-Control-Allow-Headers":"Content-Type","Access-Control-Allow-Methods":"POST"};
        if(req.method()==="OPTIONS") return route.fulfill({status:204,headers});
        if (req.method()==="GET") return ready
          ? route.fulfill({headers,status:200,json:{code:"ready",siteKey:fixture,mode:"production"}})
          : route.fulfill({headers,status:503,json:{code:"unavailable"}});
        assert.equal(req.method(),"POST");
        posts.push(req.postDataJSON());
        if (posts.length===1) return route.fulfill({headers,status:403,json:{code:"verification_failed"}});
        if (posts.length===2) return route.fulfill({headers,status:429,json:{code:"rate_limited"}});
        if (posts.length===3) return route.abort("timedout");
        return route.fulfill({headers,status:200,json:{code:"accepted"}});
      }
      if (url.origin===origin) {
        const name=url.pathname.slice(1)+(url.pathname.endsWith("/")?"index.html":"");
        if (!Object.hasOwn(manifest.files,name)) return route.abort();
        const bytes=readFileSync(join(dir,"files",name));
        assert.equal(digest(bytes),manifest.files[name].sha256);
        return route.fulfill({body:bytes,headers:documentHeaders,contentType:name.endsWith(".html")?"text/html; charset=utf-8":
          name.endsWith(".js")?"application/javascript":name.endsWith(".css")?"text/css":"image/png"});
      }
      if (url.href==="https://www.google.com/recaptcha/enterprise.js?render="+fixture+"&hl="+hl) {
        scripts++;
        return route.fulfill({contentType:"application/javascript",body:`
          window.calls=[];
          window.grecaptcha={enterprise:{ready:fn=>fn(),execute:async(key,options)=>{
            window.calls.push([key,options.action]);
            if (window.calls.length===1) return "";
            return "test-"+window.calls.length;
          }}};
        `});
      }
      external.push(url.hostname);
      return route.abort("blockedbyclient");
    });
    await page.goto(origin+prefix+"/contact/?topic=visit&regarding=Service");
    const send=page.locator("#contact-form [type=submit]"), retry=page.locator("#contact-retry");
    const status=page.locator("#contact-status"), msg=page.locator("#contact-message");
    const copy=await page.locator("#contact-form").evaluate(el=>({...el.dataset}));
    assert.equal(copy.recaptchaSiteKey,fixture);
    assert.equal(copy.language,lang);
    const expect=async text=>page.waitForFunction(t=>document.querySelector("#contact-status").textContent===t,text,{timeout:5000});
    await expect(copy.unavailable);
    assert.ok(await send.isDisabled() && !scripts && !posts.length);
    ready=true;
    await retry.click();
    await expect(copy.verification);
    assert.equal(scripts,1);
    await send.click();
    assert.equal(await page.evaluate(()=>window.calls.length),0);
    assert.equal(await page.locator("#contact-topic").inputValue(),"visit");
    assert.equal(await page.locator("#contact-context").textContent(),"Service");
    await page.locator("#contact-name").fill("Fixture");
    await page.locator("#contact-email").fill("fixture@example.test");
    await msg.fill("Fictional question for testing");
    await send.click();
    await expect(copy.verificationRetry);
    assert.equal(posts.length,0);
    for (const [i,expected] of [copy.verificationRetry,copy.rateLimited,copy.error,copy.success].entries()) {
      if (i<2) { await retry.click(); await expect(copy.verification); }
      assert.equal(await msg.inputValue(),"Fictional question for testing");
      await page.locator("#contact-form").evaluate(f=>{f.requestSubmit(); f.requestSubmit();});
      await expect(expected);
      assert.equal(posts.length,i+1);
      assert.equal(posts[i].token,"test-"+(i+2));
      assert.equal(posts[i].language,lang);
      assert.equal(posts[i].regarding,"Service");
      assert.deepEqual(Object.keys(posts[i]).sort(),["email","language","message","name","regarding","token","topic","website"]);
    }
    assert.ok(await send.isDisabled());
    assert.equal(await msg.inputValue(),"");
    assert.equal(await status.textContent(),copy.success);
    assert.equal(posts.length,4);
    const calls=await page.evaluate(()=>window.calls);
    assert.ok(calls.length===5 && calls.every(([key,action])=>key===fixture && action==="contact"));
    assert.ok(!external.some(host=>host.includes("cloudflare") || host.includes("turnstile")));
    assert.deepEqual(errors,[]);
    await context.close();
    console.log(lang,"passed with a local mock only");
  }
} finally { await browser.close(); }
