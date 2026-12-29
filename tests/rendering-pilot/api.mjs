import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { historical, image, Rejection, requireInput } from "../../google/direct-content.mjs";
import { id } from "../../google/release.mjs";
import { privatePilot } from "../../pilot/preview.mjs";
import { dataPublisher } from "./publication.mjs";

const headers = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff" };
const reply = (data, status = 200) => Response.json(data, { status, headers });
const limit = 24 << 20;

async function body(request) {
  requireInput(request.headers.get("content-type") === "application/json");
  let size = 0;
  const chunks = [];
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    requireInput(size <= limit, 413, "limit");
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new Rejection(400, "json"); }
}

// A separate private listener. Never mount on the reader, even in local mode.
export function pilotApi(config, token) {
  assert.match(token, id);
  const expected = Buffer.from("Bearer " + token);
  const preview = privatePilot(config);
  const publish = config.mode === "local-data-v2" ? dataPublisher({ ...config, preview }) : undefined;
  return async request => {
    try {
      const received = Buffer.from(request.headers.get("Authorization") || "");
      const url = new URL(request.url);
      requireInput(!url.search && !request.headers.has("Origin") && received.length === expected.length &&
        timingSafeEqual(received, expected), 404, "notFound");
      const path = url.pathname;
      if (request.method === "GET" && path === "/v2/active") return reply(await preview.readActive());
      if (request.method === "POST") {
        const value = await body(request);
        if (path === "/v2/preview") return reply(await preview.preview(value));
        if (path === "/v2/publish" && publish) return reply(await publish(value));
        if (path === "/v2/revision") {
          const { summary, content } = await historical(config.store, value.sourceSha);
          return reply({ ...summary, content });
        }
        if (path === "/v2/media") {
          const view = await historical(config.store, value.sourceSha);
          return reply({ content: (await image(config.store, view, value.name)).toString("base64") });
        }
        if (path === "/v2/render" || path === "/v2/review-image") {
          const { data, proof } = await preview.prepare(value.input);
          requireInput(proof.previewDigest === value.previewDigest, 409, "previewChanged");
          if (path === "/v2/render") {
            requireInput(Object.hasOwn(proof.pages, value.path), 404, "path");
            return reply({ html: proof.pages[value.path], previewDigest: proof.previewDigest });
          }
          requireInput(typeof value.name === "string" && Object.hasOwn(data.media, value.name) &&
            Object.values(proof.pages).some(page => page.includes('src="/images/' + value.name + '"')), 404, "image");
          return reply({ content: data.media[value.name].toString("base64"), previewDigest: proof.previewDigest });
        }
      }
      return reply({ error: "notFound" }, 404);
    } catch (error) {
      return error instanceof Rejection ? reply({ error: error.message }, error.status) : reply({ error: "unavailable" }, 503);
    }
  };
}
