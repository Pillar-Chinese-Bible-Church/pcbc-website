// Google contact page. No server credentials, token persistence or automatic retries.
(function () {
  "use strict";
  const form = document.getElementById("contact-form");
  if (!form) return;
  const ui = form.dataset;
  const key = ui.recaptchaSiteKey;
  const button = form.querySelector("[type=submit]");
  const label = button.textContent;
  const mode=ui.contactMode;
  const direct=window.location.origin==="https://pillarcbc.org" && mode==="production";
  const another=document.getElementById("contact-another");
  const retry = document.getElementById("contact-retry");
  const status = document.getElementById("contact-status");
  const message = document.getElementById("contact-message");
  const count = document.getElementById("message-count");
  const topic = document.getElementById("contact-topic");
  const query = new URLSearchParams(window.location.search);
  const regarding = (query.get("regarding") || "").slice(0,160);
  const language = { "zh-Hans":"zh-CN", "zh-Hant":"zh-TW", en:"en" }[ui.language];
  let state = "disabled", script;
  const endpoint = "https://pcbc-website-form-562809889891.us-west1.run.app/api/contact";
  message.addEventListener("input",()=>{
    count.textContent = message.value.length.toLocaleString("en-US")+" / 4,000";
  });
  if (Array.from(topic.options).some(item=>item.value===query.get("topic"))) topic.value=query.get("topic");
  if (regarding) {
    document.getElementById("contact-context").textContent=regarding;
    document.querySelector(".contact-context").hidden=false;
  }
  function syncLanguageLinks() {
    document.querySelectorAll("[data-lang]").forEach(link=>{
      const url=new URL(link.href);
      if (topic.value) url.searchParams.set("topic",topic.value);
      else url.searchParams.delete("topic");
      if (regarding) url.searchParams.set("regarding",regarding);
      link.href=url.href;
    });
  }
  topic.addEventListener("change",syncLanguageLinks);
  syncLanguageLinks();

  // Only lock fields that were editable when this submission started. FormData
  // must be captured first because disabled controls are omitted by browsers.
  let locked=[];
  function lockFields(sending) {
    if (sending) {
      locked=Array.from(form.querySelectorAll("input, textarea, select")).filter(field=>!field.disabled);
      for (const field of locked) field.disabled=true;
    } else {
      for (const field of locked) field.disabled=false;
      locked=[];
    }
  }

  function show(next,text,error=false) {
    state=next;
    lockFields(next==="sending");
    button.disabled=next!=="ready";
    button.hidden=next==="sent";
    if(another) another.hidden=next!=="sent";
    button.textContent=next==="sending" ? ui.sending : label;
    retry.hidden=next!=="retry";
    status.textContent=text;
    status.classList.toggle("contact-status-error",error);
    if (next==="sending") form.setAttribute("aria-busy","true");
    else form.removeAttribute("aria-busy");
  }
  async function bounded(promise) {
    let timer;
    try {
      return await Promise.race([promise,new Promise((_,reject)=>{
        timer=window.setTimeout(()=>reject(new Error("Verification timeout")),15000);
      })]);
    } finally { window.clearTimeout(timer); }
  }
  async function loadVerification() {
    if (!window.grecaptcha?.enterprise) {
      script=document.createElement("script");
      script.async=true;
      script.src="https://www.google.com/recaptcha/enterprise.js?render="+encodeURIComponent(key)+"&hl="+language;
      await bounded(new Promise((resolve,reject)=>{
        script.onload=resolve;
        script.onerror=reject;
        document.head.appendChild(script);
      }));
    }
    await bounded(new Promise(resolve=>window.grecaptcha.enterprise.ready(resolve)));
  }
  async function initialize() {
    if (state!=="disabled" && state!=="retry") return;
    if (!direct || !language || !key || form.getAttribute("action")!=="/api/contact") {
      show("disabled",ui.unavailable,true);
      return;
    }
    const retrying=state==="retry";
    // Hiding Retry can drop focus to the page. Never interrupt an edit that
    // started while verification was loading, especially before an Enter key.
    function restoreFocus() {
      if (retrying && (document.activeElement===document.body || document.activeElement===retry))
        (state==="ready"?button:retry).focus();
    }
    show("loading",ui.loading);
    try {
      const response=await fetch(endpoint,{ headers:{Accept:"application/json"}, cache:"no-store",
        credentials:"omit", redirect:"error", signal:AbortSignal.timeout(10000) });
      if (response.status!==200) throw new Error();
      const config=await response.json();
      if (config.code!=="ready" || config.siteKey!==key ||
          config.mode!==mode) throw new Error();
    } catch {
      show("retry",ui.unavailable,true);
      restoreFocus();
      return;
    }
    try {
      await loadVerification();
      show("ready",ui.verification);
    } catch {
      script?.remove();
      show("retry",ui.verificationRetry,true);
    }
    restoreFocus();
  }
  retry.addEventListener("click",initialize);
  another?.addEventListener("click",()=>{
    if (state!=="sent") return;
    show("ready",ui.verification);
    document.getElementById("contact-name").focus();
  });
  // One error at a time. Keep the message-length hint attached during recovery.
  let invalidField;
  function clearInvalid() {
    if (!invalidField) return;
    invalidField.removeAttribute("aria-invalid");
    if (invalidField===message) message.setAttribute("aria-describedby","message-hint");
    else invalidField.removeAttribute("aria-describedby");
    invalidField=null;
    show("ready",ui.verification);
  }
  function invalid(name) {
    const field=["name","email","topic","message"].includes(name) && document.getElementById("contact-"+name);
    show("ready",field?.dataset?.invalid || ui.invalid || ui.error,true);
    if (!field) return status.focus();
    invalidField=field;
    field.setAttribute("aria-invalid","true");
    field.setAttribute("aria-describedby",field===message ? "message-hint contact-status" : "contact-status");
    field.focus();
  }
  form.addEventListener("input",event=>{ if(event.target===invalidField) clearInvalid(); });
  // Starting a new message by typing should also restore the ordinary button.
  form.addEventListener("input",()=>{if(state==="sent")show("ready",ui.verification);});
  form.addEventListener("submit",async event=>{
    event.preventDefault();
    if (state!=="ready" || !form.reportValidity()) return;
    clearInvalid();
    const values=new FormData(form);
    if (!values.get("name")?.trim()) return invalid("name");
    if (values.get("message")?.trim().length<10) return invalid("message");
    show("sending",ui.sending);
    let token;
    try {
      token=await bounded(window.grecaptcha.enterprise.execute(key,{action:"contact"}));
      if (typeof token!=="string" || !token.trim()) throw new Error();
    } catch {
      show("retry",ui.verificationRetry,true);
      status.focus();
      return;
    }
    try {
      // Never reuse this token, including after rate limits or ambiguous replies.
      const response=await fetch(endpoint,{ method:"POST", redirect:"error", credentials:"omit", cache:"no-store",
        headers:{ "Content-Type":"application/json",Accept:"application/json" }, signal:AbortSignal.timeout(30000),
        body:JSON.stringify({ name:values.get("name"), email:values.get("email"), topic:values.get("topic"),
          message:values.get("message"), website:values.get("website"), regarding, language:ui.language, token }) });
      const result=await response.json();
      if (response.ok && result.code==="accepted") {
        form.reset();
        syncLanguageLinks();
        count.textContent="0 / 4,000";
        // A previously served form may fetch this script during activation.
        show(another ? "sent" : "ready",ui.success);
      } else if (response.status===400 && result.code==="invalid") return invalid(result.field);
      else if (response.status===503 && result.code==="verification_unavailable") {
        show("retry",ui.verificationUnavailable || ui.verificationRetry,true);
        retry.focus();
        return;
      } else if (result.code==="verification_failed") show("retry",ui.verificationRetry,true);
      else if (result.code==="rate_limited") show("ready",ui.rateLimited,true);
      else show("ready",ui.error,true);
    } catch { show("ready",ui.error,true); }
    status.focus();
  });
  initialize();
})();
