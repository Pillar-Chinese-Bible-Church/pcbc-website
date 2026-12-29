import { sundayWindow } from "../lib/sermon-calendar.js";
import { canonical } from "../google/release.mjs";

// The Pacific date changes at local midnight. A Sunday and the following
// Monday can be 23 or 25 hours apart. Never assume a fixed UTC offset.
export function windowFor(content, now) {
  const week = canonical(sundayWindow(now));
  let lo = now, hi = now + 8 * 86400000;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (canonical(sundayWindow(mid)) === week) lo = mid;
    else hi = mid;
  }
  const active = content.events.items.filter(event => Date.parse(event.end) > now);
  const ends = Object.fromEntries(active.map(row => [row.slug, Date.parse(row.end)]));
  return { from: now, until: Math.min(hi, ...Object.values(ends)), week, ends };
}

// Recheck both time and remaining shared cache life after any final network wait.
export function applyWindow(response, { from, until }, now) {
  if (now < from || now >= until) return false;
  const ttl = Math.min(30, Math.floor((until - now) / 1000));
  const policy = response.headers.get("Cache-Control") ?? "";
  if (!response.ok || (!ttl && !policy.includes("immutable"))) response.headers.set("Cache-Control", "no-store");
  else if (policy.includes("s-maxage="))
    response.headers.set("Cache-Control", "public, max-age=0, s-maxage=" + ttl + ", must-revalidate");
  return true;
}
