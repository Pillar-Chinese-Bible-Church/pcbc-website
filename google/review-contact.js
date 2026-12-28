// Google contact page. No server credentials, token persistence or automatic retries.
(function () {
  "use strict";
  const form = document.getElementById("contact-form");
  if (!form) return;
  const ui = form.dataset;
  const key = ui.recaptchaSiteKey;
  const button = form.querySelector("[type=submit]");
  let label = button.textContent;
  const mode=ui.contactMode;
  const review=window.location.origin==="https://pcbc-web-review-562809889891.web.app";
  const verifyOnly=review && mode==="verify-only";
  const direct=(review && mode==="review-delivery") ||
    (window.location.origin==="https://pillarcbc.org" && mode==="production");
  let noticeShown=false;
  const sample={
    en:["Test spam protection","Review only. Use sample details. No message will be sent.","Verification passed. No message was sent."],
    "zh-Hans":["测试安全验证","仅供测试，请填写示例资料。不会发送留言。","验证成功。未发送留言。"],
    "zh-Hant":["測試安全驗證","僅供測試，請填寫範例資料。不會傳送留言。","驗證成功。未傳送留言。"],
  }[ui.language];
  const retry = document.getElementById("contact-retry");
  const status = document.getElementById("contact-status");
  const message = document.getElementById("contact-message");
  const count = document.getElementById("message-count");
  const topic = document.getElementById("contact-topic");
  const query = new URLSearchParams(window.location.search);
  const regarding = (query.get("regarding") || "").slice(0,160);
  const language = { "zh-Hans":"zh-CN", "zh-Hant":"zh-TW", en:"en" }[ui.language];
  let state = "disabled", script;
  const endpoint = direct
    ? "https://pcbc-website-form-562809889891.us-west1.run.app/api/contact"
    : "/api/contact";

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
    if ((!verifyOnly && !direct) || !language || !key || form.getAttribute("action")!=="/api/contact") {
      show("disabled",ui.unavailable,true);
      return;
    }
    show("loading",ui.loading);
    try {
      const response=await fetch(endpoint,{ headers:{Accept:"application/json"}, cache:"no-store",
        credentials:"omit", redirect:"error", signal:AbortSignal.timeout(10000) });
      if (response.status!==200) throw new Error();
      const config=await response.json();
      if (config.code!=="ready" || config.siteKey!==key ||
          config.mode!==mode) throw new Error();
      if(verifyOnly && !noticeShown) {
        noticeShown=true;
        label=sample[0];
        const notice=document.createElement("strong");
        notice.textContent=sample[1];
        form.prepend(notice);
      }
    } catch {
      show("retry",ui.unavailable,true);
      return;
    }
    try {
      await loadVerification();
      show("ready",ui.verification);
    } catch {
      script?.remove();
      show("retry",ui.verificationRetry,true);
    }
  }
  retry.addEventListener("click",initialize);
  form.addEventListener("submit",async event=>{
    event.preventDefault();
    if (state!=="ready" || !form.reportValidity()) return;
    const values=verifyOnly ? null : new FormData(form);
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
        body:JSON.stringify(verifyOnly ? {token} : { name:values.get("name"), email:values.get("email"), topic:values.get("topic"),
          message:values.get("message"), website:values.get("website"), regarding, language:ui.language, token }) });
      const result=await response.json();
      if(verifyOnly && response.ok && result.code==="verified") {
        show("sent",sample[2]);
      } else if (!verifyOnly && response.ok && result.code==="accepted") {
        form.reset();
        syncLanguageLinks();
        count.textContent="0 / 4,000";
        show("ready",ui.success);
      } else if (result.code==="verification_failed") show("retry",ui.verificationRetry,true);
      else if (result.code==="rate_limited") show("ready",ui.rateLimited,true);
      else show("ready",ui.error,true);
    } catch { show("ready",ui.error,true); }
    status.focus();
  });
  initialize();
})();
