import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { candidate } from "../../google/direct-content.mjs";
import { digest } from "../../google/release.mjs";
import { plan } from "../../google/release-plan.mjs";
import { renderer } from "../../pilot/pages.mjs";
import { mediaWorkspace } from "../../pilot/media.mjs";
import { privatePilot } from "../../pilot/preview.mjs";
import { fixture, changes, at, memory } from "./fixture.mjs";

const build = "b".repeat(64), baseReleaseId = "c".repeat(64);
const prefixes = ["", "/en", "/zh-hant"];
function edit(seed) {
  const bytes = readFileSync("src/images/building.jpg");
  const name = "event-welcome-" + digest(bytes).slice(0, 16) + ".jpg";
  const row = { ...seed.content.events.items[0], image: "/images/" + name,
    image_position: { x: 35, y: 80 }, image_alt: { en: 'Join us & "welcome"', zh: "中文聚会" } };
  return { collection: "events", key: row.slug, row, baseReleaseId, media: { [name]: bytes.toString("base64") } };
}

test("shared poster metadata matches a full transform for concurrent translated pages and retries failed reads", async () => {
  const seed = fixture(), data = candidate(seed, edit(seed), at, build);
  const engine = renderer(at, "fixture");
  let reads = 0;
  const load = async name => {
    if (++reads === 1) throw Error("unavailable");
    return data.media[name];
  };
  const views = engine.views(data.content, at, load);
  const paths = prefixes.flatMap(prefix => [prefix + "/index.html", prefix + "/events/welcome/index.html"]);
  await assert.rejects(views.render(paths[0]), /unavailable/);
  const html = await Promise.all(paths.map(path => views.render(path)));
  assert.equal(reads, 2);
  await mediaWorkspace(data, async transform => {
    const full = renderer(at, "fixture", "src", transform).views(data.content, at);
    for (const [i, path] of paths.entries()) assert.equal(html[i], await full.render(path), path);
  });
  await engine.views(data.content, at, load).render(paths[0]);
  assert.equal(reads, 3);
});

test("event and lesson edits review detail pages only, removals review affected lists", async () => {
  const seed = fixture();
  const api = privatePilot({ build, calendarAt: at, clock: () => at, store: memory(seed), contactKey: "fixture" });
  const { lesson } = await changes(seed, baseReleaseId);
  for (const input of [lesson, edit(seed)]) {
    const section = input.collection === "events" ? "/events/" : "/sunday-school/";
    for (const remove of [false, true]) {
      const proposal = remove ? { ...input, row: null, media: {} } : input;
      const url = remove ? (section === "/events/" ? "/" : section) : section + input.key + "/";
      const proof = await api.preview(proposal);
      assert.deepEqual(Object.keys(proof.pages), prefixes.map(prefix => prefix + url));
      await api.verify(proposal, proof);
    }
  }
});

test("only production renderer changes require a release", () => {
  for (const path of ["tests/rendering-pilot/publication.mjs", "pilot/pages.mjs"]) {
    const files = new Map([[path, readFileSync(path)]]);
    assert.equal(plan(new Map(), files, [path]), path.startsWith("tests/") ? "reuse" : "build");
  }
});

test("approved poster inventory skips workers, shares exact transforms and rejects missing sizes", async t => {
  const { Worker } = await import("node:worker_threads");
  const { byteCache } = await import("../../pilot/reader.mjs");
  const { posterVariants } = await import("../../pilot/media.mjs");
  const { existsCache } = await import("../../node_modules/@11ty/eleventy-img/src/caches.js");
  const seed = fixture(), data = candidate(seed, edit(seed), at, build);
  const name = data.content.events.items[0].image.slice(8);
  const read = async key => data.media[key];
  const variants = (await posterVariants(await read(name))).map(file => file.url.slice(1));
  const engine = renderer(at, "fixture");
  const paths = prefixes.flatMap(prefix => [prefix + "/index.html", prefix + "/events/welcome/index.html"]);
  const expected = await mediaWorkspace(data, async transform => {
    const full = renderer(at, "fixture", "src", transform).views(data.content, at);
    const pages = [];
    for (const path of paths) pages.push(await full.render(path));
    return pages;
  });
  t.mock.method(Worker.prototype, "postMessage", () => assert.fail("Unexpected poster worker"));
  const cache = byteCache(32, 2 << 20);
  const save = t.mock.method(cache, "save");
  const view = (source, urls) => engine.views(source, at, read, undefined, () => urls, cache);
  const render = views => Promise.all(paths.map(path => views.render(path)));
  await engine.views(seed.content, at).render(paths[0]); // warm only Git artwork
  const before = existsCache.size;
  assert.deepEqual(await render(view(data.content, variants)), expected);
  assert.equal(save.mock.callCount(), 6);
  const edited = structuredClone(data.content);
  edited.lessons.items[1].youtube_id = "example9999";
  assert.deepEqual(await render(view(edited, variants)), expected);
  assert.equal(save.mock.callCount(), 6);
  edited.events.items[0].image_alt.en = "A different poster";
  const result = await render(view(edited, variants));
  assert(result[3].includes("A different poster"));
  assert(save.mock.callCount() > 6);
  await assert.rejects(view(data.content, variants.slice(1)).render(paths[0]), /Missing approved poster size/);
  await assert.rejects(view(data.content, [...variants, variants[0]]).render(paths[0]));
  assert.equal(existsCache.size, before);
});

test("precomputed Git photos match all localized pages and require exact attributes", async () => {
  const { compilePhotos } = await import("../../pilot/static-photos.mjs");
  const { imageTransform } = await import("../../pilot/image-transform.mjs");
  const { imageOptions } = await import("../../eleventy.config.js");
  const photos = await compilePhotos();
  const seed = fixture(), data = candidate(seed, edit(seed), at, build);
  const expected = renderer(at, "fixture").views(data.content, at, async name => data.media[name]);
  let hits = 0;
  const transform = imageTransform("src", imageOptions(), { lookup(key) {
    if (photos.has(key)) hits++;
    return photos.get(key);
  } });
  const actual = renderer(at, "fixture", "src", transform).views(data.content, at, async name => data.media[name]);
  for (const prefix of prefixes) for (const page of ["/index.html", "/about/index.html"]) {
    const path = prefix + page;
    const before = hits;
    const cached = await actual.render(path);
    assert.equal(cached, await expected.render(path));
    assert(hits > before);
    if (page === "/index.html") {
      const { document } = parseHTML(cached);
      const hero = document.querySelector(".hero-img");
      assert.equal(hero.getAttribute("loading"), "eager");
      assert.equal(hero.getAttribute("fetchpriority"), "high");
      const secondary = document.querySelector(".sunday-photo img");
      assert.equal(secondary.getAttribute("loading"), "lazy");
      assert.equal(secondary.getAttribute("fetchpriority"), "low");
      for (const image of [hero, secondary]) {
        const sources = [...image.parentNode.querySelectorAll("source")];
        assert.deepEqual(sources.map(node => node.getAttribute("media")), ["(max-width: 640px)", "(max-width: 640px)", null]);
        assert.deepEqual(sources.slice(0, 2).map(node => node.getAttribute("type")), ["image/webp", "image/jpeg"]);
        for (const source of sources.slice(0, 2)) {
          assert.match(source.getAttribute("srcset"), / 480w, [^,]+ 640w$/);
        }
        assert.match(sources[2].getAttribute("srcset"), / 960w/);
      }
      assert.equal(document.querySelector(".event-image source[media]"), null);
    }
  }
  const changed = '<img class="hero-img" src="/images/hero-sanctuary.jpg" alt="New caption" loading="eager" fetchpriority="high">';
  const before = hits;
  const updated = await transform(changed, "/index.html");
  assert.equal(hits, before);
  assert.match(updated, /alt="New caption"/);
  assert.equal(updated, await imageTransform("src", imageOptions())(changed, "/index.html"));
});
