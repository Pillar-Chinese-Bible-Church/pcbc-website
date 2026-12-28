import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync, mkdirSync, writeFileSync, readFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import assert from "node:assert/strict";
import { load, JSON_SCHEMA } from "js-yaml";
import { checkSettings } from "./fields.mjs";
import { bulletinFiles } from "../lib/bulletin-images.js";
import { collections, sha, settings, records, digest, canonical, describe } from "./release.mjs";

const paths = {
  ...Object.fromEntries(settings.map(key => ["settings." + key, "src/_data/" + key + ".yml"])),
  events: "content/events.yml", sermons: "content/sermons.yml", lessons: "content/sunday-school.yml",
};
export const root = new URL("../", import.meta.url);
const git = (...args) => execFileSync("git", args, { cwd: root, maxBuffer: 16 << 20 });

export function importTree(sourceSha, now) {
  assert.match(sourceSha, sha);
  git("merge-base", "--is-ancestor", sourceSha, "HEAD");
  return importPublic(sourceSha, now, name => git("show", sourceSha + ":" + name));
}

// Public mirror and local Git import share the same filtering and media inventory.
export function importPublic(sourceSha, now, read) {
  assert.match(sourceSha, sha);
  const content = { version: 1, sourceSha, settings: {} };
  for (const [name, path] of Object.entries(paths)) {
    const data = load(read(path).toString(), { schema: JSON_SCHEMA });
    if (name.startsWith("settings.")) content.settings[name.slice(9)] = data;
    else {
      assert.equal(data.version, 1);
      content[name] = { version: 1, items: data.items.filter(row => row.published === true && !row.sample &&
        (name !== "events" || Date.parse(row.end) > now - 7 * 86400000)) };
    }
  }
  return snapshot(content, filename => read("src/images/" + filename));
}

function regular(path) {
  assert.ok(lstatSync(path).isFile(), "Expected regular file");
  return readFileSync(path);
}

export function readInput(dir) {
  assert.ok(lstatSync(join(dir, "media")).isDirectory());
  return snapshot(JSON.parse(regular(join(dir, "content.json"))), name => regular(join(dir, "media", name)));
}

export function snapshot(content, read) {
  assert.equal(content.version, 1);
  assert.match(content.sourceSha, sha);
  assert.deepEqual(Object.keys(content).sort(), ["events","lessons","sermons","settings","sourceSha","version"]);
  assert.deepEqual(Object.keys(content.settings).sort(), settings);
  for (const [name, key] of Object.entries(collections)) {
    const { items, version } = content[name];
    assert.deepEqual(Object.keys(content[name]).sort(), ["items", "version"]);
    assert.equal(version, 1);
    assert.ok(Array.isArray(items) && new Set(items.map(row => row[key])).size === items.length);
    for (const row of items) {
      assert.ok(row.published === true && !row.sample, "Only public, non-sample content can be rendered");
      assert.ok(typeof row[key] === "string" && /^[a-z0-9_-]+$/.test(row[key]));
    }
  }
  checkSettings(content.settings);
  const names = new Set(["building.jpg", "giving-zelle.webp"]);
  const visit = value => {
    if (!value || typeof value !== "object") return;
    for (const [k, v] of Object.entries(value)) {
      assert.ok(!["__proto__", "constructor", "prototype"].includes(k));
      if (k === "image" || k === "qr_image") {
        assert.match(v, /^\/images\/[a-zA-Z0-9_-]+\.(?:jpe?g|png|webp)$/);
        names.add(basename(v));
      } else visit(v);
    }
  };
  visit(content.settings);
  visit(content.events);
  assert.equal(content.settings.giving.qr_image, "/images/giving-zelle.webp");
  for (const file of bulletinFiles(content.sermons.items).keys()) names.add(basename(file));
  const media = Object.fromEntries([...names].sort().map(name => [name, read(name)]));
  const entries = records(content);
  for (const [name, bytes] of Object.entries(media)) entries["media/" + name] = digest(bytes);
  return { content, media, entries, contentRevision: digest(canonical(entries)) };
}

export function writeInput(dir, data, legacy = false) {
  const images = join(dir, legacy ? "src/images" : "media");
  mkdirSync(images, { recursive: true });
  for (const [name, bytes] of Object.entries(data.media)) writeFileSync(join(images, name), bytes);
  if (!legacy) {
    writeFileSync(join(dir, "content.json"), JSON.stringify(data.content, null, 2) + "\n");
    writeFileSync(join(dir, "inventory.json"), canonical({ contentRevision: data.contentRevision, records: data.entries }));
    return;
  }
  mkdirSync(join(dir, "content"), { recursive: true });
  mkdirSync(join(dir, "src/_data"), { recursive: true });
  for (const [key, path] of Object.entries(paths)) {
    const dataValue = key.startsWith("settings.") ? data.content.settings[key.slice(9)] : data.content[key];
    // JSON is valid YAML and keeps ISO dates and numeric-looking copy as strings.
    writeFileSync(join(dir, path), canonical(dataValue) + "\n");
  }
}

export function rendererFingerprint(dir) {
  return digest(canonical({
    inputs: Object.fromEntries(Object.entries(describe(dir)).filter(([path]) =>
      !path.startsWith("content/") && !path.endsWith(".yml") && !path.startsWith("src/images/"))),
    versions: { node: process.version, arch: process.arch, platform: process.platform },
    lock: digest(readFileSync(new URL("package-lock.json", root))),
    google: Object.fromEntries(["workspace.mjs", "prepare.mjs", "posters.mjs", "release.mjs", "fields.mjs", "../.pages.yml"].map(name =>
      [name, digest(readFileSync(new URL(name, import.meta.url)))])),
  }));
}

export function withRenderer(data, action) {
  const dir = mkdtempSync(join(tmpdir(), "pcbc-render-"));
  try {
    for (const path of ["src", "lib", "scripts", "schemas", ".pages.yml", "eleventy.config.js", "package.json"]) {
      cpSync(new URL(path, root), join(dir, path), {
        recursive: true, filter: name => !name.endsWith("/src/images") && (!name.endsWith(".yml") || name.endsWith(".pages.yml")),
      });
    }
    for (const name of ["favicon.svg", "logo-pillar.svg", "church-logo-white.png"]) {
      cpSync(new URL("src/images/" + name, root), join(dir, "src/images", name));
    }
    symlinkSync(new URL("node_modules", root), join(dir, "node_modules"), "dir");
    writeInput(dir, data, true);
    return action(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Reverse export is a reviewed overlay, never a checkout or an automatic merge.
// Preserve rows invisible to the public importer. A conflicting key needs an
// editor decision. Never silently replace a sample or an unpublished row.
export function reverseExport(dir, data, base) {
  assert.match(base, sha);
  assert.equal(base, data.content.sourceSha, "Reconcile against the original Git release");
  git("merge-base", "--is-ancestor", base, "HEAD");
  const exported = structuredClone(data.content);
  for (const [name, key] of Object.entries(collections)) {
    const previous = load(git("show", base + ":" + paths[name]).toString(), { schema: JSON_SCHEMA });
    const keep = previous.items.filter(row => !row.published || row.sample);
    const publicKeys = new Set(exported[name].items.map(row => row[key]));
    assert.ok(!keep.some(row => publicKeys.has(row[key])), "Private row conflicts with public identity");
    exported[name].items.push(...keep);
  }
  writeInput(dir, { ...data, content: exported }, true);
}
