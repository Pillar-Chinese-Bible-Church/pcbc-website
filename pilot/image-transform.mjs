import assert from "node:assert/strict";
import posthtml from "posthtml";
import { eleventyImageTransformPlugin } from "@11ty/eleventy-img";

export function imageTransform(input, options) {
  // Resolve only local files. The static release still owns optimized assets.
  let plugin;
  eleventyImageTransformPlugin({
    directories: { input, output: ".cache/pilot" },
    addJavaScriptFunction() {},
    htmlTransformer: { addPosthtmlPlugin(_, factory) { plugin = factory; } },
  }, {
    ...options, statsOnly: true, transformOnRequest: false,
    // The plugin otherwise retains a process-wide entry for every temporary
    // poster directory, including discarded drafts.
    useCache: input === "src",
  });
  return async (html, path) => {
    const result = await posthtml().use(tree => tree.match({ tag: "img" }, node => {
      const attrs = node.attrs;
      if (!Object.hasOwn(attrs, "eleventy:ignore"))
        assert.match(attrs.src, /^\/images\/[a-zA-Z0-9_-]+\.(?:jpe?g|webp|png)$/);
      return node;
    })).use(plugin({ page: { url: path, inputPath: input + "/index.njk" } })).process(html);
    return result.html;
  };
}
