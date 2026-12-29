// Run from the website checkout. Results are JSON Lines, in milliseconds.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { candidate } from "../../google/direct-content.mjs";
import { render, reviewPaths } from "../../google/direct-render.mjs";
import { at, changes, fixture, memory } from "./fixture.mjs";
import { privatePilot, templateBuild } from "../../pilot/preview.mjs";

const data = fixture(), build = templateBuild(data, "offline");
const pilot = privatePilot({ store: memory(data), build, clock: () => at, calendarAt: at, contactKey: "offline" });
const inputs = await changes(data, (await pilot.readActive()).releaseId);
for (let pair = 1; pair <= Number(process.argv[2] || 20); pair++) {
  for (const [kind, input] of Object.entries(inputs)) {
    const dir = mkdtempSync(join(tmpdir(), "pcbc-baseline-"));
    try {
      const row = { pair, kind };
      const baseline = () => {
        const start = performance.now();
        const proposed = candidate(data, input, at, build);
        const { pages, manifest } = render(proposed, dir, at, "offline", undefined, reviewPaths(input), at);
        row.staticMs = performance.now() - start;
        row.files = Object.keys(manifest.files).length;
        return pages;
      };
      const selected = async () => {
        const start = performance.now();
        const { pages } = await pilot.preview(input);
        row.selectedMs = performance.now() - start;
        row.pages = Object.keys(pages).length;
        return pages;
      };
      const [original, proposed] = pair % 2 ? [baseline(), await selected()] : [await selected(), baseline()].reverse();
      for (const path of reviewPaths(input)) assert.ok(original[path] && original[path] === proposed[path], path);
      console.log(JSON.stringify(row));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
