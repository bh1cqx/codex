import { highlightToolText } from "./tool-syntax.js";
import { lineRange } from "./diff.js";
import { compactLabel } from "./daemon.js";
import { installFindSelection, installImageSize, installViewerDisplay, revealViewerRange } from "./viewer-display.js";
import {
  compileLiteralSearch,
  downloadTextFile,
  isCompositionKey,
  lineStartOffsets,
  literalSearchRanges,
  lowerBound,
  matchingLineRanges,
  placeContextMenu,
  relatedSearchQueries,
} from "./navigation.js";
import {
  activeInlineImage,
  gitSourceText,
  initialTextBytes,
  maxTextBytes,
  nestedScroller,
  node,
  parseTableCell,
  placeReadingPoint,
  previewEncodingLabel,
  previewLineHash,
  previewLineSpan,
  previewSourceRange,
  rasterUrl,
  requiresRegularFile,
  updatedTextOffset,
  validByteOffset,
  validTextPageCursor,
  visibleReadingRange,
  waveUrl,
  wrapReadingPlace,
} from "./file-content.js";

const languages = {
  md: ["Markdown", "markdown"],
  markdown: ["Markdown", "markdown"],
  mdown: ["Markdown", "markdown"],
  rs: ["Rust", "rust"],
  js: ["JavaScript", "javascript"],
  jsx: ["JSX", "javascript"],
  cjs: ["JavaScript", "javascript"],
  mjs: ["JavaScript", "javascript"],
  ts: ["TypeScript", "typescript"],
  tsx: ["TSX", "typescript"],
  cts: ["TypeScript", "typescript"],
  mts: ["TypeScript", "typescript"],
  csv: ["CSV", ""],
  tsv: ["TSV", ""],
  json: ["JSON", "json"],
  jsonl: ["JSON lines", "json"],
  ndjson: ["JSON lines", "json"],
  ipynb: ["Notebook JSON", "json"],
  py: ["Python", "python"],
  pyi: ["Python", "python"],
  sh: ["Shell", "sh"],
  bash: ["Shell", "sh"],
  zsh: ["Shell", "sh"],
  yaml: ["YAML", "yaml"],
  yml: ["YAML", "yaml"],
  toml: ["TOML", "toml"],
  java: ["Java", "java"],
  go: ["Go", "go"],
  c: ["C", "c"],
  h: ["C header", "c"],
  cpp: ["C++", "cpp"],
  cc: ["C++", "cpp"],
  hpp: ["C++", "cpp"],
  css: ["CSS", "css"],
  html: ["HTML", "html"],
  htm: ["HTML", "html"],
  xml: ["XML", "html"],
  svg: ["SVG source", "html"],
  diff: ["Diff", "diff"],
  patch: ["Patch", "diff"],
};

export function previewLanguage(name) {
  const ext = name.toLowerCase().split(".").at(-1);
  return Object.hasOwn(languages, ext) ? languages[ext] : ["Plain text", ""];
}
function textPageSize(data) {
  const page = data.textPage;
  if (page.total !== undefined) return BigInt(page.total);
  if (Number.isSafeInteger(data.size)) return BigInt(data.size);
  return page.next === null ? BigInt(page.end) : null;
}

export function validTextPage(data, cursor) {
  const page = data.textPage;
  const position = data.textPreviewPosition;
  if (page === undefined) return position !== "window";
  if (data.kind !== "text" || !["start", "end", "window"].includes(position) ||
      !validByteOffset(page?.start) || !validByteOffset(page?.end) ||
      !Number.isInteger(data.size) || data.size < 0 ||
      (page.total !== undefined && (!validByteOffset(page.total) || Number(page.total) !== data.size))) return false;
  const start = BigInt(page.start), end = BigInt(page.end);
  if (start > end || page.previous !== (start === 0n ? null : `before:${page.start}`) ||
      (page.next !== null && page.next !== `after:${page.end}`) ||
      data.truncated !== Boolean(page.previous || page.next)) return false;
  const size = textPageSize(data);
  if (Number(end) > data.size || (page.next === null && Number(end) !== data.size) ||
      (size !== null && (page.next === null ? end !== size : end >= size)) ||
      (Number.isSafeInteger(data.textPreviewBytes) && end - start > BigInt(data.textPreviewBytes))) return false;
  if (position === "start") return start === 0n;
  if (position === "end") return page.next === null;
  if (!validTextPageCursor(cursor) || typeof data.startsMidLine !== "boolean" || typeof data.endsMidLine !== "boolean" ||
      (!page.previous && data.startsMidLine) || (!page.next && data.endsMidLine) ||
      cursor === page.previous || cursor === page.next) return false;
  const at = BigInt(cursor.split(":")[1]);
  // A byte cursor can land inside a four-byte Unicode scalar or past a shortened file.
  if (cursor.startsWith("before:")) return end <= at && (at - end < 4n || !page.next);
  return start < at ? start === end && !page.next : start - at < 4n;
}

export function parseFilePosition(input, data) {
  const value = input.trim().replace(/^0+(?=\d)/, "");
  const size = textPageSize(data);
  const percent = /^(\d*)(?:\.(\d+))?%$/.exec(value);
  if (percent && (percent[1] || percent[2])) {
    const whole = Number(percent[1]), fraction = percent[2] ?? "";
    if (whole > 100 || (whole === 100 && /[1-9]/.test(fraction)))
      return { error: "Enter a percentage from 0% to 100%." };
    if (whole === 100) return { previewPosition: "end" };
    if (whole === 0 && !/[1-9]/.test(fraction)) return { textPage: "after:0" };
    if (size === null) return { error: "This host could not give the exact file size. Enter a byte number." };
    const numerator = BigInt(percent[1] + fraction);
    const denominator = 100n * 10n ** BigInt(fraction.length);
    return { textPage: `after:${size * numerator / denominator}` };
  }
  if (!validByteOffset(value) || value === "0")
    return { error: "Enter a byte number starting at 1 or a percentage such as 50%." };
  const byte = BigInt(value);
  if ((size !== null && byte > size) || Number(byte) > data.size)
    return { error: "That byte is outside this file." };
  if (byte === size && byte > 1n) return { previewPosition: "end" };
  return { textPage: `after:${byte - 1n}` };
}

function excerptPosition(target) {
  return target?.textPage ?? target?.previewPosition;
}

const jsonTokens = /"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g;

function completeLineBounds(text, truncated, startsMidLine, endsMidLine) {
  const cutStart = truncated && startsMidLine;
  // Prefix previews omit both edge flags. An ending always reaches EOF.
  const cutEnd = truncated && (endsMidLine ?? (startsMidLine === undefined && text.length > 0 && !text.endsWith("\n")));
  let start = 0;
  if (cutStart) {
    const newline = text.indexOf("\n");
    start = newline < 0 ? text.length : newline + 1;
  }
  const end = cutEnd ? Math.max(start, text.lastIndexOf("\n") + 1) : text.length;
  return { start, end, partial: Boolean(cutStart || cutEnd) };
}

export function previewFormattedJson(text, lines, truncated = false, startsMidLine, endsMidLine, records) {
  if (!lines && truncated) return { error: "The JSON document is incomplete." };
  const { start, end: sourceEnd, partial } = completeLineBounds(text, truncated, startsMidLine, endsMidLine);
  text = text.slice(start, sourceEnd);
  let sourceStart = start, output = "", record = 0;
  function format(value) {
    JSON.parse(value);
    let depth = 0, previous = "";
    // Change only whitespace outside tokens, preserving duplicate keys and literal spellings.
    for (const [token] of value.matchAll(jsonTokens)) {
      const closes = token === "]" || token === "}";
      if (closes) depth--;
      const opened = previous === "[" || previous === "{";
      if (closes !== opened || previous === ",")
        output += "\n" + "  ".repeat(depth);
      else if (previous === ":") output += " ";
      output += token;
      if (output.length > 4 * maxTextBytes) return false;
      if (token === "[" || token === "{") depth++;
      previous = token;
    }
    return true;
  }
  try {
    for (const value of lines ? text.split("\n") : [text]) {
      record++;
      const start = sourceStart;
      sourceStart = Math.min(sourceEnd, start + value.length + 1);
      if (lines && /^[\t\r ]*$/.test(value)) continue;
      if (output) output += "\n\n";
      const formattedStart = output.length;
      if (!format(value)) return { error: "The formatted preview is too large." };
      records?.push({ start: formattedStart, end: output.length, sourceStart: start, sourceEnd: sourceStart });
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    if (endsMidLine !== undefined) return { error: "Invalid JSON record in this section." };
    if (startsMidLine !== undefined) return { error: "Invalid JSON record in this file ending." };
    return { error: lines ? `Invalid JSON on line ${record}.` : "Invalid JSON." };
  }
  return { text: output, partial };
}

// Bound the number of cells added to the DOM for delimiter-heavy files.
const tableCellLimit = 10000;

export function previewDelimitedTable(text, delimiter, truncated = false) {
  const rows = [], rowOffsets = [0];
  const separator = delimiter.charCodeAt(0);
  let row = [], at = 0, cells = 0;
  while (at < text.length) {
    let value;
    if (text[at] === '"') {
      at++;
      value = "";
      for (;;) {
        const quote = text.indexOf('"', at);
        if (quote < 0) return truncated ? { rows, rowOffsets, partial: true } : { error: "Unclosed quoted field." };
        value += text.slice(at, quote);
        at = quote + 1;
        if (text[at] !== '"') break;
        value += '"';
        at++;
      }
      if (at < text.length && ![delimiter, "\r", "\n"].includes(text[at]))
        return { error: "Unexpected text after a quoted field." };
    } else {
      const start = at;
      while (at < text.length) {
        const code = text.charCodeAt(at);
        if (code === separator || code === 10 || code === 13) break;
        if (code === 34) return { error: "Unexpected quote in an unquoted field." };
        at++;
      }
      value = text.slice(start, at);
    }
    row.push(value);
    if (at === text.length) {
      if (truncated) return { rows, rowOffsets, partial: true };
    } else if (text[at++] === delimiter) {
      // A delimiter starts another field even at the end of the excerpt.
      if (cells + row.length === tableCellLimit) {
        if (!rows.length) return { error: "This preview has too many fields for Table view." };
        return { rows, rowOffsets, limited: true };
      }
      if (at < text.length) continue;
      if (truncated) return { rows, rowOffsets, partial: true };
      row.push("");
    } else if (text[at - 1] === "\r" && text[at] === "\n") at++;
    cells += row.length;
    rows.push(row);
    rowOffsets.push(at);
    if (cells === tableCellLimit && (at < text.length || truncated)) return { rows, rowOffsets, limited: true };
    row = [];
  }
  return { rows, rowOffsets, partial: false };
}

function delimitedTable(rows, name) {
  const body = node("div", "rich preview-table");
  const scroll = node("markdown-table-scroll", "table-scroll");
  const table = node("table");
  table.setAttribute("aria-label", name);
  const records = table.createTBody();
  for (const fields of rows) {
    const row = node("tr");
    for (const value of fields) {
      const cell = node("td", "", value);
      cell.dir = "auto";
      row.append(cell);
    }
    records.append(row);
  }
  scroll.append(table);
  body.append(scroll);
  return body;
}

function columnLetters(column) {
  let letters = "";
  while (column > 0) {
    column--;
    letters = String.fromCharCode(65 + column % 26) + letters;
    column = Math.floor(column / 26);
  }
  return letters;
}

function columnLabel(column, firstValue) {
  const letters = columnLetters(column);
  const sample = compactLabel(firstValue, 32);
  return sample ? `${sample} (${letters})` : `Column ${letters}`;
}

function tableCellAddress(range) {
  const container = range?.commonAncestorContainer;
  const element = container?.nodeType === Node.TEXT_NODE ? container.parentElement : container;
  const field = element?.closest?.(".preview-table td");
  if (field) return columnLetters(field.cellIndex + 1) + (field.parentElement.rowIndex + 1);
}

function displayPath(path) {
  return /^[a-z]:[/\\]/i.test(path) ? path.replaceAll("\\", "/") : path;
}

export function previewParent(path) {
  const value = displayPath(path);
  const root = value.match(/^(?:[a-z]:)?\//i)?.[0];
  if (!root) return null;
  const clean = value.replace(/\/+$/, "");
  if (clean.length < root.length) return null;
  const boundary = clean.lastIndexOf("/");
  return boundary < root.length ? root : clean.slice(0, boundary);
}

function childTarget(target, path) {
  const child = { ...target, path };
  delete child.previewPosition;
  delete child.textPage;
  if (path !== target.path) {
    delete child.encoding;
    delete child.previewBytes;
  }
  delete child.line;
  delete child.endLine;
  delete child.lineHash;
  delete child.fromPreview;
  delete child.anchor;
  delete child.cell;
  delete child.audioTime;
  delete child.folderPage;
  delete child.folderFilter;
  delete child.folderKind;
  delete child.column;
  delete child.endColumn;
  return child;
}

function folderIcon() {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  el.setAttribute("class", "icon");
  el.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(el.namespaceURI, "use");
  use.setAttribute("href", "#folder");
  el.append(use);
  return el;
}

// Columns count Unicode code points. The DOM range uses UTF-16 offsets.
function columnSpan(text, start, column, truncated) {
  let offset = start;
  for (const char of text.slice(start)) {
    if (char === "\n" || (char === "\r" && text[offset + 1] === "\n")) break;
    if (--column === 0) return { start: offset, end: offset + char.length };
    offset += char.length;
  }
  return column === 1 && (offset < text.length || !truncated) ? { start: offset, end: offset } : null;
}

export function previewColumnSpan(text, span, position, truncated = false) {
  const lastLine = position.endLine ?? position.line;
  if (span.endLine !== lastLine ||
      (position.line === lastLine && position.endColumn < position.column)) return null;
  const first = position.column ? columnSpan(text, span.start, position.column, truncated) : span;
  if (!first) return null;
  let end = span.end;
  if (position.endColumn) {
    const lastStart = position.line === lastLine ? span.start : text.lastIndexOf("\n", span.end - 1) + 1;
    const last = columnSpan(text, lastStart, position.endColumn, truncated);
    if (!last) return null;
    end = last.end;
  } else if (position.endLine === undefined && position.column) {
    end = first.end;
  }
  return { ...span, start: first.start, end };
}

function locationText({ line, column, endLine, endColumn }) {
  const start = column ? `${line}:${column}` : String(line);
  return endLine || endColumn ? `${start}–${endLine ?? line}${endColumn ? `:${endColumn}` : ""}` : start;
}

export async function verifiedPreviewLineSpan(data, position) {
  if (typeof position.lineHash !== "string" || !/^[0-9a-f]{64}$/.test(position.lineHash)) return null;
  const range = previewSourceRange(data, position);
  return range && (await previewLineHash(range.text)) === position.lineHash ? range.span : null;
}

const selectionNotice = "Could not verify the selected lines in the current file.";

function markLines(code, offsets, line) {
  const mark = node("span", "preview-line-target");
  mark.dataset.lineTarget = String(line);
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let pos = 0;
  while (walker.nextNode()) {
    const text = walker.currentNode;
    const next = pos + text.length;
    if (pos <= offsets.start && offsets.start < next)
      range.setStart(text, offsets.start - pos);
    if (
      pos <= offsets.end &&
      offsets.end <= next &&
      offsets.start < offsets.end
    ) {
      range.setEnd(text, offsets.end - pos);
      mark.append(range.extractContents());
      range.insertNode(mark);
      return mark;
    }
    if (
      offsets.start === offsets.end &&
      pos <= offsets.start &&
      offsets.start <= next
    ) {
      range.setStart(text, offsets.start - pos);
      range.collapse(true);
      range.insertNode(mark);
      return mark;
    }
    pos = next;
  }
  code.append(mark);
  return mark;
}

const previewHeadingSelector = ":is([data-markdown-level], h1, h2, h3, h4, h5, h6):not([data-incomplete-heading])";

function previewHeadings(root) {
  const headings = [];
  const parents = [];
  const counts = new Map();
  const used = new Set();
  const suffix = new Map();
  for (const heading of root.querySelectorAll(previewHeadingSelector)) {
    const title = heading.textContent.trim().replace(/\s*\n\s*/g, " ");
    const base = title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}_\s-]/gu, "")
      .replace(/\s/g, "-");
    let slug = base;
    if (used.has(slug)) {
      let i = suffix.get(base) ?? 1;
      while (used.has(slug)) slug = `${base}-${i++}`;
      suffix.set(base, i);
    }
    used.add(slug);
    const level = Number(
      heading.dataset.markdownLevel || heading.tagName.slice(1),
    );
    parents.length = level - 1;
    parents.push(title);
    const ancestors = parents.slice(0, -1).filter(Boolean).reverse();
    const context = ancestors.length ? ` — ${ancestors.join(" ‹ ")}` : "";
    const label = title + context;
    const occurrence = (counts.get(label) || 0) + 1;
    counts.set(label, occurrence);
    headings.push({
      // The empty slug needs a nonempty value in the preview URL.
      anchor: slug || "#",
      label,
      title,
      context,
      occurrence,
      node: heading,
    });
  }
  for (const item of headings) item.count = counts.get(item.label);
  return headings;
}

function samePreview(a, b) {
  return (
    ["kind", "name", "path", "size", "truncated", "text", "encoding", "utf8Bom", "dataUrl", "textPreviewBytes", "maxTextPreviewBytes", "textPreviewPosition", "startsMidLine", "endsMidLine"].every(
      (key) => a[key] === b[key],
    ) &&
    ["start", "end", "total", "previous", "next"].every((key) => a.textPage?.[key] === b.textPage?.[key]) &&
    (a.kind !== "directory" ||
      (a.page?.offset === b.page?.offset && a.page?.total === b.page?.total &&
        a.page?.previous === b.page?.previous && a.page?.next === b.page?.next &&
        a.page?.filter === b.page?.filter && a.page?.kind === b.page?.kind &&
        a.entries.length === b.entries.length &&
        a.entries.every(
          (entry, i) =>
            entry?.name === b.entries[i]?.name &&
            entry?.kind === b.entries[i]?.kind,
        )))
  );
}

const renderedSourceText = new WeakMap();

// Preserve inline formatting boundaries but keep separate paragraphs, cells and code blocks apart.
function previewSearchText(pane, tableRows) {
  const parts = [];
  if (pane.firstElementChild?.classList.contains("preview-empty")) return { text: "", parts };
  const source = renderedSourceText.get(pane.firstElementChild);
  if (source !== undefined) {
    const walker = document.createTreeWalker(pane.firstElementChild, NodeFilter.SHOW_TEXT);
    let end = 0;
    return {
      text: source,
      parts,
      // Map syntax spans up to the displayed match or the reader's selection.
      indexThrough(offset, selectedNode) {
        while (end < offset && walker.nextNode()) {
          const node = walker.currentNode;
          if (!node.length) continue;
          const part = { node, start: end };
          parts.push(part);
          end += node.length;
          if (node === selectedNode) return part;
        }
      },
    };
  }
  let text = "";
  if (tableRows) {
    // Every column uses offsets in the same row-major text.
    const groupStarts = [], columns = [];
    for (let row = 0; row < tableRows.length; row++) {
      const fields = tableRows[row];
      const first = parts.length;
      for (let column = 0; column < fields.length; column++) {
        const value = fields[column];
        if (!value) continue;
        if (parts.length) text += "\n";
        const part = { row, column, start: text.length, text: value };
        parts.push(part);
        (columns[column] ??= []).push(part);
        text += value;
      }
      if (first < parts.length) groupStarts.push(parts[first].start);
    }
    return { text, parts, groupStarts, columns, table: pane.querySelector(".preview-table table") };
  }
  let previousBlock;
  const walker = document.createTreeWalker(
    pane,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        return node.matches(
          "button, [hidden], [aria-hidden=true], .code-header, .worktree-diff-link, .markdown-image-display, .preview-entries small",
        )
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_SKIP;
      },
    },
  );
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.length) continue;
    const block = node.parentElement.closest(
      "p, blockquote, li, pre, th, td, h1, h2, h3, h4, h5, h6",
    );
    if (block !== previousBlock && parts.length) text += "\n";
    parts.push({ node, start: text.length });
    text += node.data;
    previousBlock = block;
  }
  return { text, parts };
}

// Formatted JSON places a colon immediately after every property name.
function jsonSearchTokens(text, scope) {
  const tokens = [];
  for (const match of text.matchAll(jsonTokens)) {
    const token = match[0], end = match.index + token.length;
    const quoted = token[0] === '"';
    if (!quoted && "{}[],:".includes(token)) continue;
    const key = quoted && text[end] === ":";
    if (key === (scope === "keys")) {
      const start = match.index + (quoted ? 1 : 0);
      tokens.push({ start, text: text.slice(start, end - (quoted ? 1 : 0)) });
    }
  }
  return tokens;
}

function scopedSearchRanges(tokens, query, options, groupStarts) {
  const starts = [], ends = [];
  const search = compileLiteralSearch(query, options);
  let resumeAt = 0, boundary = -1;
  for (const token of tokens) {
    if (token.start < resumeAt) continue;
    search(token.text, (start, end) => {
      starts.push(token.start + start);
      ends.push(token.start + end);
      if (groupStarts) {
        boundary = lowerBound(groupStarts, token.start + end, boundary + 1);
        resumeAt = groupStarts[boundary] ?? Infinity;
        return false;
      }
    });
  }
  return { starts, ends };
}

function searchTextPart(parts, offset) {
  let low = 0, high = parts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (parts[middle].start <= offset) low = middle;
    else high = middle;
  }
  return parts[low];
}

// The same text can move to a different node when Markdown or syntax colors change.
function readingPlace(pane, keepInteraction = true, scrolledBlock) {
  const left = pane.scrollLeft,
    top = pane.scrollTop;
  const displayedText = () => renderedSourceText.get(pane.firstElementChild) ?? pane.textContent;
  let text;
  function bookmark(node, offset) {
    if (!node || !pane.contains(node)) return null;
    text ??= displayedText();
    const range = document.createRange();
    range.setStart(pane, 0);
    range.setEnd(node, offset);
    return {
      index: range.toString().length,
      atEnd: offset > 0 && offset === (node.length ?? node.childNodes.length),
    };
  }
  let visible, paneOffset, blockOffset;
  if (top || left || scrolledBlock) {
    const range = visibleReadingRange(pane, scrolledBlock);
    const glyph = range?.getBoundingClientRect();
    if (glyph?.height) {
      visible = bookmark(range.startContainer, range.startOffset);
      const rect = pane.getBoundingClientRect();
      paneOffset = { x: glyph.left - rect.left, y: glyph.top - rect.top };
      if (scrolledBlock?.contains(range.startContainer)) {
        const block = scrolledBlock.getBoundingClientRect();
        blockOffset = { x: glyph.left - block.left, y: glyph.top - block.top };
      }
    }
  }
  const selection = keepInteraction && document.getSelection();
  const anchor =
    selection &&
    !selection.isCollapsed &&
    bookmark(selection.anchorNode, selection.anchorOffset);
  const focus = anchor && bookmark(selection.focusNode, selection.focusOffset);
  const active =
    keepInteraction &&
    pane.contains(document.activeElement) &&
    document.activeElement;
  const blocks = pane.querySelectorAll(nestedScroller),
    blockCount = blocks.length;
  const scrollers = [];
  blocks.forEach((el, index) => {
    if (el.scrollLeft || el.scrollTop || el === scrolledBlock)
      scrollers.push({
        start: bookmark(el, 0),
        selector: el.matches(".table-scroll") ? ".table-scroll" : el.localName,
        index,
        left: el.scrollLeft,
        top: el.scrollTop,
        reading: el === scrolledBlock,
      });
  });
  return (recordScroll) => {
    let next;
    function locate(point) {
      if (!point) return;
      next ??= displayedText();
      let i = updatedTextOffset(text, next, point.index);
      if (i === undefined) return;
      const walker = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT);
      let last;
      while (walker.nextNode()) {
        last = walker.currentNode;
        if (i < last.length || (i === last.length && point.atEnd))
          return [last, i];
        i -= last.length;
      }
      if (last && i === 0) return [last, last.length];
    }
    if (active && !active.isConnected) {
      const href = active.closest("a[href]")?.href;
      const link =
        href &&
        [...pane.querySelectorAll("a[href]")].find((a) => a.href === href);
      (link || pane).focus({ preventScroll: true });
    }
    if (anchor && focus) {
      const a = locate(anchor),
        b = locate(focus);
      if (a && b) selection.setBaseAndExtent(...a, ...b);
    }
    const nextBlocks = scrollers.length && pane.querySelectorAll(nestedScroller);
    let readingBlock;
    for (const { start, selector, index, left, top, reading } of scrollers) {
      const block =
        locate(start)?.[0].parentElement.closest(selector) ??
        (nextBlocks.length === blockCount ? nextBlocks[index] : null);
      if (block?.matches(selector)) {
        block.scroll(left, top);
        recordScroll(block);
        if (reading) readingBlock = block;
      }
    }
    pane.scroll(left, top);
    const point = locate(visible);
    if (point) {
      const range = document.createRange();
      range.setStart(...point);
      range.collapse(true);
      if (blockOffset && readingBlock?.contains(point[0])) {
        placeReadingPoint(range, readingBlock, blockOffset);
        recordScroll(readingBlock);
      }
      placeReadingPoint(range, pane, paneOffset);
    }
    recordScroll(pane);
    return readingBlock;
  };
}

function byteSize(size) {
  if (!Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} ${size === 1 ? "byte" : "bytes"}`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / 1024 ** 2).toFixed(1)} MiB`;
}

export function installFilePreviewMarkup(panel) {
  panel.insertAdjacentHTML("beforeend", `
      <p id="file-preview-connection" role="status">Reconnecting to verify file access…</p>
      <header class="file-preview-header">
        <div class="file-preview-identity">
          <h2 id="file-preview-title" dir="auto">File preview</h2>
          <p id="file-preview-path" dir="auto"></p>
          <button
            id="file-preview-copy"
            type="button"
            class="icon-button"
            aria-label="Copy path"
            title="Copy path"
          >
            <svg class="icon" aria-hidden="true">
              <use href="#copy-id"></use>
            </svg>
          </button>
        </div>
        <button
          id="file-preview-wrap"
          class="secondary viewer-wrap"
          type="button"
          aria-label="Wrap lines"
          aria-pressed="false"
          aria-controls="file-preview-content"
          title="Wrap lines"
        >
          <svg class="icon" aria-hidden="true">
            <use href="#wrap-lines"></use>
          </svg>
          <span>Wrap</span>
        </button>
        <button type="button" id="file-preview-close" class="secondary">
          Close
        </button>
      </header>
      <div class="file-preview-tools" role="group" aria-label="File actions">
        <a
          id="file-preview-up"
          aria-label="Parent directory"
          title="Parent directory"
          hidden
        >
          <svg class="icon" aria-hidden="true"><use href="#arrow-up"></use></svg
          ><span>Up</span>
        </a>
        <span id="file-preview-meta"></span>
        <button id="file-preview-text-previous" class="secondary file-section" type="button"
          aria-controls="file-preview-content" aria-label="Previous section"
          title="Previous section (Page Up at the top of the file contents)" hidden>
          <svg class="icon" aria-hidden="true"><use href="#arrow-left"></use></svg>
        </button>
        <button id="file-preview-text-next" class="secondary file-section" type="button"
          aria-controls="file-preview-content" aria-label="Next section"
          title="Next section (Page Down at the bottom of the file contents)" hidden>
          <svg class="icon" aria-hidden="true"><use href="#arrow-left"></use></svg>
        </button>
        <button id="file-preview-text-end" class="secondary" type="button" aria-controls="file-preview-content" hidden>Show end</button>
        <button id="file-preview-image-size" type="button" class="secondary"
          aria-label="Actual size" aria-controls="file-preview-content" hidden>
          <span>Actual size</span><span class="recorded-image-compact" aria-hidden="true">1:1</span>
        </button>
        <button
          id="file-preview-copy-link"
          type="button"
          class="secondary"
          aria-label="Copy preview link"
          aria-description="Select source text to link to those lines."
          title="Copy preview link or link to selected source lines"
        >
          <svg class="icon" aria-hidden="true"><use href="#link-icon" /></svg>
        </button>
        <button
          type="button"
          id="file-preview-find"
          class="secondary"
          aria-label="Find in file"
          title="Find in file"
          aria-keyshortcuts="Control+f Meta+f"
          aria-controls="file-preview-find-form"
          aria-expanded="false"
          hidden
        >
          <svg class="icon" aria-hidden="true"><use href="#search"></use></svg>
          <span>Find</span>
        </button>
        <button
          id="file-preview-download"
          class="secondary"
          type="button"
          aria-labelledby="file-preview-download-label"
          hidden
        >
          <svg class="icon" aria-hidden="true"><use href="#download-icon"></use></svg>
          <span id="file-preview-download-label">Download file</span>
        </button>
        <button
          type="button"
          id="file-preview-goto"
          class="secondary"
          aria-label="Go to line"
          title="Go to line"
          aria-keyshortcuts="Control+g Meta+g"
          aria-controls="file-preview-line-form"
          aria-expanded="false"
          hidden
        >
          <span class="line-shortcut-glyph" aria-hidden="true">#</span>
          <span class="line-shortcut-label">Go to line</span>
        </button>
        <div
          id="file-preview-modes"
          role="group"
          aria-label="Markdown display"
          hidden
        >
          <button id="file-preview-rendered" type="button" aria-pressed="true">
            Preview
          </button>
          <button id="file-preview-source" type="button" aria-pressed="false">
            Source
          </button>
        </div>
        <button
          type="button"
          id="file-preview-worktree"
          class="secondary"
          hidden
        >
          View worktree diff
        </button>
        <button
          type="button"
          id="file-preview-popout"
          class="secondary"
          title="Pop out"
          aria-label="Pop out"
          hidden
        >
          <svg class="icon" aria-hidden="true"><use href="#pop-out"></use></svg
          ><span>Pop out</span>
        </button>
      </div>
      <form
        id="file-preview-find-form"
        role="search"
        aria-label="Find in file"
        hidden
      >
        <input
          id="file-preview-query"
          type="text"
          class="answer-field"
          aria-label="Find in file"
          placeholder="Find in file"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          enterkeyhint="next"
          dir="auto"
        />
        <label>
          <input id="file-preview-find-case" type="checkbox" />
          Match case
        </label>
        <label>
          <input id="file-preview-find-words" type="checkbox" />
          Whole words
        </label>
        <label hidden title="One match per line">
          <input id="file-preview-find-per-line" type="checkbox" aria-label="One match per line" />
          Per line
        </label>
        <select id="file-preview-find-column" class="answer-field" aria-label="Search column" hidden>
          <option value="">All columns</option>
        </select>
        <select id="file-preview-find-json" class="answer-field" aria-label="Search JSON" hidden>
          <option value="">All text</option>
          <option value="keys">Property names</option>
          <option value="values">Values</option>
        </select>
        <span id="file-preview-find-count" dir="auto" role="status"></span>
        <button
          type="button"
          id="file-preview-prev"
          class="secondary"
          aria-label="Previous match"
          title="Previous match"
        >
          <svg class="icon" aria-hidden="true">
            <use href="#arrow-up"></use>
          </svg>
        </button>
        <button
          type="submit"
          id="file-preview-next"
          class="secondary"
          aria-label="Next match"
          title="Next match"
        >
          <svg class="icon" aria-hidden="true">
            <use href="#arrow-down"></use>
          </svg>
        </button>
        <button id="file-preview-find-more" type="button" class="secondary" aria-controls="file-preview-content" hidden>Search more</button>
        <button id="file-preview-find-download" type="button" class="secondary" aria-labelledby="file-preview-find-download-label" hidden disabled>
          <svg class="icon" aria-hidden="true"><use href="#download-icon"></use></svg>
          <span id="file-preview-find-download-label">Download matching lines</span>
        </button>
        <button
          type="button"
          id="file-preview-find-close"
          class="secondary"
          aria-label="Close find"
          title="Close find"
        >
          ×
        </button>
      </form>
      <form id="file-preview-line-form" hidden>
        <div id="file-preview-goto-mode" role="group" aria-label="Go to" hidden>
          <button type="button" id="file-preview-goto-cell" aria-pressed="false" hidden>
            Cell
          </button>
          <button
            type="button"
            id="file-preview-goto-heading"
            aria-pressed="false"
          >
            Headings
          </button>
          <button type="button" id="file-preview-goto-line" aria-pressed="true">
            Line
          </button>
          <button type="button" id="file-preview-goto-position" aria-pressed="false" hidden>
            File position
          </button>
        </div>
        <input
          id="file-preview-heading-filter"
          class="answer-field"
          type="text"
          aria-label="Filter headings"
          aria-controls="file-preview-heading-select"
          aria-keyshortcuts="ArrowUp ArrowDown Enter"
          placeholder="Filter headings"
          autocomplete="off"
          spellcheck="false"
          dir="auto"
          hidden
        />
        <label
          id="file-preview-heading-label"
          for="file-preview-heading-select"
          class="sr-only"
          hidden
          >Heading</label
        >
        <select
          id="file-preview-heading-select"
          class="answer-field"
          dir="auto"
          hidden
        ></select>
        <span id="file-preview-heading-status" class="sr-only" role="status"></span>
        <label id="file-preview-cell-label" for="file-preview-cell-input" hidden>Cell</label>
        <input
          id="file-preview-cell-input"
          type="text"
          size="8"
          autocomplete="off"
          spellcheck="false"
          placeholder="B12 or AA2"
          aria-describedby="file-preview-line-error"
          hidden
        />
        <label id="file-preview-line-label" for="file-preview-line-input"
          >Line or range</label
        >
        <input
          id="file-preview-line-input"
          type="text"
          size="12"
          autocomplete="off"
          spellcheck="false"
          placeholder="12, 12:5, or 12–18"
          aria-describedby="file-preview-line-error"
        />
        <label id="file-preview-byte-label" for="file-preview-byte-input" hidden>Byte or percentage</label>
        <input
          id="file-preview-byte-input"
          type="text"
          size="20"
          autocomplete="off"
          spellcheck="false"
          placeholder="1024 or 50%"
          aria-describedby="file-preview-line-error"
          hidden
        />
        <button type="submit" id="file-preview-line-submit" class="secondary">
          Go
        </button>
        <button id="file-preview-line-cancel" type="button" class="secondary">
          Cancel
        </button>
        <span id="file-preview-line-error" role="status"></span>
      </form>
      <form id="file-preview-folder-filter-form" role="search" aria-label="Filter folder names" hidden>
        <input id="file-preview-folder-filter" class="answer-field" type="search"
          aria-label="Filter folder names" placeholder="Filter folder names" autocomplete="off" spellcheck="false" />
        <select id="file-preview-folder-kind" class="answer-field" aria-label="Entry type" hidden>
          <option value="">All entries</option>
          <option value="file">Files</option>
          <option value="directory">Folders</option>
          <option value="symlink">Symbolic links</option>
        </select>
        <button id="file-preview-folder-filter-apply" type="submit" class="secondary">Filter</button>
        <a id="file-preview-folder-filter-clear" hidden>Clear filter</a>
      </form>
      <nav id="file-preview-pages" aria-label="Folder pages" hidden>
        <a id="file-preview-first-page" hidden>First page</a>
        <a id="file-preview-previous-page" hidden>Previous page</a>
        <a id="file-preview-next-page" hidden>Next page</a>
      </nav>
      <div id="file-preview-notice" hidden>
        <span id="file-preview-notice-text" role="status"></span>
        <button id="file-preview-more" type="button" class="secondary" aria-controls="file-preview-content" hidden>Show more</button>
        <button id="file-preview-position" type="button" class="secondary" aria-controls="file-preview-content" hidden>Show end</button>
      </div>
      <div id="file-preview-problem" hidden>
        <span id="file-preview-stale" role="status" hidden></span>
        <span id="file-preview-error" role="alert"></span>
        <button id="file-preview-retry" class="secondary" type="button" hidden>
          Retry
        </button>
      </div>
      <section
        id="file-preview-content"
        tabindex="0"
        aria-label="File contents"
      ></section>
    `);
}

export function installFilePreview({
  read,
  watch,
  readOwner,
  download,
  downloadVisit,
  copyPath,
  copyLink,
  navigate,
  stepCell = target => navigate(target, true),
  hrefFor,
  onClose,
  onPopOut,
  canReviewWorktree,
  onReviewWorktree,
  renderMarkdown,
  updateMarkdownChildren,
  reportError,
  getPreferences = () => null,
  detached = false,
}) {
  const $ = (id) =>
    document.getElementById(`file-preview${id ? "-" + id : ""}`);
  const panel = $("");
  if (!panel.firstElementChild) installFilePreviewMarkup(panel);
  const pane = $("content"),
    stale = $("stale"),
    menu = $("menu");
  const imageSizeButton = $("image-size");
  const imageSize = installImageSize(pane, imageSizeButton);
  const imageResize = new ResizeObserver(() => imageSize.sync(pane.querySelector(":scope > .preview-image")));
  function resetImageSize() {
    imageResize.disconnect();
    imageSizeButton.hidden = true;
    if (pane.hasAttribute("data-actual-size")) imageSize.fit();
  }
  let current, controller, source, mode, refresh, resume;
  let connected, owner, ownerCheck, connection = new AbortController();
  let linkAttempt = 0, copyError = false;
  let alternatePosition;
  // Scrolling the outer pane returns the reading point to the visible document.
  let scrolledBlock;
  // Restored offsets dispatch scroll events after the new Markdown nodes are mounted.
  const restoredScroll = new WeakMap();
  pane.addEventListener(
    "scroll",
    ({ target }) => {
      const restored = restoredScroll.get(target);
      if (restored) {
        restoredScroll.delete(target);
        if (target.scrollLeft === restored.left && target.scrollTop === restored.top)
          return;
      }
      scrolledBlock =
        target !== pane && target.matches(nestedScroller) ? target : null;
    },
    { capture: true, passive: true },
  );
  const wrap = $("wrap");
  wrap.addEventListener("mousedown", (event) => {
    const selection = document.getSelection();
    if (
      event.button === 0 &&
      selection &&
      !selection.isCollapsed &&
      pane.contains(selection.anchorNode) &&
      pane.contains(selection.focusNode)
    ) {
      event.preventDefault();
      wrap.focus({ preventScroll: true });
    }
  });
  const filterForm = $("folder-filter-form");
  const filterInput = $("folder-filter");
  const filterKind = $("folder-kind");
  filterKind.onchange = () => filterForm.requestSubmit();
  filterForm.onsubmit = (event) => {
    event.preventDefault();
    if (!current || filterForm.hidden) return;
    const target = childTarget(current, current.path);
    if (filterInput.value && !filterInput.disabled) target.folderFilter = filterInput.value;
    if (filterKind.value && !filterKind.disabled) target.folderKind = filterKind.value;
    navigate(target);
  };
  const display = installViewerDisplay(panel, wrap, getPreferences, () => {
    if (source?.kind === "text")
      return wrapReadingPlace(
        pane,
        CSS.highlights?.get("file-preview-find")?.values().next().value,
        scrolledBlock,
      );
  });
  let opener, fileMenu;

  const goTo = $("goto"),
    lineForm = $("line-form"),
    lineInput = $("line-input"),
    cellInput = $("cell-input"),
    byteInput = $("byte-input"),
    headingFilter = $("heading-filter"),
    headingSelect = $("heading-select"),
    goMode = $("goto-mode");
  const goInputs = { heading: headingFilter, cell: cellInput, line: lineInput, position: byteInput };
  const more = $("more"), findMore = $("find-more"), positionButton = $("position");
  const previousSection = $("text-previous"), nextSection = $("text-next"), sectionEnd = $("text-end");
  function setMoreDisabled(disabled) {
    more.disabled = findMore.disabled = positionButton.disabled = disabled;
    previousSection.disabled = nextSection.disabled = sectionEnd.disabled = disabled;
  }
  function nextTextLimit(data = source, requested) {
    if (data?.kind !== "text" || !data.truncated ||
        !Number.isSafeInteger(data.textPreviewBytes) || !Number.isSafeInteger(data.maxTextPreviewBytes) ||
        data.textPreviewBytes < initialTextBytes) return;
    if (data.textPreviewPosition === "window" &&
        !(current.textPage.startsWith("before:") ? data.textPage.previous : data.textPage.next)) return;
    const next = Math.min(requested ?? data.textPreviewBytes * 2, data.maxTextPreviewBytes, maxTextBytes);
    if (next > data.textPreviewBytes) return next;
  }
  function linkedTextLimit(position) {
    if (connected === false) return;
    const limit = nextTextLimit(source, maxTextBytes);
    if (limit > (position.previewBytes ?? initialTextBytes)) return limit;
  }
  const renderedTables = new WeakMap();
  function currentTable() {
    const cached = renderedTables.get(pane.firstElementChild);
    return cached?.data === source ? cached : undefined;
  }
  const renderedJsonLines = new WeakMap();
  const renderedMarkdown = new WeakMap();
  function lookupTableCell(coordinate, root = pane, table = currentTable()) {
    const { cell, row, column } = coordinate;
    const record = root.querySelector(".table-scroll > table")?.rows[row - 1];
    const field = record?.cells[column - 1];
    if (field) return { field };
    if (record) {
      const count = record.cells.length;
      return { error: `Cell ${cell} does not exist. Record ${row} has ${count} ${count === 1 ? "field" : "fields"}.` };
    }
    if (table?.limited) return { error: `Cell ${cell} is beyond the records shown in Table view.` };
    if (source.truncated)
      return { error: `Cell ${cell} is outside the complete records in this preview.`, previewBytes: linkedTextLimit(current) };
    return { error: `Cell ${cell} is outside this table.` };
  }
  function textLimitForLocation(position, span) {
    if (!position?.line || position.lineHash === "") return;
    const limit = linkedTextLimit(position);
    if (!limit) return;
    const lastLine = position.endLine ?? position.line;
    if (lastLine < position.line) return;
    if (span === undefined) span = previewLineSpan(source.text, position.line, lastLine);
    if (!span || span.endLine < lastLine) return limit;
    if (span.end !== source.text.length) return;
    // A visible column is complete unless its final CR could be part of CRLF.
    const column = position.endColumn ?? (position.endLine ? undefined : position.column);
    if (!column) return limit;
    const point = columnSpan(source.text, source.text.lastIndexOf("\n") + 1, column, true);
    if (!point || (point.end === source.text.length && source.text.endsWith("\r"))) return limit;
  }
  function expandLinkedLocation() {
    if (excerptPosition(current) || panel.hasAttribute("data-checking-owner")) return false;
    let previewBytes;
    if (mode === "source") previewBytes = textLimitForLocation(current);
    else if (current?.cell && !$("goto-cell").hidden)
      previewBytes = lookupTableCell(parseTableCell(current.cell)).previewBytes;
    else if (current?.anchor && source?.kind === "text" &&
        previewLanguage(source.name)[1] === "markdown" && !headingForAnchor(current.anchor)) {
      previewBytes = linkedTextLimit(current);
    }
    if (!previewBytes) return false;
    setMoreDisabled(true);
    navigate({ ...current, previewBytes }, true);
    return true;
  }
  more.onmousedown = (event) => {
    if (event.button === 0 && !document.getSelection()?.isCollapsed) event.preventDefault();
  };
  function readMoreText(previewBytes) {
    if (!previewBytes || more.disabled || connected === false) return;
    setMoreDisabled(true);
    if (previewBytes === current.previewBytes) void refresh();
    else navigate({ ...current, previewBytes }, true);
  }
  more.onclick = () => readMoreText(nextTextLimit());
  positionButton.onclick = () => {
    if (current && connected !== false)
      navigate({ ...current, cell: undefined, textPage: undefined, previewPosition: excerptPosition(current) ? undefined : "end" });
  };
  sectionEnd.onclick = () => navigate({ ...current, cell: undefined, textPage: undefined, previewPosition: "end" });
  for (const [button, direction] of [[previousSection, "previous"], [nextSection, "next"]]) {
    button.onclick = () => {
      const cursor = source?.textPage?.[direction];
      if (cursor && connected !== false) navigate({ ...current, cell: undefined, previewPosition: undefined, textPage: cursor });
    };
  }
  function atBottom() {
    return pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
  }
  pane.addEventListener("keydown", (event) => {
    if (event.target !== pane || !source?.textPage || event.defaultPrevented || event.repeat ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isCompositionKey(event)) return;
    let button;
    if (event.key === "PageUp" && pane.scrollTop <= 1) button = previousSection;
    if (event.key === "PageDown" && atBottom()) button = nextSection;
    if (!button || button.hidden || button.disabled) return;
    event.preventDefault();
    button.click();
  });
  let headings = [];
  function indexedHeadings() {
    return headings ??= previewHeadings(pane);
  }
  function headingForAnchor(anchor) {
    if (!anchor) return;
    const slug = anchor.replace(/^#/, "").toLowerCase() || "#";
    const items = indexedHeadings();
    const exact = items.find((h) => h.anchor === slug || h.node.id === anchor);
    if (exact) return exact;
    const normalized = slug.normalize("NFC");
    let match;
    for (const heading of items) {
      if (heading.anchor.normalize("NFC") !== normalized) continue;
      if (match) return;
      match = heading;
    }
    return match;
  }
  const find = $("find"),
    findForm = $("find-form"),
    query = $("query"),
    findColumn = $("find-column"),
    findJson = $("find-json"),
    findDownload = $("find-download"),
    matchCase = $("find-case"),
    wholeWords = $("find-words"),
    groupMatches = $("find-per-line"),
    findCount = $("find-count").appendChild(document.createTextNode(""));
  const sourceSelector = ":scope > pre.preview-source:not([data-formatted])";
  const readFindSelection = installFindSelection(pane, find);
  let searchBody, groupUnit, listedFirstRow,
    matches = { starts: [], ends: [] },
    matchIndex = 0,
    matchedCell, matchedSourceRange;

  function syncFindScopes() {
    const rawSource = pane.querySelector(sourceSelector);
    findJson.hidden = !pane.firstElementChild?.hasAttribute("data-formatted");
    if (findJson.hidden) findJson.value = "";
    const table = currentTable();
    const jsonLines = renderedJsonLines.has(pane.firstElementChild);
    groupUnit = rawSource ? "line" : table ? "row" : jsonLines ? "record" : undefined;
    const label = groupMatches.parentElement;
    label.hidden = findDownload.hidden = !groupUnit;
    if (groupUnit) {
      label.lastChild.textContent = ` Per ${groupUnit}`;
      label.title = `One match per ${groupUnit}`;
      groupMatches.setAttribute("aria-label", label.title);
      const where = source?.truncated || table?.limited ? " in preview" : "";
      findDownload.title = $("find-download-label").textContent = `Download matching ${groupUnit}s${where}`;
    }
    const count = table?.columnCount ?? 0;
    const selected = table ? Number(findColumn.value) : 0;
    findColumn.hidden = !count && !selected;
    if (findColumn.lastElementChild.disabled) findColumn.lastElementChild.remove();
    if (findColumn.length > count + 1) findColumn.length = count + 1;
    const firstRow = table?.rows[0];
    if (firstRow !== listedFirstRow) {
      for (let i = 1; i < findColumn.length; i++) {
        const value = firstRow?.[i - 1];
        if (value !== listedFirstRow?.[i - 1])
          findColumn.options[i].text = columnLabel(i, value);
      }
      listedFirstRow = firstRow;
    }
    if (findColumn.length <= count) {
      const options = document.createDocumentFragment();
      for (let i = findColumn.length; i <= count; i++)
        options.append(new Option(columnLabel(i, firstRow[i - 1]), String(i)));
      findColumn.append(options);
    }
    if (selected > count) {
      const missing = new Option(`Column ${columnLetters(selected)} (unavailable)`, String(selected));
      missing.disabled = true;
      findColumn.add(missing);
    }
    findColumn.value = selected ? String(selected) : "";
  }

  function findMatchRange() {
    if (!matches.starts.length) return;
    const start = matches.starts[matchIndex],
      end = matches.ends[matchIndex];
    searchBody.indexThrough?.(end);
    const first = searchTextPart(searchBody.parts, start);
    const last = searchTextPart(searchBody.parts, end - 1);
    const textNode = part => part.node ?? searchBody.table.rows[part.row].cells[part.column].firstChild;
    const range = new Range();
    range.setStart(textNode(first), start - first.start);
    range.setEnd(textNode(last), end - last.start);
    return range;
  }

  function paintFind(reveal) {
    const range = findMatchRange();
    const cell = tableCellAddress(range);
    const hadSourceMatch = Boolean(matchedSourceRange);
    matchedSourceRange = matches.sourceLines ? range : undefined;
    if (cell !== matchedCell || Boolean(matchedSourceRange) !== hadSourceMatch) {
      matchedCell = cell;
      updateLinkLabel();
    }
    const total = matches.starts.length;
    const unit = matches.unit ? " " + matches.unit + (total === 1 ? "" : "s") : "";
    const empty = matches.unit ? `No matching ${matches.unit}s` : "No matches";
    const count = total ? `${matchIndex + 1} of ${total}${unit}` : empty;
    const where = source?.truncated || currentTable()?.limited ? " in preview" : "";
    const address = cell ? ` · ${cell}` : "";
    findCount.data = query.value ? count + where + address : "";
    $("prev").disabled = $("next").disabled = !total;
    findDownload.disabled = matches.sourceLines ? matches.sourceLines.firstHit === matches.sourceLines.hitLimit : !total;
    if (!range) {
      CSS.highlights?.delete("file-preview-find");
      return;
    }
    if (CSS.highlights)
      CSS.highlights.set("file-preview-find", new Highlight(range));
    if (reveal) revealViewerRange(range, pane);
  }

  function searchPreview(reveal, anchor, previousText) {
    const term = query.value;
    const table = currentTable();
    const limit = term && !table?.limited && nextTextLimit(source, maxTextBytes);
    findMore.hidden = !limit;
    if (limit) findMore.title = `Search up to ${byteSize(limit)}`;
    if (term) searchBody ??= previewSearchText(pane, table?.rows);
    const unit = groupMatches.checked ? groupUnit : undefined;
    let groupStarts;
    if (term && unit) {
      groupStarts = searchBody.groupStarts ??= unit === "record"
        ? renderedJsonLines.get(pane.firstElementChild).map(record => record.start)
        : lineStartOffsets(searchBody.text);
    }
    const options = { caseSensitive: matchCase.checked, wholeWords: wholeWords.checked };
    let tokens;
    if (term && findColumn.value) {
      tokens = searchBody.columns?.[Number(findColumn.value) - 1] ?? [];
    } else if (term && findJson.value) {
      const scope = findJson.value;
      tokens = searchBody[scope] ??= jsonSearchTokens(searchBody.text, scope);
    }
    const { starts, ends } = tokens
      ? scopedSearchRanges(tokens, term, options, groupStarts)
      : literalSearchRanges(searchBody?.text ?? "", term, options, groupStarts);
    if (anchor !== undefined && previousText !== undefined)
      anchor = updatedTextOffset(previousText, searchBody.text, anchor);
    if (anchor !== undefined && groupStarts) anchor = groupStarts[lowerBound(groupStarts, anchor + 1) - 1];
    matches = { starts, ends, query: term, anchor, unit };
    if (starts.length && groupUnit === "line") {
      const { start, end } = searchBody.completeLines ??= completeLineBounds(
        searchBody.text, source.truncated, source.startsMidLine, source.endsMidLine,
      );
      matches.sourceLines = {
        firstHit: lowerBound(starts, start),
        hitLimit: lowerBound(starts, end),
      };
    }
    if (anchor !== undefined) {
      // A longer query can start before the old match and still contain it.
      const index = lowerBound(ends, anchor + 1);
      matchIndex = index < ends.length ? index : 0;
    }
    matchIndex = Math.max(0, Math.min(matchIndex, starts.length - 1));
    paintFind(reveal);
  }

  function setFind(open, restoreFocus = false, selection) {
    if (!open && findForm.hidden) return;
    findForm.hidden = !open;
    find.setAttribute("aria-expanded", String(open));
    if (open) {
      setLineForm(false);
      syncFindScopes();
      if (selection) {
        const { text, range } = selection;
        searchBody ??= previewSearchText(pane, currentTable()?.rows);
        let part;
        if (searchBody.table) {
          const cell = range.startContainer.parentElement;
          const row = cell?.parentElement?.rowIndex;
          part = searchBody.columns[cell?.cellIndex]?.find(field => field.row === row);
        } else {
          part = searchBody.parts.find(({ node }) => node === range.startContainer) ??
            searchBody.indexThrough?.(searchBody.text.length, range.startContainer);
        }
        const at = part && part.start + range.startOffset;
        if (at !== undefined && searchBody.text.startsWith(text, at)) {
          query.value = text;
          matchIndex = 0;
          searchPreview(false, at);
        }
      }
      query.focus();
      query.select();
      $("prev").disabled = $("next").disabled = !matches.starts.length;
    } else {
      searchBody = null;
      listedFirstRow = undefined;
      findColumn.length = 1;
      findJson.value = "";
      query.value = "";
      matchCase.checked = false;
      wholeWords.checked = false;
      groupMatches.checked = false;
      searchPreview(false);
      if (restoreFocus) find.focus({ preventScroll: true });
    }
  }
  function hideFind() {
    find.hidden = true;
    setFind(false);
  }
  function keepPreviewFocus() {
    const active = document.activeElement;
    if (
      panel.open &&
      (active === document.body ||
        (panel.contains(active) && !active.getClientRects().length))
    )
      pane.focus({ preventScroll: true });
  }
  function stepFind(delta) {
    const total = matches.starts.length;
    if (!total) return;
    matchIndex = (matchIndex + delta + total) % total;
    paintFind(true);
  }
  find.onclick = (event) => setFind(findForm.hidden, false,
    findForm.hidden ? readFindSelection(event.detail > 0) : undefined);
  findMore.onclick = (event) => {
    if (!event.detail || !matchMedia("(pointer: coarse)").matches)
      query.focus({ preventScroll: true });
    readMoreText(nextTextLimit(source, maxTextBytes));
  };
  findDownload.onclick = () => {
    if (findDownload.disabled || !source || !pane.contains(searchBody.table ?? searchBody.parts[0].node)) return;
    const table = currentTable();
    const jsonLines = renderedJsonLines.get(pane.firstElementChild);
    const suffix = source.truncated || table?.limited ? "-preview-matches" : "-matches";
    const records = [];
    if (matches.sourceLines) {
      const { firstHit, hitLimit } = matches.sourceLines;
      // A Git line link can display the BOM omitted from the decoded source.
      const bomLength = searchBody.text.length - source.text.length;
      for (const [start, end] of matchingLineRanges(searchBody.text, matches.starts, firstHit, hitLimit))
        records.push(source.text.slice(Math.max(0, start - bomLength), end - bomLength));
      downloadTextFile(records.join(""), source.name + suffix + ".txt", "text/plain;charset=utf-8");
      return;
    }
    if (jsonLines) {
      let hit = 0;
      for (const { end, sourceStart, sourceEnd } of jsonLines) {
        if (matches.starts[hit] < end) {
          records.push(source.text.slice(sourceStart, sourceEnd));
          hit = lowerBound(matches.starts, end);
          if (hit === matches.starts.length) break;
        }
      }
    } else if (table) {
      let previousRow;
      for (let hit = 0; hit < matches.starts.length;) {
        const part = searchTextPart(searchBody.parts, matches.starts[hit]);
        if (part.row !== previousRow) {
          records.push(table.data.text.slice(table.rowOffsets[part.row], table.rowOffsets[part.row + 1]));
          previousRow = part.row;
        }
        hit = lowerBound(matches.starts, part.start + part.text.length);
      }
    } else return;
    const filename = source.name.replace(/(\.(?:csv|tsv|jsonl|ndjson))$/i, suffix + "$1");
    const type = jsonLines ? "application/x-ndjson" : /\.tsv$/i.test(filename) ? "text/tab-separated-values" : "text/csv";
    downloadTextFile(records.join(""), filename, type + ";charset=utf-8");
  };
  $("find-close").onclick = () => setFind(false, true);
  findJson.onchange = () => searchPreview(true, matches.starts[matchIndex] ?? matches.anchor);
  findColumn.onchange = () => {
    syncFindScopes();
    searchPreview(true, matches.starts[matchIndex] ?? matches.anchor);
  };
  query.oninput = wholeWords.onchange = matchCase.onchange = groupMatches.onchange = () => {
    const anchor = relatedSearchQueries(matches.query, query.value, matchCase.checked)
      ? matches.starts[matchIndex] ?? matches.anchor
      : undefined;
    matchIndex = 0;
    searchPreview(true, anchor);
  };
  wholeWords.onkeydown = matchCase.onkeydown = groupMatches.onkeydown = query.onkeydown = (event) => {
    if (event.key !== "Enter" || isCompositionKey(event)) return;
    event.preventDefault();
    stepFind(event.shiftKey ? -1 : 1);
  };
  $("prev").onclick = () => stepFind(-1);
  findForm.onsubmit = (event) => {
    event.preventDefault();
    stepFind(1);
  };

  function setGoMode(selected) {
    $("heading-status").textContent = "";
    for (const name of Object.keys(goInputs))
      $("goto-" + name).setAttribute("aria-pressed", String(name === selected));
    $("line-label").hidden = lineInput.hidden = selected !== "line";
    $("cell-label").hidden = cellInput.hidden = selected !== "cell";
    $("byte-label").hidden = byteInput.hidden = selected !== "position";
    $("heading-label").hidden = headingSelect.hidden = headingFilter.hidden = selected !== "heading";
    $("line-submit").disabled = selected === "heading" && !headingSelect.value;
    $("line-error").textContent = "";
    lineInput.removeAttribute("aria-invalid");
    cellInput.removeAttribute("aria-invalid");
    byteInput.removeAttribute("aria-invalid");
    if (selected === "heading" && !headingSelect.length)
      fillHeadings(headingForAnchor(current?.anchor)?.anchor);
    const input = goInputs[selected];
    input.focus();
    if (input !== headingFilter) input.select();
  }
  function fillHeadings(anchor, pickFirst = false) {
    $("heading-status").textContent = "";
    const options = document.createDocumentFragment();
    const prompt = new Option("Choose a heading", "");
    options.append(prompt);
    const terms = headingFilter.value.normalize("NFC").toLowerCase().match(/\S+/gu);
    for (const item of indexedHeadings()) {
      if (terms) {
        item.searchLabel ??= item.label.normalize("NFC").toLowerCase();
        if (!terms.every(term => item.searchLabel.includes(term))) continue;
      }
      const optionText =
        item.count > 1
          ? `${item.title} (${item.occurrence} of ${item.count})${item.context}`
          : item.label;
      options.append(new Option(optionText, item.anchor));
    }
    if (options.childElementCount === 1) prompt.textContent = "No matching headings";
    headingSelect.replaceChildren(options);
    headingSelect.value = anchor ?? "";
    if (terms && pickFirst && !headingSelect.value && headingSelect.options.length > 1)
      headingSelect.selectedIndex = 1;
    $("line-submit").disabled = !headingSelect.hidden && !headingSelect.value;
  }
  function setLineForm(open, restoreFocus = false, numeric = true) {
    lineForm.hidden = !open;
    goTo.setAttribute("aria-expanded", String(open));
    $("line-error").textContent = "";
    lineInput.removeAttribute("aria-invalid");
    if (open) {
      setFind(false);
      lineInput.value = current?.line && !excerptPosition(current) ? locationText(current) : "";
      cellInput.value = current?.cell ?? "";
      byteInput.value = "";
      headingFilter.value = "";
      headingSelect.replaceChildren();
      setGoMode(!$("goto-cell").hidden ? "cell" : numeric || $("goto-heading").hidden ? "line" : "heading");
    } else if (restoreFocus) goTo.focus({ preventScroll: true });
  }
  goTo.onclick = () => setLineForm(lineForm.hidden, false, false);
  for (const name of Object.keys(goInputs))
    $("goto-" + name).onclick = () => setGoMode(name);
  headingFilter.oninput = () => {
    fillHeadings(headingFilter.value.trim() ? headingSelect.value : "", true);
    $("line-error").textContent = "";
  };
  headingFilter.onkeydown = (event) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        isCompositionKey(event) || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
    const last = headingSelect.options.length - 1;
    if (last < 1) return;
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next = Math.max(1, Math.min(last, headingSelect.selectedIndex + step));
    if (next !== headingSelect.selectedIndex) {
      headingSelect.selectedIndex = next;
      headingSelect.dispatchEvent(new Event("change"));
      $("heading-status").textContent = headingSelect.options[next].text;
    }
  };
  headingSelect.onchange = () => {
    $("line-submit").disabled = !headingSelect.value;
    $("line-error").textContent = "";
  };
  $("line-cancel").onclick = () => setLineForm(false, true);
  pane.addEventListener("keydown", (event) => {
    const field = event.target;
    const wholeTable = event.ctrlKey || event.metaKey;
    if (!field.matches("td[data-cell-target]") || !findForm.hidden || !lineForm.hidden ||
        event.defaultPrevented || event.altKey || event.shiftKey ||
        (wholeTable && event.key !== "Home" && event.key !== "End") ||
        isCompositionKey(event) || document.getSelection()?.isCollapsed === false) return;
    const rows = currentTable()?.rows;
    if (!rows) return;
    let row = field.parentElement.rowIndex;
    let column = field.cellIndex;
    switch (event.key) {
      case "Home":
        if (wholeTable) row = 0;
        column = 0;
        break;
      case "End":
        if (wholeTable) row = rows.length - 1;
        column = rows[row].length - 1;
        break;
      case "ArrowLeft":
        column--;
        break;
      case "ArrowRight":
        column++;
        break;
      case "ArrowUp":
      case "ArrowDown": {
        const step = event.key === "ArrowUp" ? -1 : 1;
        do {
          row += step;
        } while (rows[row] && column >= rows[row].length);
        break;
      }
      default:
        return;
    }
    event.preventDefault();
    if (rows[row]?.[column] === undefined) return;
    const cell = columnLetters(column + 1) + (row + 1);
    if (cell !== field.dataset.cellTarget) stepCell({ ...current, cell });
  });
  lineForm.onsubmit = (event) => {
    event.preventDefault();
    if (source?.kind !== "text") return;
    if (!cellInput.hidden) {
      const coordinate = parseTableCell(cellInput.value);
      const location = coordinate ? lookupTableCell(coordinate) : { error: "Enter a cell such as B12 or AA2." };
      if (location.error && !location.previewBytes) {
        $("line-error").textContent = location.error;
        cellInput.setAttribute("aria-invalid", "true");
        cellInput.focus();
        return;
      }
      setLineForm(false, true);
      if (current.cell === coordinate.cell && location.field) {
        location.field.focus({ preventScroll: true });
        location.field.scrollIntoView({ block: "center", inline: "nearest" });
      } else {
        const target = { ...childTarget(current, current.path), cell: coordinate.cell };
        if (location.previewBytes) target.previewBytes = location.previewBytes;
        navigate(target);
      }
      return;
    }
    if (!byteInput.hidden) {
      if (!source.textPage) return;
      const position = parseFilePosition(byteInput.value, source);
      if (position.error || connected === false) {
        $("line-error").textContent = position.error ?? "Reconnect to jump to a file position.";
        if (position.error) byteInput.setAttribute("aria-invalid", "true");
        byteInput.focus();
        return;
      }
      setLineForm(false, true);
      if (excerptPosition(current) === excerptPosition(position))
        pane.scroll(0, position.previewPosition === "end" ? pane.scrollHeight : 0);
      else navigate({ ...current, cell: undefined, textPage: position.textPage, previewPosition: position.previewPosition });
      return;
    }
    if (!headingSelect.hidden) {
      const entry = indexedHeadings().find((h) => h.anchor === headingSelect.value);
      if (!entry) return;
      setLineForm(false, true);
      if (current.anchor === entry.anchor) {
        entry.node.scrollIntoView({ block: "center", inline: "nearest" });
      } else
        navigate({
          ...childTarget(current, current.path),
          anchor: entry.anchor,
        });
      return;
    }
    const match = /^(\d+)(?::(\d+))?(?:\s*[-–]\s*(\d+)(?::(\d+))?)?$/.exec(lineInput.value.trim());
    const position = match && lineRange(match);
    if (position && excerptPosition(current)) {
      setLineForm(false, true);
      navigate({ ...childTarget(current, current.path), ...position });
      return;
    }
    const span = position && previewLineSpan(source.text, position.line, position.endLine);
    let error = "";
    if (!position)
      error = "Enter a line or an ascending range.";
    else if (!span || span.endLine !== (position.endLine ?? position.line))
      error = `Line ${position.endLine ?? position.line} is outside this preview.`;
    else if ((position.column || position.endColumn) &&
        !previewColumnSpan(source.text, span, position, source.truncated))
      error = "Column is outside this preview.";
    const previewBytes = textLimitForLocation(position, span);
    if (error && !previewBytes) {
      $("line-error").textContent = error;
      lineInput.setAttribute("aria-invalid", "true");
      lineInput.focus();
      return;
    }
    const target = { ...childTarget(current, current.path), ...position };
    if (previewBytes) target.previewBytes = previewBytes;
    setLineForm(false, true);
    alternatePosition = null;
    mode = "source";
    if (
      current.lineHash === undefined &&
      current.previewBytes === target.previewBytes &&
      current.line === target.line && current.column === target.column &&
      current.endLine === target.endLine && current.endColumn === target.endColumn
    ) {
      if (previewBytes) void refresh();
      else render();
    } else navigate(target);
  };
  document.addEventListener("keydown", (event) => {
    if (
      panel.open &&
      (event.target === document.body || panel.contains(event.target)) &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "f" &&
      !find.hidden &&
      !isCompositionKey(event)
    ) {
      event.preventDefault();
      setFind(true, false, findForm.hidden ? readFindSelection(false) : undefined);
    }
  });
  panel.addEventListener("keydown", (event) => {
    if (
      event.key === "Escape" &&
      !findForm.hidden &&
      !isCompositionKey(event)
    ) {
      event.preventDefault();
      event.stopPropagation();
      setFind(false, true);
      return;
    }
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "g" &&
      !goTo.hidden &&
      !isCompositionKey(event)
    ) {
      event.preventDefault();
      setLineForm(true);
    }
  });
  function notice(text = "") {
    $("notice-text").textContent = text;
    $("notice").hidden = !text && positionButton.hidden;
  }
  function checkOwner(restore) {
    if (!readOwner || !current || !connected) return;
    const job = controller;
    const check = readOwner().catch(() => null);
    ownerCheck = check;
    check.then((identity) => {
      if (ownerCheck !== check || controller !== job || !connected) return;
      const next = identity?.accountPrincipal === true && typeof identity.owner === "string" &&
        /^[a-f0-9]{64}$/.test(identity.owner)
        ? identity.owner : null;
      ownerCheck = null;
      if (restore && (!next || owner !== next)) {
        const target = current;
        close();
        void show(target, false, next);
      } else {
        owner = next;
        clearOwnerCheck();
        if (restore && !expandLinkedLocation()) void refresh();
      }
    });
  }
  function suspendOwner(keepReading = false) {
    ownerCheck = null;
    connection.abort();
    connection = new AbortController();
    linkAttempt++;
    closeMenu();
    if (activeInlineImage && pane.contains(activeInlineImage.ref) &&
        !activeInlineImage.ref.querySelector(".markdown-image-display img")) activeInlineImage.close();
    if (keepReading) {
      stale.textContent = "Offline. Showing the last preview.";
      stale.hidden = false;
      syncProblem();
      return;
    }
    const selection = document.getSelection();
    if (panel.contains(selection?.anchorNode) || panel.contains(selection?.focusNode))
      selection.removeAllRanges();
    panel.setAttribute("data-checking-owner", "");
    panel.setAttribute("aria-labelledby", "file-preview-connection");
    panel.removeAttribute("aria-describedby");
  }
  function clearOwnerCheck() {
    panel.removeAttribute("data-checking-owner");
    panel.setAttribute("aria-labelledby", "file-preview-title");
    panel.setAttribute("aria-describedby", "file-preview-path file-preview-meta");
  }
  function connect() {
    connected = true;
    if (!current || !readOwner) return;
    if (!panel.hasAttribute("data-checking-owner")) suspendOwner();
    checkOwner(true);
  }
  function disconnect() {
    connected = false;
    setMoreDisabled(true);
    if (current && readOwner) {
      const verified = owner && source && !panel.hasAttribute("data-checking-owner");
      suspendOwner(verified);
    }
  }
  function problem(text = "", retry = false) {
    copyError = false;
    $("error").textContent = text;
    syncProblem(retry);
  }
  function syncProblem(retry = false) {
    $("problem").hidden = stale.hidden && !$("error").textContent;
    $("retry").hidden = connected === false || (stale.hidden && !retry);
    panel.toggleAttribute("data-offline", connected === false && !stale.hidden);
  }
  function closeMenu(restore = false) {
    if (!fileMenu) return;
    const { anchor, observer, visibility } = fileMenu;
    fileMenu = null;
    observer.disconnect();
    visibility.disconnect();
    menu.hidden = true;
    if (restore && anchor.isConnected) anchor.focus({ preventScroll: true });
  }
  function currentMenuAnchor() {
    if (!fileMenu) return null;
    const { anchor, href, path, route } = fileMenu;
    if (
      anchor.isConnected &&
      anchor.href === href &&
      anchor.dataset.localPath === path &&
      location.href === route &&
      (anchor.closest("dialog[open]") || document.body) ===
        menu.parentElement &&
      anchor.getClientRects().length
    )
      return anchor;
    closeMenu();
    return null;
  }
  function fitMenu() {
    const anchor = currentMenuAnchor();
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    fileMenu.rect = rect;
    const offset = fileMenu.offset;
    placeContextMenu(menu, {
      x: rect.left + (offset ? Math.min(offset.x, rect.width) : 0),
      y: rect.top + (offset ? Math.min(offset.y, rect.height) : rect.height),
    });
  }
  async function startDownload(target) {
    if (connected === false) {
      const message = "Reconnect to download this file.";
      if (panel.open) problem(message);
      else reportError?.(new Error(message));
      return;
    }
    const visit = downloadVisit?.();
    const preview = controller;
    const beforeConnect = !connected && connection.signal;
    try {
      await download(target);
    } catch (error) {
      const sameOpening = beforeConnect && !beforeConnect.aborted && preview && preview === controller;
      if (visit && !visit() && !sameOpening) return;
      const message = error?.message || "Download failed.";
      if (panel.open && [current?.path, source?.path].includes(target.path))
        problem(message);
      else reportError?.(new Error(message));
    }
  }
  function linkTo(anchor, target) {
    anchor.href = hrefFor(target);
    anchor.dataset.localPath = target.path;
    anchor.onclick = (event) => {
      if (
        event.defaultPrevented ||
        event.button ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey
      )
        return;
      event.preventDefault();
      navigate(target);
    };
  }
  function showLocation(target) {
    $("path").textContent = $("path").title = target.path;
    const parent = previewParent(target.path);
    $("up").hidden = !parent;
    if (parent) linkTo($("up"), childTarget(target, parent));
  }
  function sourceTarget() {
    // Keep the route stable when the host expands ~ to its local home.
    const path = source?.path;
    return typeof path === "string" && path
      ? { ...current, path: displayPath(path) }
      : current;
  }
  function previewLinkTarget(target, cell = matchedCell) {
    if (cell && !$("goto-cell").hidden)
      return { ...childTarget(target, target.path), cell };
    if (target.cell && $("goto-cell").hidden) target = { ...target, cell: undefined };
    const player = pane.querySelector(":scope > audio");
    return player?.readyState >= 1
      ? { ...target, audioTime: Math.round(player.currentTime * 1000) / 1000 || undefined }
      : { ...target, audioTime: player ? target.audioTime : undefined };
  }
  function beginCopy() {
    if (copyError) problem();
    return ++linkAttempt;
  }
  function showCopyError(text) {
    problem(text);
    copyError = true;
  }
  $("copy").onclick = () => {
    beginCopy();
    if (current) void copyPath(sourceTarget().path);
  };
  const linkButton = $("copy-link");
  const linkTitle = linkButton.title;
  const linkDescription = linkButton.getAttribute("aria-description") ?? linkTitle;
  const tableSelectionHint = "Select text in one cell to copy its link.";
  let tableRange;
  function updateLinkLabel() {
    const table = !$("goto-cell").hidden;
    const selection = table ? document.getSelection() : null;
    tableRange = null;
    if (selection?.rangeCount === 1 && !selection.isCollapsed) {
      const range = selection.getRangeAt(0);
      if (pane.querySelector(":scope > .preview-table")?.contains(range.commonAncestorContainer))
        tableRange = range.cloneRange();
    }
    const cell = tableRange ? tableCellAddress(tableRange) : table && (matchedCell ?? current?.cell);
    let locationTitle;
    if (cell) locationTitle = `Copy link to cell ${cell}`;
    else if (tableRange) locationTitle = tableSelectionHint;
    else if (current?.textPage) locationTitle = "Copy link to this file section";
    else if (excerptPosition(current) && source?.truncated) locationTitle = "Copy link to the live end of this file";
    else if (table) locationTitle = tableSelectionHint;
    else if (matchedSourceRange) locationTitle = "Copy link to selected source lines or the current Find match";
    const defaultTitle = source?.kind === "audio" ? "Copy link to the current playback position" : linkTitle;
    linkButton.title = locationTitle ?? defaultTitle;
    linkButton.setAttribute("aria-description", locationTitle ?? linkDescription);
  }
  document.addEventListener("selectionchange", () => {
    if (panel.open && !$("goto-cell").hidden) updateLinkLabel();
  });
  const linkContent = `${sourceSelector}, :scope > .preview-table`;
  const readLinkSelection = installFindSelection(pane, linkButton, null, { source: linkContent });
  const fileActions = linkButton.closest(".file-preview-tools");
  let tabRange;
  panel.addEventListener("keydown", ({ key }) => {
    if (key === "Tab") tabRange ??= tableRange ?? readLinkSelection(false)?.range;
    else if (key !== "Shift") tabRange = null;
  }, true);
  panel.addEventListener("pointerdown", () => { tabRange = null; }, true);
  panel.addEventListener("input", () => { tabRange = null; });
  panel.addEventListener("focusin", ({ target, relatedTarget }) => {
    // Focus returns from browser chrome with no previous control in the page.
    if (relatedTarget && relatedTarget !== document.body && !panel.contains(relatedTarget))
      tabRange = null;
    // Focusing a text field can replace the page selection with the field's own text.
    if (target.matches("input:not([type=checkbox]), textarea")) return;
    const withinActions = fileActions.contains(target) &&
      (pane.contains(relatedTarget) || fileActions.contains(relatedTarget));
    const range = tabRange ?? (withinActions ? tableRange : null);
    tabRange = null;
    if (!range || range.collapsed) return;
    const selection = document.getSelection();
    const content = pane.querySelector(linkContent);
    if (selection && content?.contains(range.commonAncestorContainer) &&
        (selection.isCollapsed || !content.contains(selection.anchorNode))) {
      selection.removeAllRanges();
      selection.addRange(range.cloneRange());
    }
  });
  linkButton.hidden = !copyLink;
  linkButton.onclick = async (event) => {
    const attempt = beginCopy();
    const target = current;
    if (!target || !copyLink) return;
    const data = source;
    const picked = readLinkSelection(event.detail > 0);
    if (picked && !$("goto-cell").hidden) {
      if (picked.stale) return showCopyError("The table changed. Select the cell text again.");
      const cell = tableCellAddress(picked.range);
      if (!cell) return showCopyError(tableSelectionHint);
      return copyLink(previewLinkTarget(target, cell), () =>
        attempt === linkAttempt && panel.open && current === target && source === data && pane.contains(picked.anchor));
    }
    if ((!picked && !matchedSourceRange) || target.textPage || (target.previewPosition === "end" && data?.truncated))
      return copyLink(previewLinkTarget(target), () => current === target && panel.open);
    const pre = pane.querySelector(sourceSelector);
    const selection = picked ? picked.range : matchedSourceRange;
    if (!selection || selection.collapsed || !pre?.contains(selection.commonAncestorContainer))
      return showCopyError("The source changed. Select the lines again.");
    let line, endLine;
    if (picked) {
      const prefix = selection.cloneRange();
      prefix.selectNodeContents(pre);
      prefix.setEnd(selection.startContainer, selection.startOffset);
      line = prefix.toString().split("\n").length;
      endLine = line + picked.text.replace(/\n$/, "").split("\n").length - 1;
    } else {
      const lines = searchBody.groupStarts ??= lineStartOffsets(searchBody.text);
      line = lowerBound(lines, matches.starts[matchIndex] + 1);
      endLine = lowerBound(lines, matches.ends[matchIndex]);
    }
    const range = previewSourceRange(data, { line, endLine });
    if (!range) return showCopyError(picked ? "The selection includes an incomplete preview line."
      : "The matching line is incomplete in this preview.");
    const selected = { ...childTarget(target, target.path), line };
    if (endLine !== line) selected.endLine = endLine;
    if (target.lineHash === undefined || target.fromPreview) selected.fromPreview = true;
    const visible = () => attempt === linkAttempt && panel.open && current === target &&
      source === data && pre.isConnected;
    try {
      selected.lineHash = await previewLineHash(range.text);
      if (visible()) await copyLink(selected, visible);
    } catch (error) {
      if (visible()) showCopyError(error?.message || "Could not copy the selected lines.");
    }
  };
  menu.querySelector('[data-action="copy-link"]').hidden = !copyLink;
  function syncWorktree() {
    const directory = source?.kind === "directory" && sourceTarget();
    $("worktree").hidden = !directory || !canReviewWorktree?.(directory.path);
  }
  $("worktree").onclick = () => {
    const target = sourceTarget();
    if (source?.kind === "directory" && canReviewWorktree?.(target.path))
      onReviewWorktree?.(target.path);
  };
  function directory(data, target, empty) {
    const list = node("ul", "preview-entries");
    for (const entry of data.entries) {
      if (
        !entry?.name ||
        entry.name === "." ||
        entry.name === ".." ||
        entry.name.includes("/")
      )
        continue;
      const interactive = ["directory", "file", "symlink"].includes(entry.kind);
      const row = node("li");
      const entryEl = interactive ? node("a") : node("span", "preview-special");
      if (interactive)
        linkTo(
          entryEl,
          childTarget(
            target,
            `${target.path.replace(/\/+$/, "")}/${entry.name}`,
          ),
        );
      if (entry.kind === "directory") entryEl.append(folderIcon());
      entryEl.append(node("bdi", "", entry.name));
      const kind =
        {
          file: "File",
          directory: "Folder",
          symlink: "Symbolic link",
          other: "Special file",
          unavailable: "Name unavailable",
        }[entry.kind] || "Special file";
      entryEl.append(node("small", "", kind));
      row.append(entryEl);
      list.append(row);
    }
    if (list.childElementCount) return list;
    return node("p", "preview-empty", data.page?.total ? "No entries remain on this page." : empty);
  }
  function render(restore, revealMatch = !restore, revealTarget = !restore) {
    if (!source || !current) return;
    const position = current;
    const previousHeading =
      !lineForm.hidden &&
      headings?.find((h) => h.anchor === headingSelect.value);
    const data = source;
    const target = sourceTarget();
    const requested = excerptPosition(position);
    const ending = data.textPreviewPosition === "end";
    const section = data.textPreviewPosition === "window";
    const partial = (ending && data.truncated) || (section && data.textPage.previous !== null);
    syncWorktree();
    showLocation(target);
    const page = data.kind === "directory" && data.page;
    const hasFilter = data.kind === "directory" && (target.folderFilter || target.folderKind);
    const unsupportedFilter = data.kind === "directory" && target.folderFilter && page?.filter !== target.folderFilter;
    const unsupportedKind = data.kind === "directory" && target.folderKind && page?.kind !== target.folderKind;
    const filtersApplied = hasFilter && !unsupportedFilter && !unsupportedKind;
    filterKind.hidden = typeof page?.kind !== "string" && !unsupportedKind;
    filterKind.disabled = Boolean(unsupportedKind);
    filterForm.hidden = typeof page?.filter !== "string" && !hasFilter;
    filterInput.disabled = $("folder-filter-apply").disabled = typeof page?.filter !== "string" || Boolean(unsupportedFilter);
    const clear = $("folder-filter-clear");
    clear.hidden = !hasFilter;
    if (hasFilter) linkTo(clear, childTarget(target, target.path));
    const paging = page && (data.truncated || target.folderPage);
    $("pages").hidden = !paging;
    if (paging) {
      for (const direction of ["previous", "next"]) {
        const link = $(direction + "-page");
        const cursor = page[direction];
        link.hidden = !cursor;
        if (cursor) linkTo(link, { ...target, folderPage: cursor });
      }
      // A directory can shrink beyond a bookmarked page.
      $("first-page").hidden = Boolean(data.entries.length);
      if (!data.entries.length) linkTo($("first-page"), { ...target, folderPage: undefined });
    }
    const [name, syntax] = previewLanguage(data.name);
    const markdown = data.kind === "text" && !partial && syntax === "markdown";
    const showMarkdown = markdown && mode === "rendered";
    const delimiter = data.kind === "text" && !partial && /\.(csv|tsv)$/i.exec(data.name)?.[1].toLowerCase();
    const previous = pane.firstElementChild;
    const cachedTable = currentTable();
    const table = delimiter && mode === "rendered" &&
      (cachedTable ?? previewDelimitedTable(data.text, delimiter === "csv" ? "," : "\t", data.truncated));
    const showTable = table && !table.error;
    const coordinate = parseTableCell(position.cell);
    $("goto-cell").hidden = !showTable;
    updateLinkLabel();
    const jsonLines = name === "JSON lines";
    const json = data.kind === "text" && syntax === "json" && (!partial || jsonLines);
    const records = jsonLines && mode === "rendered" ? [] : undefined;
    const formatted = json && mode === "rendered" &&
      previewFormattedJson(data.text, jsonLines, data.truncated, partial ? data.startsMidLine : undefined,
        section ? data.endsMidLine : undefined, records);
    const showFormatted = formatted && !formatted.error;
    if (table?.error && !coordinate) mode = "source";
    if ((data.kind === "text" && (data.text || section)) ||
        (data.kind === "directory" && data.entries.length)) {
      const label = data.kind === "directory" ? (paging || page?.filter || page?.kind ? "Find on this page" : "Find in folder") : "Find in file";
      if (find.title !== label) {
        find.title = query.placeholder = label;
        for (const control of [find, findForm, query]) control.setAttribute("aria-label", label);
      }
      find.hidden = false;
    } else hideFind();
    goTo.hidden = data.kind !== "text" || (!data.text && !section);
    if (goTo.hidden && !lineForm.hidden) setLineForm(false);
    const notes = [];
    positionButton.hidden = !requested &&
      !(data.kind === "text" && data.truncated && data.textPreviewPosition === "start");
    const textPage = !position.textPage || section ? data.textPage : null;
    previousSection.hidden = !textPage?.previous;
    nextSection.hidden = !textPage?.next;
    sectionEnd.hidden = !section || !data.truncated;
    if (requested && !ending && !section) notes.push(data.kind === "text"
      ? "This host returned the beginning of the file."
      : position.textPage ? "Section navigation is available for text files." : "End view is available for text files.");
    const nextLimit = !table?.limited && nextTextLimit(data);
    more.hidden = !nextLimit;
    if (nextLimit) more.title = `Read up to ${byteSize(nextLimit)}`;
    if (unsupportedFilter) notes.push(page?.kind ? "This host did not apply the name filter."
      : "This host cannot filter folder names. Showing unfiltered entries.");
    if (unsupportedKind) notes.push("This host did not apply the entry type filter.");
    if (table?.limited) {
      const count = table.rows.length;
      const records = count === 1 ? "1 record" : `${count.toLocaleString()} records`;
      notes.push(`Showing ${records} in Table view (${tableCellLimit.toLocaleString()}-field limit). Switch to Source to read further.`);
    } else if (section) {
      const { start, end } = data.textPage;
      if (start !== end)
        notes.push(`Showing bytes ${(BigInt(start) + 1n).toLocaleString()}–${BigInt(end).toLocaleString()}.`);
      else if (data.size)
        notes.push(start === "0" ? "This section is at the beginning of the file." : "This section is at the end of the file.");
    } else if (ending && !data.truncated) {
      notes.push("Showing the whole file.");
    } else if (data.truncated && !page) {
      if (data.kind === "directory") {
        notes.push(`Showing ${data.entries.length} entries. Download the folder for the full listing.`);
      } else if (data.textPreviewBytes) {
        const excerpt = byteSize(data.textPreviewBytes), total = byteSize(data.size);
        const amount = !total || excerpt === total ? excerpt : `${excerpt} of ${total}`;
        notes.push(`Showing the ${ending ? "last" : "first"} ${amount}.${nextLimit ? "" : " Download the file to read it all."}`);
      } else notes.push("Showing the beginning of this file. Download the file to read it all.");
    }
    $("modes").hidden = !markdown && !delimiter && !json;
    $("modes").setAttribute("aria-label", json ? "JSON display" : markdown ? "Markdown display" : "Table display");
    $("rendered").textContent = json ? "Formatted" : delimiter ? "Table" : "Preview";
    const rendered = mode === "rendered" && !formatted?.error && !table?.error;
    $("source").setAttribute("aria-pressed", String(!rendered));
    $("rendered").setAttribute("aria-pressed", String(rendered));
    if (formatted?.error) notes.push(`${formatted.error} Showing Source.`);
    if (formatted?.partial) notes.push("Formatted view shows complete records only.");
    if (table?.error) notes.push(`${table.error} Showing Source.`);
    if (table?.partial) notes.push("Table shows complete records only.");
    if (coordinate && !showTable) notes.push(`Cell ${coordinate.cell} is unavailable in this preview.`);
    $("download").hidden = false;
    $("download").title = $("download-label").textContent =
      data.kind === "directory" ? "Download folder" : "Download file";
    const type = { directory: "Folder", binary: "Binary file", image: "Image", audio: "WAV audio" }[data.kind] ?? name;
    const detail =
      data.kind === "directory"
        ? `${data.entries.length}${data.truncated ? "+" : ""} ${data.entries.length === 1 && !data.truncated ? "entry" : "entries"}`
        : byteSize(data.size);
    let description = detail;
    if (paging && data.entries.length === 1) description = `Entry ${page.offset + 1} of ${page.total}`;
    else if (paging && data.entries.length)
      description = `Entries ${page.offset + 1}–${page.offset + data.entries.length} of ${page.total}`;
    else if (paging) description = `${page.total} ${page.total === 1 ? "entry" : "entries"}`;
    if (filtersApplied) {
      if (!paging || !data.entries.length)
        description = `${page.total} ${page.total === 1 ? "match" : "matches"}`;
      else description += " matches";
    }
    $("meta").textContent = [type, previewEncodingLabel(data.encoding), description].filter(Boolean).join(" · ");
    if (data.kind !== "image") resetImageSize();
    let body, destination, sourceCode;
    let movingFromCell = false;
    function markSource(code, span, columnRange = false) {
      const label =
        columnRange ? `Location ${locationText(position)}` : span.endLine === position.line
          ? `Line ${position.line}`
          : `Lines ${position.line}–${span.endLine}`;
      $("meta").append(" ", node("span", "preview-line-label", label));
      const mark = markLines(code, span, position.line);
      if (columnRange) mark.classList.add("preview-column-target");
      return mark;
    }
    if (data.kind === "directory") {
      const empty = filtersApplied ? "No entries match this filter." : hasFilter ? "No entries to show." : "This folder is empty.";
      body = directory(data, target, empty);
    } else if (data.kind !== "text") {
      body = node(
        "p",
        "preview-empty",
        "Download this file to open it in a compatible application.",
      );
      const url = data.kind === "image" && rasterUrl(data.dataUrl);
      if (url) {
        const fallback = body;
        const image = node("img", "preview-image");
        image.alt = data.name;
        image.decoding = "async";
        const left = pane.scrollLeft, top = pane.scrollTop;
        image.onload = () => {
          if (pane.firstElementChild !== image) return;
          $("meta").append(` · ${image.naturalWidth} × ${image.naturalHeight} px`);
          imageSize.sync(image);
          imageResize.observe(pane);
          if (pane.hasAttribute("data-actual-size")) pane.scrollTo(left, top);
        };
        image.onerror = () => {
          if (pane.firstElementChild !== image) return;
          resetImageSize();
          image.replaceWith(fallback);
        };
        image.src = url;
        body = image;
      } else if (data.kind === "image") {
        resetImageSize();
      } else if (data.kind === "audio" && waveUrl(data.dataUrl)) {
        const fallback = body;
        const player = node("audio", "preview-audio");
        player.controls = true;
        player.preload = position.audioTime ? "metadata" : "none";
        if (position.audioTime) {
          player.addEventListener("loadedmetadata", () => {
            if (Number.isFinite(player.duration))
              player.currentTime = Math.min(position.audioTime, player.duration);
          }, { once: true });
        }
        player.setAttribute("aria-label", data.name);
        player.onerror = () => player.replaceWith(fallback);
        player.src = data.dataUrl;
        body = player;
      }
    } else if (showTable) {
      if (cachedTable) {
        body = previous;
        const old = body.querySelector("td[data-cell-target]");
        if (old && old.dataset.cellTarget !== coordinate?.cell) {
          movingFromCell = Boolean(coordinate) && old === document.activeElement;
          old.removeAttribute("tabindex");
          old.removeAttribute("aria-description");
          delete old.dataset.cellTarget;
        }
      } else {
        body = table.rows.length ? delimitedTable(table.rows, data.name)
          : node("p", "preview-empty", table.partial ? "No complete records in this preview." : "This file is empty.");
      }
      if (coordinate) {
        const { field, error } = lookupTableCell(coordinate, body, table);
        if (field) {
          field.tabIndex = -1;
          field.dataset.cellTarget = coordinate.cell;
          field.setAttribute("aria-description", `Cell ${coordinate.cell}`);
          notes.push(`Cell ${coordinate.cell}. Use the arrow keys to move. Home and End jump across the row. Add Ctrl or Cmd to jump across the table.`);
        } else notes.push(error);
      }
    } else if (showMarkdown) {
      // Links into this document carry the preview byte limit.
      const cached = renderedMarkdown.get(previous);
      if (cached?.data === data && cached.previewBytes === target.previewBytes)
        body = previous;
      else if (data.text)
        body = renderMarkdown(data.text, { ...target, truncated: data.truncated });
      else
        body = node("p", "preview-empty", "This file is empty.");
    } else {
      body = node("pre", "preview-source");
      const code = node("code");
      if (!showFormatted) sourceCode = code;
      body.append(code);
      const text = showFormatted ? formatted.text : requested || position.lineHash === undefined ? data.text : gitSourceText(data);
      highlightToolText(code, text, syntax, { filePreview: true });
      renderedSourceText.set(body, text);
      if (!requested && !showFormatted && current.line && current.lineHash === undefined) {
        const span = previewLineSpan(text, current.line, current.endLine);
        const missingEnd = span && position.endLine > span.endLine;
        if (missingEnd) notes.push(`Line ${position.endLine} is outside this preview.`);
        if (span && (position.column || position.endColumn)) {
          const exact = previewColumnSpan(text, span, position, data.truncated);
          if (!exact && !missingEnd) notes.push("Column is outside this preview.");
          destination = markSource(code, exact ?? span, Boolean(exact));
        } else if (span) destination = markSource(code, span);
        else notes.push(`Line ${current.line} is outside this preview.`);
      }
      if (!text && !destination)
        body = node("p", "preview-empty", showFormatted && data.text ? "No JSON records in this preview."
          : section && data.size ? "No text in this section." : "This file is empty.");
      body.toggleAttribute("data-formatted", Boolean(showFormatted));
      if (showFormatted && records) renderedJsonLines.set(body, records);
    }
    if (body !== previous) {
      if (restore && updateMarkdownChildren && previous?.matches(".rich") && body.matches(".rich"))
        updateMarkdownChildren(previous, body);
      else pane.replaceChildren(body);
      if (showMarkdown)
        renderedMarkdown.set(pane.firstElementChild, { data, previewBytes: target.previewBytes });
      const hasHeadings = showMarkdown && Boolean(pane.querySelector(previewHeadingSelector));
      headings = hasHeadings ? undefined : [];
      $("goto-heading").hidden = !hasHeadings;
    }
    if (showTable && !cachedTable) {
      renderedTables.set(pane.firstElementChild, {
        data, ...table,
        columnCount: table.rows.reduce((widest, row) => Math.max(widest, row.length), 0),
      });
    }
    if (coordinate && showTable) destination = pane.querySelector("td[data-cell-target]");
    const hasHeadings = !$("goto-heading").hidden;
    if (!requested && showMarkdown && current.anchor) {
      destination = headingForAnchor(current.anchor)?.node;
      if (!destination)
        notes.push(data.truncated ? "The linked heading is outside this preview." : "No heading in this file matches the link.");
    }
    $("goto-position").hidden = !textPage;
    goMode.hidden = !hasHeadings && !textPage && !showTable;
    const goLabel = showTable ? (textPage ? "Go to cell, line or file position" : "Go to cell or line") : textPage
      ? (hasHeadings ? "Go to line, heading or file position" : "Go to line or file position")
      : (hasHeadings ? "Go to line or heading" : "Go to line");
    goTo.setAttribute("aria-label", goLabel);
    goTo.title = goLabel;
    goTo.querySelector(".line-shortcut-label").textContent = goMode.hidden ? "Go to line" : "Go to…";
    if (!lineForm.hidden) {
      if (hasHeadings && headingSelect.length) {
        const selected =
          previousHeading &&
          indexedHeadings().find(
            (h) =>
              h.label === previousHeading.label &&
              h.count === previousHeading.count &&
              (h.count === 1 || h.node === previousHeading.node),
          );
        fillHeadings(selected?.anchor);
        if (previousHeading && !selected && !headingSelect.hidden)
          $("line-error").textContent =
            "Headings changed. Choose a heading again.";
      }
      if ((!hasHeadings && !headingSelect.hidden) || (!textPage && !byteInput.hidden) || (!showTable && !cellInput.hidden))
        setGoMode("line");
    }
    notice(notes.join(" "));
    if (restore) {
      scrolledBlock = restore((el) => {
        restoredScroll.set(el, { left: el.scrollLeft, top: el.scrollTop });
      });
    } else if (!movingFromCell) pane.scroll(0, ending ? pane.scrollHeight : 0);
    keepPreviewFocus();
    if (revealTarget && coordinate && lineForm.hidden && findForm.hidden) destination?.focus({ preventScroll: true });
    if (revealTarget) destination?.scrollIntoView({ block: movingFromCell ? "nearest" : "center", inline: "nearest" });
    const refreshFind = () => {
      const previousText = searchBody?.text;
      const previousOffset = !revealMatch ? matches.starts[matchIndex] ?? matches.anchor : undefined;
      searchBody = null;
      if (!findForm.hidden) {
        syncFindScopes();
        searchPreview(revealMatch, previousOffset, previousText);
      }
    };
    if (!requested && position.lineHash !== undefined) {
      const shown = pane.firstElementChild;
      return verifiedPreviewLineSpan(data, position)
        .catch(() => null)
        .then((span) => {
          if (
            current !== position ||
            source !== data ||
            pane.firstElementChild !== shown
          )
            return;
          if (!span) notice([...notes, selectionNotice].join(" "));
          else if (sourceCode?.isConnected) {
            const mark = markSource(sourceCode, span);
            if (revealTarget)
              mark.scrollIntoView({ block: "center", inline: "nearest" });
          }
          refreshFind();
        });
    }
    refreshFind();
  }
  async function show(target, force = false, verifiedOwner) {
    const sameFile =
      current?.path === target.path &&
      current?.encoding === target.encoding &&
      current?.folderPage === target.folderPage &&
      current?.folderFilter === target.folderFilter &&
      current?.folderKind === target.folderKind &&
      current?.threadId === target.threadId &&
      requiresRegularFile(current) === requiresRegularFile(target);
    const changingExcerpt = panel.open && sameFile && excerptPosition(current) !== excerptPosition(target);
    const openingPrevious = changingExcerpt && target.textPage && target.textPage === source?.textPage?.previous;
    const changedPosition =
      current?.line !== target.line ||
      current?.endLine !== target.endLine ||
      current?.column !== target.column ||
      current?.endColumn !== target.endColumn ||
      current?.lineHash !== target.lineHash ||
      current?.anchor !== target.anchor ||
      current?.cell !== target.cell ||
      current?.audioTime !== target.audioTime;
    if (panel.open && sameFile && !changingExcerpt) {
      const changedLimit = current.previewBytes !== target.previewBytes;
      let rendered;
      if (changedLimit || changedPosition) current = { ...target };
      if (changedPosition) {
        alternatePosition = null;
        setFind(false);
        setLineForm(false);
        if (!excerptPosition(target)) {
          if (target.line || target.lineHash !== undefined) mode = "source";
          else if (target.anchor || target.cell) mode = "rendered";
        }
        resume = null;
        rendered = render();
        if (!changedLimit) expandLinkedLocation();
      }
      if (changedLimit || force) return refresh();
      return rendered;
    }
    tabRange = null;
    controller?.abort();
    resetImageSize();
    const job = new AbortController();
    controller = job;
    ownerCheck = null;
    owner = verifiedOwner;
    clearOwnerCheck();
    setLineForm(false);
    headings = [];
    headingSelect.replaceChildren();
    $("goto-cell").hidden = true;
    goTo.hidden = true;
    more.hidden = true;
    positionButton.hidden = !changingExcerpt && !excerptPosition(target);
    positionButton.textContent = excerptPosition(target) ? "Show beginning" : "Show end";
    if (!changingExcerpt) previousSection.hidden = nextSection.hidden = true;
    sectionEnd.hidden = true;
    positionButton.disabled = connected === false;
    closeMenu();
    const keepFilters = !filterForm.hidden && current?.path === target.path && current?.threadId === target.threadId;
    current = { ...target };
    alternatePosition = null;
    scrolledBlock = null;
    source = resume = null;
    if (changingExcerpt && !findForm.hidden) {
      searchBody = null;
      matches = { starts: [], ends: [] };
      matchIndex = 0;
      findMore.hidden = true;
      paintFind(false);
    } else hideFind();
    if (!excerptPosition(target) && (target.line || target.lineHash !== undefined)) mode = "source";
    else if (!changingExcerpt || (!excerptPosition(target) && (target.anchor || target.cell))) mode = "rendered";
    syncWorktree();
    const name = target.path.replace(/\/+$/, "").split("/").at(-1) || "/";
    $("title").textContent = name;
    showLocation(target);
    $("popout").hidden = detached || !onPopOut;
    filterInput.value = target.folderFilter ?? "";
    filterKind.value = target.folderKind ?? "";
    filterForm.hidden = !keepFilters;
    $("pages").hidden = $("modes").hidden = $("download").hidden = true;
    $("meta").textContent = "";
    pane.replaceChildren();
    pane.setAttribute("aria-busy", "true");
    stale.hidden = true;
    problem();
    notice("Loading preview…");
    if (!panel.open) {
      opener = document.activeElement;
      display.sync();
      panel.showModal();
      $("close").focus({ preventScroll: true });
    } else keepPreviewFocus();
    let reading = false,
      pending = false;
    async function reread() {
      if (job.signal.aborted || !panel.open || panel.hasAttribute("data-checking-owner")) return;
      if (connected === false) {
        if (!source) notice("Reconnect to open this file.");
        pane.removeAttribute("aria-busy");
        return;
      }
      if (reading) {
        pending = true;
        return;
      }
      reading = true;
      const signal = AbortSignal.any([job.signal, connection.signal]);
      const request = current;
      try {
        const data = await read(request, { signal, previous: source });
        if (signal.aborted || !panel.open || request.previewBytes !== current?.previewBytes) return;
        setMoreDisabled(false);
        if (!stale.hidden) {
          stale.hidden = true;
          syncProblem();
          keepPreviewFocus();
        }
        if (source && source === data) return;
        if (
          !data ||
          typeof data.name !== "string" ||
          !["text", "binary", "image", "audio", "directory"].includes(data.kind) ||
          (data.textPreviewPosition !== undefined &&
            (data.kind !== "text" || !["start", "end", "window"].includes(data.textPreviewPosition))) ||
          !validTextPage(data, request.textPage) ||
          (data.textPreviewPosition === "end" && (excerptPosition(request) !== "end" ||
            typeof data.truncated !== "boolean" || (data.truncated && typeof data.startsMidLine !== "boolean"))) ||
          (data.kind === "text" && typeof data.text !== "string") ||
          (data.kind === "directory" && !Array.isArray(data.entries))
        )
          throw new Error("The host returned an invalid preview.");
        if (!source || !samePreview(source, data)) {
          const checkLocation = !source || current.cell || data.textPreviewBytes !== source.textPreviewBytes;
          const restore = source ? readingPlace(pane, true, scrolledBlock) : resume;
          const expanding = source?.truncated === true && data.textPreviewBytes > source.textPreviewBytes;
          const revealMatch = (!restore && !request.textPage) || (expanding && !matches.starts.length);
          const scrollToBottom = (openingPrevious && !restore && data.textPreviewPosition === "window") ||
            (data.textPreviewPosition === "end" && (!source || atBottom()) &&
              !(expanding && !findForm.hidden && query.value && !matches.starts.length));
          const mark = expanding && pane.querySelector("[data-line-target]");
          const missingLocation = current.line && (!mark ||
            ((current.column || current.endColumn) && !mark.classList.contains("preview-column-target")));
          const revealTarget = !restore || (expanding && (missingLocation ||
              (current.cell && !pane.querySelector("td[data-cell-target]")) ||
              (current.anchor && !headingForAnchor(current.anchor))));
          source = data;
          problem();
          resume = null;
          await render(restore, revealMatch && !scrollToBottom, revealTarget);
          if (scrollToBottom && !signal.aborted && current === request) pane.scrollTop = pane.scrollHeight;
          if (checkLocation && !signal.aborted && request.previewBytes === current?.previewBytes)
            expandLinkedLocation();
        } else source.previewRevision = data.previewRevision;
      } catch (error) {
        if (signal.aborted || !panel.open || request.previewBytes !== current?.previewBytes) return;
        if (source && error?.temporary) {
          setMoreDisabled(false);
          stale.textContent = "Could not refresh. Showing the last preview.";
          stale.hidden = false;
          syncProblem();
          return;
        }
        stale.hidden = true;
        if (source) resume = readingPlace(pane, false, scrolledBlock);
        source = null;
        more.hidden = true;
        positionButton.hidden = !excerptPosition(current);
        previousSection.hidden = nextSection.hidden = sectionEnd.hidden = true;
        resetImageSize();
        hideFind();
        headings = [];
        headingSelect.replaceChildren();
        $("goto-cell").hidden = true;
        notice(current.lineHash === undefined || excerptPosition(current) ? "" : selectionNotice);
        setLineForm(false);
        syncWorktree();
        filterForm.hidden = $("pages").hidden = $("modes").hidden = $("download").hidden = goTo.hidden = true;
        $("meta").textContent = "";
        pane.replaceChildren();
        problem(error?.message || "Could not open this file.", true);
        keepPreviewFocus();
      } finally {
        reading = false;
        if (!job.signal.aborted && panel.open) {
          pane.removeAttribute("aria-busy");
          if (pending) {
            pending = false;
            void reread();
          }
        }
      }
    }
    refresh = reread;
    const firstRead = refresh();
    const stop = watch?.(target, refresh);
    if (stop) job.signal.addEventListener("abort", stop, { once: true });
    if (verifiedOwner === undefined) checkOwner(false);
    return firstRead;
  }
  function close() {
    tabRange = null;
    controller?.abort();
    resetImageSize();
    owner = ownerCheck = null;
    clearOwnerCheck();
    setFind(false);
    setLineForm(false);
    closeMenu();
    scrolledBlock = null;
    display.reset();
    current = source = controller = refresh = resume = alternatePosition = null;
    headings = [];
    headingSelect.replaceChildren();
    syncWorktree();
    pane.replaceChildren();
    pane.removeAttribute("aria-busy");
    if (panel.open) panel.close();
    if (opener?.isConnected) opener.focus({ preventScroll: true });
    opener = null;
  }
  function openMenu(event, target, anchor = event.target) {
    event.preventDefault();
    closeMenu();
    (anchor.closest("dialog[open]") || document.body).append(menu);
    const rect = anchor.getBoundingClientRect();
    const offset =
      event.clientX || event.clientY
        ? {
            x: Math.max(0, event.clientX - rect.left),
            y: Math.max(0, event.clientY - rect.top),
          }
        : null;
    const observer = new MutationObserver(currentMenuAnchor);
    const visibility = new IntersectionObserver((entries) => {
      if (fileMenu?.visibility === visibility && !entries.at(-1).isIntersecting)
        closeMenu();
    });
    fileMenu = {
      anchor,
      href: anchor.href,
      path: anchor.dataset.localPath,
      route: location.href,
      target: { ...target },
      offset,
      observer,
      visibility,
    };
    observer.observe(anchor, {
      attributes: true,
      attributeFilter: ["href", "data-local-path"],
    });
    observer.observe(
      anchor.closest(
        "#history, #file-preview-content, #session-work-context, dialog",
      ) || document.body,
      { childList: true, subtree: true },
    );
    visibility.observe(anchor);
    menu.hidden = false;
    fitMenu();
    menu.querySelector("button").focus({ preventScroll: true });
  }
  menu.onclick = async (event) => {
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (!action || !currentMenuAnchor()) return;
    const { target, anchor, href, route } = fileMenu;
    closeMenu(true);
    if (action === "copy" || action === "copy-link") beginCopy();
    if (action === "open") navigate(target);
    else if (action === "download") await startDownload(target);
    else if (action === "copy") await copyPath(target.path);
    else if (action === "copy-link")
      await copyLink(target, () =>
        anchor.isConnected && anchor.href === href && location.href === route,
      );
  };
  menu.onkeydown = (event) => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const choices = [...menu.querySelectorAll("button:not([hidden])")];
    const i = choices.indexOf(document.activeElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? choices.length - 1
          : (i + choices.length + (event.key === "ArrowDown" ? 1 : -1)) %
            choices.length;
    choices[next].focus();
  };
  document.addEventListener("pointerdown", (event) => {
    if (!menu.hidden && !menu.contains(event.target)) closeMenu();
  });
  document.addEventListener("focusin", (event) => {
    if (fileMenu && !menu.contains(event.target)) closeMenu();
  });
  document.addEventListener(
    "scroll",
    (event) => {
      if (!fileMenu || !event.target.contains(fileMenu.anchor)) return;
      const rect = fileMenu.anchor.getBoundingClientRect();
      if (
        Math.abs(rect.top - fileMenu.rect.top) >= 1 ||
        Math.abs(rect.left - fileMenu.rect.left) >= 1
      )
        closeMenu();
    },
    true,
  );
  window.addEventListener("popstate", () => {
    currentMenuAnchor();
    if (panel.open) requestAnimationFrame(keepPreviewFocus);
  });
  window.addEventListener("resize", fitMenu);
  window.visualViewport?.addEventListener("resize", fitMenu);
  window.visualViewport?.addEventListener("scroll", fitMenu);
  $("close").onclick = onClose;
  panel.addEventListener("close", () => {
    if (!panel.open && current) close();
  });
  panel.oncancel = (e) => {
    e.preventDefault();
    if (!menu.hidden) closeMenu(true);
    else if (!findForm.hidden) setFind(false, true);
    else if (!lineForm.hidden) setLineForm(false, true);
    else onClose();
  };
  $("retry").onclick = () => {
    if (current) void show(current, true);
  };
  function switchMode(nextMode) {
    if (!source || mode === nextMode) return;
    const restore = alternatePosition;
    alternatePosition = readingPlace(pane, false, scrolledBlock);
    mode = nextMode;
    if (current.cell && mode === "source") navigate({ ...current, cell: undefined }, true);
    else render(restore, true);
  }
  $("source").onclick = () => switchMode("source");
  $("rendered").onclick = () => switchMode("rendered");
  $("download").onclick = () => {
    if (current) void startDownload(sourceTarget());
  };
  $("popout").onclick = () => {
    if (current && !detached) onPopOut?.(previewLinkTarget(current));
  };
  return { show, close, connect, disconnect, openMenu, closeMenu, syncDisplay: display.sync, syncWorktree };
}
