import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
// Observe only. The pinned package keeps this map even with useCache disabled.
import { existsCache, memCache } from "../../node_modules/@11ty/eleventy-img/src/caches.js";
import { candidate } from "../../google/direct-content.mjs";
import { digest } from "../../google/release.mjs";
import { plan } from "../../google/release-plan.mjs";
import { privatePilot } from "../../pilot/preview.mjs";
import { pilotReader } from "../../pilot/reader.mjs";
import { posterVariants } from "../../pilot/media.mjs";
import { at, fixture, memory } from "./fixture.mjs";

test("the root replay guide qualifies for code reuse", () => {
  const name = "RENDERING-PILOT.md";
  assert.equal(plan(new Map(), new Map([[name, Buffer.from("guide")]]), [name]), "reuse");
});

test("concurrent poster drafts and accepted revisions retain no dynamic path or buffer keys", async () => {
  const data = fixture();
  const settings = { build: "e".repeat(64), contactKey: "fixture", clock: () => at, calendarAt: at };
  const service = privatePilot({ ...settings, store: memory(data) });
  const sizes = () => [memCache.size(), existsCache.size];
  const before = sizes();
  async function cycle(i) {
    const bytes = await sharp({ create: { width: 560, height: 320, channels: 3,
      background: { r: 20 * i, g: 64, b: 170 } } }).jpeg().toBuffer();
    const name = "event-welcome-" + digest(bytes).slice(0, 16) + ".jpg";
    const row = { ...data.content.events.items[0], image: "/images/" + name, image_alt: { en: "Poster", zh: "海报" } };
    const input = { collection: "events", key: row.slug, baseReleaseId: "c".repeat(64),
      row, media: { [name]: bytes.toString("base64") } };
    const proof = await service.preview(input);
    assert(proof.pages["/events/welcome/"].includes(row.image));
    const approved = candidate(data, input, at, settings.build);
    const reader = pilotReader({ ...settings, store: memory(approved) });
    const response = await reader(new Request("https://pillarcbc.org/events/welcome/"));
    assert.equal(response.status, 200);
    const html = await response.text();
    const variants = await posterVariants(bytes);
    assert(variants.length > 1);
    for (const { url } of variants) assert(html.includes(url), url);
    return variants[0].url;
  }
  const urls = await Promise.all(Array.from({ length: 6 }, (_, i) => cycle(i)));
  assert.equal(new Set(urls).size, urls.length);
  assert.deepEqual(sizes(), before);
});
