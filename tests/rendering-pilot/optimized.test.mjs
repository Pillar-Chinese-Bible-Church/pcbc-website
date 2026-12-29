import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
