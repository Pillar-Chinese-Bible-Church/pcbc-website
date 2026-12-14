import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parsePortalYaml } from "yaml";
import { parseEvents } from "../lib/content.js";

// Mirror the portal's eventInput limits in addition to the shared JSON schema.
// Zod counts UTF-16 code units, as does String.length. See EVENT-CONTRACT.md.
const limits = { slug: 80, start: 40, end: 40, address: 500, map_url: 2000, registration_url: 2000, image: 200 };
const localized = ["title", "summary", "location", "joining", "details", "image_alt"];
const MiB = 1024 * 1024;

function checkLengths(event, path) {
  function check(field, value, limit) {
    if (value?.length > limit) {
      throw new Error(`${path}.${field}: portal limit is ${limit} UTF-16 code units, got ${value.length}`);
    }
  }
  for (const [field, limit] of Object.entries(limits)) check(field, event[field], limit);
  for (const field of localized) {
    for (const [language, value] of Object.entries(event[field] ?? {})) check(`${field}.${language}`, value, 12000);
  }
}

function checkImage(file, path) {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw new Error(`${path}: missing or empty portal image ${file}`);
  if (stat.size > 5 * MiB) throw new Error(`${path}: portal image exceeds 5 MiB (${file})`);
  // The portal identifies the format from the bytes, independently of the extension.
  const bytes = readFileSync(file);
  const png = bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  const jpeg = bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
  const webp = bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP";
  if (!png && !jpeg && !webp) throw new Error(`${path}: portal expects JPEG, PNG or WebP data in ${file}`);
}

export function checkPortalEvents(root = ".") {
  const file = join(root, "content/events.yml");
  if (statSync(file).size > 8 * MiB) throw new Error(`${file}: exceeds the portal's 8 MiB collection limit`);
  const source = readFileSync(file, "utf8");
  const items = parseEvents(source); // Website schema, required translations, dates and unique slugs.
  let portal;
  try {
    portal = parsePortalYaml(source);
  } catch (cause) {
    throw new Error(`${file}: portal YAML parsing failed: ${cause.message}`, { cause });
  }
  // The website has already validated the collection against the shared schema.
  if (!isDeepStrictEqual(portal, { version: 1, items })) {
    const index = items.findIndex((item, i) => !isDeepStrictEqual(item, portal?.items?.[i]));
    const location = index < 0 ? file : `${file} items[${index}]`;
    throw new Error(`${location}: portal and website interpret YAML differently. Quote ambiguous text such as "001".`);
  }
  // The portal validates all records before filtering samples, drafts or ended events.
  const checkedImages = new Set();
  for (const [index, event] of items.entries()) {
    const path = `${file} items[${index}] (${event.slug.slice(0, 80)})`;
    checkLengths(event, path);
    if (event.image && !checkedImages.has(event.image)) {
      checkImage(join(root, "src", event.image), `${path}.image`);
      checkedImages.add(event.image);
    }
  }
  return items;
}
