import { extname } from "node:path";
import { marker, variant, imageOverlap, overlapIndex } from "./release.mjs";
import { weeklyBulletin } from "../lib/weekly-bulletin.js";
import { weeklySermons } from "../lib/sermon-archive.js";
import { documentHeaders as originalHeaders } from "../lib/security-headers.js";
import { documentHeaders as reviewHeaders, deliveryPolicy, directEndpoint, reviewDelivery } from "./review-headers.mjs";
const contactPage=/^\/(?:en\/|zh-hant\/)?contact\/index\.html$/;
import { sundayWindow } from "../lib/sermon-calendar.js";
import { googleSource, localSource, releaseReader } from "./storage.mjs";
import { serve } from "./server.mjs";

export const captions = "https://pcbc-translation-562809889891.us-west1.run.app/";
const types = {
  ".html": "text/html", ".css": "text/css", ".js": "application/javascript", ".json": "application/json",
  ".xml": "application/xml", ".txt": "text/plain", ".ics": "text/calendar",
  ".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml",
};
const locale = /^\/(en|zh-hant)(?:\/|$)/;
const weekly = /^\/(?:en\/|zh-hant\/)?sermons(?:\/(?:index\.html|search\.json|page\/[1-9]\d*\/?(?:index\.html)?)?)?$/;
const shortcut = /^\/(?:en\/|zh-hant\/)?bulletin(?:\/(?:index\.html)?)?$/;
const dynamic = /^\/(?:en\/|zh-hant\/)?sermons\/\d{4}-\d{2}-\d{2}\/bulletin\//;
const immutable = /^\/(?:img\/[A-Za-z0-9_-]{10}-\d+\.(?:jpeg|webp)|images\/bulletin-[a-f0-9]{64}\.jpg)$/;
const noStore = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" };
const unavailable = () => new Response(null, { status: 503, headers: noStore });
const redirect = (location, status = 302) => new Response(null, { status, headers: { ...noStore, Location: location } });

function policy(path, ends, now) {
  if (contactPage.test(path) || path==="/assets/contact.js") return "no-store";
  if (dynamic.test(path) || path.startsWith("/images/bulletins/") || path.endsWith(".ics") ||
      path.endsWith("/404.html") || path.startsWith("/assets/sermon-weeks") || path === "/assets/bulletins.json") return "no-store";
  if (immutable.test(path)) return "public, max-age=31536000, immutable";
  const ttl = Math.min(60, ...Object.values(ends).filter(end => end > now).map(end => Math.floor((end - now) / 1000)));
  return ttl > 0 ? "public, max-age=0, s-maxage=" + ttl + ", must-revalidate" : "no-store";
}

// Only touch pages affected by an event ending between publications. The
// normal fast path returns the approved bytes without parsing any HTML.
async function removeEnded(html, ends, now) {
  if (!Object.values(ends).some(end => end <= now)) return html;
  const { parseHTML } = await import("linkedom");
  const { document } = parseHTML(html.toString());
  for (const card of document.querySelectorAll("[data-event-end].event-card")) {
    if (Date.parse(card.getAttribute("data-event-end")) <= now) card.remove();
  }
  if (!Object.values(ends).some(end => end > now)) {
    for (const node of document.querySelectorAll("[data-events-nav], [data-upcoming-events]:not([data-event-listing])")) node.remove();
  }
  return document.toString();
}

function currentSitemap(bytes, ends, now, weeks, files) {
  const sunday = sundayWindow(now).bulletinSunday;
  const xml = bytes.toString().replace(/<url><loc>https:\/\/pillarcbc\.org\/(?:en\/|zh-hant\/)?(?:events\/([a-z0-9-]+)|sermons\/(?:page\/\d+|\d{4}-\d{2}-\d{2}(?:\/bulletin)?))\/<\/loc><\/url>/g,
    (row, slug) => slug && ends[slug] > now ? row : "");
  const week = weeks.weeks.findLast(date => date <= sunday);
  const base = week === weeks.weeks[0] ? "" : "assets/sermon-weeks/" + week + "/";
  const extra = [];
  for (const path of Object.keys(files).sort()) {
    const date = path.match(/^(?:en\/|zh-hant\/)?sermons\/(\d{4}-\d{2}-\d{2})\/(?:bulletin\/)?index\.html$/)?.[1];
    if (date && date <= sunday) extra.push(path);
    if (path.startsWith(base) && /^(?:en\/|zh-hant\/)?sermons\/page\/\d+\/index\.html$/.test(path.slice(base.length))) extra.push(path.slice(base.length));
  }
  return xml.replace("</urlset>", extra.map(path => "<url><loc>https://pillarcbc.org/" + path.slice(0, -10) + "</loc></url>").join("\n") + "\n</urlset>");
}

export function website(source, clock = Date.now, config=process.env) {
  return websiteFromRelease(releaseReader(source),clock,config);
}

// Bind every lookup for one page, including weekly aliases, to one release.
export function websiteFromRelease(current,clock,config) {
  const direct=reviewDelivery(config);
  const documentHeaders=originalHeaders;
  const contactHeaders=direct ? deliveryPolicy(directEndpoint).documentHeaders : reviewHeaders;
  return async request => {
    const url = new URL(request.url);
    const path = url.pathname;
    const head = request.method === "HEAD";
    if (!head && request.method !== "GET") return new Response(null, { status: 405, headers: { ...noStore, Allow: "GET, HEAD" } });
    if (url.hostname === "www.pillarcbc.org") return redirect("https://pillarcbc.org" + path + url.search, 301);
    if (path === "/captions" || path === "/captions/") return redirect(captions);
    if (path === "/robots.txt") return new Response(head ? null : "User-agent: *\nDisallow: /\n", { headers: noStore });
    try {
      const { manifest, bytes } = await current();
      const { files, eventEnds } = manifest;
      const now = clock();
      if (path === "/assets/release.json") return new Response(head ? null : JSON.stringify(marker(manifest)), {
        headers: { ...noStore, "Content-Type": "application/json; charset=utf-8" },
      });
      const asset = async target => {
        let name = target.pathname.slice(1);
        if (!name || name.endsWith("/")) name += "index.html";
        const event = name.match(/^(?:en\/|zh-hant\/)?events\/([a-z0-9-]+)\/(?:index\.html|calendar\.ics)$/)?.[1];
        const until = variant.test(name) && files[overlapIndex] ? (await imageOverlap(files, bytes))[name] : undefined;
        const missing = !Object.hasOwn(files, name) || (event && !(eventEnds[event] > now)) ||
          (until !== undefined && until <= now);
        if (missing) name = (path.match(locale)?.[1] ? path.match(locale)[1] + "/" : "") + "404.html";
        const ext = extname(name);
        const type = types[ext];
        if (!type) throw new Error("Unknown output format");
        const form=contactPage.test("/"+name);
        const headers = { ...(form ? contactHeaders : documentHeaders), ...noStore, "Content-Type": type + (type.startsWith("image/") ? "" : "; charset=utf-8"),
          "Cache-Control": missing ? "no-store" : policy("/" + name, eventEnds, now) };
        let body = await bytes(name);
        // During rollout the earlier token-only release can still be served.
        // A direct review page requires a matching reader mode and public key.
        if(form && body.includes('data-contact-mode="review-delivery"') &&
            (!direct || !body.includes('data-recaptcha-site-key="'+config.RECAPTCHA_SITE_KEY+'"'))) return unavailable();
        if (ext === ".html") body = await removeEnded(body, eventEnds, now);
        if (ext === ".ics") headers["Content-Disposition"] = 'attachment; filename="' + event + '.ics"';
        if (name === "sitemap.xml") body = currentSitemap(body, eventEnds, now, JSON.parse(await bytes("assets/sermon-weeks.json")), files);
        return new Response(body, { status: missing ? 404 : 200, headers });
      };
      const env = { ASSETS: { fetch: asset } };
      let response;
      if (shortcut.test(path)) {
        response = await weeklyBulletin({ request, env }, now, async (fallback, date, label) => {
          const html = (await fallback.text()).replace(/(<time data-bulletin-week[^>]*datetime=")[^"]+(">)[^<]*/, "$1" + date + "$2" + label);
          return new Response(html, fallback);
        });
      } else if (weekly.test(path)) {
        response = await weeklySermons({ request, env }, now);
      } else {
        if (path.startsWith("/assets/sermon-weeks/") || path.includes("//")) return new Response(null, { status: 404, headers: noStore });
        // Match Pages' extensionless, permanent redirects. Functions above
        // handle bulletin and weekly archive aliases without canonicalization.
        if (Object.hasOwn(files, path.slice(1)) && path.endsWith("/index.html")) {
          return redirect(path.slice(0, -10) + url.search, 308);
        }
        if (/^\/(?:en\/|zh-hant\/)?404\.html$/.test(path)) return redirect(path.slice(0, -5) + url.search, 308);
        if (!path.endsWith("/") && Object.hasOwn(files, path.slice(1) + "/index.html")) return redirect(path + "/" + url.search, 308);
        if (/^\/(?:en\/|zh-hant\/)?404$/.test(path)) url.pathname += ".html";
        response = await asset(url);
      }
      response.headers.set("X-Robots-Tag", "noindex, nofollow");
      response.headers.set("X-PCBC-Release", manifest.releaseId);
      if (head) return new Response(null, response);
      return response;
    } catch {
      return unavailable();
    }
  };
}

if (import.meta.main) serve(website(process.env.RELEASE_DIR ? localSource(process.env.RELEASE_DIR) : googleSource(process.env)));
