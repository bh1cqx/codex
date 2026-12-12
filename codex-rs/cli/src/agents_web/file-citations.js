import { resolveLocalLink } from "./diff.js";

// A directive's path is a filename. Percent escapes, fragments and line suffixes are literal.
function citationLink(path, cwd) {
  if (
    !path ||
    path.length > 8192 ||
    /[\x00-\x1f\x7f-\x9f]/.test(path) ||
    new TextEncoder().encode(path).length > 8192
  )
    return null;
  let label = path;
  let href;
  try {
    if (/^https?:\/\//i.test(path)) {
      const url = new URL(path);
      if (url.username || url.password) return null;
      href = url.href;
    } else {
      if (/^file:\/\//i.test(path)) {
        const file = new URL(path.replace(/[%#?]/g, encodeURIComponent));
        if (file.host || /^file:\/{4}|\\/i.test(path)) return null;
        path = decodeURIComponent(file.pathname).replace(
          /^\/(?=[a-z]:\/)/i,
          "",
        );
      } else if (
        /^(?:https?|file|javascript|data|mailto|ftp|about|tel|blob):/i.test(
          path,
        ) ||
        /^[a-z][a-z\d+.-]*:\/\//i.test(path)
      )
        return null;
      const local = resolveLocalLink(path, cwd, { literal: true });
      if (!local) return null;
      label = local.path;
      const base = cwd?.replaceAll("\\", "/").replace(/\/?$/, "/");
      if (base && label.startsWith(base) && label.length > base.length)
        label = label.slice(base.length);
      const directory =
        path.endsWith("/") ||
        (/^[a-z]:\//i.test(local.path) && path.endsWith("\\"));
      if (directory && !label.endsWith("/")) label += "/";
      const drive = local.path.match(/^[a-z]:/i)?.[0] || "";
      href =
        drive +
        local.path
          .slice(drive.length)
          .split("/")
          .map(encodeURIComponent)
          .join("/");
    }
  } catch {
    return null;
  }
  return { href, label };
}

function attributes(text, start, escaped, budget, field) {
  const keys = new Set();
  const key = /[\w-]+/y;
  let value,
    i = start;
  try {
    while (i < text.length && i - start < budget[+escaped]) {
      while (text[i] === " " || text[i] === "\t") i++;
      if (text[i] === "}") return { value, end: i + 1 };
      key.lastIndex = i;
      const name = key.exec(text)?.[0];
      if (!name) return i >= text.length ? { incomplete: true } : null;
      if (keys.has(name)) return null;
      keys.add(name);
      i = key.lastIndex;
      while (text[i] === " " || text[i] === "\t") i++;
      if (i >= text.length) return { incomplete: true };
      if (text[i++] !== "=") return null;
      while (text[i] === " " || text[i] === "\t") i++;
      const quote = text[i];
      if (quote === '"' || quote === "'") {
        const first = ++i;
        while (i < text.length && text[i] !== quote) {
          if (text[i] === "\r" || text[i] === "\n") return null;
          if (escaped && text[i] === "\\" && text[i + 1] === quote) i++;
          i++;
        }
        if (i >= text.length) return { incomplete: true };
        if (name === field) {
          value = text.slice(first, i);
          if (escaped) value = value.replaceAll("\\" + quote, quote);
        }
        i++;
      } else {
        const first = i;
        while (i < text.length && !/[ \t\r\n}]/.test(text[i])) i++;
        if (i === first) return i >= text.length ? { incomplete: true } : null;
        if (name === field) value = text.slice(first, i);
      }
    }
    return i >= text.length ? { incomplete: true } : null;
  } finally {
    // Failed and overlapping parses share a linear allowance across the whole message.
    budget[+escaped] -= i - start + 1;
  }
}

// Match paired Markdown delimiters once, including nested link labels and destinations.
function literalSpans(text) {
  const spans = new Map(),
    square = [],
    round = [],
    ticks = new Map();
  for (const token of text.matchAll(/\\[^\n]|`+|[\[\]()]|\r?\n[ \t]*\r?\n/g)) {
    const { index, 0: value } = token;
    if (value.startsWith("\\")) continue;
    if (value === "[") square.push(index);
    else if (value === "(") round.push(index);
    else if (value === "]" || value === ")") {
      const open = (value === "]" ? square : round).pop();
      if (open !== undefined) spans.set(open, index + 1);
    } else if (value.startsWith("`")) {
      const previous = ticks.get(value.length);
      if (previous !== undefined) spans.set(previous, index + value.length);
      ticks.set(value.length, index);
    } else {
      square.length = round.length = 0;
      ticks.clear();
    }
  }
  return spans;
}

const markdownTokens = [
  /^ {0,3}(?<fence>`{3,}|~{3,})[^\n]*/,
  /^ {0,3}<(?<raw>pre|script|style|textarea)(?=[\s>])/,
  /^ {0,3}<\/?(?<block>address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\s/>])/,
  /^(?<indent> {4}|\t)[^\n]*/,
  /<!--|<!\[CDATA\[|<\/?[a-z][\w:-]*(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>|<https?:\/\/[^>\s]+>/,
  /`+|\[|(?<!:):{1,3}(?<directive>[a-z][\w-]*)(?=[{\[])/,
]
  .map((pattern) => pattern.source)
  .join("|");

// Backticks inside a label may contain closing brackets. An unmatched run stays literal.
function labelEnd(text, open, spans, budget) {
  let i = open + 1,
    depth = 1;
  try {
    while (
      i < text.length &&
      !/[\r\n]/.test(text[i]) &&
      i - open <= budget[0]
    ) {
      const ch = text[i++];
      if (ch === "\\") {
        if (/[\r\n]/.test(text[i] ?? "")) return null;
        i++;
      } else if (ch === "`") {
        const closing = spans.get(i - 1);
        if (closing && !/[\r\n]/.test(text.slice(i, closing))) i = closing;
        else while (text[i] === "`") i++;
      } else if (ch === "[") depth++;
      else if (ch === "]" && --depth === 0) return i;
    }
    return null;
  } finally {
    budget[0] -= i - open;
  }
}

// Keep examples literal, then reuse ordinary Markdown links for preview, download and copy.
export function prepareAssistantDirectives(
  text,
  cwd,
  streaming = false,
  followups = true,
) {
  if (
    typeof text !== "string" ||
    !(
      text.includes(":codex-file-citation{") ||
      (followups && text.includes(":codex-followup["))
    )
  )
    return null;
  const spans = literalSpans(text);
  const definitions = /^ {0,3}\[((?:\\.|[^\[\]\\\n])+)\]:[^\n]*/gm;
  const references = new Set(),
    definitionEnds = new Map();
  const referenceKey = (value) =>
    value.trim().replace(/\s+/g, " ").toLowerCase();
  for (const def of text.matchAll(definitions)) {
    references.add(referenceKey(def[1]));
    definitionEnds.set(
      def.index + def[0].indexOf("["),
      def.index + def[0].length,
    );
  }
  const token = new RegExp(markdownTokens, "gim");
  const budget = [4 * text.length, 4 * text.length];
  const links = new Map();
  const lastLine = streaming ? text.lastIndexOf("\n") : -1;
  const labelBudget = [4 * text.length];
  const occupied = new Set(text.match(/#file-citation-\d+/g));
  let result = "",
    last = 0,
    next = 0,
    indentedEnd = -2,
    match;
  while ((match = token.exec(text))) {
    const { fence, raw, block, indent, directive } = match.groups;
    if (fence) {
      const close = new RegExp(
        `^ {0,3}${fence[0]}{${fence.length},}[ \\t]*\\r?$`,
        "gm",
      );
      close.lastIndex = token.lastIndex + 1;
      token.lastIndex = close.exec(text) ? close.lastIndex : text.length;
    } else if (raw) {
      const close = new RegExp(`</${raw}>`, "ig");
      close.lastIndex = token.lastIndex;
      token.lastIndex = close.exec(text) ? close.lastIndex : text.length;
    } else if (block) {
      const blank = /\r?\n[ \t]*\r?\n/g;
      blank.lastIndex = token.lastIndex;
      token.lastIndex = blank.exec(text) ? blank.lastIndex : text.length;
    } else if (indent) {
      const start = match.index;
      const previous = text.slice(
        text.lastIndexOf("\n", start - 2) + 1,
        start - 1,
      );
      if (!start || start === indentedEnd + 1 || !previous.trim())
        indentedEnd = token.lastIndex;
      else token.lastIndex = start + indent.length;
    } else if (match[0] === "<!--" || match[0] === "<![CDATA[") {
      const close = text.indexOf(
        match[0] === "<!--" ? "-->" : "]]>",
        token.lastIndex,
      );
      token.lastIndex = close < 0 ? text.length : close + 3;
    } else if (match[0].startsWith("`")) {
      token.lastIndex = spans.get(match.index) ?? token.lastIndex;
    } else if (match[0] === "[") {
      const end = spans.get(match.index);
      if (definitionEnds.has(match.index))
        token.lastIndex = definitionEnds.get(match.index);
      else if (
        end &&
        (text[end] === "(" || text[end] === "[") &&
        spans.has(end)
      )
        token.lastIndex = spans.get(end);
      else if (
        end &&
        end - match.index <= 1001 &&
        references.size &&
        references.has(referenceKey(text.slice(match.index + 1, end - 1)))
      )
        token.lastIndex = end;
    } else if (directive) {
      const isCitation = directive === "codex-file-citation";
      const open = token.lastIndex;
      const bracket = text[open] === "[" && directive === "codex-followup";
      const isFollowup = followups && bracket && match[0] === ":codex-followup";
      let before = match.index;
      while (before && text[before - 1] === "\\") before--;
      const escaped = (match.index - before) % 2 !== 0;
      const brace = bracket ? labelEnd(text, open, spans, labelBudget) : open;
      const field = isCitation ? "path" : "prompt";
      let parsed;
      if (text[brace] === "{") {
        parsed = attributes(text, brace + 1, !isCitation, budget, field);
        if (!parsed?.end) {
          const alternate = attributes(
            text,
            brace + 1,
            isCitation,
            budget,
            field,
          );
          if (alternate?.end || !parsed) parsed = alternate;
        }
      }
      if (!parsed?.end) {
        if (
          streaming &&
          isFollowup &&
          !escaped &&
          open > lastLine &&
          (parsed?.incomplete || brace == null || brace === text.length)
        ) {
          return {
            text: result + text.slice(last, match.index),
            links,
            pending: true,
            pendingAt: match.index,
          };
        }
        continue;
      }
      token.lastIndex = parsed.end;
      if (escaped) continue;
      let link;
      if (isCitation && parsed.value)
        link = citationLink(parsed.value, cwd) ?? { label: parsed.value };
      else if (isFollowup) {
        const label = text.slice(open + 1, brace - 1);
        if (label.trim())
          link = {
            followup: true,
            label,
            prompt: parsed.value,
            start: match.index,
            end: parsed.end,
          };
      }
      if (!link) continue;
      // Neutral markers keep punctuation in the filename from ending surrounding emphasis.
      let id;
      do {
        id = `#file-citation-${next++}`;
      } while (occupied.has(id));
      links.set(id, link);
      result += text.slice(last, match.index) + `[file](${id})`;
      last = parsed.end;
    }
  }
  return last ? { text: result + text.slice(last), links } : null;
}

// Older pages use this export while reconnecting after a server update.
export function prepareFileCitations(text, cwd) {
  return prepareAssistantDirectives(text, cwd, false, false);
}

export const inlineMarkdownTokens =
  /\\([\\`*_{}\[\]()#+.!:|<>~-])|(`+)(.*?)\2(?!`)|(\*\*|__|~~)(?=\S)(.+?)\4|(?<!\w)([*_])(?=\S)(\S(?:.*?\S)?)\6(?!\w)|(!?)\[((?:\\.|[^\]\\\n])*)\]\((<[^>\n]+>|(?:[^()\s]|\([^()\s]*\))+)\)|<(https?:\/\/[^>\s]+)>/g;

// Use the same inline tokens as the transcript when a label goes into a plain-text preview.
function plainLabel(label) {
  return label.replace(
    inlineMarkdownTokens,
    (
      literal,
      escaped,
      ticks,
      code,
      bold,
      strong,
      italic,
      emphasis,
      image,
      linkText,
      destination,
      url,
    ) => {
      if (escaped || ticks) return escaped || code;
      if (bold || italic) return plainLabel(strong || emphasis);
      if (url) return url;
      if (!image && !linkText) return literal;
      return plainLabel(linkText) || destination.replace(/^<|>$/g, "");
    },
  );
}

const followupMarker = ":codex-followup[";

export function assistantPreviewSource(text, streaming, limit) {
  // Only parse a long reply when a suggestion starts inside the visible prefix.
  if (
    !text.slice(0, limit + followupMarker.length - 1).includes(followupMarker)
  )
    return text;
  return followupLabels(text, streaming, plainLabel);
}

export function assistantPreviewText(text, streaming = false, limit = Infinity) {
  return assistantPreviewSource(text, streaming, limit).slice(0, limit);
}

export function followupLabels(
  text,
  streaming = false,
  labelText = (label) => label,
) {
  if (!text?.includes(followupMarker)) return text;
  const parsed = prepareAssistantDirectives(text, undefined, streaming);
  let copied = "",
    last = 0;
  for (const item of parsed?.links.values() ?? []) {
    if (!item.followup) continue;
    copied += text.slice(last, item.start) + labelText(item.label);
    last = item.end;
  }
  return parsed?.pending || last
    ? copied + text.slice(last, parsed?.pendingAt)
    : text;
}
