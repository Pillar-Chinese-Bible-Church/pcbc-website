// Only used in isolated fixture processes. This domain-separated proof is
// deliberately incompatible with the publisher's full-manifest approval.
import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm, mkdir, writeFile, symlink } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { bulletinFiles, verifyBulletinFiles } from "../../lib/bulletin-images.js";
import { publicPosters } from "../../google/posters.mjs";
import { candidate, hydrate, readPublished, requireInput } from "../../google/direct-content.mjs";
import { canonical, digest } from "../../google/release.mjs";
import { rendererFingerprint, staticFiles, withRenderer } from "../../google/workspace.mjs";
import { inert, reviewPaths, previewPages } from "../../google/direct-render.mjs";
import { sameWindow } from "../../google/preview-cache.mjs";
import { renderer } from "./pages.mjs";
import { windowFor } from "./window.mjs";

export function templateBuild(data) {
  const modules = ["pages.mjs", "window.mjs", "preview.mjs", "../../google/direct-render.mjs",
    "../../google/direct-content.mjs", "../../google/posters.mjs"];
  return digest(canonical([withRenderer(data, rendererFingerprint),
    ...modules.map(path => digest(readFileSync(new URL(path, import.meta.url))))]));
}

async function mediaWorkspace(data, run) {
  const files = bulletinFiles(data.content.sermons.items);
  const posters = data.content.events.items.filter(row => row.image);
  if (!files.size && !posters.length) return run();
  const dir = await mkdtemp(join(tmpdir(), "pcbc-private-media-"));
  try {
    const images = join(dir, "images");
    await mkdir(images);
    for (const [name, bytes] of Object.entries(data.media)) {
      assert.equal(basename(name), name);
      await writeFile(join(images, name), bytes, { flag: "wx" });
    }
    await verifyBulletinFiles(new Map([...files].map(([path, image]) => [join(images, basename(path)), image])));
    if (posters.length) {
      for (const name of staticFiles().keys()) {
        if (name.startsWith("src/images/"))
          await symlink(new URL("../../" + name, import.meta.url), join(images, basename(name)));
      }
    }
    return await run(posters.length ? dir : undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export function privatePilot({ store, clock, build, calendarAt }) {
  const engine = renderer(calendarAt);
  async function base() {
    const pointer = await store.doc("website/active");
    const view = await readPublished(store, pointer);
    return { pointer, view };
  }
  async function readActive() {
    const { view } = await base();
    return { ...view.summary, content: view.content, build };
  }
  async function preview(input) {
    const { pointer, view } = await base();
    requireInput(input.baseReleaseId === view.summary.releaseId, 409, "stale");
    const now = clock();
    const data = candidate(await hydrate(store, view), input, now, build);
    await publicPosters(data, now, []);
    const paths = reviewPaths(input);
    // Include related lists in the pilot comparison without widening the
    // Portal's live route allowlist or adding any form controls.
    if (input.collection === "lessons" || (input.collection === "events" && input.row)) {
      const list = input.collection === "lessons" ? "/sunday-school/" : "/";
      for (const prefix of ["", "/en", "/zh-hant"]) paths.push(prefix + list);
    }
    const pages = await mediaWorkspace(data, async dir => {
      const render = dir ? renderer(calendarAt, dir) : engine;
      const views = render.views(data.content, now);
      const result = new Map();
      for (const path of paths) {
        const html = await views.render(path + "index.html");
        if (html !== undefined) result.set(path, inert(html, render.css, data.content, path));
      }
      return previewPages(paths, path => result.get(path));
    });
    requireInput(pages && Object.hasOwn(pages, paths[0]), 413, "previewUnavailable");
    const { week, ends } = windowFor(data.content, now);
    const previewDigest = digest(canonical(["private-render-pilot-v1", build, view.summary,
      input, data.contentRevision, week, ends, pages]));
    requireInput(canonical(await store.doc("website/active")) === canonical(pointer) &&
      sameWindow(data, now, clock()), 409, "previewChanged");
    return { baseReleaseId: input.baseReleaseId, sourceSha: data.content.sourceSha, build, previewDigest, pages };
  }
  async function verify(input, proof) {
    const current = await preview(input);
    requireInput(canonical(proof) === canonical(current), 409, "previewChanged");
  }
  return { readActive, preview, verify };
}
