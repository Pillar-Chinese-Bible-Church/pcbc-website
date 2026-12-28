import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { assetVersion } from "../../lib/assets.js";

export default function () {
  const contact = createHash("sha256").update(readFileSync("src/assets/contact.js")).digest("hex").slice(0, 16);
  return { version: assetVersion(), contact };
}
