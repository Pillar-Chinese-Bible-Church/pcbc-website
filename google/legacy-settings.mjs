import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonical, digest } from "./release.mjs";

export const seed=JSON.parse(readFileSync(new URL("direct-seed.json",import.meta.url)));
// Last approved settings before Git took ownership. A different snapshot
// requires reconciliation, even when its own revision proof is valid.
export const handoffSettings = "8519423f3d43dca2e32f4586e2d865e0b7070563f8293a7f3b74efe5186fb6c4";
// Canonical settings from c996594, for verifying original v1 proofs only.
// Never use this file to populate the rendering workspace.
const legacyBytes = readFileSync(new URL("legacy-settings.json", import.meta.url));
assert.equal(digest(legacyBytes), handoffSettings);
assert.equal(canonical(JSON.parse(legacyBytes)), legacyBytes.toString());

export const legacySettings = () => JSON.parse(legacyBytes);

export function expandLegacy(stored) {
  if (!Object.hasOwn(stored, "settingsRef")) return stored;
  const { settingsRef, ...content } = stored;
  assert.equal(content.version, 1);
  assert.equal(settingsRef, handoffSettings);
  assert(!Object.hasOwn(content, "settings"));
  return { ...content, settings: legacySettings() };
}
