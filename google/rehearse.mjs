// Rehearsal against the verified migration input. All output stays in a new
// temporary directory. No cloud credentials, network, triggers or mail.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { writeHosting } from "./hosting.mjs";
import { website } from "./reader.mjs";
import { localSource } from "./storage.mjs";
import { digest } from "./release.mjs";
import { readYaml } from "../lib/content.js";

const dir = mkdtempSync(join(tmpdir(), "pcbc-check-"));
const at = "2026-12-23T12:00:00Z";
const cli = (...args) => JSON.parse(execFileSync(process.execPath, ["google/prepare.mjs", ...args],
  { encoding:"utf8", stdio:["ignore","pipe","pipe"] }));
const input = join(dir,"input");
const original = join(dir,"original");
const edited = join(dir,"edited");
const reverse = join(dir,"reverse");
const source = "c6585dc44d612adaa406996ca64bfa40ed92676a";
const args = ["import","--source",source,"--at",at];
try {
  const dry = cli(...args);
  assert.ok(dry.dryRun && !existsSync(input));
  const created = cli(...args,"--out",input);
  const again = cli(...args,"--out",input,"--compare",input);
  assert.ok(again.unchanged && again.contentRevision === created.contentRevision);
  const prepared = cli("render","--input",input,"--at",at,"--out",original);
  const first = cli("verify","--input",original);
  assert.equal(first.releaseId,prepared.releaseId);
  let clock = Date.parse("2026-12-25T05:29:40Z");
  let active = original;
  const releases = new Map([[first.releaseId,original]]);
  const get = website({
    active: () => localSource(active).active(),
    get: (release, name) => localSource(releases.get(release)).get(release,name),
  }, () => clock);
  const ask = path => get(new Request("https://review.test" + path));
  const text = async path => (await ask(path)).text();
  for (const [alias, expected] of [
    ["/about?x=1","/about/?x=1"], ["/en","/en/"], ["/index.html","/"],
    ["/zh-hant/404.html", "/zh-hant/404"], ["/about/index.html?x=1","/about/?x=1"],
  ]) {
    const redirect = await ask(alias);
    assert.equal(redirect.status,308);
    assert.equal(redirect.headers.get("location"), expected);
  }
  assert.equal((await ask("/en/404")).status,200);
  assert.equal((await ask("/en/missing/")).status,404);
  assert.equal((await ask("/sermons")).status,200);
  const event = "/events/christmas-eve-2026/";
  const poster = "/images/event-christmas-eve-2026-f7f8adf9b6099715.jpg";
  const raw = readFileSync(join(input,"media",poster.slice(8)));
  const posterResponse = await ask(poster);
  assert.equal(posterResponse.status,200);
  assert.match(posterResponse.headers.get("content-type"),/^image\/jpeg/);
  assert.deepEqual(Buffer.from(await posterResponse.arrayBuffer()),raw);
  const originalManifest = JSON.parse(readFileSync(join(original,"manifest.json")));
  assert.equal(originalManifest.files[poster.slice(1)].sha256,digest(raw));
  const afterEnd = join(dir,"after-end");
  const expired = cli("render","--input",input,"--at","2026-12-25T05:30:00Z","--out",afterEnd,"--compare",original);
  assert.ok(expired.diff.removed.includes(poster.slice(1)));
  assert.ok(!existsSync(join(afterEnd,"files",poster)));
  const retained = join(dir,"retained");
  const retain = ["--retain-posters",first.releaseId+"="+original];
  const carry = cli("render","--input",input,"--at","2026-12-25T05:30:00Z","--out",retained,...retain);
  assert.equal(carry.contentRevision,expired.contentRevision);
  assert.notEqual(carry.releaseId,expired.releaseId);
  assert.equal(cli("verify","--input",retained).releaseId,carry.releaseId);
  assert.deepEqual(readFileSync(join(retained,"files",poster)),raw);
  assert.ok(!existsSync(join(retained,"files",event,"index.html")));
  const wrong = join(dir,"wrong-pin");
  assert.throws(()=>cli("render","--input",input,"--at",at,"--out",wrong,"--retain-posters",expired.releaseId+"="+original));
  assert.ok(!existsSync(wrong));
  assert.equal((await ask(event)).status,200);
  assert.match((await ask("/")).headers.get("cache-control"), /s-maxage=20,/);
  assert.match(await text("/"), /event-card/);
  assert.match(await text(event+"calendar.ics"), /BEGIN:VCALENDAR/);
  assert.match(await text("/sitemap.xml"), /christmas-eve-2026/);
  assert.doesNotMatch(await text("/"), /saturday-walk/);
  clock += 20000;
  for (const path of [event, event+"calendar.ics", "/zh-hant"+event, "/en"+event]) {
    const missing = await ask(path);
    assert.equal(missing.status,404);
    assert.equal(missing.headers.get("cache-control"),"no-store");
  }
  for (const path of ["/","/en/","/zh-hant/about/","/sitemap.xml"]) {
    assert.doesNotMatch(await text(path), /christmas-eve-2026|data-events-nav/);
  }
  clock = Date.parse("2026-12-28T07:59:59Z");
  assert.match(await text("/en/sermons/"), /id="current-sunday"/);
  clock += 1000;
  assert.doesNotMatch(await text("/en/sermons/"), /id="current-sunday"/);
  assert.equal((await ask("/en/bulletin/")).headers.get("location"),"/en/sermons/2026-12-27/bulletin/");
  const file = join(input,"content.json");
  const data = JSON.parse(readFileSync(file));
  data.settings.site.sunday.time.en = "Fixture Sunday";
  data.events.items = [];
  data.sermons.items = [];
  writeFileSync(file, JSON.stringify(data));
  const next = cli("render","--input",input,"--at",at,"--out",edited,"--compare",original);
  assert.notEqual(first.releaseId,next.releaseId);
  assert.equal(first.rendererDigest,next.rendererDigest);
  assert.ok(next.diff.removed.includes("events/christmas-eve-2026/index.html"));
  assert.ok(next.diff.removed.includes(poster.slice(1)));
  releases.set(next.releaseId,edited);
  active = edited;
  assert.match(await text("/en/"), /Fixture Sunday/);
  assert.match(await text("/en/bulletin/"), /2027-01-03/);
  assert.equal((await ask("/en/sermons/2026-12-27/")).status,404);
  assert.equal(JSON.parse(await text("/assets/release.json")).releaseId,next.releaseId);
  cli("export","--input",input,"--out",reverse,"--source",source);
  assert.deepEqual(readYaml(join(reverse,"src/_data/site.yml")), data.settings.site);
  const restoredEvents = readYaml(join(reverse,"content/events.yml")).items;
  assert.ok(restoredEvents.length === 3 && restoredEvents.every(e => e.sample));
  assert.deepEqual(readYaml(join(reverse,"content/sunday-school.yml")),data.lessons);
  assert.ok(readFileSync(join(reverse,"src/images/giving-zelle.webp")).equals(readFileSync("src/images/giving-zelle.webp")));
  data.lessons.items[0].published = false;
  writeFileSync(file, JSON.stringify(data));
  const bad = join(dir,"bad");
  assert.throws(() => cli("render","--input",input,"--out",bad));
  assert.ok(!existsSync(bad));
  assert.match(await text("/en/"), /Fixture Sunday/);
  writeFileSync(join(edited,"files/index.html"),"partial");
  assert.throws(() => cli("verify","--input",edited));
  data.lessons.items[0].published = true;
  writeFileSync(file, JSON.stringify(data));
  assert.throws(() => cli("render","--input",input,"--out",bad,"--retain-posters",next.releaseId+"="+edited),/Incomplete or modified files/);
  assert.ok(!existsSync(bad));
  const damaged = website(localSource(edited));
  assert.equal((await damaged(new Request("https://review.test/"))).status,503);
  active = original;
  assert.doesNotMatch(await text("/en/"), /Fixture Sunday/);
  assert.equal(JSON.parse(await text("/assets/release.json")).releaseId,first.releaseId);
  const out = join(dir,"emergency");
  const config = { out, site:"pcbc-web-review-562809889891", reader:"phase7-site", contact:"phase7-form",
    emergency:original, pin:first.releaseId };
  await assert.rejects(writeHosting({ ...config, site:"contacts" }));
  await writeHosting(config);
  const emergency = JSON.parse(readFileSync(join(out,"firebase.json"))).hosting[0];
  assert.deepEqual(emergency.rewrites, []);
  for (const lang of ["","en","zh-hant"]) {
    const page = readFileSync(join(out,"public",lang,"index.html"), "utf8");
    assert.doesNotMatch(page, /<form|<script|current-sunday|data-events-nav/);
    assert.match(page, /mailto:/);
  }
  assert.equal(digest(readFileSync(join(out,"public/assets/site.css"))),
    digest(readFileSync(join(original,"files/assets/site.css"))));
  console.log("Isolated import, expiry, weekly rollover, edit, unpublish, reverse export, corruption, rollback and emergency checks passed.");
} finally {
  rmSync(dir, { recursive:true, force:true });
}
