// Explicit local transport only. No ADC, metadata service, configurable host,
// cloud project, bucket fallback or emulator reset.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { digest, id } from "../../google/release.mjs";
import { writerLease } from "../../google/writer-lease.mjs";

export function loopbackStore({ project, port, directory }) {
  assert.match(project, /^demo-pcbc-render-[0-9a-f]{8}$/);
  assert(Number.isInteger(port) && port > 1023 && port <= 65535);
  const database = "projects/" + project + "/databases/(default)/documents";
  const base = "http://127.0.0.1:" + port + "/v1/" + database;
  const options = () => ({ redirect: "error", signal: AbortSignal.timeout(10000) });
  const stats = { reads: 0, commits: 0, objects: 0 };
  async function doc(path) {
    assert.match(path, /^website[A-Za-z]*\/[A-Za-z0-9_-]+$/);
    stats.reads++;
    const res = await fetch(base + "/" + path, options());
    if (res.status === 404) return null;
    assert.ok(res.ok);
    const entry = await res.json();
    assert.equal(entry.name, database + "/" + path);
    return entry;
  }
  async function commit(writes) {
    stats.commits++;
    const res = await fetch(base + ":commit", { ...options(), method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ writes }) });
    const result = await res.json();
    if (res.status === 409 || result.error?.status === "FAILED_PRECONDITION") return null;
    assert.ok(res.ok, "Emulator commit rejected");
    return result;
  }
  function write(path, fields, previous) {
    return { update: { name: database + "/" + path, fields },
      currentDocument: previous ? { updateTime: previous.updateTime } : { exists: false } };
  }
  function file(name) {
    assert.match(name, /^(publisher-media|pilot-assets)\/[a-f0-9]{64}$/);
    return join(directory, name.replace("/", "-"));
  }
  async function read(name) {
    const bytes = await readFile(file(name));
    assert.equal(digest(bytes), name.split("/")[1]);
    return bytes;
  }
  async function put(prefix, bytes) {
    const hash = digest(bytes);
    assert.match(hash, id);
    const name = prefix + "/" + hash;
    try { await writeFile(file(name), bytes, { flag: "wx", mode: 0o600 }); stats.objects++; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    assert.deepEqual(await read(name), bytes);
    return hash;
  }
  return { doc, read, put, commit, write, stats, exclusive: writerLease({ doc, commit, database }) };
}
