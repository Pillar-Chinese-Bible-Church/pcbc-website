import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import assert from "node:assert/strict";
import { handleContact } from "./contact-message.mjs";

// A compare-and-set loop works across Cloud Run instances. TTL is only garbage
// collection. Use an isolated database and grant no website-content writes.
export function limiter(store, salt, clock = Date.now) {
  assert.ok(salt?.length >= 32, "Missing limiter secret");
  return async ip => {
    assert.ok(isIP(ip));
    const normalized = isIP(ip) === 6 ? new URL("http://[" + ip + "]/").hostname : ip;
    const start = clock();
    const day = new Date(start).toISOString().slice(0, 10);
    const key = createHmac("sha256", salt).update(day + ":" + normalized).digest("hex");
    for (let tries = 0; tries < 8; tries++) {
      const current = await store.read(key);
      const now = clock();
      const active = current && current.expiresAt > now;
      if (active && current.attempts >= 5) return false;
      const next = { attempts: active ? current.attempts + 1 : 1, expiresAt: active ? current.expiresAt : now + 60000 };
      if (await store.replace(key, current?.version, next)) return true;
    }
    throw new Error("Rate limit contention");
  };
}

export function firestoreCounters(database, authorizedFetch) {
  assert.match(database, /^pcbc-contact-limit-test(?:-[a-z0-9-]+)?$/);
  return counterStore(database, authorizedFetch);
}

// Only this exact database may be used for operational rate limits.
// The form identity must have no write access to published website content.
export function websiteCounters(authorizedFetch) {
  return counterStore("pcbc-website-form-limits", authorizedFetch);
}

function counterStore(database, authorizedFetch) {
  const root = "projects/pcbc-production/databases/" + database + "/documents";
  const endpoint = "https://firestore.googleapis.com/v1/" + root;
  const path = endpoint + "/contactAttempts/";
  return {
    async read(key) {
      const response = await authorizedFetch(path + key);
      if (response.status === 404) return;
      if (!response.ok) throw new Error("Limiter read failed");
      const { updateTime, fields } = await response.json();
      const attempts = Number(fields.attempts.integerValue);
      const expiresAt = Date.parse(fields.expiresAt.timestampValue);
      assert.ok(updateTime && Number.isInteger(attempts) && attempts > 0 && attempts <= 5 && Number.isFinite(expiresAt));
      return { version: updateTime, attempts, expiresAt };
    },
    async replace(key, version, { attempts, expiresAt }) {
      // Keep Firestore's complete timestamp (including microseconds) in the
      // JSON precondition. A URL timestamp can lose precision in some transports.
      const response = await authorizedFetch(endpoint + ":commit", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ writes: [{
          update: {name:root+"/contactAttempts/"+key, fields:{attempts:{integerValue:String(attempts)},
            expiresAt:{timestampValue:new Date(expiresAt).toISOString()}}},
          currentDocument: version ? {updateTime:version} : {exists:false},
        }] }),
      });
      if (response.ok) {
        const result=await response.json();
        assert.ok(result.writeResults?.length===1 && result.writeResults[0].updateTime);
        return true;
      }
      if ([400, 409, 412].includes(response.status) &&
          ["ALREADY_EXISTS", "FAILED_PRECONDITION", "ABORTED"].includes((await response.json()).error?.status)) return false;
      throw new Error("Limiter write failed");
    },
  };
}

// Only an independently verified transport can supply a visitor identity.
// Never read client-provided forwarding headers here.
export function contact({ host, trustedAddress, reserve, send, apiKey, assessment }) {
  assert.ok(host && trustedAddress && reserve && send);
  return async (request, transport) => {
    const address = () => {
      const ip = trustedAddress(transport);
      return isIP(ip) ? ip : undefined;
    };
    return handleContact(request, { host, apiKey, address, reserve, send, assessment });
  };
}
