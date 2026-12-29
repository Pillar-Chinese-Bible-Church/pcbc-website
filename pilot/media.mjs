import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm, mkdir, writeFile, symlink } from "node:fs/promises";
import { bulletinFiles, verifyBulletinFiles } from "../lib/bulletin-images.js";
import { Worker } from "node:worker_threads";
import { imageOptions } from "../eleventy.config.js";
import { variant } from "../google/release.mjs";
import { staticFiles } from "../google/workspace.mjs";

async function withImages(media, run) {
  const dir = await mkdtemp(join(tmpdir(), "pcbc-private-media-"));
  try {
    const images = join(dir, "images");
    await mkdir(images);
    for (const [name, bytes] of Object.entries(media)) {
      assert.equal(basename(name), name);
      await writeFile(join(images, name), bytes, { flag: "wx" });
    }
    return await run(dir, images);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function mediaWorkspace(data, run, renderPosters = true) {
  const files = bulletinFiles(data.content.sermons.items);
  const posters = renderPosters && data.content.events.items.some(row => row.image);
  if (!files.size && !posters) return run();
  return withImages(data.media, async (dir, images) => {
    await verifyBulletinFiles(new Map([...files].map(([path, image]) => [join(images, basename(path)), image])));
    if (posters) {
      for (const name of staticFiles().keys()) {
        if (name.startsWith("src/images/"))
          await symlink(new URL("../" + name, import.meta.url), join(images, basename(name)));
      }
    }
    if (!posters) return await run();
    return await isolated(dir, send => run((html, path) => send({ html, path })));
  });
}

// Eleventy Image's path-existence map outlives useCache:false, even for
// Buffer inputs. Keep dynamic files and variant generation in short-lived
// workers. A single review reuses one worker sequentially across its pages.
let running = 0;
const waiting = [];
async function isolated(input, run) {
  if (running < 4) running++;
  else {
    assert(waiting.length < 32, "Poster queue full");
    await new Promise(resolve => waiting.push(resolve));
  }
  let worker;
  try {
    worker = new Worker(new URL("./image-worker.mjs", import.meta.url), {
      workerData: { input, options: imageOptions() }, env: {}, execArgv: [],
    });
    let pending;
    const stopped = new Promise((_, reject) => {
      worker.once("error", reject);
      worker.once("exit", () => reject(Error("Image worker stopped")));
    });
    worker.on("message", value => {
      const resolve = pending;
      pending = undefined;
      resolve(value);
    });
    const send = payload => new Promise(resolve => {
      assert(!pending);
      pending = resolve;
      worker.postMessage(payload);
    });
    return await Promise.race([stopped, run(send)]);
  } finally {
    try { await worker?.terminate(); }
    finally {
      if (waiting.length) waiting.shift()();
      else running--;
    }
  }
}

// Use verified bytes for dimensions and the approved inventory for URLs.
// A statsOnly urlFormat bypasses Eleventy’s process-wide path cache, even
// for buffers. Never guess a variant or retain private bytes in the worker.
async function approvedStats(read, paths, name) {
  const [bytes, variants, { default: sharp }, { Image }] = await Promise.all([
    read(name), paths(name), import("sharp"), import("@11ty/eleventy-img"),
  ]);
  const urls = new Set(variants);
  assert(urls.size > 0 && urls.size === variants.length && variants.every(path => variant.test(path)));
  assert(variants.every(path => path.slice(0, 14) === variants[0].slice(0, 14)), "Mixed poster variants");
  const image = new Image(bytes, { ...imageOptions(), statsOnly: true, useCache: false,
    urlFormat({ width, format }) {
      const path = variants.find(path => path.endsWith("-" + width + "." + format));
      assert(path && urls.delete(path), "Missing approved poster size");
      return "/" + path;
    },
  });
  const stats = image.getFullStats(await sharp(bytes).metadata());
  assert.equal(urls.size, 0, "Unexpected approved poster size");
  return stats;
}

// Share only derived dimensions and URLs inside one verified view. A new
// release or time window gets a new map. A failed read remains retryable.
export function posterMetadata(read, paths) {
  const cache = new Map();
  async function load(names) {
    if (paths) {
      const result = new Map();
      // Limit the number of full-resolution images in memory on a homepage.
      for (let start = 0; start < names.length; start += 3) {
        await Promise.all(names.slice(start, start + 3).map(async name =>
          result.set(name, await approvedStats(read, paths, name))));
      }
      return result;
    }
    const media = {};
    for (const name of names) media[name] = await read(name);
    return withImages(media, dir => isolated(dir, send => send({ names })));
  }
  return async paths => {
    const names = [...new Set(paths.map(path => path.slice("/images/".length)))];
    const missing = names.filter(name => !cache.has(name));
    if (missing.length) {
      const batch = load(missing).catch(error => {
        for (const name of missing) cache.delete(name);
        throw error;
      });
      for (const name of missing) cache.set(name, batch);
    }
    return new Map(await Promise.all(names.map(async name =>
      ["/images/" + name, (await cache.get(name)).get(name)])));
  };
}

export function posterVariants(bytes) {
  return isolated(undefined, send => send({ bytes }));
}
