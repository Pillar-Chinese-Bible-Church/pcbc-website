import { approved } from "./snapshot.mjs";
// Selected-page proofs cannot authorize a full-manifest v1 publication.
import { mediaWorkspace } from "./media.mjs";
import { readFileSync } from "node:fs";
import { publicPosters } from "../google/posters.mjs";
import { candidate, hydrate, requireInput, keys } from "../google/direct-content.mjs";
import { canonical, digest } from "../google/release.mjs";
import { rendererFingerprint, withRenderer } from "../google/workspace.mjs";
import { inert, reviewPaths, previewPages } from "../google/direct-render.mjs";
import { sameWindow } from "../google/preview-cache.mjs";
import { renderer } from "./pages.mjs";
import { windowFor } from "./window.mjs";

export function templateBuild(data, contactKey) {
  const modules = ["pages.mjs", "media.mjs", "image-transform.mjs", "image-worker.mjs", "window.mjs", "preview.mjs", "../google/direct-render.mjs",
    "../google/direct-content.mjs", "../google/posters.mjs"];
  return digest(canonical([contactKey, withRenderer(data, rendererFingerprint),
    ...modules.map(path => digest(readFileSync(new URL(path, import.meta.url))))]));
}

export function privatePilot({ store, clock, build, calendarAt, contactKey }) {
  const engine = renderer(calendarAt, contactKey);
  async function base() {
    const pointer = await store.doc("website/active");
    requireInput(!pointer.fields.websiteBuild || pointer.fields.websiteBuild.stringValue === build, 409, "buildChanged");
    const view = await approved(store, pointer, build);
    return { pointer, view };
  }
  async function readActive() {
    const { view } = await base();
    return { ...view.summary, content: view.content, build };
  }
  async function prepare(input) {
    keys(input, ["baseReleaseId", "collection", "key", "row", "media"]);
    const { pointer, view } = await base();
    requireInput(input.baseReleaseId === view.summary.releaseId, 409, "stale");
    const now = clock();
    const data = candidate(await hydrate(store, view), input, now, build);
    await publicPosters(data, now, []);
    const paths = input.collection === "lessons" && !input.row ? [] : reviewPaths(input);
    // Include related lists in the pilot comparison without widening the
    // Portal's live route allowlist or adding any form controls.
    if (input.collection === "lessons" || (input.collection === "events" && input.row)) {
      const list = input.collection === "lessons" ? "/sunday-school/" : "/";
      for (const prefix of ["", "/en", "/zh-hant"]) paths.push(prefix + list);
    }
    const pages = await mediaWorkspace(data, async transform => {
      const render = transform ? renderer(calendarAt, contactKey, "src", transform) : engine;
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
    return { data, pointer, view, now, proof: { baseReleaseId: input.baseReleaseId, sourceSha: data.content.sourceSha, build, previewDigest, pages } };
  }
  const preview = async input => (await prepare(input)).proof;
  async function verify(input, proof) {
    const current = await preview(input);
    requireInput(canonical(proof) === canonical(current), 409, "previewChanged");
  }
  return { readActive, preview, verify, prepare };
}
