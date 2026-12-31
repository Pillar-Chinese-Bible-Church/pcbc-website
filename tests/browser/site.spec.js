import { stat } from "node:fs/promises";
import { readYaml } from "../../lib/content.js";
import { weeklySchedule } from "../../lib/gatherings.js";
import { locales } from "../../lib/locales.js";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { documentHeaders, deliveryPolicy, directEndpoint } from "../../lib/security-headers.js";

const origin = "https://church.test";
const output = path.resolve("_site");

test.beforeEach(async ({ page }) => {
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const pathname = url.pathname.endsWith("/") ? url.pathname + "index.html" : url.pathname;
    const file = path.join(output, pathname);
    if ((await stat(file).catch(() => null))?.isFile()) {
      return route.fulfill({ path: file, headers: documentHeaders });
    }
    const prefix = ["/en/", "/zh-hant/"].find(locale => pathname.startsWith(locale)) || "/";
    return route.fulfill({ status: 404, path: path.join(output, prefix, "404.html"), headers: documentHeaders });
  });
});

test("the homepage and footer follow the Git weekly schedule in all languages", async ({ page }) => {
  const { week, life } = readYaml("src/_data/homepage.yml");
  for (const { prefix, code: locale, field } of locales) {
    await page.goto(origin + prefix + "/" + (prefix ? "" : "?lang=zh-Hans"));
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    const days = weeklySchedule(week.gatherings, locale);
    await expect(page.locator(".week-day h3")).toHaveText(days.map(day => day.label));
    for (const day of days) {
      for (const slot of day.slots) {
        const meeting = page.locator(".week-day").filter({ hasText: day.label })
          .locator('.week-slot').filter({ has: page.locator('time[datetime="' + slot.time + '"]') });
        await expect(meeting.locator("time")).toHaveText(slot.label);
        const names = await meeting.locator("h4").allTextContents();
        expect(names).toHaveLength(slot.gatherings.length);
        // Traditional Chinese may be generated when an explicit translation is absent.
        for (const [i, gathering] of slot.gatherings.entries()) {
          if (gathering.name[field]) expect(names[i]).toBe(gathering.name[field]);
        }
        for (const name of names) {
          const suffix = locale === "en" ? ": " + day.label + ", " : "：" + day.label + " ";
          await expect(page.locator("footer")).toContainText(name + suffix + slot.label);
        }
      }
    }
    if (locale === "en") await expect(page.locator("#church-life .row p")).toHaveText(life.rows.map(row => row.text.en));
  }
});

test("mobile navigation, photo dialog, focus, and language switching", async ({ page }) => {
  await page.goto(origin + "/en/");
  const menu = page.locator("#menuBtn");
  await menu.click();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveAttribute("aria-expanded", "false");

  const photo = page.locator(".photo-open").first();
  await photo.click();
  await expect(page.locator("#photo-viewer")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(photo).toBeFocused();

  await menu.click();
  await page.locator('#nav [data-lang="zh-Hant"]').click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant");
  await expect(page).toHaveURL(origin + "/zh-hant/");
});

test("a shared link defaults to Simplified Chinese and remembers a manual switch", async ({ page }) => {
  const shared = origin + "/about/?from=qr#main";
  await page.goto(shared);
  await expect(page).toHaveURL(shared);
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hans");
  await page.locator("#menuBtn").click();
  await page.locator('#nav [data-lang="en"]').click();
  await expect(page).toHaveURL(origin + "/en/about/");
  await page.goto(shared, { waitUntil: "commit" });
  await expect(page).toHaveURL(origin + "/en/about/?from=qr#main");
  await page.locator("#menuBtn").click();
  await page.locator('#nav [data-lang="zh-Hans"]').click();
  await expect(page).toHaveURL(origin + "/about/");
  await page.goto(origin + "/teach/");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hans");
  await page.goto(origin + "/en/teach/");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});

test("the Simplified Chinese menu link works without local storage", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", { get() { throw new Error("blocked"); } });
  });
  await page.goto(origin + "/en/about/");
  await page.locator("#menuBtn").click();
  await page.locator('#nav [data-lang="zh-Hans"]').click();
  await expect(page).toHaveURL(origin + "/about/?lang=zh-Hans");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hans");
});

test("the contact page is closed on unofficial hosts", async ({ page }) => {
  await page.goto(origin+"/en/contact/");
  await expect(page.locator("#contact-form button[type=submit]")).toBeDisabled();
  await expect(page.locator("#contact-status")).toHaveClass(/contact-status-error/);
  await expect(page.locator('.contact-email[href="mailto:info@pillarcbc.org"]')).toBeVisible();
});

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  test("weekly bulletin and localized missing-page recovery", async ({ page }) => {
    const bulletin = await page.goto(origin + "/en/bulletin/");
    expect(bulletin.headers()["content-security-policy"]).toContain("object-src 'none'");
    await expect(page.locator("[data-bulletin-week]")).toBeVisible();
    await expect(page.locator(".bulletin-sermon")).toHaveCount(0);

    const missing = await page.goto(origin + "/zh-hant/events/expired/");
    expect(missing.status()).toBe(404);
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("找不到這個頁面");
    await expect(page.locator('main a[href="/zh-hant/"]')).toBeVisible();
  });
});

test("short bulletins fill tall screens and the footer follows longer content", async ({ page }) => {
  for (const { prefix, code } of locales) {
    await page.goto(origin + prefix + "/bulletin/" + (prefix ? "" : "?lang=zh-Hans"));
    await expect(page.locator("html")).toHaveAttribute("lang", code);
    await expect(page.locator(".bulletin-page .sermon-empty")).toBeVisible();
    for (const viewport of [{ width: 2442, height: 1288 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const footer = await page.locator("footer").boundingBox();
      const main = await page.locator(".bulletin-page").boundingBox();
      expect(footer.y).toBeCloseTo(main.y + main.height, 0);
      expect(footer.y + footer.height).toBeCloseTo(Math.max(viewport.height, await page.evaluate(() => document.documentElement.scrollHeight)), 0);
      if (viewport.width > 1000) expect(footer.y + footer.height).toBeCloseTo(viewport.height, 0);
    }
  }
  await page.emulateMedia({ media: "print" });
  await expect(page.locator("footer")).toBeHidden();
});

test("expanding Sunday Resources keeps the other mobile links tappable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/en/sunday-school/");
  await page.locator("#menuBtn").tap();
  await page.locator(".resources summary").tap();
  await expect(page.locator(".resources a").first()).toBeVisible();
  await page.locator('#nav a[href="/en/about/"]').tap();
  await expect(page).toHaveURL(origin + "/en/about/");
  await page.locator("#menuBtn").click();
  await page.locator(".resources summary").click();
  await page.locator('#nav [data-lang="zh-Hant"]').click();
  await expect(page).toHaveURL(origin + "/zh-hant/about/");
});

// Exercise the rendered page and deployed client unchanged. No network or mail.
const live="https://pillarcbc.org",form=directEndpoint+"/api/contact";
const headers={"Access-Control-Allow-Origin":live,"Access-Control-Allow-Methods":"GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":"Content-Type"};

async function googleForm(page) {
  await page.addInitScript(()=>{
    window.violations=[];
    document.addEventListener("securitypolicyviolation",e=>{
      if(e.disposition==="enforce")window.violations.push([e.violatedDirective,e.blockedURI]);
    });
  });
  await page.route(live+"/**",route=>{
    const {pathname}=new URL(route.request().url());
    const file=path.join(output,pathname,pathname.endsWith("/") ? "index.html" : "");
    return route.fulfill({path:file,headers:pathname.endsWith("/contact/") ?
      deliveryPolicy(directEndpoint).documentHeaders : documentHeaders});
  });
  await page.route("https://fonts.googleapis.com/**",route=>route.fulfill({
    contentType:"text/css",body:'@font-face{font-family:PCBC;src:url("https://fonts.gstatic.com/fixture.woff2")}body{font-family:PCBC!important}',
  }));
  await page.route("https://fonts.gstatic.com/**",route=>route.fulfill({status:204}));
  await page.route("https://www.google.com/recaptcha/enterprise.js**",route=>route.fulfill({
    contentType:"application/javascript",
    body:`const script=document.createElement("script");
      script.src="https://www.gstatic.com/recaptcha/fixture.js";
      document.head.appendChild(script);
      const ready=new Promise(resolve=>script.onload=resolve);
      window.grecaptcha={enterprise:{ready:f=>ready.then(f),execute:async()=>'fixture-token'}};`,
  }));
  await page.route("https://www.gstatic.com/recaptcha/fixture.js",route=>route.fulfill({
    contentType:"application/javascript",
    body:`const frame=document.createElement("iframe");
      frame.src="https://www.google.com/recaptcha/enterprise/anchor";
      document.body.appendChild(frame);`,
  }));
  await page.route("https://www.google.com/recaptcha/enterprise/anchor",route=>route.fulfill({
    contentType:"text/html",body:"<p>Challenge</p>",
  }));
}

for (const [lang,prefix] of [["zh-Hans",""],["zh-Hant","/zh-hant"],["en","/en"]]) {
  test(lang+" giving keeps the latest clipboard result and a selectable address", async ({page})=>{
    await page.addInitScript(()=>{
      window.copies=[];
      Object.defineProperty(navigator,"clipboard",{value:{
        writeText:()=>new Promise((resolve,reject)=>window.copies.push({resolve,reject})),
      }});
    });
    await page.goto(origin+prefix+"/giving/");
    const button=page.locator("[data-copy-email]"), status=page.locator(".giving-copy-status");
    const label=await button.textContent(), fallback=await button.getAttribute("data-copy-fallback");
    await button.press("Enter");
    await page.evaluate(()=>window.copies[0].resolve());
    await expect(button).toHaveText(await button.getAttribute("data-copied"));
    await button.press("Enter");
    await page.evaluate(()=>window.copies[1].reject());
    await expect(button).toHaveText(label);
    await expect(status).toHaveText(fallback);
    await button.click();
    await button.click();
    await page.evaluate(()=>{ window.copies[3].reject(); window.copies[2].resolve(); });
    await expect(button).toHaveText(label);
    await expect(status).toHaveText(fallback);
    await expect(page.locator("#giving-email")).toBeVisible();
  });

  test(lang+" contact distinguishes verification outage from a lost acknowledgement",async({page})=>{
    await googleForm(page);
    let posts=0, reads=0;
    const delayed=Promise.withResolvers();
    await page.route(form,async route=>{
      const method=route.request().method();
      if(method==="OPTIONS")return route.fulfill({status:204,headers});
      if(method==="GET"){
        reads++;
        if(reads===2)return route.fulfill({headers,status:503,json:{code:"unavailable"}});
        if(reads===3)await delayed.promise;
        return route.fulfill({headers,json:{code:"ready",mode:"production",siteKey:"offline"}});
      }
      if(++posts===1)return route.fulfill({headers,status:503,json:{code:"verification_unavailable"}});
      return route.abort();
    });
    await page.goto(live+prefix+"/contact/");
    const contact=page.locator("#contact-form"), submit=contact.locator("[type=submit]");
    const message=page.locator("#contact-message"), status=page.locator("#contact-status");
    const retry=page.locator("#contact-retry");
    await page.locator("#contact-name").fill("Alex Chen");
    await page.locator("#contact-email").fill("alex@example.test");
    await page.locator("#contact-topic").selectOption("visit");
    const text="I’m planning my first visit. Where should I park?";
    await message.fill(text);
    await submit.press("Enter");
    await expect(retry).toBeFocused();
    await expect(submit).toBeDisabled();
    await expect(status).toHaveText(await contact.getAttribute("data-verification-unavailable"));
    await expect(message).toHaveValue(text);
    await retry.press("Enter");
    await expect(status).toHaveText(await contact.getAttribute("data-unavailable"));
    await expect(retry).toBeFocused();
    await retry.press("Enter");
    await expect(retry).toBeHidden();
    if(lang==="en")await message.focus();
    delayed.resolve();
    await expect(submit).toBeEnabled();
    if(lang==="en"){
      await expect(message).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(message).toHaveValue(/\n/);
      await message.fill(text);
    }else await expect(submit).toBeFocused();
    expect(posts).toBe(1);
    await submit.press("Enter");
    await expect(status).toBeFocused();
    await expect(status).toHaveText(await contact.getAttribute("data-error"));
    await expect(message).toHaveValue(text);
    await expect(retry).toBeHidden();
    expect(posts).toBe(2);
  });

  test(lang+" contact form loads verification under enforced CSP, switches language and clears a successful submission",async({page})=>{
    await googleForm(page);
    let posts=0;
    await page.route(form,async route=>{
      const request=route.request();
      if(request.method()==="OPTIONS")return route.fulfill({status:204,headers});
      if(request.method()==="GET")return route.fulfill({headers,json:{code:"ready",mode:"production",siteKey:"offline"}});
      posts++;
      expect(request.postDataJSON()).toMatchObject({language:lang,topic:"events",token:"fixture-token"});
      if (posts===1) return route.fulfill({headers,status:400,json:{code:"invalid",field:"email"}});
      return route.fulfill({headers,json:{code:"accepted"}});
    });
    const from=lang==="en"?"/zh-hant":"/en";
    await page.goto(live+from+"/contact/");
    await page.locator("#contact-topic").selectOption("events");
    await page.locator("#menuBtn").click();
    await page.locator('#nav [data-lang="'+lang+'"]').click();
    await expect(page.locator("html")).toHaveAttribute("lang",lang);
    expect(new URL(page.url()).pathname).toBe(prefix+"/contact/");
    await expect(page.locator("#contact-topic")).toHaveValue("events");
    await expect(page.locator('link[rel="preconnect"][href="https://www.google.com"]')).toHaveCount(1);
    await expect(page.frameLocator("iframe").locator("p")).toHaveText("Challenge");
    const name=page.locator("#contact-name"), message=page.locator("#contact-message");
    const submit=page.locator("#contact-form button[type=submit]");
    await name.fill("   ");
    await page.locator("#contact-email").fill("visitor@example.org");
    await message.fill("  12345678");
    await expect(submit).toBeEnabled();
    await submit.press("Enter");
    await expect(name).toBeFocused();
    await expect(name).toHaveAttribute("aria-invalid","true");
    await expect(page.locator("#contact-status")).toHaveText(await name.getAttribute("data-invalid"));
    await name.fill("来访者");
    await submit.press("Enter");
    await expect(message).toBeFocused();
    await expect(message).toHaveAttribute("aria-describedby","message-hint contact-status");
    await expect(page.locator("#contact-status")).toHaveText(await message.getAttribute("data-invalid"));
    expect(posts).toBe(0);
    await message.fill("我们一家想参加星期天的聚会。");
    await expect(message).toHaveAttribute("aria-describedby","message-hint");

    await submit.press("Enter");
    const email=page.locator("#contact-email");
    await expect(email).toBeFocused();
    await expect(page.locator("#contact-status")).toHaveText(await email.getAttribute("data-invalid"));
    expect(posts).toBe(1);
    await email.fill("corrected@example.org");
    await submit.press("Enter");
    await expect(page.locator("#contact-status")).toHaveText(await page.locator("#contact-form").getAttribute("data-success"));
    await expect(page.locator("#contact-message")).toHaveValue("");
    await page.locator("#contact-another").click();
    await expect(page.locator("#contact-name")).toBeFocused();
    await expect(page.locator("#contact-form button[type=submit]")).toBeEnabled();
    expect(posts).toBe(2);
    expect(await page.evaluate(()=>window.violations)).toEqual([]);
  });
}

test("Google delivery preserves the current topic and locks edits until the server responds",async({page})=>{
  await googleForm(page);
  let release;
  const pending=new Promise(resolve=>{release=resolve;});
  let posts=0;
  await page.route(form,async route=>{
    const request=route.request();
    if(request.method()==="OPTIONS")return route.fulfill({status:204,headers});
    if(request.method()==="GET")return route.fulfill({headers,json:{code:"ready",mode:"production",siteKey:"offline"}});
    posts++;
    expect(request.postDataJSON()).toMatchObject({topic:"visit",message:"This is fictional.",token:"fixture-token"});
    await pending;
    return route.fulfill({headers,json:{code:"accepted"}});
  });
  await page.goto(live+"/en/contact/?regarding=Sunday");
  const message=page.locator("#contact-message"),topic=page.locator("#contact-topic");
  await page.locator("#contact-name").fill("Example");
  await page.locator("#contact-email").fill("example@example.test");
  await topic.selectOption("visit");
  const link=page.locator('[data-lang="zh-Hans"]').first();
  expect(new URL(await link.evaluate(a=>a.href)).searchParams.get("topic")).toBe("visit");
  await message.fill("This is fictional.");
  await page.locator("#contact-form [type=submit]").click();
  try{
    await expect(message).toBeDisabled();
    await expect(topic).toBeDisabled();
  }finally{release();}
  await expect(message).toBeEnabled();
  await expect(message).toHaveValue("");
  await expect(topic).toBeEnabled();
  expect(new URL(await link.evaluate(a=>a.href)).searchParams.get("topic")).toBeNull();
  expect(posts).toBe(1);
});
