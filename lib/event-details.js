import MarkdownIt from "markdown-it";

// Match the portal preview. Only the parser generates markup and link attributes.
const md = new MarkdownIt({ html: false, breaks: true }).disable(["image", "table"]);
md.validateLink = href => {
  if (!/^https:\/\//i.test(href)) return false;
  try {
    const url = new URL(href);
    return !url.username && !url.password;
  } catch {
    return false;
  }
};
md.core.ruler.push("event-headings", state => {
  for (const token of state.tokens) {
    if (token.type === "heading_open" || token.type === "heading_close")
      token.tag = "h" + Math.min(6, Number(token.tag.slice(1)) + 2);
  }
});

const prefix = "<!-- markdown -->\n";
export function markdownBody(value) {
  if (!value.startsWith(prefix)) return null;
  const body = value.slice(prefix.length);
  if (!body.trim()) throw new Error("Missing Markdown event description");
  return body;
}

export function eventDetails(value, convert = text => text) {
  const body = markdownBody(value);
  if (body === null)
    return "<p>" + md.utils.escapeHtml(convert(value)).replace(/\n/g, "<br>") + "</p>";

  // Convert visible text only. A Traditional Chinese fallback must not
  // change a link destination, even if its path contains Chinese characters.
  const tokens = md.parse(body, {});
  for (const token of tokens) {
    for (const child of token.children ?? []) {
      if (child.type === "text") child.content = convert(child.content);
    }
  }
  return md.renderer.render(tokens, md.options, {});
}
