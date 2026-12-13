import { pathToFileURL } from "node:url";
import { writeFileSync } from "node:fs";
import * as yaml from "js-yaml";
import { readEvents } from "../lib/content.js";
import { eventRetention } from "../lib/events.js";

export function pruneEvents(write, now = Date.now()) {
  const eventsFile = "content/events.yml";
  const { expired, retained } = eventRetention(readEvents(eventsFile), now);
  if (expired.length) {
    if (write) writeFileSync(eventsFile, yaml.dump({ version: 1, items: retained }, { lineWidth: 100, noRefs: true }));
    console.log(`${eventsFile}: ${write ? "removed" : "eligible for removal"} ${expired.map(event => event.slug).join(", ")}.`);
  } else {
    console.log(`${eventsFile}: nothing due for removal.`);
  }
  return expired.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const write = process.argv[2] === "--write";
  if (process.argv.length > (write ? 3 : 2)) {
    throw new Error("Usage: node scripts/prune-published-content.mjs [--write]");
  }
  pruneEvents(write);
}
