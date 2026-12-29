// On small phones, even a 3x screen can use the compact photo. Restrict
// candidates only in this media query and keep the full desktop fallback.
// Both renderers run this after the image plugin generates the actual URLs.
export function mobilePhotos(tree) {
  tree.match({ tag: "picture" }, node => {
    if (!node.attrs?.["data-mobile-photo"]) return node;
    delete node.attrs["data-mobile-photo"];
    const sources = [];
    for (const { tag, attrs } of node.content) {
      if (!attrs?.srcset) continue;
      const compact = attrs.srcset.split(",").filter(value => {
        const width = value.match(/\s(\d+)w$/);
        return width && Number(width[1]) <= 640;
      });
      if (compact.length) sources.push({ tag: "source", attrs: {
        media: "(max-width: 640px)", type: tag === "img" ? "image/jpeg" : attrs.type,
        srcset: compact.join(","), sizes: attrs.sizes,
      } });
    }
    node.content.unshift(...sources);
    return node;
  });
  return tree;
}
