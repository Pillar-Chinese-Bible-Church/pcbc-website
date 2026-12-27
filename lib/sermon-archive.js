// Shared by Eleventy and Cloudflare Pages. Keep this module free of Node imports.
import { sundayWindow } from "./sermon-calendar.js";
import { documentHeaders, pagesAliasPolicy } from "./security-headers.js";

export const SERMONS_PER_PAGE = 6;
export const archivePath = number => number === 1 ? "/sermons/" : `/sermons/page/${number}/`;
export const archivePrefix = week => week ? `/assets/sermon-weeks/${week}` : "";

const isDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value);
const headers = {
  ...documentHeaders,
  "Cache-Control": "no-store", "CDN-Cache-Control": "no-store", "Cloudflare-CDN-Cache-Control": "no-store",
};

export function weeklySermons(context, ...args) {
  return pagesAliasPolicy(context.request, renderWeekly(context, ...args));
}

async function renderWeekly({ request, env }, now = Date.now()) {
  const url = new URL(request.url);
  const match = url.pathname.match(/^(\/en|\/zh-hant)?\/sermons(?:\/search\.json|(?:\/page\/([1-9]\d*))?(?:\/|\/index\.html)?)$/);
  if (!match) return new Response(null, { status: 404, headers });
  if (!["GET", "HEAD"].includes(request.method)) {
    return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
  }
  const locale = match[1] || "";
  const target = sundayWindow(now).bulletinSunday;
  const fetchAsset = path => env.ASSETS.fetch(new URL(path, url));
  try {
    const response = await fetchAsset("/assets/sermon-weeks.json");
    if (!response.ok) throw new Error("Archive manifest unavailable");
    const { version, weeks, dates } = await response.json();
    if (version !== 1 || !Array.isArray(weeks) || !weeks.every(isDate) || !Array.isArray(dates) || !dates.every(isDate)) {
      throw new Error("Invalid archive manifest");
    }
    const week = weeks.findLast(date => date <= target);
    if (!week) throw new Error("No matching archive");
    const search = url.pathname.endsWith("/search.json");
    const date = url.searchParams.get("date");
    // Dated sermon and bulletin pages are static. Resolve their back links
    // against the current ordering, including weeks that add another page.
    if (!search && date && dates.includes(date) && date <= target) {
      const index = dates.filter(value => value < target).indexOf(date);
      const path = date === target ? "/sermons/#current-sunday"
        : archivePath(Math.floor(index / SERMONS_PER_PAGE) + 1) + "#past-sermons";
      return new Response(null, { status: 302, headers: { ...headers, Location: locale + path } });
    }
    const prefix = archivePrefix(week === weeks[0] ? "" : week);
    const path = search ? "/sermons/search.json" : archivePath(Number(match[2] || 1));
    const asset = await fetchAsset(prefix + locale + path);
    const output = new Headers(asset.headers);
    for (const [key, value] of Object.entries(headers)) output.set(key, value);
    for (const key of ["ETag", "Last-Modified", "Content-Length"]) output.delete(key);
    return new Response(request.method === "HEAD" ? null : asset.body, { status: asset.status, headers: output });
  } catch {
    // Never present an old build's "This Sunday" when the lookup failed.
    return new Response(null, { status: 503, headers });
  }
}
