import { execFileSync } from "node:child_process";
import { validSha } from "../lib/portal-publication.js";
import { assertLessonUpdate, lessonScope } from "../lib/lesson-publication.js";

// The validation job has fetched both exact commits before installing packages.
// Read Git objects directly so working-tree changes cannot affect the decision.
export function checkLessonTrees({ base, target }, git = args =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 })) {
  function read(sha) {
    if (!validSha(sha)) throw new Error("invalidRevision");
    const path = lessonScope.collection;
    if (!git(["ls-tree", sha, "--", path]).startsWith("100644 blob ")) throw new Error("invalidLessonFile");
    return git(["show", sha + ":" + path]);
  }
  return assertLessonUpdate(read(base), read(target));
}
