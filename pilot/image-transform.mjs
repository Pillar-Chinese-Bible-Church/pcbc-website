import assert from "node:assert/strict";
import posthtml from "posthtml";

async function loadPlugin(input, options) {
  const { eleventyImageTransformPlugin } = await import("@11ty/eleventy-img");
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
  return plugin;
}

export function imageTransform(input, options) {
  let pending;
  return async (html, path) => {
    // Ignored thumbnails need only the normal PostHTML serialization
    // and removal of Eleventy directives. Resolve no image URLs here.
    const result = await posthtml().use(async tree => {
      let resize = false;
      const ignored = [];
      tree.match({ tag: "img" }, node => {
        const attrs = node.attrs;
        if (Object.hasOwn(attrs, "eleventy:ignore")) ignored.push(attrs);
        else {
          assert.match(attrs.src, /^\/images\/[a-zA-Z0-9_-]+\.(?:jpe?g|webp|png)$/);
          resize = true;
        }
        return node;
      });
      if (!resize) {
        for (const attrs of ignored)
          for (const key of Object.keys(attrs)) if (key.startsWith("eleventy:")) delete attrs[key];
        return tree;
      }
      const plugin = await (pending ??= loadPlugin(input, options));
      return plugin({ page: { url: path, inputPath: input + "/index.njk" } })(tree);
    }).process(html);
    return result.html;
  };
}
