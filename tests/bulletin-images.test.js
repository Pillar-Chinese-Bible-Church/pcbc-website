import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import sharp from "sharp";
import { assertAddedBulletinFiles, bulletinFiles, verifyBulletinFiles, writeBulletinCovers } from "../lib/bulletin-images.js";
import { assertSermon } from "../lib/sermons.js";

const text = { zh: "讲道", en: "Sermon" };
const cover = { width: 1240, height: 530, sha256: "a".repeat(64) };
const file = image => "src/images/bulletin-" + image.sha256 + ".jpg";
const notice = image => ({ image, heading: text, text });
const service = bulletin => ({
  date: "2026-12-20", published: true, title: text, speaker: text, recording: "pending",
  bulletin: { program: [{ label: text }], announcements: [], ...bulletin },
});

test("the optional email cover accepts only the finished JPEG reference", () => {
  assertSermon(service({}));
  assertSermon(service({ email_cover: cover }));
  for (const email_cover of [null, { sha256: cover.sha256 }, { ...cover, width: 620 }, { ...cover, height: 265 },
    { ...cover, sha256: "A".repeat(64) }, { ...cover, sha256: "abc" }, { ...cover, uploadId: "private" },
    { ...cover, zoom: 1 }, { ...cover, url: "https://example.org/image.jpg" }]) {
    assert.throws(() => assertSermon(service({ email_cover })), /Invalid sermon/);
  }
});

test("a cover alone must pass file verification and be referenced by a published bulletin", async t => {
  const root = await mkdtemp(join(tmpdir(), "bulletin-cover-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = await sharp({ create: { width: 1240, height: 530, channels: 3, background: "navy" } }).jpeg().toBuffer();
  const image = { ...cover, sha256: createHash("sha256").update(bytes).digest("hex") };
  const sermon = service({ email_cover: image });
  const files = bulletinFiles([sermon]);
  assert.deepEqual(files, new Map([[file(image), image]]));
  assertAddedBulletinFiles([sermon], [file(image)]);
  assert.throws(() => assertAddedBulletinFiles([sermon], [file(image), file(cover)]), /Unreferenced/);
  const hidden = [{ ...sermon, published: false }, { ...sermon, sample: true }, service({})];
  assert.throws(() => assertAddedBulletinFiles(hidden, [file(image)]), /Unreferenced/);
  const path = join(root, "cover.jpg");
  const verify = () => verifyBulletinFiles(new Map([[path, files.get(file(image))]]));
  await assert.rejects(verify(), { code: "ENOENT" });
  await writeFile(path, bytes);
  await verify();
  await writeFile(path, Buffer.from("changed"));
  await assert.rejects(verify(), /digest/);
});

test("30 announcement images leave room for a cover and shared hashes must agree", () => {
  const announcements = Array.from({ length: 30 }, (_, i) =>
    notice({ ...cover, sha256: String(i).padStart(64, "0") }));
  const sermon = service({ email_cover: cover, announcements });
  assertSermon(sermon);
  assertAddedBulletinFiles([sermon], [file(cover), ...announcements.map(item => file(item.image))]);
  assert.equal(bulletinFiles([sermon]).size, 31);
  announcements.push(notice(cover));
  assert.throws(() => assertSermon(sermon), /Invalid sermon/);
  announcements.shift();
  assertSermon(sermon);
  assert.equal(bulletinFiles([sermon]).size, 30);
  announcements[0] = notice({ ...cover, width: 100 });
  assert.throws(() => bulletinFiles([sermon]), /Inconsistent bulletin image dimensions/);
});

test("only verified published images are served, with accurate dimensions and no private references", async t => {
  const root = await mkdtemp(join(tmpdir(), "bulletin-images-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = await sharp({ create: { width: 80, height: 40, channels: 3, background: "blue" } }).jpeg().toBuffer();
  const sha256 = createHash("sha256").update(data).digest("hex");
  const image = { width: 80, height: 40, sha256 };
  const sermon = service({ announcements: [notice(image)] });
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

test("a recrop and a reset change only the selected published Sunday's cover", async t => {
  const root = await mkdtemp(join(tmpdir(), "sunday-covers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // A panoramic replacement must crop horizontally without exceeding its height.
  await sharp({ create: { width: 1800, height: 400, channels: 3, background: "gray" } })
    .jpeg().toFile(join(root, "building.jpg"));
  const read = name => readFile(join(root, "images/bulletins", name));
  const second = { ...service({}), date: "2026-12-27" };
  const build = email_cover => writeBulletinCovers([service({ email_cover }), second,
    { ...second, date: "2026-12-13", sample: true }, { ...second, date: "2026-12-06", published: false },
    { ...second, date: "2026-11-29", bulletin: undefined }], root, root);
  for (const background of ["navy", "white"]) {
    const bytes = await sharp({ create: { width: 1240, height: 530, channels: 3, background } }).jpeg().toBuffer();
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await writeFile(join(root, `bulletin-${sha256}.jpg`), bytes);
    await build({ ...cover, sha256 });
    assert.deepEqual(await read("2026-12-20/cover.jpg"), bytes);
    assert.deepEqual(await read("2026-12-27/cover.jpg"), await read("default.jpg"));
  }
  await build();
  const fallback = await read("default.jpg");
  assert.deepEqual(await read("2026-12-20/cover.jpg"), fallback);
  const { width, height, format } = await sharp(fallback).metadata();
  assert.deepEqual([width, height, format], [1240, 530, "jpeg"]);
  for (const date of ["2026-12-13", "2026-12-06", "2026-11-29"])
    await assert.rejects(read(date + "/cover.jpg"), { code: "ENOENT" });
});
