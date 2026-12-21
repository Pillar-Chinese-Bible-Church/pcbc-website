import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseHTML } from "linkedom";
import { weeklySermons } from "../lib/sermon-archive.js";
import { weeklyBulletin } from "../lib/weekly-bulletin.js";
import { dateString, dateNumber, sundayWindow } from "../lib/sermon-calendar.js";

const origin = "https://pillarcbc.org";
const request = (route, method = "GET") => new Request(origin + route, { method });
const prefixes = ["", "/en", "/zh-hant"];

test("one production build rolls the archive, search, bulletin and return links forward together", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pcbc-rollover-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ["src", "lib", "schemas", "scripts", "content"]) fs.cpSync(dir, path.join(root, dir), { recursive: true });
  for (const name of ["package.json", ".pages.yml", "eleventy.config.js"]) fs.copyFileSync(name, path.join(root, name));
  fs.symlinkSync(fs.realpathSync("node_modules"), path.join(root, "node_modules"));

  // Six past Sundays fill page one. The next service skips a week.
  const start = dateNumber(sundayWindow().bulletinSunday);
  const week = offset => dateString(start + offset * 7 * 86400000);
  const items = [2, 1, 0, -1, -2, -3, -4, -5, -6].map(offset => ({
    date: week(offset), published: offset !== 1, recording: "pending",
    title: { zh: "主日信息", en: "Sunday message" }, speaker: { zh: "讲员", en: "Speaker" },
    bulletin: { program: [{ label: { zh: "祷告", en: "Prayer" } }], announcements: [] },
  }));
  fs.writeFileSync(path.join(root, "content/sermons.yml"), JSON.stringify({ version: 1, items }));
  execFileSync(process.execPath, ["scripts/build.mjs"], {
    cwd: root, env: { ...process.env, CF_PAGES_BRANCH: "live" }, stdio: "pipe", timeout: 60000,
  });
  // checkSite reads source content relative to cwd. Validate against this
  // fixture's drafts, even if the real collection uses the same dates.
  execFileSync(process.execPath, [
    "--input-type=module", "-e",
    'import { checkSite } from "./scripts/check-site.mjs"; checkSite("_site", true);',
  ], { cwd: root, stdio: "pipe", timeout: 60000 });
  const output = path.join(root, "_site");
  const env = { ASSETS: { async fetch(url) {
    const file = path.join(output, url.pathname, url.pathname.endsWith("/") ? "index.html" : "");
    return new Response(fs.readFileSync(file), { headers: { ETag: "build" } });
  } } };
  const at = offset => Date.parse(week(offset) + "T12:00:00Z");
  const serve = (route, offset) => weeklySermons({ request: request(route), env }, at(offset));
  for (const prefix of prefixes) {
    const base = prefix + "/sermons/";
    for (const [offset, current, latest, past] of [
      [0, week(0), week(0), 6], [1, null, week(0), 7],
      [2, week(2), week(2), 7], [52, null, week(2), 8],
    ]) {
      const response = await serve(base, offset);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(response.headers.get("ETag"), null);
      const { document } = parseHTML(await response.text());
      assert.equal(document.querySelector("#current-sunday time")?.getAttribute("datetime") ?? null, current);
      assert.equal(!!document.querySelector(".sermon-not-ready"), !current);
      assert.equal(document.querySelectorAll(".sermon-row").length, 6);
      assert.equal(document.querySelector('a[rel="next"]')?.getAttribute("href"), past > 6 ? base + "page/2/#past-sermons" : undefined);
      const history = [...document.querySelectorAll(".sermon-row time")];
      if (past > 6) {
        const second = parseHTML(await (await serve(base + "page/2/", offset)).text()).document;
        history.push(...second.querySelectorAll(".sermon-row time"));
      }
      const dates = history.map(node => node.getAttribute("datetime"));
      assert.deepEqual(dates, items.filter(item => item.published && item.date < week(offset)).map(item => item.date));
      assert.deepEqual((await (await serve(base + "search.json", offset)).json()).map(item => item.date), dates);
      const back = await serve(base + "?date=" + week(-6), offset);
      assert.equal(back.headers.get("Location"), base + (past > 6 ? "page/2/" : "") + "#past-sermons");
      const bulletin = await weeklyBulletin({ request: request(prefix + "/bulletin/"), env }, at(offset));
      assert.equal(bulletin.headers.get("Location"), base + latest + "/bulletin/");
    }
  }
});

test("Pacific Monday midnight moves December 20 into history without a rebuild", async () => {
  const monday = Date.parse("2026-12-21T08:00:00Z");
  const env = { ASSETS: { async fetch(url) {
    return url.pathname === "/assets/sermon-weeks.json"
      ? Response.json({ version: 1, weeks: ["2026-12-20", "2026-12-27"], dates: ["2026-12-20"] })
      : new Response(url.pathname);
  } } };
  const routes = JSON.parse(fs.readFileSync("src/_routes.json")).include;
  for (const prefix of prefixes) {
    const base = prefix + "/sermons";
    for (const suffix of ["", "/", "/index.html", "/search.json", "/page/2/"]) {
      assert.ok(routes.includes(base + (suffix.startsWith("/page") ? "/page/*" : suffix)));
      const ctx = { request: request(base + suffix), env };
      const expected = base + (["", "/index.html"].includes(suffix) ? "/" : suffix);
      assert.equal(await (await weeklySermons(ctx, monday - 1)).text(), expected);
      assert.equal(await (await weeklySermons(ctx, monday)).text(), "/assets/sermon-weeks/2026-12-27" + expected);
    }
    const back = { request: request(base + "/?date=2026-12-20"), env };
    assert.equal((await weeklySermons(back, monday - 1)).headers.get("Location"), base + "/#current-sunday");
    assert.equal((await weeklySermons(back, monday)).headers.get("Location"), base + "/#past-sermons");
    const head = await weeklySermons({ request: request(base + "/", "HEAD"), env }, monday);
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  }
});

test("dated pages stay static and a missing archive manifest cannot serve a stale Sunday", async () => {
  const env = { ASSETS: { fetch: async () => new Response(null, { status: 404 }) } };
  for (const [path, method, status] of [["/sermons/", "GET", 503], ["/sermons/", "POST", 405], ["/sermons/2026-12-20/", "GET", 404]]) {
    const response = await weeklySermons({ request: request(path, method), env });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("CDN-Cache-Control"), "no-store");
  }
});
