import fs from "node:fs";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { readYaml } from "./content.js";
import { paginateArchive } from "./archive.js";

const ajv = new Ajv({ allErrors: true });
addFormats(ajv);
const validate = ajv.compile(JSON.parse(fs.readFileSync(new URL("../schemas/lesson-v1.schema.json", import.meta.url), "utf8")));
const pageSize = 6;
const archivePath = number => number === 1 ? "/sunday-school/" : `/sunday-school/page/${number}/`;

export function readLessons() {
  return assertLessons(readYaml("content/sunday-school.yml"));
}

export function assertLessons(content) {
  if (content?.version !== 1 || !Array.isArray(content.items) || Object.keys(content).some(key => !["version", "items"].includes(key))) {
    throw new Error("Invalid Sunday School collection: expected version: 1 and items");
  }
  const ids = new Set();
  for (const item of content.items) {
    if (!validate(item)) throw new Error(`Invalid lesson ${item?.id || "(missing ID)"}: ${ajv.errorsText(validate.errors)}`);
    if (ids.has(item.id)) throw new Error(`Duplicate lesson ID: ${item.id}`);
    ids.add(item.id);
  }
  return content;
}

export function lessonData(content) {
  return lessonRoutes(assertLessons(content));
}
export function lessonRoutes(content) {
  const items = content.items.filter(item => item.published)
    .sort((a, b) => b.date.localeCompare(a.date) || (a.id < b.id ? -1 : 1))
    .map((item, index) => {
      // Preserve the published deck ID only. Never pass autoplay or other editor options through.
      const deck = item.slides_url && new URL(item.slides_url).pathname.split("/")[4];
      const base = `https://docs.google.com/presentation/d/e/${deck}/`;
      return {
        ...item, path: `/sunday-school/${item.id}/`,
        slides: deck && { open: base + "pub", embed: base + "embed?start=false&loop=false&delayms=3000" },
        back: index ? archivePath(Math.ceil(index / pageSize)) + "#lesson-" + item.id : archivePath(1),
      };
    });
  const [latest, ...past] = items;
  const archives = paginateArchive(past, pageSize, archivePath).map(page => ({ ...page, latest }));
  const entries = items.map((lesson, index) => ({
    path: lesson.path, lesson, newer: items[index - 1], older: items[index + 1],
  }));
  return { past, pages: [...archives, ...entries] };
}

// Only an explicit local preview can substitute fictional lessons.
export function lessonPreviewAllowed(env = process.env) {
  return env.SUNDAY_SCHOOL_PREVIEW === "1" && !env.CF_PAGES_BRANCH && env.NODE_ENV !== "production";
}
