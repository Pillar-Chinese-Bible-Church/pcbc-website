import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { execFileSync } from "node:child_process";
import { at, fixture, memory } from "./fixture.mjs";
import { candidate } from "../../google/direct-content.mjs";
import { digest, canonical, variant, overlapIndex, overlapMs, imageOverlap } from "../../google/release.mjs";
import { render, retain } from "../../google/direct-render.mjs";
import { localSource, releaseReader } from "../../google/storage.mjs";
import { websiteFromRelease } from "../../google/reader.mjs";
import { pilotReader } from "../../pilot/reader.mjs";

test("full rotation carries only bounded hash-verified variants, expiring each removed generation once", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pcbc-overlap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const build = "e".repeat(64), key = "fixture";
  const originals = [];
  const rows = [];
  async function make(label, background, now) {
    const base = fixture();
    const bytes = await sharp({ create: { width: 640, height: 360, channels: 3, background } }).jpeg().toBuffer();
    const name = "event-welcome-" + digest(bytes).slice(0, 16) + ".jpg";
    originals.push(["images/" + name, bytes]);
    const row = { ...base.content.events.items[0], image: "/images/" + name, image_alt: { en: "Example", zh: "测试" } };
    const data = candidate(base, { baseReleaseId: build, collection: "events", key: "welcome", row,
      media: { [name]: bytes.toString("base64") } }, now, build);
    const root = join(dir, label);
    const { manifest } = render(data, root, now, key);
    const read = name => readFileSync(join(root, "output", name));
    const html = read("files/en/events/welcome/index.html").toString();
    const paths = [...new Set([...html.matchAll(/\/(img\/[A-Za-z0-9_-]{10}-\d+\.(?:jpeg|webp))/g)].map(m=>m[1]))];
    assert.equal(paths.length, 4);
    rows.push({ root, read, manifest, paths, data });
  }
  async function rotate(previous, current, now, corrupt) {
    const prefix = "releases/" + previous.manifest.releaseId + "/";
    const store = { async read(path) {
      assert(path.startsWith(prefix));
      const name = path.slice(prefix.length);
      if (corrupt && name === "files/" + previous.paths[0]) return Buffer.from("torn");
      return previous.read(name);
    } };
    return retain(store, previous.manifest.releaseId, current.root, current.manifest, key, now);
  }
  await make("A", "olive", at);
  await make("B", "teal", at+1000);
  await make("C", "navy", at+2000);
  const [a,b,c] = rows;
  assert(!a.manifest.files[overlapIndex]);
  const copy = (which, label) => {
    const root = join(dir, label);
    cpSync(which.root, root, { recursive: true });
    return { ...which, root, read: name => readFileSync(join(root,"output",name)) };
  };
  const unchanged = await rotate(a, copy(a, "same"), at+1);
  assert.deepEqual(unchanged, a.manifest);
  const later = copy(c, "later");
  await assert.rejects(rotate(a, copy(b, "broken"), at+1000, true));
  b.manifest = await rotate(a, b, at+1000);
  c.manifest = await rotate(b, c, at+2000);
  for (const release of [b,c]) {
    const { manifest, read } = release;
    assert.deepEqual(Object.keys(manifest).sort(), ["contentRevision","eventEnds","files","releaseId","rendererDigest","sourceSha","version"]);
    for (const item of Object.values(manifest.files)) assert.deepEqual(Object.keys(item).sort(), ["sha256","size"]);
    if (process.env.PCBC_PILOT_RETENTION_DIR) {
      execFileSync("python3", ["-I", "-B", "-c", [
        "import json,sys", "sys.path.insert(0,sys.argv[1])", "from plan import verify_manifest",
        "doc=json.load(sys.stdin)", "verify_manifest(doc['releaseId'],doc)",
      ].join("\n"), process.env.PCBC_PILOT_RETENTION_DIR], { input: canonical(manifest) });
    }
    const index = await imageOverlap(manifest.files, name => read("files/" + name));
    assert(Object.keys(index).every(name=>variant.test(name)));
    for (const name of a.paths) assert.equal(index[name], at+1000+overlapMs);
    if (release===c) for (const name of b.paths) assert.equal(index[name], at+2000+overlapMs);
    assert.equal(canonical(index), read("files/" + overlapIndex).toString());
  }
  let now = at+3000;
  const assets = releaseReader(localSource(join(c.root, "output")));
  const get = path => new Request("https://pillarcbc.org/" + path);
  const pilot = pilotReader({ store: memory(c.data,c.manifest.releaseId,c.manifest.rendererDigest),
    clock: () => now, build, calendarAt: at, contactKey: key, assets });
  const original = websiteFromRelease(assets, () => now, { RECAPTCHA_SITE_KEY: key });
  for (const read of [pilot,original]) {
    now = at+3000;
    assert.equal((await read(get(overlapIndex))).status, 404);
    for (const release of [a,b,c]) for (const name of release.paths) {
      const reply = await read(get(name));
      assert.equal(reply.status, 200);
      assert.deepEqual(Buffer.from(await reply.arrayBuffer()), release.read("files/" + name));
    }
    now = at+1000+overlapMs;
    for (const name of a.paths) assert.equal((await read(get(name))).status,404);
    for (const name of b.paths) assert.equal((await read(get(name))).status,200);
    now += 1000;
    for (const name of b.paths) assert.equal((await read(get(name))).status,404);
    for (const name of c.paths) assert.equal((await read(get(name))).status,200);
    for (const [name,bytes] of originals) assert.deepEqual(Buffer.from(await (await read(get(name))).arrayBuffer()),bytes);
  }
  const cleaned = await rotate(c, later, now);
  assert(!cleaned.files[overlapIndex]);
  for (const name of [...a.paths,...b.paths]) assert(!cleaned.files[name]);
  for (const [name] of originals) assert(cleaned.files[name]);
});
