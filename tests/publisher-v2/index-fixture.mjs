import { packReadIndex } from "../../google/read-index.mjs";
import { currentRecords } from "../../google/content-pages.mjs";
import { mediaIndex } from "../../google/direct-read.mjs";

export function index(f) {
  const { content } = f.data;
  const { root, pages } = packReadIndex(content, mediaIndex(f.data));
  for (const [hash, fields] of pages) f.set("websiteReadIndexes/" + hash, fields);
  for (const [path, fields] of currentRecords(content)) {
    fields._publication.mapValue.fields.lastChangedSha = { stringValue: content.sourceSha };
    f.set(path, fields);
  }
  const live = f.docs.get("website/active").fields;
  const release = f.docs.get("websiteReleases/" + live.releaseId.stringValue).fields;
  delete release.contentJson;
  // No snapshot payload pages in this transport. Full-history reads would fail.
  for (const fields of [release, live]) {
    fields.storageFormat = { integerValue: "3" };
    fields.readRoot = { stringValue: root };
  }
  return root;
}
