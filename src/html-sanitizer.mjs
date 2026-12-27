// Conservative allowlist HTML sanitizer for admin-authored rich text.
// Works in Node and Cloudflare Workers without DOM dependencies.
// It never injects attributes/styles and always escapes text content.

const MAX_NESTING = 24;
const MAX_ATTR_LENGTH = 500;
const MAX_HREF_LENGTH = 1000;

const BLOCK_TAGS = new Set(["p", "ul", "ol", "li", "h2", "h3", "h4", "blockquote", "pre", "hr", "br"]);
const INLINE_TAGS = new Set(["strong", "b", "em", "i", "u", "s", "a", "code", "span", "sub", "sup", "small", "mark", "img"]);
const VOID_TAGS = new Set(["br", "hr", "img"]);
const DROP_CONTENT_TAGS = new Set(["script", "style", "iframe", "object", "embed", "template", "noscript", "svg", "math", "head", "title"]);
const UNWRAP_TAGS = new Set([
  "html", "body", "section", "article", "header", "footer", "main", "aside", "nav",
  "figure", "figcaption", "table", "thead", "tbody", "tfoot", "tr", "td", "th",
  "font", "center", "form", "label", "fieldset", "address", "details", "summary",
]);
const TAG_RENAMES = { h1: "h2", h5: "h4", h6: "h4", strike: "s", del: "s", ins: "u" };

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00A0",
  ndash: "\u2013", mdash: "\u2014", hellip: "\u2026", laquo: "\u00AB", raquo: "\u00BB",
  uml: "\u00A8", auml: "\u00E4", ouml: "\u00F6", uuml: "\u00FC", Auml: "\u00C4",
  Ouml: "\u00D6", Uuml: "\u00DC", szlig: "\u00DF", euro: "\u20AC", copy: "\u00A9",
  reg: "\u00AE", trade: "\u2122", middot: "\u00B7", bull: "\u2022", hearts: "\u2665",
};

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeEntities(value) {
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);?/gi, (match, body) => {
    if (body[0] === "#") {
      const codePoint = body[1].toLowerCase() === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return "";
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return "";
      }
    }
    const resolved = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()];
    return resolved ?? match;
  });
}

function stripControlChars(value) {
  return String(value ?? "").replace(/[\u0000-\u001F\u007F]/g, "");
}

function sanitizeHref(raw) {
  if (raw === null || raw === undefined) return null;
  let href = stripControlChars(decodeEntities(raw)).trim();
  if (!href || href.length > MAX_HREF_LENGTH) return null;
  // Browsers ignore ASCII whitespace/control characters inside schemes; reject anything that could hide one.
  if (/[\s\u0000-\u001F\u007F]/.test(href)) return null;
  if (href.startsWith("//")) return null;
  const schemeMatch = href.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === "http" || scheme === "https") {
      try {
        const parsed = new URL(href);
        if (!["http:", "https:"].includes(parsed.protocol)) return null;
        return parsed.href;
      } catch {
        return null;
      }
    }
    if (scheme === "mailto") {
      return href;
    }
    return null;
  }
  if (href.startsWith("/")) {
    if (href.startsWith("/\\")) return null;
    return href;
  }
  if (href.startsWith("#")) return href;
  return null;
}

function sanitizeImageSrc(raw) {
  if (raw === null || raw === undefined) return null;
  const src = stripControlChars(decodeEntities(raw)).trim();
  if (!src || src.length > MAX_HREF_LENGTH) return null;
  if (/[\s\u0000-\u001F\u007F]/.test(src)) return null;
  if (src.startsWith("/") && !src.startsWith("//") && !src.startsWith("/\\")) return src;
  if (!/^https:\/\//i.test(src)) return null;
  try {
    const parsed = new URL(src);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function parseAttributes(rawAttributes) {
  const attributes = {};
  const regex = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = regex.exec(rawAttributes)) !== null) {
    const name = match[1].toLowerCase();
    if (name !== "href" && name !== "alt" && name !== "src") continue;
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (value.length > MAX_ATTR_LENGTH) continue;
    attributes[name] = value;
  }
  return attributes;
}

function tokenize(html) {
  const tokens = [];
  let index = 0;
  const input = String(html ?? "");
  while (index < input.length) {
    const lt = input.indexOf("<", index);
    if (lt === -1) {
      tokens.push({ type: "text", value: input.slice(index) });
      break;
    }
    if (lt > index) tokens.push({ type: "text", value: input.slice(index, lt) });
    let cursor = lt + 1;
    let closing = false;
    if (input[cursor] === "/") {
      closing = true;
      cursor += 1;
    }
    if (input[cursor] === "!" || input[cursor] === "?") {
      // Comment, doctype, CDATA, processing instruction: drop through next '>'.
      const end = input.indexOf(">", cursor);
      index = end === -1 ? input.length : end + 1;
      continue;
    }
    const nameMatch = input.slice(cursor).match(/^([a-zA-Z][a-zA-Z0-9:-]*)/);
    if (!nameMatch) {
      tokens.push({ type: "text", value: "<" });
      index = lt + 1;
      continue;
    }
    const rawName = nameMatch[1].toLowerCase();
    cursor += nameMatch[1].length;
    let quote = null;
    let end = -1;
    for (let i = cursor; i < input.length; i += 1) {
      const char = input[i];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === ">") {
        end = i;
        break;
      }
    }
    if (end === -1) {
      // Unclosed tag: treat remainder as text so it is escaped safely.
      tokens.push({ type: "text", value: input.slice(lt) });
      break;
    }
    const inner = input.slice(cursor, end);
    const selfClosing = !closing && /\/\s*$/.test(inner);
    const rawAttributes = closing ? "" : inner.replace(/\/\s*$/, "");
    tokens.push({ type: closing ? "close" : "open", name: rawName, attrs: closing ? {} : parseAttributes(rawAttributes), selfClosing });
    index = end + 1;
  }
  return tokens;
}

function escapeText(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function sanitizeRichText(input, { maxLength = 8000 } = {}) {
  if (input === null || input === undefined) return "";
  const source = String(input).slice(0, maxLength * 4);
  const tokens = tokenize(source);
  const output = [];
  const stack = [];
  let dropping = null;
  let dropDepth = 0;
  let outputLength = 0;
  const limit = maxLength;
  const push = (chunk) => {
    if (outputLength >= limit) return;
    const remaining = limit - outputLength;
    const part = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
    output.push(part);
    outputLength += part.length;
  };

  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    const token = tokens[tokenIndex];
    if (dropping) {
      if (token.type === "open" && token.name === dropping && !VOID_TAGS.has(token.name)) dropDepth += 1;
      else if (token.type === "close" && token.name === dropping) {
        dropDepth -= 1;
        if (dropDepth <= 0) dropping = null;
      }
      continue;
    }
    if (token.type === "text") {
      push(escapeText(token.value));
      continue;
    }
    const canonical = TAG_RENAMES[token.name] ?? token.name;
    if (DROP_CONTENT_TAGS.has(canonical)) {
      if (token.type === "open" && !token.selfClosing) {
        dropping = token.name;
        dropDepth = 1;
      }
      continue;
    }
    if (token.type === "close") {
      if (VOID_TAGS.has(canonical)) continue;
      let matchIndex = -1;
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].name === token.name) {
          matchIndex = i;
          break;
        }
      }
      if (matchIndex === -1) continue;
      while (stack.length > matchIndex) {
        const open = stack.pop();
        if (open.emitted) push(`</${open.canonical}>`);
      }
      continue;
    }
    if (UNWRAP_TAGS.has(token.name)) continue;
    // Browsers wrap bare/intermediate text in <div> while editing. Render every
    // <div> as a paragraph <p> so line breaks survive sanitization.
    if (canonical === "div") {
      if (stack.length >= MAX_NESTING) continue;
      // Block containers (e.g. <div><p>…</p></div>) are unwrapped; text-bearing
      // divs become paragraphs so editor line breaks survive sanitization.
      let next = tokenIndex + 1;
      while (next < tokens.length && tokens[next].type === "text" && !tokens[next].value.trim()) next += 1;
      const nextToken = tokens[next];
      const wrapsBlock = nextToken && nextToken.type === "open" && (BLOCK_TAGS.has(nextToken.name) || nextToken.name === "div");
      if (wrapsBlock) {
        stack.push({ name: token.name, canonical: "div", emitted: false });
      } else {
        push("<p>");
        stack.push({ name: token.name, canonical: "p", emitted: true });
      }
      continue;
    }
    if (canonical === "img") {
      const src = sanitizeImageSrc(token.attrs.src);
      if (!src) continue;
      const alt = stripControlChars(decodeEntities(token.attrs.alt ?? "")).trim().slice(0, 160);
      push(`<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy" decoding="async">`);
      continue;
    }
    if (VOID_TAGS.has(canonical)) {
      push(`<${canonical}>`);
      continue;
    }
    const allowed = BLOCK_TAGS.has(canonical) || INLINE_TAGS.has(canonical);
    if (!allowed) continue;
    if (stack.length >= MAX_NESTING) continue;
    let openTag = `<${canonical}`;
    if (canonical === "a") {
      const href = sanitizeHref(token.attrs.href);
      if (href) openTag += ` href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer nofollow"`;
    }
    openTag += ">";
    push(openTag);
    stack.push({ name: token.name, canonical, emitted: true });
  }
  while (stack.length) {
    const open = stack.pop();
    if (open.emitted) push(`</${open.canonical}>`);
  }
  return output.join("").trim();
}

export function sanitizePlainText(input, maxLength = 2000) {
  return String(input ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, maxLength);
}

export const ALLOWED_RICH_TEXT_TAGS = [...BLOCK_TAGS, ...INLINE_TAGS].filter((tag) => !VOID_TAGS.has(tag));
