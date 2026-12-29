// Each sample is a fresh Node process. Count from before fork through IPC
// receipt of the completed first response digest, including module imports,
// mandatory package checks for the candidate, metadata and all backend reads.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { digest } from "./release.mjs";

const round = value => Math.round(value * 100) / 100;

async function first(which) {
  assert(process.send && ["reference", "candidate"].includes(which));
  const candidate = which === "candidate";
  const stages = { pointerMs: 0, manifestMs: 0, snapshotMs: 0, assetsMs: 0, renderMs: 0, recheckMs: 0 };
  if (candidate) (await import("./shadow-source.mjs")).verifyImage(process.env.SHADOW_BUILD);
  const { shadowSettings, shadowSource } = await import("./shadow-google.mjs");
  const settings = shadowSettings(process.env, process.env.SHADOW_BUILD);
  const source = candidate ? undefined : shadowSource(settings);
  const sample = { stages };
  const { apex } = await import("./canonical.mjs");
  const url = apex + "/sunday-school/";
  const mod = await import(candidate ? "./shadow-reader.mjs" : "./canonical-active.mjs");
  const boot = performance.now();
  let handle, renders = 0;
  if (candidate) {
    handle = await mod.followingReader(settings, fetch, Date.now, () => renders++, sample);
  } else {
    let assets;
    // Preserve the live lazy call order, including the first active read,
    // manifest, contact verification and HTML object read inside the request.
    handle = mod.activeFromSource({
      async activeFields() {
        const start = performance.now();
        const { fields } = await source.doc("website/active");
        stages.pointerMs = performance.now() - start;
        return fields;
      },
      async get(pin, name) {
        const start = performance.now();
        if (name === "files/sunday-school/index.html") stages.assetsMs = start - assets;
        const bytes = await source.get(pin, name);
        if (name === "manifest.json") {
          assets = performance.now();
          stages.manifestMs = assets - start;
        }
        return bytes;
      },
    }, process.env);
  }
  const ready = performance.now();
  const response = await handle(new Request(url));
  const bytes = Buffer.from(await response.arrayBuffer());
  const done = performance.now();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get(candidate ? "X-PCBC-Shadow-Release" : "X-PCBC-Release"), settings.pin);
  if (candidate) {
    assert.equal(response.headers.get("X-PCBC-Shadow-Build"), settings.build);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert(!response.headers.has("X-PCBC-Build") && !response.headers.has("X-PCBC-Release"));
  }
  assert(bytes.length > 0 && renders === Number(candidate));
  const { documents, objects } = candidate ? sample.reads : source.reads;
  process.send({ body: digest(bytes), pointer: digest(candidate ? sample.identity : source.identity()), measures: {
    ...stages, bootMs: boot, setupMs: ready - boot, firstMs: done - ready,
    peakRssMiB: process.resourceUsage().maxRSS / 1024, documents, objects,
  } });
}

function run(which) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const child = fork(new URL(import.meta.url), [which], { silent: true, timeout: 30000 });
    child.stdout.resume();
    child.stderr.resume();
    let result;
    child.once("message", value => {
      result = value;
      result.measures.totalMs = performance.now() - start;
    });
    child.once("error", reject);
    child.once("exit", status => status === 0 && result ? resolve(result) : reject(Error("Cold sample failed")));
  });
}

export async function processCold(identity) {
  const count = 5;
  const samples = { reference: [], candidate: [] };
  for (let n = 0; n < count; n++) {
    let body;
    for (const which of n % 2 ? ["candidate", "reference"] : ["reference", "candidate"]) {
      const result = await run(which);
      assert.equal(result.pointer, digest(identity));
      body ??= result.body;
      assert.equal(result.body, body);
      samples[which].push(result.measures);
    }
  }
  const summarize = rows => {
    const result = { maxMs: round(Math.max(...rows.map(row => row.totalMs))) };
    for (const field of Object.keys(rows[0])) {
      const values = rows.map(row => row[field]).sort((a, b) => a - b);
      assert(values.every(value => Number.isFinite(value) && value >= 0));
      result[field] = round(field === "peakRssMiB" ? values.at(-1) : values[Math.floor(count / 2)]);
    }
    return result;
  };
  return { count, reference: summarize(samples.reference), candidate: summarize(samples.candidate) };
}

if (import.meta.main) {
  try { await first(process.argv[2]); }
  catch { process.exitCode = 1; }
}
