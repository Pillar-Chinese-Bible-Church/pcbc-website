import assert from "node:assert/strict";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { load, JSON_SCHEMA } from "js-yaml";
import { settings } from "./release.mjs";

// Parse static field definitions without compiling the event editor's validators.
const readYaml = file => load(readFileSync(file, "utf8"), { schema: JSON_SCHEMA });

// The memo and memo title render today, even though Pages CMS omits them.
const cms = readYaml(new URL("../.pages.yml",import.meta.url));
const sections = Object.fromEntries(cms.content.filter(c => c.path.startsWith("src/_data/"))
  .map(c => [basename(c.path, ".yml"), c.fields]));
assert.deepEqual(Object.keys(sections).sort(), settings);
const zelle = sections.giving.find(field => field.name === "zelle");
for (const name of ["memo_title","memo"]) {
  if (!zelle.fields.some(f => f.name === name)) zelle.fields.push({ name, type:"object",
    fields:["zh","hant","en"].map(key => ({ name:key, type:"text", supplement:true })) });
}

export function checkSettings(data) {
  function object(value, fields, path) {
    assert.ok(value && typeof value === "object" && !Array.isArray(value), "Expected object at " + path);
    for (const [key, child] of Object.entries(value)) {
      const field = fields.find(f => f.name === key);
      assert.ok(field, "Unknown setting in " + path);
      const location = path + "." + key;
      if (field.list) {
        assert.ok(Array.isArray(child), "Expected list at " + location);
        for (const item of child) object(item, field.fields, location);
      } else if (field.type === "object") object(child, field.fields, location);
      else {
        assert.ok(typeof child === "string", "Expected string at " + location);
        if (location.startsWith("giving.zelle.memo.")) {
          // The template applies |safe only to this field. Preserve the
          // existing inline emphasis while rejecting arbitrary markup.
          assert.ok(!/[<>]/.test(child.replace(/<strong>[^<>]*<\/strong>/g, "")), "Invalid giving emphasis");
        }
      }
    }
  }
  for (const key of settings) object(data[key], sections[key], key);
}

export function inventory() {
  const rows = [];
  function collect(fields, path, source) {
    for (const field of fields) {
      const name = path + "." + field.name + (field.list ? "[]" : "");
      if (field.fields) collect(field.fields, name, source);
      else rows.push({ path:name, type:field.type, source:field.supplement ? "existing public data" : source,
        validation:"checkSettings + validateContent", editor:"Git", owner:"website maintainers" });
    }
  }
  for (const key of settings) collect(sections[key], "settings." + key, "src/_data/" + key + ".yml");
  for (const [name, schema, file, editor, owner] of [
    ["events","event","events","Event Updates","Workspace editors"],
    ["sermons","sermon","sermons","Sunday Worship Material","IT"],
    ["lessons","lesson","sunday-school","Adult Sunday School","IT"],
  ]) {
    const validation = "schemas/" + schema + "-v1.schema.json";
    const definition = readYaml(new URL("../" + validation,import.meta.url));
    function walk(node, path) {
      if (node.$ref) return walk(node.$ref.slice(2).split("/").reduce((p,k) => p[k],definition),path);
      if (node.properties) for (const [k,v] of Object.entries(node.properties)) walk(v,path+"."+k);
      else if (node.items) walk(node.items,path+"[]");
      else rows.push({ path, type:node.type || "schema", source:"content/" + file + ".yml", validation, editor, owner });
    }
    walk(definition,name+".items[]");
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(inventory(),null,2));
}
