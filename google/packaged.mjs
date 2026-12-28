import { existsSync, readFileSync } from "node:fs";
const pin = new URL("deployed-source.sha256", import.meta.url);
export const packaged = existsSync(pin) ? readFileSync(pin,"utf8").trim() : undefined;
