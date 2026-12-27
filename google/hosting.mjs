import { parseArgs } from "node:util";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import assert from "node:assert/strict";
import { captions } from "./reader.mjs";
import { verifyManifest, digest } from "./release.mjs";
import { documentHeaders } from "../lib/security-headers.js";
import { documentHeaders as googleHeaders, reviewDelivery, directEndpoint, deliveryPolicy } from "./review-headers.mjs";

const siteId = "pcbc-web-review-562809889891";
const target = "phase7-review";
const project = "pcbc-production";
const region = "us-west1";

export function hosting({ site, reader, contact, emergency, env=process.env, recaptcha = Boolean(env.RECAPTCHA_SITE_KEY) }) {
  assert.equal(site, siteId, "Only the isolated website review target is permitted");
  assert.equal(reader, "phase7-site");
  assert.equal(contact, "phase7-form");
  const direct=!emergency && reviewDelivery(env);
  if(direct) assert.ok(recaptcha,"Review delivery needs Enterprise verification");
  const policy=direct ? deliveryPolicy(directEndpoint).documentHeaders : recaptcha ? googleHeaders : documentHeaders;
  const headers = { ...policy, "X-Robots-Tag": "noindex, nofollow" };
  if (emergency) headers["Cache-Control"] = "no-store";
  return {
    target, public: "public",
    headers: [{ source: "**", headers: Object.entries(headers).map(([key, value]) => ({ key, value })) }],
    redirects: ["/captions", "/captions/"].map(source => ({ source, destination: captions, type: 302 })),
    rewrites: emergency ? [] : [
      { source: "/api/contact", run: { serviceId: contact, region } },
      { source: "**", run: { serviceId: reader, region } },
    ],
  };
}

export async function writeHosting(args) {
  const config = hosting(args);
  const write = (name, value) => writeFileSync(join(args.out, name), JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
  mkdirSync(args.out);
  const dir = join(args.out, "public");
  mkdirSync(dir);
  if (args.emergency) {
    // Avoid week-sensitive routes, events and contact actions on the static fallback.
    // Use the same verified, localized contact pages, with the form removed.
    const { parseHTML } = await import("linkedom");
    const release = verifyManifest(JSON.parse(readFileSync(join(args.emergency, "manifest.json"))), args.pin);
    const checked = name => {
      const path = join(args.emergency, "files", name);
      const bytes = readFileSync(path);
      assert.equal(digest(bytes), release.files[name].sha256);
      return bytes;
    };
    for (const lang of ["", "en/", "zh-hant/"]) {
      const { document } = parseHTML(checked(lang + "contact/index.html").toString());
      for (const element of document.querySelectorAll("form, script, nav, [data-events-nav], body > header, .contact-form-section, .contact-back, [href^='/']")) {
        if (element.matches("link[rel=stylesheet]")) continue;
        if (element.matches("a")) element.removeAttribute("href");
        else element.remove();
      }
      for (const path of ["index.html", "contact/index.html", "404.html"]) {
        const dest = join(dir, lang, path);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, document.toString());
      }
    }
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets/site.css"), checked("assets/site.css"));
    writeFileSync(join(dir, "robots.txt"), "User-agent: *\nDisallow: /\n");
  } else {
    writeFileSync(join(dir, ".gitkeep"), "");
  }
  write("firebase.json", { hosting: [config] });
  write(".firebaserc", { targets: { [project]: { hosting: { [target]: [siteId] } } } });
}

if (import.meta.main) {
  const { values } = parseArgs({ options: Object.fromEntries(["site","reader","contact","out","emergency","pin"].map(k => [k, { type: "string" }])) });
  await writeHosting(values);
}
