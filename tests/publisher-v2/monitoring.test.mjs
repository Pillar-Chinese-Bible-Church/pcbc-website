import assert from "node:assert/strict";
import test from "node:test";
import { capacitySignal, contentLimit } from "../../google/direct-content.mjs";
import { canonical } from "../../google/release.mjs";
import { editorial } from "../../google/workspace.mjs";
import { start, call } from "./fixture.mjs";

test("size thresholds are inclusive and never both emitted for the same snapshot", () => {
  assert.equal(contentLimit, 900_000);
  assert.equal(capacitySignal(629_999), undefined);
  assert.equal(capacitySignal(630_000), "capacity70");
  assert.equal(capacitySignal(764_999), "capacity70");
  assert.equal(capacitySignal(765_000), "capacity85");
});

test("no-op expiry reports only approved UTF-8 byte count and level", async t => {
  const f = await start();
  t.after(f.close);
  const logs = t.mock.method(console, "log", () => {});
  const result = await call(f.app("expire"), "expire", {});
  assert(result.unchanged);
  const bytes = Buffer.byteLength(canonical(editorial(f.data.content)));
  assert.deepEqual(logs.mock.calls.map(row => JSON.parse(row.arguments[0])),
    [{ pcbcPublishing: "capacityOK", contentBytes: bytes }]);
  await call(f.app("portal"), "active");
  assert.equal(logs.mock.callCount(), 1);
});

test("a persistent freeze warns on public reads without changing responses", async t => {
  const f = await start();
  t.after(f.close);
  const { dataPublisher, ...base } = f.docs.get("website/active").fields;
  f.set("website/active", { ...base, publicationFrozen: { booleanValue: true } });
  const warn = t.mock.method(console, "warn", () => {});
  const visit = async () => assert.equal((await f.read("/")).status, 200);
  f.time.now += 15 * 60_000 - 1;
  await visit();
  assert.equal(warn.mock.callCount(), 0);
  f.time.now++;
  await visit();
  await visit();
  assert.deepEqual(warn.mock.calls.map(row => JSON.parse(row.arguments[0])), [{ pcbcPublishing: "frozen" }]);
  f.time.now += 5 * 60_000;
  await visit();
  assert.equal(warn.mock.callCount(), 2);
  f.set("website/active", { ...base, dataPublisher });
  f.time.now += 20 * 60_000;
  await visit();
  assert.equal(warn.mock.callCount(), 2);
});
