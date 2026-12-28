import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm, mkdir, writeFile, symlink } from "node:fs/promises";
import { bulletinFiles, verifyBulletinFiles } from "../lib/bulletin-images.js";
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
    return await run(posters.length ? dir : undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
