import { execFileSync } from "node:child_process";
import { assertAddedBulletinFiles } from "../lib/bulletin-images.js";
import { readSermons } from "../lib/sermons.js";

// The guarded workflow checks out the exact two-parent merge after validating
// its first parent and the complete path allowlist against the approved base.
const added = execFileSync("git", ["diff", "--name-only", "--diff-filter=A", "-z", "HEAD^1", "HEAD"], { encoding: "utf8" });
assertAddedBulletinFiles(readSermons().items, added.split("\0").filter(Boolean));
