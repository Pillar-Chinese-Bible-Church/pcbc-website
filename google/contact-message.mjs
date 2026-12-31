const RECIPIENT = "info@pillarcbc.org";
const SENDER = "website@pillarcbc.org";
const TOPICS = { visit: "First visit", gatherings: "Groups and gatherings", events: "Events", beliefs: "Faith questions", giving: "Giving", other: "Other" };
const MAX_BYTES = 24000;
const RATE_LIMIT_SECONDS = 60;

function reply(status, code, extra = {}, headers = {}) {
  return Response.json({ code, ...extra }, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } });
}
async function readBody(request) {
  if (Number(request.headers.get("content-length")) > MAX_BYTES) throw new Error("too_large");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("invalid");
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) { await reader.cancel(); throw new Error("too_large"); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(bytes));
}
// No visitor fields, email credentials or provider error bodies are logged or persisted.
export async function handleContact(request, { host, apiKey, address, reserve, send, assessment }) {
  const url = new URL(request.url);
  if (!["GET", "POST"].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  if (!apiKey || !assessment?.siteKey || typeof assessment.verify !== "function" || !reserve ||
      url.protocol !== "https:" || url.host !== host || url.pathname !== "/api/contact") return reply(503, "unavailable");
  if (request.method === "GET") return reply(200, "ready", { siteKey: assessment.siteKey });
  if (request.headers.get("origin") !== url.origin) return reply(403, "forbidden");
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return reply(415, "invalid");

  let data;
  try { data = await readBody(request); } catch (error) { return reply(error.message === "too_large" ? 413 : 400, "invalid"); }
  if (!data || typeof data !== "object" || Array.isArray(data)) return reply(400, "invalid");
  const { name, email, topic, message, regarding = "", token, website = "", language = "en" } = data;
  if (typeof website !== "string" || website !== "") return reply(400, "invalid");
  if (typeof name !== "string" || !name.trim() || name.length > 120 || /[\r\n\x00-\x1f\x7f]/.test(name)) return reply(400, "invalid", { field: "name" });
  if (typeof email !== "string" || email.length > 254 || !/^[^\s@<>\x00-\x1f\x7f]+@[^\s@<>\x00-\x1f\x7f]+\.[^\s@<>\x00-\x1f\x7f]+$/.test(email)) return reply(400, "invalid", { field: "email" });
  if (typeof topic !== "string" || !Object.hasOwn(TOPICS, topic)) return reply(400, "invalid", { field: "topic" });
  if (typeof message !== "string" || message.trim().length < 10 || message.length > 4000 || message.includes("\0")) return reply(400, "invalid", { field: "message" });
  if (typeof regarding !== "string" || regarding.length > 160 || /[\r\n\x00-\x1f\x7f]/.test(regarding) ||
      typeof token !== "string" || !token.trim() || token.length > 3500 ||
      !["en", "zh-Hans", "zh-Hant"].includes(language)) return reply(400, "invalid");

  try {
    const ip = address();
    if (!ip) return reply(403, "forbidden");
    if (!await reserve(ip)) return reply(429, "rate_limited", {}, { "Retry-After": String(RATE_LIMIT_SECONDS) });

    const verification = await assessment.verify(token);
    if (!verification.ok) return reply(503, "verification_unavailable");
    const challenge = await verification.json();
    if (!challenge.success || challenge.hostname !== url.hostname || challenge.action !== "contact") return reply(403, "verification_failed");
  } catch {
    // Reservations and verification run before any mail handoff.
    return reply(503, "verification_unavailable");
  }

  try {
    const response = await send("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: SENDER, to: [RECIPIENT], reply_to: email,
        subject: `[Website contact] ${TOPICS[topic]}`,
        text: `Name: ${name.trim()}\nEmail: ${email}\nTopic: ${TOPICS[topic]}\nLanguage: ${language}\nRegarding: ${regarding || "—"}\n\n${message.trim()}`,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return reply(502, "send_failed");
    const result = await response.json();
    // A provider ID means accepted for delivery, not confirmed inbox arrival.
    if (typeof result.id !== "string" || !result.id.trim() || result.error || result.name) return reply(502, "send_failed");
    return reply(200, "accepted");
  } catch {
    // Do not retry a send automatically: the provider may have accepted a timed-out request.
    return reply(503, "unavailable");
  }
}
