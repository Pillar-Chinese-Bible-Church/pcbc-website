import { execFileSync } from "node:child_process";
import { bulletinFiles } from "../lib/bulletin-images.js";
import { readSermons } from "../lib/sermons.js";

// The guarded workflow checks out the exact two-parent merge after validating
// its first parent and the complete path allowlist against the approved base.
const used = bulletinFiles(readSermons().items);
const added = execFileSync("git", ["diff", "--name-only", "--diff-filter=A", "-z", "HEAD^1", "HEAD"], { encoding: "utf8" });
for (const file of added.split("\0").filter(Boolean)) {
  if (!used.has(file)) throw new Error("Unreferenced bulletin file: " + file);
}
