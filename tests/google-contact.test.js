import test from "node:test";
import assert from "node:assert/strict";
import { candidate, capture } from "../google/capture.mjs";
import { limiter, firestoreCounters } from "../google/contact.mjs";

const host = "form.test", good = "192.0.2.123";
function input(headers = {}, data = {}) {
  return new Request("https://" + host + "/api/contact", {
    method:"POST", headers:{ origin:"https://" + host, "content-type":"application/json", ...headers },
    body:JSON.stringify({ name:"Tester", email:"fictional@example.test", topic:"other", language:"en",
      token:"pcbc-fixture", message:"A simulated request", ...data }),
  });
}
function setup() {
  const db = new Map(), sent = [];
  let now = Date.UTC(2026, 11, 26, 8);
  const store = {
    async read(key) { return db.get(key); },
    async replace(key, version, next) {
      if (db.get(key)?.version !== version) return false;
      db.set(key, { ...next, version:(version ?? 0) + 1 });
      return true;
    },
  };
  const options = { host, reserve:limiter(store, "isolated".repeat(5), () => now),
    trustedAddress: transport => transport?.ip, receive: body => {
      sent.push(body); return Response.json({ id:"captured" });
    } };
  return { options, submit:capture(options), db, sent, advance: n => { now += n; } };
}

test("capture keeps fixed recipient and rejects direct or forged identities, origins and expired challenges", async () => {
  const { submit, db, sent } = setup();
  const forged = { "X-Forwarded-For":"192.0.2.1", "CF-Connecting-IP":"192.0.2.1", "X-Real-IP":"192.0.2.1" };
  assert.equal((await submit(input(forged))).status, 403);
  assert.equal((await submit(input({ origin:"https://wrong.test" }), { ip:good })).status, 403);
  assert.equal(db.size, 0);
  assert.equal((await submit(input({}, { token:"expired" }), { ip:good })).status, 403);
  assert.equal((await submit(input({}, { to:["other@example.test"] }), { ip:good })).status, 200);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ["info@pillarcbc.org"]);
  assert.equal(sent[0].reply_to, "fictional@example.test");
  assert.doesNotMatch(JSON.stringify([...db]), /192\.0|fictional|simulated/);
});

test("simultaneous reservations share five slots, reject a sixth, and reset without waiting for TTL", async () => {
  const { submit, sent, db, advance } = setup();
  const responses = await Promise.all(Array.from({ length:8 }, (_,i) =>
    submit(input({ "X-Forwarded-For":"192.0.2." + i }), { ip:good })));
  assert.equal(responses.filter(r => r.status === 200).length, 5);
  assert.equal(responses.filter(r => r.status === 429).length, 3);
  assert.equal(sent.length, 5);
  advance(59999);
  assert.equal((await submit(input(), { ip:good })).status, 429);
  advance(1);
  assert.equal((await submit(input(), { ip:good })).status, 200);
  assert.equal(db.size, 1);
  advance(86400000);
  assert.equal((await submit(input(), { ip:good })).status, 200);
  assert.equal(db.size, 2);
});

test("public candidate cannot send and ambiguous or failed providers never retry", async () => {
  assert.equal((await candidate({})(input())).status, 503);
  assert.equal((await candidate({ CONTACT_MODE:"live" })(input())).status, 503);
  assert.throws(() => candidate({ CONTACT_MODE:"capture", RESEND_API_KEY:"forbidden" }));
  for (const status of [502,503]) {
    let n = 0;
    const fn = capture({ ...setup().options, receive() {
      n++;
      if (status === 503) throw new Error("ambiguous timeout");
      return Response.json({}, {status:400});
    } });
    const response = await fn(input(), { ip:good });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { code:status === 503 ? "unavailable" : "send_failed" });
    assert.equal(n, 1);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});

test("counter store is isolated and uses conditional Firestore writes", async () => {
  assert.throws(() => firestoreCounters("pcbc-website", fetch));
  const requests = [];
  const store = firestoreCounters("pcbc-contact-limit-test", async (url, opts) => {
    requests.push({url, opts});
    if (opts) return Response.json({ error:{ status:"FAILED_PRECONDITION" } }, { status:400 });
    return Response.json({ updateTime:"2026-12-26T08:00:00Z", fields:{
      attempts:{integerValue:"2"}, expiresAt:{timestampValue:"2026-12-26T08:01:00Z"} } });
  });
  const entry = await store.read("dummy");
  assert.equal(entry.attempts, 2);
  assert.equal(await store.replace("dummy", undefined, entry), false);
  assert.equal(await store.replace("dummy", entry.version, entry), false);
  assert.match(requests[1].url, /documents:commit$/);
  assert.deepEqual(JSON.parse(requests[1].opts.body).writes[0].currentDocument,{exists:false});
  assert.deepEqual(JSON.parse(requests[2].opts.body).writes[0].currentDocument,{updateTime:entry.version});
  assert.equal(requests[1].opts.method,"POST");
});
