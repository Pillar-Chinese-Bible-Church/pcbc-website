import { createServer } from "node:http";
import { Readable } from "node:stream";

import { gzip, brotliCompress, constants } from "node:zlib";
import { promisify } from "node:util";

const br = promisify(brotliCompress);
const gz = promisify(gzip);

// The review CDN returned uncompressed HTML, styles and scripts. Negotiate
// only compressible public output. Images, form replies and markers stay exact.
export async function representation(accepted, response, bytes) {
  const headers = new Headers(response.headers);
  if (response.status !== 200 || bytes.length < 1024 || headers.has("content-encoding") ||
      !/^(?:text\/(?:html|css|javascript)|application\/(?:javascript|json|xml))\b/i.test(headers.get("content-type") || "")) {
    return { headers, bytes };
  }
  headers.append("Vary", "Accept-Encoding");
  const weights = new Map();
  for (const item of (accepted || "").toLowerCase().split(",")) {
    const match = item.trim().match(/^(br|gzip|identity|\*)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/);
    if (match) weights.set(match[1], Number(match[2] ?? 1));
  }
  const weight = name => weights.get(name) ?? weights.get("*") ?? 0;
  const encoding = weight("br") >= weight("gzip") ? "br" : "gzip";
  if (!weight(encoding) || (weights.get("identity") ?? 0) > weight(encoding)) return { headers, bytes };
  const encoded = encoding === "br"
    ? await br(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
    : await gz(bytes);
  headers.set("Content-Encoding", encoding);
  headers.delete("Content-Length");
  return { headers, bytes: encoded };
}

export function serve(handle) {
  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host;
      if (!/^[a-z0-9.-]+(?::\d+)?$/i.test(host) || !req.url.startsWith("/") || req.url.startsWith("//")) {
        res.writeHead(400, { "Cache-Control": "no-store" }).end();
        return;
      }
      const request = new Request("https://" + host + req.url, {
        method: req.method, headers: req.headers,
        ...(["GET", "HEAD"].includes(req.method) ? {} : { body: Readable.toWeb(req), duplex: "half" }),
      });
      const result = await handle(request, req.socket.remoteAddress);
      const { bytes, headers } = await representation(req.headers["accept-encoding"], result,
        Buffer.from(await result.arrayBuffer()));
      res.writeHead(result.status, Object.fromEntries(headers));
      res.end(bytes);
    } catch {
      res.writeHead(503, { "Cache-Control": "no-store" }).end();
    }
  });
  server.listen(Number(process.env.PORT || 8080), "0.0.0.0", () => console.log("Website service ready"));
  return server;
}
