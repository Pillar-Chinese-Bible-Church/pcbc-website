// Calendar clients display UTC instants in the reader's time zone.
function utc(value) {
  return new Date(value).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function text(value) {
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/[\\;,]/g, "\\$&").replace(/\r\n?|\n/g, "\\n");
}

// RFC 5545 folds at 75 octets, including the continuation space. Never split a UTF-8 character.
function fold(line) {
  let bytes = 0, result = "";
  for (const character of line) {
    const size = Buffer.byteLength(character);
    if (bytes + size > 75) {
      result += "\r\n ";
      bytes = 1;
    }
    result += character;
    bytes += size;
  }
  return result;
}

function bilingual({ zh, en }, separator = " · ") {
  return [...new Set([zh.trim(), en.trim()])].join(separator);
}

export function eventCalendar(event, origin, stamp = new Date()) {
  const url = new URL("/events/" + event.slug + "/", origin).href;
  const venue = bilingual(event.location);
  const location = event.address?.trim() || venue;
  const description = [
    bilingual(event.summary, "\n"),
    location !== venue && venue,
    event.map_url && "路线 · Directions: " + event.map_url,
    url,
  ].filter(Boolean).join("\n\n");
  const title = (event.sample ? "[示例 · Sample] " : "") + bilingual(event.title);
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Pillar Chinese Bible Church//Events//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    "UID:" + (event.sample ? "sample." : "") + event.slug + "@pillarcbc.org",
    "DTSTAMP:" + utc(stamp),
    "DTSTART:" + utc(event.start),
    "DTEND:" + utc(event.end),
    "SUMMARY:" + text(title),
    "LOCATION:" + text(location),
    "DESCRIPTION:" + text(description),
    "URL:" + url,
    "END:VEVENT",
    "END:VCALENDAR",
  ].map(fold).join("\r\n") + "\r\n";
}
