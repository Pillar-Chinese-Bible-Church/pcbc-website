import assert from "node:assert/strict";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { execFileSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import { existsSync, mkdirSync, readFileSync, cpSync, writeFileSync, renameSync, mkdtempSync, rmSync } from "node:fs";
import { describe, digest, changes, verifyManifest, canonical, id, marker } from "./release.mjs";
import { publicPosters } from "./posters.mjs";
import { root, withRenderer, writeInput, readInput, importTree, reverseExport } from "./workspace.mjs";

const { values: args, positionals } = parseArgs({ allowPositionals: true,
  options: { "retain-posters": { type: "string", multiple: true }, ...Object.fromEntries(["out", "source", "input", "compare", "renderer", "at"].map(key => [key, { type: "string" }])) } });
const [command] = positionals;
assert.ok(positionals.length === 1 && ["import","render","export","verify"].includes(command),
  "Use import --source SHA, render/export/verify --input directory. Optional --out new-directory, --compare directory");
assert.ok(command === "render" || !args["retain-posters"], "Poster retention is render-only");
const now = args.at ? Date.parse(args.at) : Date.now();
assert.ok(Number.isFinite(now));

function stage(action) {
  const out = resolve(args.out);
  mkdirSync(dirname(out), { recursive: true });
  assert.ok(!existsSync(out), "Output must be a new directory");
  const temp = mkdtempSync(join(dirname(out), ".preparing-"));
  try {
    action(temp);
    renameSync(temp, out);
  } finally {
    if (existsSync(temp)) rmSync(temp, { recursive: true, force: true });
  }
}

function render(data, out, posters) {
  return withRenderer(data, dir => {
    const rendererDigest = args.renderer || digest(canonical({
      inputs: Object.fromEntries(Object.entries(describe(dir)).filter(([path]) =>
        !path.startsWith("content/") && !path.endsWith(".yml") && !path.startsWith("src/images/"))),
      versions: { node: process.version, arch: process.arch, platform: process.platform },
      lock: digest(readFileSync(new URL("package-lock.json", root))),
      google: Object.fromEntries(["workspace.mjs", "prepare.mjs", "posters.mjs", "release.mjs", "fields.mjs", "../.pages.yml"].map(name =>
        [name, digest(readFileSync(new URL(name, import.meta.url)))])),
    }));
    assert.match(rendererDigest, id);
    const options = { cwd: dir, stdio: ["ignore", "ignore", "inherit"], env: {
      PATH: process.env.PATH, CF_PAGES_BRANCH: "live", CF_PAGES_COMMIT_SHA: data.content.sourceSha,
      NODE_ENV: "production", TZ: "UTC", PCBC_RENDER_TIME: String(now),
    } };
    execFileSync(process.execPath, ["scripts/validate-content.mjs"], options);
    execFileSync(process.execPath, ["scripts/build.mjs"], options);
    execFileSync(process.execPath, ["--input-type=module", "-e",
      'import {checkSite} from "./scripts/check-site.mjs"; checkSite("_site",true)'], options);
    const filesRoot = join(out, "files");
    cpSync(join(dir, "_site"), filesRoot, { recursive: true, filter: path =>
      !/\/(?:_headers|_redirects|_routes\.json|assets\/release\.json)$/.test(path) });
    for (const [path, bytes] of posters) writeFileSync(join(filesRoot, path), bytes, { flag:"wx" });
    const files = describe(filesRoot);
    const eventEnds = Object.fromEntries(data.content.events.items.filter(e => Date.parse(e.end) > now)
      .map(e => [e.slug, Date.parse(e.end)]));
    const body = { version: 2, contentRevision: data.contentRevision, rendererDigest,
      sourceSha: data.content.sourceSha, eventEnds, files };
    const releaseId = digest(canonical(body));
    const manifest = verifyManifest({ ...body, releaseId }, releaseId);
    writeFileSync(join(out, "manifest.json"), canonical(manifest));
    return manifest;
  });
}

function check(dir, pin) {
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json")));
  verifyManifest(manifest, pin ?? manifest.releaseId);
  assert.ok(isDeepStrictEqual(describe(join(dir, "files")), manifest.files), "Incomplete or modified files");
  return manifest;
}

if (command === "verify") {
  const manifest = check(args.input);
  console.log(JSON.stringify({ ...marker(manifest), count: Object.keys(manifest.files).length }));
} else {
  const data = command === "import" ? importTree(args.source, now) : readInput(args.input);
  if (command === "render") {
    const posters = await publicPosters(data, now, args["retain-posters"] ?? [], check);
    stage(out => {
      const manifest = render(data, out, posters);
      const diff = args.compare ? changes(check(args.compare).files, manifest.files) : undefined;
      console.log(JSON.stringify({ ...marker(manifest), count: Object.keys(manifest.files).length, diff }));
    });
  } else {
    const diff = changes(args.compare ? readInput(args.compare).entries : {}, data.entries);
    const unchanged = Object.values(diff).every(list => !list.length);
    if (args.out && !(unchanged && resolve(args.out) === resolve(args.compare))) {
      stage(out => {
        if (command === "export") reverseExport(out, data, args.source);
        else writeInput(out, data);
      });
    }
    console.log(JSON.stringify({ dryRun: !args.out, unchanged, contentRevision: data.contentRevision, diff }));
  }
}
