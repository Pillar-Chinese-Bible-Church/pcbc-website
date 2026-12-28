import assert from "node:assert/strict";
import { digest, canonical } from "./release.mjs";

// rendererFingerprint includes the template, browser asset, policies and
// configuration code. Also bind the two runtime inputs for preview reuse.
export function contactFingerprint(renderer, mode, key) {
  assert.ok(["production", "verify-only", "review-delivery"].includes(mode));
  assert.ok(typeof key === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(key));
  return digest(canonical({ renderer, mode, publicSiteKey: key }));
}

export function productionFingerprint(renderer, key) {
  return contactFingerprint(renderer, "production", key);
}
