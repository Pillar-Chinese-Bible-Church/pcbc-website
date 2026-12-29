import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Give each build its own collections and output. Use one clock for the
// fixture, Eleventy and checkSite, even across a Pacific week boundary.
export function siteFixture(now, flags = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pcbc-site-"));
  const close = () => fs.rmSync(root, { recursive: true, force: true });
  try {
    for (const name of ["src", "lib", "schemas", "scripts", "content", "package.json", ".pages.yml", "eleventy.config.js"]) {
      fs.cpSync(name, path.join(root, name), { recursive: true });
    }
    fs.symlinkSync(fs.realpathSync("node_modules"), path.join(root, "node_modules"));
    const env = { ...process.env, ...flags, CF_PAGES_BRANCH: "live", PCBC_RENDER_TIME: String(now) };
    return { root, close, options: { cwd: root, env, stdio: "pipe", timeout: 60000 } };
  } catch (error) {
    close();
    throw error;
  }
}
