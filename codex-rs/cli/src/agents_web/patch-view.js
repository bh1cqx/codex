// Keep generated patches selectable as one text node when decorating every line would stall the page.
const MAX_LINES = 4000;
const MAX_CHARS = 1024 * 1024;
const MAX_WORD_DIFF = 4096;
const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:[ \t].*)?$/;
const fileHeader =
  /^(?:diff --git |index |--- |\+\+\+ |old mode |new mode |new file mode |deleted file mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to )/;
const noNewline = /^\\ No newline at end of file$/;
const binary = /^(?:GIT binary patch(?:\r?$)|Binary files .+ differ\r?$)/m;

export function readPickLink(value) {
  try {
    const parts = JSON.parse(value);
    if (!Array.isArray(parts) || parts.length !== 4) return null;
    const [turn, path, digest, mask] = parts;
    if (
      typeof turn !== "string" ||
      !turn ||
      !(path === null || typeof path === "string") ||
      typeof digest !== "string" ||
      !/^[0-9a-f]{64}$/.test(digest) ||
      typeof mask !== "string" ||
      !mask ||
      mask.length > 4 * Math.ceil(MAX_LINES / 24)
    )
      return null;
    const bits = atob(mask);
    if (bits.length > Math.ceil(MAX_LINES / 8) ||
        !bits.charCodeAt(bits.length - 1) || btoa(bits) !== mask) return null;
    return { turn, path, digest, mask, bits };
  } catch {
    return null;
  }
}


function lineRange(firstText, countText) {
  const first = Number(firstText);
  const count = Number(countText ?? 1);
  return Number.isSafeInteger(first + count) && (count === 0 || first > 0)
    ? { next: first, left: count }
    : null;
}

function content(text) {
  return text.replace(/\r?\n$/, "");
}

function markChanges(left, right) {
  // Compare the shared prefix/suffix once. Long lines retain line-level highlighting.
  if (left.text.length + right.text.length > MAX_WORD_DIFF) return;
  const a = content(left.text),
    b = content(right.text);
  const end = Math.min(a.length, b.length);
  let start = 1;
  while (start < end && a[start] === b[start]) start++;
  let count = 0;
  while (
    count < end - start &&
    a[a.length - 1 - count] === b[b.length - 1 - count]
  )
    count++;
  // Keep UTF-16 surrogate pairs together when two emoji share just their first code unit.
  if (start > 1 && /[\uD800-\uDBFF]/.test(a[start - 1])) start--;
  if (count && /[\uDC00-\uDFFF]/.test(a[a.length - count])) count--;
  if (start < a.length - count) left.highlight = [start, a.length - count];
  if (start < b.length - count) right.highlight = [start, b.length - count];
}

function splitRows(lines) {
  const rows = [];
  let old = [],
    next = [];
  function flush() {
    for (let i = 0; i < Math.max(old.length, next.length); i++) {
      if (old[i] && next[i]) markChanges(old[i], next[i]);
      rows.push({ old: old[i], next: next[i] });
    }
    old = [];
    next = [];
  }
  for (const line of lines) {
    if (line.type === "removed") {
      if (next.length) flush();
      old.push(line);
    } else if (line.type === "added") next.push(line);
    else {
      flush();
      rows.push({ wide: line });
    }
  }
  flush();
  return rows;
}

export function parsePatch(text, kind) {
  const model = { text, lines: null, rows: null, added: null, removed: null };
  if (
    !text ||
    text.length > MAX_CHARS ||
    kind === "binary" ||
    binary.test(text)
  )
    return model;
  const raw = [];
  for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    if (raw.length === MAX_LINES) return model;
    raw.push(match[0]);
  }
  const lines = [];
  let added = 0,
    removed = 0;
  const sign = kind === "add" ? "+" : kind === "delete" ? "-" : null;
  if (sign && raw.every((s) => s[0] === sign)) {
    for (const [i, text] of raw.entries())
      lines.push(
        sign === "+"
          ? { type: "added", newLine: i + 1, text }
          : { type: "removed", oldLine: i + 1, text },
      );
    if (sign === "+") added = raw.length;
    else removed = raw.length;
  } else {
    let old,
      next,
      previousHunk,
      hunkInFile = false,
      previousCode = false;
    for (const text of raw) {
      const line = content(text);
      if (line[0] === "\\" && previousCode && noNewline.test(line)) {
        lines.at(-1).noFinalNewline = true;
        lines.push({ type: "note", text });
        previousCode = false;
      } else if (old?.left || next?.left) {
        const prefix = text[0];
        if (!["+", "-", " "].includes(prefix)) return model;
        const entry = {
          type:
            prefix === "+" ? "added" : prefix === "-" ? "removed" : "context",
          text,
        };
        if (prefix !== "+") {
          if (!old.left) return model;
          entry.oldLine = old.next++;
          old.left--;
        }
        if (prefix !== "-") {
          if (!next.left) return model;
          entry.newLine = next.next++;
          next.left--;
        }
        if (prefix === "+") added++;
        if (prefix === "-") removed++;
        lines.push(entry);
        previousCode = true;
      } else {
        previousCode = false;
        const header = line.startsWith("@@") && hunkHeader.exec(line);
        if (header) {
          old = lineRange(header[1], header[2]);
          next = lineRange(header[3], header[4]);
          if (!old || !next) return model;
          const oldIndex = old.next - Number(old.left !== 0);
          const newIndex = next.next - Number(next.left !== 0);
          if (
            previousHunk &&
            (oldIndex < previousHunk.oldEnd || newIndex < previousHunk.newEnd)
          )
            return model;
          previousHunk = {
            oldEnd: oldIndex + old.left,
            newEnd: newIndex + next.left,
          };
          lines.push({ type: "hunk", text });
          hunkInFile = true;
        } else if (fileHeader.test(line)) {
          if (line.startsWith("diff --git ")) {
            hunkInFile = false;
            previousHunk = null;
          } else if (hunkInFile) {
            // Extra signed lines after the declared range are not file headers.
            return model;
          }
          lines.push({ type: "meta", text });
        } else return model;
      }
    }
    if (!hunkInFile || old.left || next.left) return model;
  }
  return { ...model, lines, rows: splitRows(lines), added, removed };
}

function lineElement(line, placement) {
  const el = document.createElement("span");
  el.className = `diff-code ${placement} ${line.type}`;
  if (line.oldLine != null) el.dataset.oldLine = line.oldLine;
  if (line.newLine != null) el.dataset.newLine = line.newLine;
  if (line.type === "hunk") el.classList.add("diff-hunk-start");
  if (line.type === "hunk" || line.oldLine != null || line.newLine != null)
    el.tabIndex = -1;
  const body = document.createElement("span");
  body.className = "diff-line-text";
  if (line.highlight) {
    const [start, end] = line.highlight;
    const mark = document.createElement("mark");
    mark.className = "diff-inline-change";
    mark.textContent = line.text.slice(start, end);
    body.append(line.text.slice(0, start), mark, line.text.slice(end));
  } else body.textContent = line.text;
  el.append(body);
  return el;
}

export function renderPatch(model, layout = "unified", lineBodies = []) {
  const pre = document.createElement("pre");
  pre.tabIndex = 0;
  pre.setAttribute("role", "region");
  pre.setAttribute("aria-label", "Recorded patch");
  pre.className = "diff diff-patch";
  pre.dataset.layout = model.lines
    ? layout === "split"
      ? "split"
      : "unified"
    : "raw";
  if (model.lines) {
    const digits = model.lines.reduce(
      (n, line) =>
        Math.max(
          n,
          String(line.oldLine ?? "").length,
          String(line.newLine ?? "").length,
        ),
      3,
    );
    pre.style.setProperty("--gutter", `${digits + 1.5}ch`);
  }
  if (!model.lines) {
    pre.textContent = model.text;
    return pre;
  }
  const fragment = document.createDocumentFragment();
  function cell(line, placement, index) {
    const node = lineElement(line, placement);
    node.dataset.patchLine = index;
    lineBodies[index] = node.firstElementChild;
    return node;
  }
  if (pre.dataset.layout === "split") {
    const indices = new Map(model.lines.map((line, i) => [line, i]));
    const grid = document.createElement("span");
    grid.className = "diff-split-grid";
    for (const { old, next, wide } of model.rows) {
      if (wide) {
        grid.append(cell(wide, "diff-wide", indices.get(wide)));
        continue;
      }
      const row = document.createElement("span");
      row.className = "diff-split-row";
      if (old) row.append(cell(old, "diff-old", indices.get(old)));
      if (next) row.append(cell(next, "diff-new", indices.get(next)));
      grid.append(row);
    }
    fragment.append(grid);
  } else {
    for (const [index, line] of model.lines.entries())
      fragment.append(cell(line, "diff-unified-line", index));
  }
  pre.append(fragment);
  return pre;
}

function lineNumbers(lines, key) {
  const segments = [];
  for (const line of lines) {
    const number = line[key];
    if (number == null) continue;
    const prior = segments.at(-1);
    if (prior && prior[1] + 1 === number) prior[1] = number;
    else segments.push([number, number]);
  }
  return (
    segments
      .map(([first, last]) =>
        first === last ? String(first) : `${first}–${last}`,
      )
      .join(", ") || null
  );
}

function selectedPatchLines(patch, nodes) {
  return Array.from(
    new Set(nodes.map((node) => Number(node.dataset.patchLine))),
  )
    .sort((a, b) => a - b)
    .map((i) => patch.lines[i]);
}

export function patchSourceRange(patch, nodes) {
  const lines = selectedPatchLines(patch, nodes).filter(
    (entry) => entry.newLine != null,
  );
  const first = lines[0]?.newLine;
  if (!first || !lines.every((entry, i) => entry.newLine === first + i))
    return null;
  return {
    line: first,
    ...(lines.length > 1 && { endLine: lines.at(-1).newLine }),
    text: lines
      .map((entry) => {
        const body = entry.text.slice(1);
        return entry.noFinalNewline ? body.replace(/\n$/, "") : content(body);
      })
      .join("\n"),
  };
}

export function patchExcerpt(patch, nodes) {
  const lines = selectedPatchLines(patch, nodes);
  return {
    excerpt: lines.map((line) => line.text).join(""),
    oldLines: lineNumbers(lines, "oldLine"),
    newLines: lineNumbers(lines, "newLine"),
  };
}
