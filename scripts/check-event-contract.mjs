import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkPortalEvents } from "./check-portal-events.mjs";

export const schemaDigest = schema => createHash("sha256")
  .update(JSON.stringify(schema)).digest("hex");

export function assertPortalContract(schema, lock) {
  if (lock.version !== 1 || !/^[a-f0-9]{64}$/.test(lock.sha256)
      || lock.consumer?.repository !== "Pillar-Chinese-Bible-Church/pcbc-dashboard"
      || !/^[a-f0-9]{40}$/.test(lock.consumer?.commit)
      || lock.consumer?.schemaPath !== "src/features/website/event-v1.schema.json") {
    throw new Error("Invalid portal event contract lock. See EVENT-CONTRACT.md.");
  }
  if (schemaDigest(schema) !== lock.sha256) {
    throw new Error("Event schema differs from the verified church portal contract; this hides ALL portal events (schemaMismatch). Restore compatibility or coordinate both repositories using EVENT-CONTRACT.md. Do not refresh the lock just to pass this check.");
  }
}

export function checkEventContract() {
  const read = name => JSON.parse(readFileSync(new URL(`../schemas/${name}`, import.meta.url), "utf8"));
  assertPortalContract(read("event-v1.schema.json"), read("portal-event-contract.json"));
  return checkPortalEvents();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkEventContract();
  console.log("Event schema, records and images passed portal compatibility checks.");
}
