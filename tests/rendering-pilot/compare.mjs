// Only URL paths are taken from an optional operator inventory. No external
// requests, historical response bodies or published records enter this run.
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { canonicalHandler } from "../../google/canonical-reader.mjs";
import { verifyActiveForm } from "../../google/canonical.mjs";
import { websiteFromRelease } from "../../google/reader.mjs";
import { localSource, releaseReader } from "../../google/storage.mjs";
import { render } from "../../google/direct-render.mjs";
import { pilotReader } from "../../pilot/reader.mjs";
import { renderer } from "../../pilot/pages.mjs";
import { templateBuild } from "../../pilot/preview.mjs";
import { at, fixture, memory } from "./fixture.mjs";

const data = fixture(), contactKey = "fixture-only", clock = () => at;
const build = templateBuild(data, contactKey);
const dir = mkdtempSync(join(tmpdir(), "pcbc-parity-"));
const request = path => new Request("https://pillarcbc.org" + path);
const median = values => {
  const sorted = values.toSorted((a, b) => a - b);
  return Number(((sorted[9] + sorted[10]) / 2).toFixed(3));
};
try {
  const { manifest } = render(data, dir, at, contactKey);
  const source = localSource(join(dir, "output"));
  const pin = manifest.releaseId;
  function create(selected) {
    const store = memory(data, pin, manifest.rendererDigest);
    const assets = releaseReader(source);
    if (selected) return pilotReader({ store, clock, build, calendarAt: at, contactKey, assets });
    let current;
    return canonicalHandler(async () => {
      const pointer = await store.doc("website/active");
      const release = await assets(pointer.fields.releaseId.stringValue);
      if (current?.manifest === release.manifest) return current;
      await verifyActiveForm(release, contactKey);
      const render = websiteFromRelease(async () => release, clock, { RECAPTCHA_SITE_KEY: contactKey });
      return current = { manifest: release.manifest, render, build };
    });
  }
  const views = renderer(at, contactKey).views(data.content, at);
  for (const path of views.paths)
    assert.ok(await views.render(path) === readFileSync(join(dir, "output/files", path), "utf8"), path);
  const existing = create(false), selected = create(true);
  const inventory = process.argv[2] ? Object.keys(JSON.parse(readFileSync(process.argv[2], "utf8")).results) : [];
  const paths = new Set([...inventory, ...Object.keys(manifest.files)
    .filter(name => !name.startsWith("assets/sermon-weeks/")).map(name => "/" + name.replace(/index\.html$/, "")),
    "/assets/release.json", "/events/welcome", "/en/bulletin", "/sermons/?date=2026-12-20", "/nonexistent/"]);
  const statuses = {}, inventoryStatus = {};
  for (const path of paths) {
    assert.match(path, /^\/(?!\/)/);
    const a = await existing(request(path)), b = await selected(request(path));
    assert.equal(b.status, a.status, path);
    statuses[b.status] = (statuses[b.status] || 0) + 1;
    if (inventory.includes(path)) inventoryStatus[b.status] = (inventoryStatus[b.status] || 0) + 1;
    for (const key of ["Location", "Content-Type", "Content-Disposition", "Content-Security-Policy", "X-Robots-Tag"])
      assert.equal(b.headers.get(key), a.headers.get(key), key + " " + path);
    assert.ok(Buffer.from(await a.arrayBuffer()).equals(Buffer.from(await b.arrayBuffer())), path);
  }
  console.log(JSON.stringify({ generated: views.paths.length, total: paths.size, statuses, inventory: inventory.length, inventoryStatus }));
  for (const prefix of ["", "/zh-hant", "/en"]) {
    for (const url of ["/sunday-school/", "/sunday-school/lift-my-eyes/", "/events/welcome/", "/sermons/", "/sermons/2026-12-27/bulletin/"]) {
      const path = prefix + url;
      const stats = { staticCold: [], selectedCold: [], staticWarm: [], selectedWarm: [] };
      for (let pair = 0; pair < 20; pair++) {
        for (const pilot of pair % 2 ? [true, false] : [false, true]) {
          const start = performance.now();
          const read = create(pilot);
          const response = await read(request(path));
          const bytes = Buffer.from(await response.arrayBuffer());
          const next = performance.now();
          const warm = await read(request(path));
          const again = Buffer.from(await warm.arrayBuffer());
          const stop = performance.now();
          assert.equal(response.status, 200);
          assert(bytes.equals(again));
          stats[pilot ? "selectedCold" : "staticCold"].push(next - start);
          stats[pilot ? "selectedWarm" : "staticWarm"].push(stop - next);
        }
      }
      console.log(JSON.stringify({ path, ...Object.fromEntries(Object.entries(stats).map(([k,v]) => [k,median(v)])) }));
    }
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
