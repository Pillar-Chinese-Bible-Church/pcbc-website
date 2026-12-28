import test from "node:test";
import assert from "node:assert/strict";

test("public settings inventory includes the original bilingual giving notice and excludes hidden fields", async () => {
  const { checkSettings, inventory } = await import("../google/fields.mjs");
  const { settings } = await import("../google/release.mjs");
  const { readYaml } = await import("../lib/content.js");
  const input = Object.fromEntries(settings.map(key => [key,readYaml("src/_data/" + key + ".yml")]));
  checkSettings(input);
  assert.ok(inventory().some(row => row.path === "settings.giving.zelle.memo.hant"));
  assert.throws(() => checkSettings({ ...input, site:{ ...input.site, draftNote:"hidden" } }));
  input.giving.zelle.memo.en = '<strong onclick="alert(1)">invalid</strong>';
  assert.throws(() => checkSettings(input));
});

test("public HTML compression respects client weights, protects JPEGs and varies cache entries", async () => {
  const { representation } = await import("../google/server.mjs");
  const { gunzipSync, brotliDecompressSync } = await import("node:zlib");
  const bytes = Buffer.from("Website copy ".repeat(1024));
  const response = new Response(bytes, { headers:{ "content-type":"text/html; charset=utf-8", "vary":"Accept-Language" } });
  for (const [encoding, expected] of [["br,gzip","br"],["gzip","gzip"],["br;q=0,gzip","gzip"],
    ["gzip;q=0.1,identity;q=1",null],["identity",null],["br;q=0,gzip;q=0",null],[undefined,null]]) {
    const result = await representation(encoding,response,bytes);
    assert.match(result.headers.get("vary"), /Accept-Language, Accept-Encoding/);
    assert.equal(result.headers.get("content-encoding"),expected);
    assert.deepEqual(expected === "br" ? brotliDecompressSync(result.bytes) :
      expected === "gzip" ? gunzipSync(result.bytes) : result.bytes,bytes);
  }
  const jpg = new Response(bytes, {headers:{"content-type":"image/jpeg"}});
  assert.equal((await representation("br",jpg,bytes)).bytes, bytes);
});
