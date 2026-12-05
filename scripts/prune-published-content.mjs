import { writeFileSync } from "node:fs";
import * as yaml from "js-yaml";
import { readEvents } from "../lib/content.js";
import { eventRetention } from "../lib/events.js";
import { pruneExpiredSermons, readSermons } from "../lib/sermons.js";

const write = process.argv[2] === "--write";
if (process.argv.length > (write ? 3 : 2)) {
  throw new Error("Usage: node scripts/prune-published-content.mjs [--write]");
}

const now = Date.now();
const eventsFile = "content/events.yml";
const sermonsFile = "content/sermons.yml";
const { expired, retained } = eventRetention(readEvents(eventsFile), now);
const sermons = readSermons(sermonsFile);
const keptSermons = pruneExpiredSermons(sermons, now);
const keptDates = new Set(keptSermons.items.map(sermon => sermon.date));
const expiredSermons = sermons.items.filter(sermon => !keptDates.has(sermon.date));

function report(file, content, removed) {
  if (!removed.length) {
    console.log(`${file}: nothing due for removal.`);
    return;
  }
  if (write) writeFileSync(file, yaml.dump(content, { lineWidth: 100, noRefs: true }));
  console.log(`${file}: ${write ? "removed" : "eligible for removal"} ${removed.join(", ")}.`);
}

// Compute and validate both changes before writing either collection.
report(eventsFile, { version: 1, items: retained }, expired.map(event => event.slug));
report(sermonsFile, keptSermons, expiredSermons.map(sermon => sermon.date));
