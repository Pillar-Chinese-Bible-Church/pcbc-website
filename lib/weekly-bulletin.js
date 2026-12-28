import { sundayWindow, formatSermonDate } from "./sermon-calendar.js";
import { documentHeaders, pagesAliasPolicy } from "./security-headers.js";

// Give the first response (including no-JS readers) a useful language.
// Only the browser can read a previous selection stored in localStorage.
function bulletinPrefix(header) {
  if (!header) return "";
  const languages = header.toLowerCase().split(",").map(part => {
    const [tag, weight = "1"] = part.trim().split(/\s*;\s*q\s*=\s*/);
    return { tag, q: Number(weight) };
  }).filter(({ q }) => q > 0 && q <= 1).sort((a, b) => b.q - a.q);
  for (const { tag } of languages) {
    if (/^zh(-|$)/.test(tag)) return /hant|-tw|-hk|-mo/.test(tag) ? "/zh-hant" : "";
    if (/^en(-|$)/.test(tag)) return "/en";
  }
  return "/en";
}

const states = new Set(["empty", "current-only", "bulletin", "recorded", "past-only"]);
function headers(extra = {}) {
  return { "Cache-Control": "no-store", "CDN-Cache-Control": "no-store", "Cloudflare-CDN-Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra };
}

export function weeklyBulletin(context, ...args) {
  return pagesAliasPolicy(context.request, renderWeekly(context, ...args));
}

async function renderWeekly({ request, env }, now = Date.now(), renderFallback) {
  const url = new URL(request.url);
  const match = url.pathname.match(/^(\/en|\/zh-hant)?\/bulletin(?:\/|\/index\.html)?$/);
  if (!match) return new Response(null, { status: 404, headers: headers() });
  if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405, headers: headers({ Allow: "GET, HEAD" }) });
  const prefix = match[1] || "";
  const language = prefix === "/en" ? "en" : prefix === "/zh-hant" ? "zh-Hant" : "zh-Hans";
  const date = sundayWindow(now).bulletinSunday;
  let manifest;
  let unavailable = false;
  try {
    const response = await env.ASSETS.fetch(new URL("/assets/bulletins.json", url));
    if (!response.ok) throw new Error("manifest_unavailable");
    manifest = await response.json();
    if (manifest.version !== 1 || typeof manifest.preview !== "boolean" || !Array.isArray(manifest.dates) || !manifest.dates.every(value => /^\d{4}-\d{2}-\d{2}$/.test(value))) throw new Error("manifest_invalid");
  } catch { manifest = undefined; unavailable = true; }

  // Keep fixed-state review URLs working, but only on builds that actually contain fixtures.
  const state = url.searchParams.get("sermon_state");
  if (manifest?.preview && states.has(state)) {
    return new Response(null, { status: 302, headers: headers({ Location: `${prefix}/_preview/sermons/${state}/bulletin/` }) });
  }
  // A reusable link keeps working between publications. Never skip ahead
  // to a later service, even when several weeks are already published.
  const latest = manifest?.dates.filter(value => value <= date).sort().at(-1);
  if (latest) {
    const simplified = !prefix && url.searchParams.get("lang") === "zh-Hans";
    const auto = !prefix && !simplified && !/bot|crawl|spider|slurp/i.test(request.headers.get("User-Agent") || "");
    const target = auto ? bulletinPrefix(request.headers.get("Accept-Language")) : prefix;
    // An explicit choice takes priority. Otherwise the browser may need to
    // override the server's language when the redirect has a language prefix.
    const marker = simplified ? "?lang=zh-Hans" :
      auto && request.headers.get("Accept")?.includes("text/html") ? "?lang=auto" : "";
    return new Response(null, { status: 302, headers: headers({
      Location: `${target}/sermons/${latest}/bulletin/${marker}`,
      "X-Bulletin-Sunday": latest, Vary: "Accept, Accept-Language, User-Agent"
    }) });
  }

  // The static fallback is always empty, so fail-open hosting cannot expose an old bulletin.
  const fallback = await env.ASSETS.fetch(new URL(`${prefix}/bulletin/`, url));
  const responseHeaders = new Headers(fallback.headers);
  for (const [key, value] of Object.entries(headers({ ...documentHeaders, "X-Bulletin-Sunday": date }))) responseHeaders.set(key, value);
  for (const key of ["ETag", "Last-Modified", "Content-Length"]) responseHeaders.delete(key);
  const response = new Response(request.method === "HEAD" ? null : fallback.body, { status: unavailable ? 503 : fallback.status, headers: responseHeaders });
  if (request.method === "HEAD") return response;
  if (renderFallback) return renderFallback(response, date, formatSermonDate(date, language));
  return new HTMLRewriter().on("[data-bulletin-week]", {
    element(element) {
      element.setAttribute("datetime", date);
      element.setInnerContent(formatSermonDate(date, language));
    }
  }).transform(response);
}
