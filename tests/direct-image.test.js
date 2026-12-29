import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename,join,resolve } from "node:path";
import test from "node:test";
import { packageStatic } from "../google/workspace.mjs";

// Exercise the real copy lists without Docker, a registry, or deployment credentials.
// Image builds separately check the pinned infrastructure files and Linux runtime.
for (const stage of ["direct","direct-v2"]) test(stage+" loads from selected source without retired adapters",t=>{
  const dir=mkdtempSync(join(tmpdir(),"pcbc-direct-image-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const docker=readFileSync("Dockerfile.google","utf8");
  const ignore=readFileSync("Dockerfile.google.dockerignore","utf8").trim().split("\n");
  const stages=new Map();
  let current;
  for(const line of docker.split("\n")){
    if(line.startsWith("FROM ")){
      const [,parent,,name]=line.split(" ");
      stages.set(name,current=[...stages.get(parent)??[]]);
    }else if(line.startsWith("COPY "))current.push(line);
  }
  const copies=stages.get(stage);
  assert.ok(copies.includes("COPY --from=static-inputs /selected/src/ src/"));
  assert.ok(ignore.includes("google/*.md"));
  symlinkSync(resolve("node_modules"),join(dir,"node_modules"),"dir");
  for(const line of copies){
    if(line.startsWith("COPY --from=")){packageStatic(dir);continue;}
    if(line==="COPY retention/ retention/")continue;
    const paths=line.split(" ").slice(1).filter(arg=>!arg.startsWith("--"));
    const target=join(dir,paths.pop());
    mkdirSync(target,{recursive:true});
    for(const file of paths){
      if(file==="google/deployed-source.sha256"){
        writeFileSync(join(target,basename(file)),"a".repeat(64));
      }else if(file.endsWith("/")){
        assert.ok(["lib/","schemas/"].includes(file));
        cpSync(file,target,{recursive:true,filter:path=>!ignore.includes(path)});
      }else{
        if(file.startsWith("pilot/"))assert(ignore.includes("!"+file));
        assert.ok(!ignore.includes(file));
        cpSync(file,join(target,basename(file)));
      }
    }
  }
  for(const path of ["src/assets/contact.js","google/contact-render.mjs","google/direct_retention.py","scripts/check-site.mjs"])
    assert.ok(existsSync(join(dir,path)),path);
  for(const path of ["google/mirror-job.mjs","google/mirror-input.mjs","google/mirror-source.mjs",
    "google/website_release","google/deploy.py","lib/portal-publication.js","lib/lesson-publication.js",
    "scripts/check-lesson-trees.mjs","scripts/prune-published-content.mjs","content"])
    assert.ok(!existsSync(join(dir,path)),path);
  assert.equal(existsSync(join(dir,"google/publisher-v2.mjs")),stage==="direct-v2");
  for(const path of ["pilot/publication.mjs","pilot/loopback.mjs","pilot/api.mjs","google/shadow.mjs","google/shadow-source.json","tests"])
    assert(!existsSync(join(dir,path)),path);
  execFileSync(process.execPath,["--input-type=module","-e",`
    import "./google/direct.mjs";
    // Like the Docker build, require the deferred write modules to load too.
    import "./google/direct-activation.mjs";
    if ("${stage}"==="direct-v2") {
      await import("./google/data-activation.mjs");
      const {publisherV2} = await import("./google/publisher-v2.mjs");
      for (const mode of ["portal","history","expire","rebuild","recover"]) {
        const instance = publisherV2({env: { CONTACT_MODE:"production", WEBSITE_ORIGIN:"https://pillarcbc.org",
           RECAPTCHA_SITE_KEY:"fixture-only", PUBLISHER_MODE:mode }, store:{}});
        if (typeof instance.handle!=="function" || typeof instance.rebuild!=="function") throw Error();
      }
    }
    import "./scripts/check-site.mjs";
    import "./scripts/validate-content.mjs";
    import { staticFiles } from "./google/workspace.mjs";
    staticFiles();
  `],{cwd:dir,env:{PATH:process.env.PATH}});
});
