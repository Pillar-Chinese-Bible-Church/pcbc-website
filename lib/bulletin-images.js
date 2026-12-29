import { createHash } from "node:crypto";
import { join } from "node:path";
import { copyFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";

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
    const { default: sharp } = await import("sharp");
    const jpeg = sharp(bytes, { limitInputPixels: 1920 * 1080, failOn: "warning" });
    const info = await jpeg.metadata();
    if (info.format !== "jpeg" || info.width !== image.width || info.height !== image.height || info.exif || info.xmp || info.iptc)
      throw new Error("Invalid bulletin JPEG: " + path);
    await jpeg.stats(); // Decode the entire JPEG, including scan data.
  }
}

// Delivered HTML cannot change when switching between a custom and default cover.
// Bake the same crop and shading as the Dashboard's church photo into the JPEG.
async function defaultCover(source) {
  const { default: sharp } = await import("sharp");
  const image = sharp(join(source, "building.jpg"));
  const { width, height } = await image.metadata();
  // Match the editor's object-fit: cover and object-position: 50% 76%.
  const scale = Math.min(width / 1240, height / 530);
  const cropWidth = Math.max(1, Math.round(1240 * scale));
  const cropHeight = Math.max(1, Math.round(530 * scale));
  const shade = Buffer.from(`<svg width="1240" height="530" xmlns="http://www.w3.org/2000/svg">
    <defs><linearGradient id="shade">
      <stop offset="0%" stop-color="#0a1420" stop-opacity=".90"/>
      <stop offset="34%" stop-color="#0a1420" stop-opacity=".68"/>
      <stop offset="80%" stop-color="#0a1420" stop-opacity=".10"/>
    </linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#shade)"/></svg>`);
  const bytes = await image.extract({
    left: Math.round((width - cropWidth) * .5), top: Math.round((height - cropHeight) * .76),
    width: cropWidth, height: cropHeight,
  }).resize(1240, 530).composite([{ input: shade }]).jpeg({ quality: 85 }).toBuffer();
  if (bytes.length > 250000) throw new Error("Default email cover exceeds the upload limit");
  return bytes;
}

// The before-build hook verifies custom files. Copy their exact bytes so the
// subscriber worker can compare the deployed Sunday URL to the approved digest.
export async function writeBulletinCovers(sermons, output, source = "src/images") {
  const root = join(output, "images/bulletins");
  await mkdir(root, { recursive: true });
  const fallback = join(root, "default.jpg");
  await writeFile(fallback, await defaultCover(source));
  for (const { date, sample, published, bulletin } of sermons) {
    if (sample || !published || !bulletin) continue;
    const cover = bulletin.email_cover;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (cover && !/^[a-f0-9]{64}$/.test(cover.sha256)))
      throw new Error("Invalid Sunday cover path");
    const folder = join(root, date);
    await mkdir(folder, { recursive: true });
    await copyFile(cover ? join(source, `bulletin-${cover.sha256}.jpg`) : fallback, join(folder, "cover.jpg"));
  }
}
