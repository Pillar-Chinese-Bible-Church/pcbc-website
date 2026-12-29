import { createServer } from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";

// Bind to an ephemeral IPv4 loopback port only. Do not trust Host for
// canonical URLs, and refuse requests from other hosts or web origins.
export async function listen(handler, origin) {
  const server = createServer(async (req, res) => {
    try {
      if (req.headers.host !== "127.0.0.1:" + server.address().port || !/^\/(?![\/\\])/.test(req.url) ||
          req.headers.origin || req.headers["sec-fetch-site"] === "cross-site")
        return res.writeHead(404, { "Cache-Control": "no-store" }).end();
      const request = new Request(origin + req.url, { method: req.method, headers: req.headers,
        ...(["HEAD", "GET"].includes(req.method) ? {} : { body: Readable.toWeb(req), duplex: "half" }) });
      const response = await handler(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { res.writeHead(503, { "Cache-Control": "no-store" }).end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { origin: "http://127.0.0.1:" + server.address().port, close: () => server.close() };
}
