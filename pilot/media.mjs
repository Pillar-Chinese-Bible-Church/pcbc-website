import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm, mkdir, writeFile, symlink } from "node:fs/promises";
import { bulletinFiles, verifyBulletinFiles } from "../lib/bulletin-images.js";
import { Worker } from "node:worker_threads";
import { imageOptions } from "../eleventy.config.js";
import { staticFiles } from "../google/workspace.mjs";

export async function mediaWorkspace(data, run) {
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
          await symlink(new URL("../" + name, import.meta.url), join(images, basename(name)));
      }
    }
    if (!posters.length) return await run();
    return await isolated(dir, send => run((html, path) => send({ html, path })));
  } finally { await rm(dir, { recursive: true, force: true }); }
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

export function posterVariants(bytes) {
  return isolated(undefined, send => send({ bytes }));
}
