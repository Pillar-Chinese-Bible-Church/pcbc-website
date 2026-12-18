import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import sharp from "sharp";

export function bulletinFiles(sermons) {
  const files = new Map();
  for (const { sample, published, bulletin } of sermons) {
    if (sample || !published || !bulletin) continue;
    const noticeImages = (bulletin.announcements ?? []).map(notice => notice.image);
    for (const image of [bulletin.email_cover, ...noticeImages]) {
      if (!image) continue;
      const file = "src/images/bulletin-" + image.sha256 + ".jpg";
      const other = files.get(file);
      if (other && (other.width !== image.width || other.height !== image.height))
        throw new Error("Inconsistent bulletin image dimensions: " + file);
      files.set(file, image);
    }
  }
  return files;
}

export function assertAddedBulletinFiles(sermons, added) {
  const used = bulletinFiles(sermons);
  for (const file of added) {
    if (!used.has(file)) throw new Error("Unreferenced bulletin file: " + file);
  }
}

export async function verifyBulletinFiles(files) {
  for (const [path, image] of files) {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 250000) throw new Error("Invalid bulletin attachment: " + path);
    const bytes = await readFile(path);
    if (createHash("sha256").update(bytes).digest("hex") !== image.sha256)
      throw new Error("Wrong bulletin image digest: " + path);
    const jpeg = sharp(bytes, { limitInputPixels: 1920 * 1080, failOn: "warning" });
    const info = await jpeg.metadata();
    if (info.format !== "jpeg" || info.width !== image.width || info.height !== image.height || info.exif || info.xmp || info.iptc)
      throw new Error("Invalid bulletin JPEG: " + path);
    await jpeg.stats(); // Decode the entire JPEG, including scan data.
  }
}
