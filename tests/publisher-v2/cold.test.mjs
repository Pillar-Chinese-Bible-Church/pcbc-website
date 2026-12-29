import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { dataFields } from "../../google/approved-assets.mjs";
import { fixture, memory } from "../rendering-pilot/fixture.mjs";

function documents() {
  const data = fixture();
  const build = "b".repeat(64);
  const fields = dataFields({ rendererDigest: build, websiteBuild: build, staticReleaseId: "c".repeat(64),
    assetDigest: "d".repeat(64), calendarAt: new Date(0).toISOString(),
    sourceSha: data.content.sourceSha, contentRevision: data.contentRevision });
  const { docs } = memory(data, fields.releaseId.stringValue, build);
  docs.get("website/active").fields = fields;
  Object.assign(docs.get("websiteReleases/" + fields.releaseId.stringValue).fields, fields);
  return JSON.stringify(Object.fromEntries(docs));
}

// A fresh module graph matters here. The parent process already loaded edit
// validators to build the synthetic fixture, unlike a cold publisher service.
test("verified active and history reads stay independent of the editor and renderer", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", String.raw`
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    import { readFileSync } from "node:fs";

    const docs = JSON.parse(readFileSync(0, "utf8"));
    const pointer = docs["website/active"];
    const store = { active: async () => pointer, doc: async path => docs[path] };
    const loaded = new Set();
    registerHooks({ resolve(name, context, next) {
      loaded.add(name);
      return next(name, context);
    } });
    const { publisherV2 } = await import("./google/publisher-v2.mjs");
    const env = { CONTACT_MODE: "production", WEBSITE_ORIGIN: "https://pillarcbc.org", RECAPTCHA_SITE_KEY: "test" };
    const build = pointer.fields.websiteBuild.stringValue;
    for (const mode of ["portal", "history"]) {
      const app = publisherV2({ store, build, env: { ...env, PUBLISHER_MODE: mode } });
      const read = (path, headers) => app.handle(new Request("https://private.invalid/v1/" + path, { headers }));
      assert.equal((await read("active", { origin: "https://outside.invalid" })).status, 403);
      const active = await (await read("active")).json();
      assert.equal(active.sourceSha, pointer.fields.sourceSha.stringValue);
      assert.equal(active.previewVersion, mode === "portal" ? 2 : undefined);
      const record = await (await read("revision/" + active.sourceSha)).json();
      assert.deepEqual(record.content, active.content);
      const entry = docs["websiteReleases/" + active.releaseId];
      const original = entry.fields.contentJson;
      const changed = JSON.parse(original.stringValue);
      changed.events.items[0].title.en += " tampered";
      entry.fields.contentJson = { stringValue: JSON.stringify(changed) };
      assert.equal((await read("active")).status, 503);
      entry.fields.contentJson = original;
    }
    for (const name of loaded) {
      assert.doesNotMatch(name, /(?:pilot\/|direct-activation|data-activation|direct-render|preview-cache|direct-content|linkedom|ajv|markdown-it|sharp|nunjucks|@11ty)/);
    }
  `], { input: documents(), encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});
