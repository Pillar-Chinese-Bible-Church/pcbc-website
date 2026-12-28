import { execFileSync } from "node:child_process";
import { root } from "./workspace.mjs";

export function prepare(...args) {
  // Always execute our reviewed image code with a minimal child environment.
  const stdout=execFileSync(process.execPath,["google/prepare.mjs",...args],{
    cwd:root, env:{PATH:process.env.PATH,TZ:"UTC"}, timeout:300000,
    encoding:"utf8", stdio:["ignore","pipe","pipe"],
  });
  return JSON.parse(stdout);
}
