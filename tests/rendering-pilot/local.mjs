import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { render } from "../../google/direct-render.mjs";
import { localSource, releaseReader } from "../../google/storage.mjs";
import { loopbackStore } from "../../pilot/loopback.mjs";
import { publishedAssets } from "../../pilot/publication.mjs";
import { pilotApi } from "../../pilot/api.mjs";
import { listen } from "../../pilot/listen.mjs";
import { templateBuild } from "../../pilot/preview.mjs";
import { pilotReader } from "../../pilot/reader.mjs";
import { at, fixture, memory } from "./fixture.mjs";

export async function start({ mode = "preview", port = 18876, data = fixture() } = {}) {
  assert(["preview", "local-data-v2"].includes(mode));
  const directory = await mkdtemp(join(tmpdir(), "pcbc-local-"));
  const servers = [];
  async function close() {
    for (const server of servers) server.close();
    await rm(directory, { recursive: true, force: true });
  }
  try {
    const project = "demo-pcbc-render-" + randomBytes(4).toString("hex");
    const store = loopbackStore({ project, port, directory });
    const contactKey = "fixture-only";
    for (const bytes of Object.values(data.media)) await store.put("publisher-media", bytes);
    const build = templateBuild(data, contactKey);
    const { manifest } = render(data, directory, at, contactKey);
    const source = localSource(join(directory, "output"));
    const base = await releaseReader(source)(manifest.releaseId);
    const docs = memory(data, manifest.releaseId, manifest.rendererDigest).docs;
    docs.get("website/active").fields.websiteBuild = { stringValue: build };
    assert(await store.commit([...docs].map(([path, doc]) => store.write(path, doc.fields))));
    const time = { now: at };
    const config = { store, build, clock: () => time.now, calendarAt: at, contactKey,
      assets: publishedAssets(store, base), mode };
    const token = randomBytes(32).toString("hex");
    const reader = pilotReader(config);
    const api = pilotApi(config, token);
    servers.push(await listen(reader, "https://pillarcbc.org"));
    servers.push(await listen(api, "https://publisher.invalid"));
    const [web, service] = servers;
    return { config, data, source, base, directory, store, time, reader, api, close,
      connection: { web: web.origin, service: service.origin, token, mode } };
  } catch (error) { await close(); throw error; }
}

if (import.meta.main) {
  const pilot = await start({ mode: process.argv[2], port: Number(process.env.PCBC_PILOT_PORT || 18876) });
  if (process.send) {
    process.send(pilot.connection);
    process.once("disconnect", () => pilot.close());
  }
  console.log("Synthetic reader on " + pilot.connection.web + " (private token kept in process)");
  process.once("SIGINT", () => pilot.close());
  process.once("SIGTERM", () => pilot.close());
}
