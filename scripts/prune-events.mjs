import { writeFileSync } from "node:fs";
import yaml from "js-yaml";
import { readEvents } from "../lib/content.js";
import { eventRetention } from "../lib/events.js";

const write = process.argv[2] === "--write";
if (process.argv.length > (write ? 3 : 2)) {
  throw new Error("Usage: node scripts/prune-events.mjs [--write]");
}

const file = "content/events.yml";
const { expired, retained } = eventRetention(readEvents(file));
if (expired.length === 0) {
  console.log("No published events are due for removal.");
} else {
  console.log(`${write ? "Removed" : "Eligible for removal"}: ${expired.map(event => event.slug).join(", ")}`);
  if (write) writeFileSync(file, yaml.dump({ version: 1, items: retained }, { lineWidth: 100, noRefs: true }));
}
