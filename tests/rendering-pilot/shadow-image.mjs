// Reproduce the exact runtime COPYs from a deterministic bundle on machines
// without Docker. The test injects an offline fetch implementation outside
// the image. No fixture transport or test records enter the build.
import assert from "node:assert/strict";
import { basename, join, resolve } from "node:path";
import { existsSync, mkdtempSync, mkdirSync, cpSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { packageStatic } from "../../google/workspace.mjs";
import { bundle } from "../../google/shadow-source.mjs";

export async function runImage({ env, docs, releaseDir, at, production }) {
  const targetName = production ? "canonical-rendered" : "shadow-reader";
  const { build, inventory, files } = await bundle(targetName);
  const parent = mkdtempSync(join(tmpdir(), "pcbc-shadow-image-"));
  try {
    const context = join(parent, "context"), app = join(parent, "app");
    mkdirSync(app);
    for (const name of files) {
      assert(!/^(?:tests|content|retention)\//.test(name));
      cpSync(name, join(context, name));
    }
    writeFileSync(join(context, "google/shadow-source.json"), JSON.stringify(inventory));
    const ignore = readFileSync(join(context, "Dockerfile.google.dockerignore"), "utf8").split("\n");
    const stages = new Map();
    let current;
    for (const line of readFileSync(join(context, "Dockerfile.google"), "utf8").split("\n")) {
      if (line.startsWith("FROM ")) {
        const [,base,,name] = line.split(" ");
        stages.set(name, current = [...stages.get(base) ?? []]);
      } else if (line.startsWith("COPY ")) current.push(line);
    }
    symlinkSync(resolve("node_modules"), join(app, "node_modules"), "dir");
    for (const target of ["static-inputs", targetName]) {
      const destination = target === "static-inputs" ? join(parent, "inputs") : app;
      for (const line of stages.get(target)) {
        if (line === "COPY --from=static-inputs /selected/src/ src/") {
          packageStatic(app, new URL("./inputs/", "file://" + parent + "/"));
          continue;
        }
        const paths = line.split(" ").slice(1);
        const dir = join(destination, paths.pop());
        mkdirSync(dir, { recursive: true });
        for (const name of paths) {
          if (name.startsWith("pilot/")) assert(ignore.includes("!" + name));
          assert(!ignore.includes(name));
          cpSync(join(context, name), name.endsWith("/") ? dir : join(dir, basename(name)), { recursive: true });
        }
      }
    }
    for (const path of ["tests", "content", "retention", "google/release-store.mjs", "google/direct.mjs",
      "google/direct-activation.mjs", "pilot/preview.mjs", "pilot/api.mjs", "pilot/publication.mjs"])
      assert(!existsSync(join(app, path)));
    const photos = spawnSync(process.execPath, ["pilot/static-photos.mjs"], {
      cwd: app, encoding: "utf8", timeout: 20000, env: { PATH: process.env.PATH },
    });
    assert.equal(photos.status, 0, photos.stderr.slice(0, 500));
    assert(existsSync(join(app, "website-photos.json")));
    if (production) {
      const { runCanonical } = await import("./canonical-image.mjs");
      return runCanonical({ app, parent, build, env, docs, releaseDir, at, ...production });
    }
    assert(!existsSync(join(app,"google/canonical-rendered.mjs")));
    const stub = join(parent, "stub.mjs");
    writeFileSync(stub, `
      import { readFileSync } from "node:fs";
      import assert from "node:assert/strict";
      // An ignored thumbnail and a Chinese list do not need native image
      // processing or the Traditional Chinese dictionary on first response.
      import { registerHooks } from "node:module";
      if (process.argv[2] === "candidate") registerHooks({ resolve(name, context, next) {
        assert(!["opencc-js", "sharp", "@11ty/eleventy-img"].includes(name));
        return next(name, context);
      } });
      Date.now=()=>${at};
      const docs=new Map(${JSON.stringify([...docs])});
      globalThis.fetch=async (url,options)=>{
        assert.equal(options.method??"GET", "GET");
        if (url.startsWith("http://metadata.google.internal/"))
          return Response.json({access_token:"fixture",expires_in:300},{headers:{"metadata-flavor":"Google"}});
        const {hostname, pathname}=new URL(url);
        if (hostname==="firestore.googleapis.com")
          return Response.json(docs.get(pathname.split("/documents/")[1]));
        assert.equal(hostname,"storage.googleapis.com");
        const key=decodeURIComponent(pathname.split("/o/")[1]);
        const prefix="releases/"+process.env.SHADOW_EXPECTED_RELEASE+"/";
        assert(key.startsWith(prefix) && !key.includes(".."));
        return new Response(readFileSync(${JSON.stringify(releaseDir)}+"/"+key.slice(prefix.length)));
      };
    `);
    const run = (...args) => spawnSync(process.execPath, args, { cwd: app, encoding: "utf8", timeout: 45000,
      env: { ...env, PATH: process.env.PATH, SHADOW_BUILD: build } });
    const verify = run("google/shadow-source.mjs", "--verify");
    assert.equal(verify.status, 0, verify.stderr.slice(0,500));
    const job = () => run("--import", stub, "google/shadow.mjs", "compare");
    const result = job();
    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.stderr, "");
    const report = JSON.parse(result.stdout);
    assert(report.sourceVerified && report.ok && report.freshRenders && report.paths === report.total);
    writeFileSync(join(app, "src/assets/contact.js"), "// corruption");
    const broken = job();
    assert.equal(broken.status, 1);
    assert.equal(broken.stderr,"");
    assert.deepEqual(JSON.parse(broken.stdout), { ok: false, code: "configuration" });
    return report;
  } finally { rmSync(parent, { recursive: true, force: true }); }
}
