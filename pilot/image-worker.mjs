import { parentPort, workerData } from "node:worker_threads";
import Image from "@11ty/eleventy-img";
import { imageTransform } from "./image-transform.mjs";

const { input, options } = workerData;
const transform = input && imageTransform(input, options);
parentPort.on("message", async ({ bytes, html, path }) => {
  if (transform) return parentPort.postMessage(await transform(html, path));
  const variants = await Image(Buffer.from(bytes), { ...options, dryRun: true, useCache: false });
  parentPort.postMessage(Object.values(variants).flat().map(({ url, buffer }) => ({ url, buffer })));
});
