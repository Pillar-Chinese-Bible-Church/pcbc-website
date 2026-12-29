import { snapshot } from "../../google/workspace.mjs";
import { mediaIndex } from "../../google/direct-content.mjs";
import { sermonPreviewScenarios } from "../../lib/sermon-previews.js";
import lessons from "../fixtures/sunday-school.js";

export const at = Date.parse("2026-12-27T18:00:00Z");
export const end = "2026-12-27T12:00:00-08:00";

export function fixture() {
  const text = { zh: "团契", en: "Fellowship & welcome" };
  const event = { slug: "welcome", published: true, sample: false, title: text, summary: text,
    start: "2026-12-27T11:30:00-08:00", end, location: text, joining: text, details: text };
  const services = time => sermonPreviewScenarios(time).find(s => s.id === "bulletin").data.items;
  const sermons = [services(at + 7 * 86400000)[0], ...services(at).slice(0, 8)]
    .map(row => ({ ...row, sample: false }));
  return snapshot(structuredClone({
    version: 2, sourceSha: "a".repeat(40), events: { version: 1, items: [event] },
    sermons: { version: 1, items: sermons },
    lessons: { version: 1, items: lessons.items.filter(row => row.published) },
  }));
}

// Mirror the documents consumed by readPublished. No credentials or network.
export function memory(data, releaseId = "c".repeat(64), rendererDigest = "b".repeat(64)) {
  const { content, contentRevision } = data;
  const fields = { directVersion: { integerValue: "1" }, releaseId: { stringValue: releaseId },
    sourceSha: { stringValue: content.sourceSha }, contentRevision: { stringValue: contentRevision },
    rendererDigest: { stringValue: rendererDigest } };
  const record = { releaseId, sourceSha: content.sourceSha, contentRevision, contentVersion: 2,
    previousSha: null, approvalId: null, expiredAt: null, media: mediaIndex(data) };
  const docs = new Map([
    ["website/active", { fields: structuredClone(fields), updateTime: new Date(at).toISOString() }],
    ["websiteReleases/" + releaseId, { fields: { ...fields, contentJson: { stringValue: JSON.stringify(content) } } }],
    ["websiteRevisions/" + content.sourceSha, { fields: { record: { stringValue: JSON.stringify(record) } } }],
  ]);
  const reads = [];
  return { docs, reads, async read(path) {
    const hash = path.match(/^publisher-media\/([a-f0-9]{64})$/)?.[1];
    const name = Object.keys(record.media).find(key => record.media[key] === hash);
    if (!name) throw new Error("Missing fixture image");
    return data.media[name];
  }, async doc(path) { reads.push(path); return docs.get(path); } };
}

export async function changes(data, baseReleaseId) {
  const { default: sharp } = await import("sharp");
  const { digest } = await import("../../google/release.mjs");
  const lesson = structuredClone(data.content.lessons.items[1]);
  lesson.youtube_id = "example1234";
  const sermon = structuredClone(data.content.sermons.items[1]);
  const notice = sermon.bulletin.announcements[0];
  notice.text = { en: "Private meeting at 11:30", zh: "私人聚会 11:30" };
  const bytes = await sharp({ create: { width: 640, height: 360, channels: 3, background: "navy" } }).jpeg().toBuffer();
  const sha256 = digest(bytes);
  notice.image = { width: 640, height: 360, sha256 };
  return {
    lesson: { baseReleaseId, collection: "lessons", key: lesson.id, row: lesson, media: {} },
    bulletin: { baseReleaseId, collection: "sermons", key: sermon.date, row: sermon,
      media: { ["bulletin-" + sha256 + ".jpg"]: bytes.toString("base64") } },
  };
}
