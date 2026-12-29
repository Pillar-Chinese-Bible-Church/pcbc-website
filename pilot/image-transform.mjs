import assert from "node:assert/strict";
import posthtml from "posthtml";
import { mobilePhotos } from "../lib/mobile-photos.js";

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

// Convert Eleventy Image's public generateObject result to a PostHTML tree.
// Keep localized alt text, crop styles and sizes specific to the current page.
function pictureNode(object) {
  const [tag] = Object.keys(object);
  const { "@children": children, ...attrs } = object[tag];
  return { tag, attrs, ...(children && { content: children.filter(Boolean).map(pictureNode) }) };
}

export function imageTransform(input, options, { lookup, capture } = {}) {
  let pending;
  return async (html, path, metadata) => {
    // Ignored thumbnails need only the normal PostHTML serialization
    // and removal of Eleventy directives. Resolve no image URLs here.
    const result = await posthtml().use(async tree => {
      let resize = false;
      const ignored = [], posters = [], originals = [];
      tree.match({ tag: "img" }, node => {
        const attrs = node.attrs;
        if (Object.hasOwn(attrs, "eleventy:ignore")) ignored.push(attrs);
        else if (metadata?.has(attrs.src)) {
          assert(metadata.get(attrs.src));
          posters.push(node);
          // Skip the file-based transform for verified in-memory posters.
          node.tag = "pcbc-poster";
        } else {
          assert.match(attrs.src, /^\/images\/[a-zA-Z0-9_-]+\.(?:jpe?g|webp|png)$/);
          if (lookup || capture) {
            const key = JSON.stringify([path, attrs]);
            const hit = lookup?.(key);
            if (hit) return hit;
            if (capture) originals.push([key, node]);
          }
          resize = true;
        }
        return node;
      });
      if (!resize) {
        for (const attrs of ignored)
          for (const key of Object.keys(attrs)) if (key.startsWith("eleventy:")) delete attrs[key];
      } else {
        const plugin = await (pending ??= loadPlugin(input, options));
        await plugin({ page: { url: path, inputPath: input + "/index.njk" } })(tree);
        mobilePhotos(tree);
      }
      // The plugin mutates nodes in place. Cache only its final markup, never
      // anything else in the page or a mutable PostHTML tree.
      for (const [key, node] of originals) capture.set(key, tree.render([node]));
      if (posters.length) {
        const { generateObject } = await import("@11ty/eleventy-img");
        for (const node of posters) {
          const picture = generateObject(metadata.get(node.attrs.src), node.attrs, {}, options);
          Object.assign(node, pictureNode(picture));
        }
      }
      return tree;
    }).process(html);
    return result.html;
  };
}
