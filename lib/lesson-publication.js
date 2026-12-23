import { isDeepStrictEqual } from "node:util";
import { load, JSON_SCHEMA } from "js-yaml";
import { assertLessons } from "./sunday-school.js";

// Validate both complete trees again, independent of portal validation.
// A lesson operation may replace one published row in place or append one.
export function assertLessonUpdate(before, after) {
  const read = text => assertLessons(load(text, { schema: JSON_SCHEMA })).items;
  const base = read(before), next = read(after);
  const changed = next.filter((lesson, index) => !isDeepStrictEqual(lesson, base[index]));
  if (next.length < base.length || changed.length !== 1 || !changed[0].published ||
      base.some((item, index) => item.id !== next[index].id ||
        (item.id === changed[0].id && !item.published))) {
    throw new Error("invalidLessonUpdate");
  }
  return changed[0].id;
}

// Rehearsal only. The live workflow never imports this module and the
// production dispatch allowlist continues to exclude lessons.
export const lessonScope = Object.freeze({
  enabled: false, collection: "content/sunday-school.yml", branchPrefix: "content/lesson-", images: false,
});
