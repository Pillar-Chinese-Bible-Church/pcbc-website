import assert from "node:assert/strict";
import test from "node:test";
import { authorizedRequest } from "../google/credentials.mjs";

const identity = () => Response.json({ access_token: "fixture", expires_in: 120 },
  { headers: { "metadata-flavor": "Google" } });

test("parallel cold and expired reads share one metadata request per instance and wave", async t => {
  let now = 1000, refreshes = 0, reads = 0;
  t.mock.method(Date, "now", () => now);
  const get = authorizedRequest(async (url, options) => {
    if (url.startsWith("http://metadata.")) {
      refreshes++;
      return identity();
    }
    assert.equal(options.headers.Authorization, "Bearer fixture");
    reads++;
  });
  const wave = () => Promise.all(Array.from({ length: 12 }, () => get("https://example.test/")));
  await wave();
  assert.equal(refreshes, 1);
  now += 59999;
  await wave();
  assert.equal(refreshes, 1);
  now++;
  await wave();
  assert.equal(refreshes, 2);
  assert.equal(reads, 36);
});

test("one short lease expires without cancelling a shared refresh or starting a late read", async t => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", ms => ms === 12 ? deadline.signal : new AbortController().signal);
  let complete, refreshes = 0;
  const reads = [];
  const get = authorizedRequest(async (url, options) => {
    if (!url.startsWith("http://metadata.")) return reads.push(url);
    refreshes++;
    assert.notEqual(options.signal, deadline.signal);
    return new Promise(resolve => { complete = resolve; });
  });
  const short = get("short", {}, { remaining: () => 12 });
  const normal = get("normal", {}, { remaining: () => Infinity });
  deadline.abort(new DOMException("deadline","TimeoutError"));
  await assert.rejects(short, { name: "TimeoutError" });
  complete(identity());
  await normal;
  assert.equal(refreshes, 1);
  assert.deepEqual(reads, ["normal"]);
});

test("failed refresh rejects all waiters and releases the next attempt", async () => {
  let refreshes = 0;
  const get = authorizedRequest(async url => {
    if (url === "read") return "OK";
    return ++refreshes === 1 ? new Response(null, { status: 503 }) : identity();
  });
  await Promise.all([get("read"), get("read")].map(promise => assert.rejects(promise, /Identity unavailable/)));
  assert.equal(await get("read"), "OK");
  assert.equal(refreshes, 2);
});

test("a zero budget prevents refresh and downstream reads, including after refresh", async () => {
  let budget = 0, refreshes = 0, reads = 0;
  const get = authorizedRequest(async url => {
    if (url === "read") return ++reads;
    refreshes++;
    budget = 0;
    return identity();
  });
  const read = () => get("read", {}, { remaining: () => budget });
  await assert.rejects(read(), { name: "TimeoutError" });
  assert.equal(refreshes, 0);
  budget = 5;
  await assert.rejects(read(), { name: "TimeoutError" }, "expired during refresh");
  await assert.rejects(read(), { name: "TimeoutError" }, "already cached");
  assert.equal(reads, 0);
  budget = Infinity;
  assert.equal(await read(), 1);
  assert.equal(refreshes, 1);
});
