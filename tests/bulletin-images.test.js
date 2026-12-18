import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import sharp from "sharp";
import { bulletinFiles, verifyBulletinFiles } from "../lib/bulletin-images.js";
import { assertSermon } from "../lib/sermons.js";

test("only verified published images are served, with accurate dimensions and no private references", async t => {
  const root = await mkdtemp(join(tmpdir(), "bulletin-images-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = await sharp({ create: { width: 80, height: 40, channels: 3, background: "blue" } }).jpeg().toBuffer();
  const sha256 = createHash("sha256").update(data).digest("hex");
  const image = { width: 80, height: 40, sha256 };
  const text = { zh: "讲道", en: "Sermon" };
  const sermon = { date: "2026-12-20", published: true, title: text, speaker: text, recording: "pending",
    bulletin: { program: [{ label: text }], announcements: [{ image, heading: text, text }] } };
  assertSermon(sermon);
  assert.deepEqual([...bulletinFiles([sermon, sermon]).keys()], ["src/images/bulletin-" + sha256 + ".jpg"]);
  assert.equal(bulletinFiles([{ ...sermon, published: false }, { ...sermon, sample: true }]).size, 0);
  const path = join(root, "test.jpg");
  const verify = img => verifyBulletinFiles(new Map([[path, img]]));
  await writeFile(path, data);
  await verify(image);
  await assert.rejects(verify({ ...image, height: 41 }), /Invalid bulletin JPEG/);
  await assert.rejects(verify({ ...image, sha256: "0".repeat(64) }), /digest/);
  await writeFile(path, Buffer.alloc(250001));
  await assert.rejects(verify(image), /Invalid bulletin attachment/);
  image.url = "/apps/slides/images?id=private";
  assert.throws(() => assertSermon(sermon), /Invalid sermon/);
});
