import test from "node:test";
import assert from "node:assert/strict";
import { cache, comparable, content, live, pin, renderer, sourceSha, summarize, verify } from "../google/review/paired.mjs";

test("regional probe refuses stale or unverified releases", async () => {
  const read = (origin, mutate = {}) => ({ meta:{ status:200 }, headers:{ "cache-control":"no-store" },
    body:JSON.stringify(origin === live ? { version:1, branch:"live", revision:sourceSha } :
      { version:2, releaseId:pin, contentRevision:content, rendererDigest:renderer, sourceSha, ...mutate }) });
  await verify(true, origin => read(origin));
  for (const field of ["releaseId","contentRevision","rendererDigest","sourceSha"]) {
    await assert.rejects(verify(true, origin => read(origin, { [field]:"stale" })));
  }
  await assert.rejects(verify(false, origin => ({ ...read(origin), headers:{} })));
});
test("normalize only known transport markup, preserve other text and report incomparable pairs", () => {
  const x = s => comparable(Buffer.from(s),"text/html");
  assert.equal(x('<a href="mailto:test@example.test">one</a>'),x('<a href="/cdn-cgi/l/email-protection">two</a>'));
  assert.notEqual(x("<main>new</main>"), x("<main>old</main>"));
  const summary = summarize([{path:"/",valid:false,reason:"different-content"}], true)[0];
  assert.equal(summary.excluded,1);
  assert.equal(summary.delta95,null);
  assert.equal(cache({ "x-cache":"MISS, HIT" }), "HIT");
  assert.equal(cache({ "x-cache":"HIT", "cache-control":"no-store" }), "no-store");
  assert.equal(cache({}), "unknown");
});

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

test("local report distinguishes service revisions with the same pin, escapes headers and rejects stale input", async t => {
  const { mkdtempSync, readFileSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const temp = mkdtempSync(join(tmpdir(),"pcbc-comparison-"));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const input = join(temp,"fixture.json"), output = join(temp,"report.html");
  const run = () => spawnSync(process.execPath,["google/review/report.mjs",output,input],{encoding:"utf8"});
  const deployment = { revision:"phase7-site-00002-xyz",reader:"1234567",digest:"a".repeat(64) };
  writeFileSync(input,JSON.stringify({pin:"stale",deployment}));
  assert.notEqual(run().status,0);
  writeFileSync(input,JSON.stringify({pin,sourceSha,deployment,delivery:[{
    path:"/",offered:"gzip",right:{status:200,security:[],policy:"<script>"},issues:[]
  }]}));
  const result = run();
  assert.equal(result.status,0,result.stderr);
  const html = readFileSync(output,"utf8");
  assert.ok(html.includes(deployment.revision) && html.includes(deployment.digest));
  assert.match(html,/&lt;script&gt;/);
  assert.doesNotMatch(html,/<script>/);
  assert.notEqual(run().status,0);
});
