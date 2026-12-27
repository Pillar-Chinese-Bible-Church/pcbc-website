// Verify rendered public text and mail links where Cloudflare changes HTML.
// The evidence stores only comparisons and counts. No email strings or hashes.
import { existsSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { live, review, verify, pin } from "./paired.mjs";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";

const output = process.argv[2];
assert.ok(output && !existsSync(output));
await verify();
const browser = await chromium.launch({ headless:true, ...(existsSync("/Applications/Microsoft Edge.app") ? {channel:"msedge"} : {}),
  args:["--disable-background-networking","--disable-sync","--no-first-run"] });
const rows = [];
try {
  for (const lang of ["","/en","/zh-hant"]) {
    for (const slug of ["about","giving"]) {
      const path = lang + "/" + slug + "/";
      const observations = [];
      for (const origin of rows.length % 2 ? [live,review] : [review,live]) {
        const context = await browser.newContext({ locale:lang === "/en" ? "en-US" : lang ? "zh-TW" : "zh-CN", serviceWorkers:"block" });
        try {
          await context.route("**/*", route => {
            const req = route.request();
            const url = new URL(req.url());
            if (url.origin !== origin || req.method() !== "GET" || !["document","script","stylesheet"].includes(req.resourceType())) return route.abort();
            return route.continue();
          });
          const page = await context.newPage();
          const response = await page.goto(origin + path,{waitUntil:"load"});
          assert.equal(response.status(),200);
          assert.equal(page.url(),origin + path);
          const obs = await page.evaluate(() => ({
            text:document.body.innerText.replace(/\s+/g," ").trim(),
            links:[...document.querySelectorAll("a[href^='mailto:']")].map(a=>a.href).sort(),
            special:document.querySelector(".pastor-email,.giving-email")?.textContent.trim(),
            wrapper:document.querySelectorAll("[data-cfemail]").length,
          }));
          observations.push(obs);
        } finally { await context.close(); }
        await wait(1000);
      }
      const [a,b] = observations;
      rows.push({ path, text:a.text === b.text, links:a.links.length > 0 && JSON.stringify(a.links) === JSON.stringify(b.links),
        publicAddress:!!a.special && a.special === b.special, unresolvedWrappers:a.wrapper+b.wrapper });
    }
  }
  await verify();
  writeFileSync(output,JSON.stringify({ pin, rows },null,2),{flag:"wx"});
  console.log(rows);
  if (rows.some(r=>!r.text||!r.links||!r.publicAddress||r.unresolvedWrappers)) process.exitCode=1;
} finally {await browser.close();}
