import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import { parseHTML } from "linkedom";

const script=readFileSync("src/assets/contact.js","utf8");
async function page({initial="ready",result="accepted",legacy=false}={}) {
  const {document,window:{Event}}=parseHTML(`<html><head></head><body>
    <form id="contact-form" data-language="en" action="/api/contact" data-contact-mode="production"
      data-recaptcha-site-key="test-key" data-loading="Loading" data-verification="Ready"
      data-unavailable="Unavailable" data-verification-retry="Retry" data-success="Success"
      data-error="Error" data-rate-limited="Wait">
      <select id="contact-topic"><option selected value="visit">Visit</option></select>
      <textarea id="contact-message">Sunday visit question</textarea><span id="message-count"></span>
      <p id="contact-status"></p><button type="submit" disabled>Send</button>
      <button id="contact-retry" hidden>Retry</button>
      ${legacy?"":'<button id="contact-another" hidden>Send another</button>'}
    </form></body></html>`);
  const get=id=>document.getElementById("contact-"+id);
  const form=get("form"),message=get("message"),retry=get("retry"),status=get("status");
  const tokens=[],timers=new Set();
  const window={location:{origin:"https://pillarcbc.org",search:""},
    setTimeout(fn){timers.add(fn);return fn;},clearTimeout(fn){timers.delete(fn);}};
  const enable=()=>{window.grecaptcha={enterprise:{ready:fn=>fn(),execute:async()=>"token-"+tokens.length}};};
  if(initial!=="timeout")enable();
  form.reportValidity=()=>true;
  form.reset=()=>{message.value="";};
  runInNewContext(script,{window,document,URLSearchParams,URL,AbortSignal,
    FormData:class{get(k){return k==="message"?message.value:"example";}},
    fetch:async(_,opts)=>{
      if(opts.method==="POST"){
        tokens.push(JSON.parse(opts.body).token);
        if(result==="timeout")throw Error("time out");
        return Response.json({code:result},{status:result==="accepted"?200:503});
      }
      if(initial==="failure"){initial="ready";return new Response(null,{status:503});}
      return Response.json({code:"ready",mode:"production",siteKey:"test-key"});
    }});
  await setImmediate();
  return {button:form.querySelector("[type=submit]"),retry,message,tokens,status,
    submit:()=>form.dispatchEvent(new Event("submit",{cancelable:true})),
    expire:async()=>{for(const fn of timers)fn();await setImmediate();},
    restart:async()=>{enable();retry.click();await setImmediate();}};
}

test("verification readiness errors and script timeouts offer a manual retry without losing edits",async()=>{
  for(const initial of ["failure","timeout"]){
    const ui=await page({initial});
    if(initial==="timeout")await ui.expire();
    assert.ok(!ui.retry.hidden && ui.button.disabled);
    ui.submit();await setImmediate();
    assert.deepEqual(ui.tokens,[]);
    await ui.restart();
    assert.ok(ui.retry.hidden && !ui.button.disabled);
    assert.equal(ui.message.value,"Sunday visit question");
  }
});

test("a duplicate click never repeats delivery, including with the previous form markup",async()=>{
  for(const legacy of [false,true]){
    const ui=await page({legacy});
    ui.submit();ui.submit();
    await setImmediate();
    assert.equal(ui.status.textContent,"Success");
    assert.equal(ui.message.value,"");
    assert.deepEqual(ui.tokens,["token-0"]);
    assert.equal(ui.button.hidden,!legacy);
  }
});

test("uncertain delivery and rejected tokens preserve fields and never trigger automatic replay",async()=>{
  for(const result of ["send_failed","timeout","unavailable","verification_failed","verification_unavailable","rate_limited"]){
    const ui=await page({result});
    ui.submit();await setImmediate();
    assert.deepEqual(ui.tokens,["token-0"]);
    assert.equal(ui.message.value,"Sunday visit question");
    if(result==="verification_failed" || result==="verification_unavailable"){
      // A cached template has only the existing localized retry text.
      assert.equal(ui.status.textContent,"Retry");
      assert.ok(!ui.retry.hidden && ui.button.disabled);
      await ui.restart();
    }
    if(["send_failed","timeout","unavailable"].includes(result)) assert.equal(ui.status.textContent,"Error");
    assert.ok(!ui.button.disabled);
    assert.deepEqual(ui.tokens,["token-0"]);
    ui.submit();await setImmediate();
    assert.deepEqual(ui.tokens,["token-0","token-1"]);
  }
});
