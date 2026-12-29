import { parentPort, workerData } from "node:worker_threads";
import { join } from "node:path";
import Image from "@11ty/eleventy-img";
import { imageTransform } from "./image-transform.mjs";

const { input, options } = workerData;
const transform = input && imageTransform(input, options);
parentPort.on("message", async ({ bytes, html, path, names }) => {
  if (names) {
    const entries = await Promise.all(names.map(async name => [name,
      await Image(join(input, "images", name), { ...options, statsOnly: true, useCache: false })]));
    return parentPort.postMessage(new Map(entries));
  }
  if (transform) return parentPort.postMessage(await transform(html, path));
  const variants = await Image(Buffer.from(bytes), { ...options, dryRun: true, useCache: false });
  parentPort.postMessage(Object.values(variants).flat().map(({ url, buffer }) => ({ url, buffer })));
});
