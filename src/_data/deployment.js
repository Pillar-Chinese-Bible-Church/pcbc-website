import { isHttpsUrl } from "../../lib/content.js";

export default function () {
  const url = process.env.SITE_URL || "https://pillarcbc.org";
  if (!isHttpsUrl(url) || new URL(url).pathname !== "/" || new URL(url).search || new URL(url).hash) {
    throw new Error("SITE_URL must be an HTTPS production origin without a path, query or fragment");
  }
  const revision = process.env.CF_PAGES_COMMIT_SHA || "";
  const branch = process.env.CF_PAGES_BRANCH || "local";
  return { url: new URL(url).origin, release: {
    version: 1, revision: /^[a-f0-9]{40}$/.test(revision) ? revision : null, branch,
  } };
}
