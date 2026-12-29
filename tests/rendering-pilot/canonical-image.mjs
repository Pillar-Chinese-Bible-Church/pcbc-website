// External fetch and HTTP socket doubles keep this packaged entry smoke
// entirely in-process in the child, including the actual server listener.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { activeProject } from "../../google/storage.mjs";
import { activeBucket, activeDatabase } from "../../google/canonical-active.mjs";

export function runCanonical({ app, parent, build, env, docs, releaseDir, at, nextDocs, nextDir }) {
  for (const name of ["shadow.mjs", "shadow-compare.mjs", "shadow-cold.mjs"])
    assert(!existsSync(join(app, "google", name)));
  const settings = { PATH: process.env.PATH, CONTACT_MODE: env.CONTACT_MODE,
    RECAPTCHA_SITE_KEY: env.RECAPTCHA_SITE_KEY, WEBSITE_ORIGIN: env.WEBSITE_ORIGIN,
    WEBSITE_BUCKET: activeBucket, WEBSITE_DATABASE: activeDatabase };
  const stub = join(parent, "canonical-stub.mjs");
  writeFileSync(join(app, "website-build.sha256"), build + "\n");
  writeFileSync(stub, `
    import assert from "node:assert/strict";
    import http from "node:http";
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    import { readFileSync } from "node:fs";
    Date.now = () => ${at};
    const build = ${JSON.stringify(build)};
    const root = "projects/${activeProject}/databases/${activeDatabase}/documents/";
    const states = ${JSON.stringify([[...docs], [...nextDocs]])}.map(records => new Map(records));
    const dirs = ${JSON.stringify([releaseDir, nextDir])};
    const pins = states.map(state => state.get("website/active").fields.releaseId.stringValue);
    assert.notEqual(...pins);
    let generation = 0;
    const page = "/en/sunday-school/lift-my-eyes/";
    const marker = "/assets/release.json";
    let pageReads = 0;
    globalThis.fetch = async (url, opts) => {
      assert.equal(opts.method ?? "GET", "GET");
      if (url.startsWith("http://metadata.google.internal/"))
        return Response.json({access_token:"fixture",expires_in:300},{headers:{"metadata-flavor":"Google"}});
      const doc = "https://firestore.googleapis.com/v1/" + root;
      const index = generation % 2;
      if (url.startsWith(doc)) {
        const key = url.slice(doc.length);
        const value = structuredClone(states[index].get(key));
        value.name = root + key;
        value.updateTime = new Date(Date.now() + generation).toISOString();
        if (key === "website/active") value.fields.websiteBuild = { stringValue: generation === 2 ? "a".repeat(64) : build };
        return Response.json(value);
      }
      const prefix = "https://storage.googleapis.com/storage/v1/b/${activeBucket}/o/" + encodeURIComponent("releases/"+pins[index]+"/");
      assert(url.startsWith(prefix) && url.endsWith("?alt=media"));
      const name = decodeURIComponent(url.slice(prefix.length,-10));
      if (name === "files" + page + "index.html") pageReads++;
      return new Response(readFileSync(dirs[index] + "/" + name));
    };
    http.createServer = handler => ({ listen() {
      async function get(url) {
        const response = { writeHead(status, headers) { this.status = status; this.headers = headers; return this; },
          end(bytes) { this.body = bytes?.toString(); } };
        await handler({ headers:{host:"pillarcbc.org"}, method:"GET", url, socket:{} },response);
        assert.equal(response.status,200);
        assert(!Object.keys(response.headers).some(name => name.startsWith("x-pcbc-shadow")));
        return response;
      }
      setImmediate(async () => {
        for (; generation < 4; generation++) {
          const result = await get(page);
          assert.match(result.body,generation % 2 ? /example1234/ : /preview0001/);
          assert.equal(pageReads,Number(generation >= 2));
          if (generation === 1) {
            // This release has no active event poster. The packaged homepage
            // must not need the image plugin, even on first visit.
            const hook = registerHooks({ resolve(name, context, next) {
              assert(!["sharp", "@11ty/eleventy-img"].includes(name));
              return next(name, context);
            } });
            const home = await get("/");
            hook.deregister();
            assert.equal(home.body, readFileSync(dirs[1] + "/files/index.html", "utf8"));
          }
          const proof = await get(marker);
          assert.equal(JSON.parse(proof.body).branch,"live");
          assert.equal(proof.headers["cache-control"],"no-store");
          assert.equal(proof.headers["x-pcbc-release"], pins[generation % 2]);
          assert.equal(proof.headers["x-pcbc-build"],generation === 2 ? "a".repeat(64) : build);
        }
        console.log("verified");
      });
    } });
    syncBuiltinESMExports();
  `);
  const run = (patch = {}, ...args) => spawnSync(process.execPath,
    ["--import", stub, "google/canonical-rendered.mjs", ...args],
    { cwd: app, encoding: "utf8", timeout: 20000, env: { ...settings, ...patch } });
  const result = run();
  assert.equal(result.status, 0, result.stderr.slice(0, 400));
  assert.equal(result.stdout.trim(), "verified");
  function refused(...args) {
    const broken = run(...args);
    assert.equal(broken.status, 1);
    assert.equal(broken.stderr.trim(), "Canonical reader unavailable");
    assert.equal(broken.stdout, "");
  }
  refused({ WEBSITE_DATABASE: "" });
  refused({ RECAPTCHA_SITE_KEY: "" });
  refused({ SHADOW_EXPECTED_RELEASE: env.SHADOW_EXPECTED_RELEASE });
  refused({}, "compare");
  writeFileSync(join(app, "website-build.sha256"), "c".repeat(64));
  refused();
}
