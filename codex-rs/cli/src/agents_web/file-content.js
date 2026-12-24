export const initialTextBytes = 128 * 1024;
export const maxTextBytes = 1024 * 1024;

export function parseTableCell(input) {
  if (typeof input !== "string") return;
  const match = /^([A-Za-z]+)([1-9]\d*)$/.exec(input.trim());
  if (!match) return;
  const letters = match[1].toUpperCase(), row = Number(match[2]);
  if (!Number.isSafeInteger(row)) return;
  let column = 0;
  for (const letter of letters) {
    column = column * 26 + (letter.charCodeAt(0) - 64);
    if (!Number.isSafeInteger(column)) return;
  }
  return { cell: letters + match[2], row, column };
}

export function validByteOffset(value) {
  return typeof value === "string" && /^(?:0|[1-9][0-9]{0,19})$/.test(value) &&
    (value.length < 20 || value <= "18446744073709551615");
}

export function validTextPageCursor(value) {
  const prefix = typeof value === "string" && /^(?:before|after):/.exec(value);
  return Boolean(prefix && validByteOffset(value.slice(prefix[0].length)));
}

export function previewEncodingLabel(value) {
  return ["utf-16", "utf-16le", "utf-16be", "utf-16le-bom", "iso-8859-1"].includes(value)
    ? value.toUpperCase() : "";
}
export function requiresRegularFile(target) {
  return target?.lineHash !== undefined && !target.fromPreview;
}

export function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

export function previewLineSpan(text, line, endLine = line) {
  if (!Number.isSafeInteger(line) || line < 1) return null;
  let start = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf("\n", start);
    if (next < 0) return null;
    start = next + 1;
  }
  const last = Number.isSafeInteger(endLine) ? Math.max(line, endLine) : line;
  let end = start;
  for (let n = line; n <= last; n++) {
    end = text.indexOf("\n", end);
    if (end < 0) return { start, end: text.length, endLine: n };
    if (n < last) end++;
  }
  return { start, end, endLine: last };
}

export async function previewLineHash(text) {
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function gitSourceText(data) {
  // Git includes the UTF-8 byte-order mark in the first source line.
  return data.utf8Bom === true ? "\uFEFF" + data.text : data.text;
}

export function previewSourceRange(data, { line, endLine = line }) {
  if (
    data?.kind !== "text" ||
    typeof data.text !== "string" ||
    (data.textPreviewPosition !== undefined && data.textPreviewPosition !== "start" &&
      !(data.textPreviewPosition === "end" && data.truncated === false)) ||
    !Number.isSafeInteger(endLine) ||
    endLine < line
  )
    return null;
  const text = gitSourceText(data);
  const span = previewLineSpan(text, line, endLine);
  if (
    !span ||
    span.endLine !== endLine ||
    span.start === text.length ||
    (data.truncated && span.end === text.length)
  )
    return null;
  // Offsets include a final CR on a CRLF line, but omit its LF.
  const end =
    text[span.end] === "\n" && text[span.end - 1] === "\r"
      ? span.end - 1
      : span.end;
  const selected = text.slice(span.start, end).replaceAll("\r\n", "\n");
  return { span, text: selected };
}

export function caretAt(x, y) {
  const point = document.caretPositionFromPoint?.(x, y);
  // Text control caret offsets index the value. DOM ranges index their child nodes.
  if (!point || point.offsetNode instanceof HTMLInputElement || point.offsetNode instanceof HTMLTextAreaElement)
    return document.caretRangeFromPoint?.(x, y);
  const range = new Range();
  range.setStart(point.offsetNode, point.offset);
  range.collapse(true);
  return range;
}

export const nestedScroller = ".rich :is(pre, table, .table-scroll)";

export function visibleReadingRange(pane, scrolledBlock) {
  const viewport = pane.getBoundingClientRect();
  let left = viewport.left,
    right = viewport.right,
    top = viewport.top,
    bottom = viewport.bottom;
  let region = pane;
  if (scrolledBlock && pane.contains(scrolledBlock)) {
    const block = scrolledBlock.getBoundingClientRect();
    if (
      block.bottom > top &&
      block.top < bottom &&
      block.right > left &&
      block.left < right
    ) {
      region = scrolledBlock;
      left = Math.max(left, block.left);
      right = Math.min(right, block.right);
      top = Math.max(top, block.top);
      bottom = Math.min(bottom, block.bottom);
    }
  }
  const x = left + Math.min(28, (right - left) / 2),
    y = top + Math.min(24, (bottom - top) / 2);
  let range = caretAt(x, y);
  let cell = document.elementFromPoint(x, y)?.closest(".rich th, .rich td");
  if (cell && pane.contains(cell)) {
    const row = cell.parentElement;
    const bounds = row.getBoundingClientRect();
    // Prefer the first complete row when the preceding one is clipped.
    if (bounds.top < viewport.top && bounds.bottom < viewport.bottom) {
      cell =
        document.elementFromPoint(x, bounds.bottom + 2)?.closest("th, td") ??
        cell;
    }
    const rect = cell.getBoundingClientRect();
    range = caretAt(
      Math.max(rect.left, viewport.left) + 4,
      Math.max(rect.top, viewport.top) + 6,
    );
  }
  const visible = (candidate) => {
    if (
      candidate?.startContainer.nodeType !== Node.TEXT_NODE ||
      !region.contains(candidate.startContainer)
    )
      return false;
    const glyph = candidate.getBoundingClientRect();
    return (
      glyph.height > 0 && glyph.bottom > top && glyph.top < bottom &&
      glyph.left >= left && glyph.left < right
    );
  };
  if (visible(range)) return range;
  // A blank source line can report a caret without any rendered height.
  const step = Math.max(1, parseFloat(getComputedStyle(region).fontSize));
  for (let scanY = y + step; scanY < bottom; scanY += step) {
    const nearby = caretAt(x, scanY);
    if (visible(nearby)) return nearby;
  }
  for (let scanY = y - step; scanY > top; scanY -= step) {
    const nearby = caretAt(x, scanY);
    if (visible(nearby)) return nearby;
  }
}

export function placeReadingPoint(range, element, offset) {
  const glyph = range.getBoundingClientRect();
  if (!glyph.height) return;
  const box = element.getBoundingClientRect();
  const dx = glyph.left - box.left - offset.x;
  const dy = glyph.top - box.top - offset.y;
  if (Math.abs(dx) >= 1 && element.scrollWidth > element.clientWidth)
    element.scrollLeft += dx;
  if (Math.abs(dy) >= 1 && element.scrollHeight > element.clientHeight)
    element.scrollTop += dy;
}

// Wrap changes the layout but leaves the text nodes in place.
export function wrapReadingPlace(pane, match, scrolledBlock) {
  const viewport = pane.getBoundingClientRect();
  if (!viewport.width || !viewport.height) return;
  const selection = document.getSelection();
  let range;
  for (const candidate of [
    !selection?.isCollapsed && selection?.getRangeAt(0),
    match,
  ]) {
    if (!candidate || !pane.contains(candidate.startContainer)) continue;
    const start = candidate.cloneRange();
    start.collapse(true);
    const rect = start.getBoundingClientRect();
    if (
      rect.height &&
      start.startContainer.parentElement?.contains(
        document.elementFromPoint(rect.left + 1, rect.top + rect.height / 2),
      )
    ) {
      range = start;
      break;
    }
  }
  range ??= visibleReadingRange(pane, scrolledBlock);
  if (
    !range ||
    range.startContainer.nodeType !== Node.TEXT_NODE ||
    !pane.contains(range.startContainer)
  )
    return;
  const caret = range.cloneRange();
  caret.collapse(true);
  const point = caret.getBoundingClientRect();
  if (!point.height) return;
  const positions = [];
  for (let el = caret.startContainer.parentElement; el; el = el.parentElement) {
    if (el === pane || el.matches(nestedScroller)) {
      const rect = el.getBoundingClientRect();
      positions.push({
        el,
        x: point.left - rect.left,
        y: point.top - rect.top,
      });
    }
    if (el === pane) break;
  }
  return () => {
    if (!pane.contains(caret.startContainer)) return;
    for (const position of positions)
      placeReadingPoint(caret, position.el, position);
  };
}

// Locate a saved offset after edits using unchanged text or a unique surrounding passage.
export function updatedTextOffset(text, next, index) {
  if (next.startsWith(text)) return index;
  if (next.endsWith(text) || (index < text.length && next.endsWith(text.slice(index))))
    return index + next.length - text.length;
  if (index && next.startsWith(text.slice(0, index))) return index;
  const from = Math.max(0, index - 32);
  const quote = text.slice(from, index + 32);
  const match = next.indexOf(quote);
  if (quote && match >= 0 && next.indexOf(quote, match + 1) < 0)
    return match + index - from;
}

export function rasterMime(header) {
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (header.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(header)) return "image/gif";
  if (header.startsWith("RIFF") && header.slice(8, 12) === "WEBP")
    return "image/webp";
  return null;
}

// Limit local inline media to 4 MiB before base64 expansion.
function previewMediaHeader(value, pattern) {
  if (
    typeof value !== "string" ||
    value.length > Math.ceil((4 * 1024 ** 2) / 3) * 4 + 32
  )
    return null;
  if (!pattern.test(value)) return null;
  const start = value.indexOf(",") + 1;
  const length = value.length - start;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if (length < 16 || length % 4 || (length / 4) * 3 - padding > 4 * 1024 ** 2)
    return null;
  return atob(value.slice(start, start + 16));
}

export function rasterUrl(value) {
  const header = previewMediaHeader(value, /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/);
  const mime = header && rasterMime(header);
  return mime && value.startsWith(`data:${mime};`) ? value : null;
}

export function waveUrl(value) {
  const header = previewMediaHeader(value, /^data:audio\/wav;base64,[A-Za-z0-9+/]+={0,2}$/);
  return header?.startsWith("RIFF") && header.slice(8) === "WAVE" ? value : null;
}

export let activeInlineImage;

// Only a reader's explicit toggle starts a local-file request.
export function inlineImagePreview(link, alt, read) {
  const ref = node("span", "markdown-image");
  const toggle = node("button", "markdown-image-toggle");
  toggle.type = "button";
  const label = (open) => {
    const action = open ? "Hide" : "Show";
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", `${action} image: ${alt || link.title}`);
    toggle.title = `${action} image`;
    toggle.textContent = `${action} image`;
  };
  label(false);
  ref.append(link, toggle);
  toggle.onclick = async () => {
    const current = activeInlineImage?.ref === ref;
    activeInlineImage?.close();
    if (current) return;
    const job = new AbortController();
    const display = node("span", "markdown-image-display", "Loading image…");
    display.setAttribute("role", "status");
    const owner =
      ref.closest("#messages, #file-preview-content") ?? document.body;
    const observer = new MutationObserver(() => {
      if (!ref.isConnected) close();
    });
    function close() {
      job.abort();
      observer.disconnect();
      display.remove();
      label(false);
      activeInlineImage = null;
    }
    activeInlineImage = { ref, close };
    observer.observe(owner, { childList: true, subtree: true });
    label(true);
    ref.append(display);
    try {
      const data = await read(
        { path: link.dataset.localPath },
        { signal: job.signal },
      );
      if (job.signal.aborted || !ref.isConnected) return;
      const url = data.kind === "image" && rasterUrl(data.dataUrl);
      if (!url) throw new Error("Inline preview unavailable for this file.");
      const image = node("img");
      image.alt = alt;
      image.decoding = "async";
      image.onerror = () => {
        display.textContent = "Could not display this image.";
      };
      display.replaceChildren(image);
      image.src = url;
    } catch (error) {
      if (!job.signal.aborted && ref.isConnected)
        display.textContent = error?.message || "Could not load this image.";
    }
  };
  return ref;
}
