import test from "node:test";
import assert from "node:assert/strict";
import { handleContact } from "../google/contact-message.mjs";
const recipient = "info@pillarcbc.org";
const payload = { name: "Visitor", email: "visitor@example.com", topic: "visit", message: "I would like to visit on Sunday.", token: "challenge", language: "en" };
function setup(overrides = {}) {
  return {host:"pillarcbc.org",apiKey:"private-token",address:()=>"192.0.2.1",reserve:async()=>true,
    assessment:{siteKey:"public-sitekey",verify:async token=>fetch("https://test.invalid/assessment",{body:JSON.stringify({token})})},
    send:fetch,...overrides};
}
const onRequest=({request,env})=>handleContact(request,env);
function request(data = payload, headers = {}) {
  return new Request("https://pillarcbc.org/api/contact", { method: "POST", headers: { Origin: "https://pillarcbc.org", "Content-Type": "application/json", ...headers }, body: JSON.stringify(data) });
}
function mockNetwork(t, { challenge = {}, email = {}, emailStatus = 200, failure = false } = {}) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    if (failure) throw new Error("provider includes sensitive content");
    if (url.endsWith("/assessment")) return Response.json({ success: true, hostname: "pillarcbc.org", action: "contact", ...challenge });
    return Response.json({ id: "test-resend-message-id", ...email }, { status: emailStatus });
  });
  return calls;
}
test("unconfigured endpoint fails closed; public config contains only sitekey", async t => {
  const calls = mockNetwork(t);
  const response = await onRequest({ request: request(), env: setup({ assessment: undefined }) });
  assert.equal(response.status, 503);
  assert.equal(calls.length, 0);
  const config = await onRequest({ request: new Request("https://pillarcbc.org/api/contact"), env: setup() });
  assert.deepEqual(await config.json(), { code: "ready", siteKey: "public-sitekey" });
  assert.equal(config.headers.get("cache-control"), "no-store");
});
test("verified submissions use fixed recipient and sender, with visitor as Reply-To", async t => {
  const calls = mockNetwork(t);
  const response = await onRequest({ request: request({ ...payload, to: "attacker@example.com", from: "attacker@example.com" }), env: setup() });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).code, "accepted");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://api.resend.com/emails");
  assert.equal(calls[1].options.headers.Authorization, "Bearer private-token");
  assert.deepEqual(calls[1].body.to, [recipient]);
  assert.equal(calls[1].body.from, "website@pillarcbc.org");
  assert.equal(calls[1].body.reply_to, payload.email);
  assert.match(calls[1].body.text, /I would like to visit/);
  assert.equal(calls[1].body.html, undefined);
});
test("rejects bad input, large bodies, cross-origin requests and unapproved hosts", async t => {
  const calls = mockNetwork(t);
  for (const data of [null, [], { ...payload, name: "name\r\nBcc: bad" }, { ...payload, email: "a@example.com\nBcc:b@example.com" }, { ...payload, topic: "constructor" }, { ...payload, message: "short" }, { ...payload, token: "" }, { ...payload, website: "bot" }, { ...payload, regarding: "x".repeat(161) }]) {
    assert.equal((await onRequest({ request: request(data), env: setup() })).status, 400);
  }
  assert.equal((await onRequest({ request: request({ ...payload, message: "x".repeat(25000) }), env: setup() })).status, 413);
  assert.equal((await onRequest({ request: request(payload, { Origin: "https://other.example" }), env: setup() })).status, 403);
  assert.equal((await onRequest({ request: new Request("https://another.test/api/contact"), env: setup() })).status, 503);
  assert.equal(calls.length, 0);
});
test("wrong-host, invalid and wrong-action challenges cannot send email", async t => {
  for (const challenge of [{ success: false }, { hostname: "other.example" }, { action: "other" }]) {
    const calls = mockNetwork(t, { challenge });
    assert.equal((await onRequest({ request: request(), env: setup() })).status, 403);
    assert.equal(calls.length, 1);
    t.mock.restoreAll();
  }
});
test("provider rejection, malformed responses and network failure never report success or leak content", async t => {
  for (const options of [{ emailStatus: 401 }, { emailStatus: 429 }, { email: { id: undefined } }, { email: { id: "" } }, { email: { name: "validation_error", message: "private provider detail" } }, { failure: true }]) {
    const calls = mockNetwork(t, options);
    const response = await onRequest({ request: request(), env: setup() });
    assert.ok(response.status >= 500);
    assert.doesNotMatch(await response.text(), /private|sensitive|visitor/);
    assert.ok(calls.length <= 2);
    t.mock.restoreAll();
  }
});
test("an outage before handoff has a distinct code and never calls the mail provider", async () => {
  for (const verify of [
    async () => new Response(null, {status:503}),
    async () => { throw Error("private details"); },
    async () => new Response("invalid json"),
  ]) {
    let calls = 0;
    const response = await handleContact(request(), setup({
      assessment:{siteKey:"public-sitekey", verify},
      send:async () => { calls++; },
    }));
    assert.equal(calls, 0);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {code:"verification_unavailable"});
  }
});

test("limiter failure or exhausted quota never reaches verification or delivery", async t => {
  const calls = mockNetwork(t);
  assert.equal((await handleContact(request(),setup({reserve:undefined}))).status,503);
  const response=await handleContact(request(),setup({reserve:async()=>{throw Error("counter unavailable");}}));
  assert.equal(response.status,503);
  assert.deepEqual(await response.json(),{code:"verification_unavailable"});
  const denied=await onRequest({request:request(),env:setup({reserve:async()=>false})});
  assert.equal(denied.status,429);
  assert.equal(denied.headers.get("Retry-After"),"60");
  assert.equal(calls.length,0);
});

test("correctable inputs return only an allowlisted field before limiting, verification or delivery", async t => {
  const calls = mockNetwork(t);
  let reservations = 0;
  const env = setup({ reserve: async () => { reservations++; return true; } });
  for (const [field, value] of [["name", "   "], ["message", "  12345678"], ["email", "a@localhost"], ["topic", "unknown"]]) {
    const response = await handleContact(request({ ...payload, [field]: value }), env);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { code: "invalid", field });
  }
  assert.equal(reservations, 0);
  assert.equal(calls.length, 0);
});
