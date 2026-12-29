// The whole approved checkout identifies this code build. Only the reader's
// inputs enter the runtime stage. The inventory is supplied outside Git.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { buildFingerprint, sourceInventory } from "./source-inventory.mjs";
import { digest, id, canonical } from "./release.mjs";

const inventoryPath = "google/shadow-source.json";
const selected = [
  "package.json", "package-lock.json", ".pages.yml", "eleventy.config.js",
  "Dockerfile.google", "Dockerfile.google.dockerignore",
];
export async function bundle(target = "shadow-reader") {
  assert(["shadow-reader", "canonical-rendered"].includes(target));
  const stages = [target, "approved-reader-base", "renderer-base"];
  const { committedSource } = await import("./check-source.mjs");
  const { staticFiles } = await import("./workspace.mjs");
  const source = committedSource();
  assert(!source.has(inventoryPath));
  const inventory = sourceInventory(source);
  const files = new Set([...selected, ...staticFiles().keys()]);
  const docker = source.get("Dockerfile.google").toString();
  let stage;
  for (const line of docker.split("\n")) {
    if (line.startsWith("FROM ")) stage = line.split(" ").at(-1);
    if (!stages.includes(stage) || !line.startsWith("COPY ") || line.includes("--from=")) continue;
    for (const path of line.split(" ").slice(1,-1)) {
      if (!path.endsWith("/") && path !== inventoryPath) files.add(path);
    }
  }
  for (const name of Object.keys(inventory)) {
    if (/^(?:schemas|lib)\//.test(name) && !/^lib\/(?:lesson|portal)-publication\.js$/.test(name)) files.add(name);
    if (name.startsWith("src/") && !name.startsWith("src/images/") && !/\.ya?ml$/.test(name)) files.add(name);
  }
  for (const name of files) {
    assert(Object.hasOwn(inventory, name));
    assert.equal(digest(readFileSync(name)), inventory[name]);
  }
  return { build: buildFingerprint(source), files: [...files].sort(), inventory };
}

export function verifyImage(build) {
  assert.match(build ?? "", id);
  const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
  assert.equal(digest(canonical(inventory)), build);
  const paths = selected.slice(0,4);
  for (const dir of ["lib", "schemas", "scripts", "google", "src", "pilot"]) {
    for (const suffix of readdirSync(dir, { recursive: true })) {
      const name = dir + "/" + suffix;
      const entry = lstatSync(name);
      if (entry.isDirectory()) continue;
      assert(entry.isFile());
      if (name !== inventoryPath) paths.push(name);
    }
  }
  for (const name of paths) assert.equal(digest(readFileSync(name)), inventory[name]);
  return build;
}

if (import.meta.main) {
  if (process.argv[2] === "--production-bundle") console.log(JSON.stringify(await bundle("canonical-rendered")));
  else if (process.argv[2] === "--bundle") console.log(JSON.stringify(await bundle()));
  else {
    assert.equal(process.argv[2], "--verify");
    verifyImage(process.env.SHADOW_BUILD);
    const { staticFiles } = await import("./workspace.mjs");
    staticFiles();
    await import("./shadow-reader.mjs");
    await import("./shadow-compare.mjs");
  }
}
