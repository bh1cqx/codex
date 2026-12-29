const excluded =
  '[hidden],[inert],[aria-hidden="true"],.sr-only,.copy-code,.slack-share,.markdown-image-toggle,.markdown-image-display,.worktree-diff-link,input,textarea,svg,script,style,template';
const blocks = new Set(
  "article aside blockquote dd details dialog div dl dt fieldset figure figcaption footer form h1 h2 h3 h4 h5 h6 header hr legend li main nav ol p pre section summary table ul".split(
    " ",
  ),
);

function backticks(text, minimum) {
  let count = minimum;
  for (const match of text.matchAll(/`+/g))
    count = Math.max(count, match[0].length + 1);
  return "`".repeat(count);
}

export function fencedMarkdown(text, language) {
  const fence = backticks(text, 3);
  return `${fence}${language}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

function codeSpan(text) {
  const fence = backticks(text, 1);
  const pad = /^`|`$/.test(text) || (/^ .* $/s.test(text) && /\S/.test(text));
  return pad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

export function threadLinkId(destination) {
  return /^codex:\/\/threads\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(
    destination,
  )?.[1];
}

function linkTarget(link) {
  const target = link.dataset.markdownHref;
  if (!target || /[\x00-\x1f\x7f]/.test(target)) return "";
  if (threadLinkId(target)) return target;
  // A local path has an in-app navigation href. Only emit the author's destination.
  if (new URLSearchParams(target.split("#", 2)[1] || "").has("token"))
    return "";
  if (!link.matches(".local-file-link, .diff-file-link")) {
    let url;
    try {
      url = new URL(target);
    } catch {
      return "";
    }
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return "";
  }
  return markdownDestination(target);
}

export function markdownDestination(target) {
  return /[\s()<>\\]/.test(target)
    ? `<${target.replace(/[\\<>]/g, "\\$&")}>`
    : target;
}

export function selectionMarkdown(root, range) {
  return serialize(root, range, true);
}

export function messageText(body, format) {
  const range = document.createRange();
  range.selectNodeContents(body);
  return serialize(body, range, format === "markdown");
}

function proseSourceSlice(source, start, end) {
  // Each displayed UTF-16 unit consumes at most two source units.
  const prefix = source.slice(0, end * 2);
  for (const escape of prefix.matchAll(/\\[`*_{}\[\]()#+.!:|<>~-]/g)) {
    if (escape.index >= end) break;
    if (escape.index < start) start++;
    end++;
  }
  return source.slice(start, end);
}

// Follow the two boundary paths to avoid visiting unselected siblings in a long transcript.
function serialize(root, range, markdown) {
  if (
    !root ||
    !range ||
    range.collapsed ||
    !root.contains(range.startContainer) ||
    !root.contains(range.endContainer)
  )
    return "";
  function boundary(node) {
    const path = new Map();
    while (node !== root) {
      path.set(node.parentNode, node);
      node = node.parentNode;
    }
    return path;
  }
  const starts = boundary(range.startContainer);
  const ends = boundary(range.endContainer);
  function* selectedChildren(node) {
    let child =
      node === range.startContainer
        ? node.childNodes[range.startOffset]
        : starts.get(node) || node.firstChild;
    const end =
      node === range.endContainer
        ? node.childNodes[range.endOffset]
        : ends.get(node)?.nextSibling;
    for (; child && child !== end; child = child.nextSibling) yield child;
  }
  function visibleDisplay(node) {
    if (node.matches(excluded)) return "";
    const style = getComputedStyle(node);
    const display = style.display;
    return display !== "none" &&
      style.visibility === "visible" &&
      style.contentVisibility !== "hidden" &&
      style.opacity !== "0"
      ? display
      : "";
  }
  function flow(node, rich, raw, display) {
    let result = "",
      previous = "",
      previousBlock = false;
    const spaced =
      node.localName === "summary" ||
      (!rich &&
        (display === "flex" || display === "inline-flex" || display === "grid"));
    for (const child of selectedChildren(node)) {
      if (
        node.localName === "details" &&
        !node.open &&
        !(child.nodeType === 1 && child.matches("summary:first-of-type"))
      )
        continue;
      let content = render(child, rich, raw);
      if (!content) continue;
      const block = blocks.has(child.localName);
      if (!raw && previous) {
        if (block || previousBlock) {
          if (markdown || !previous.endsWith("\n")) content = "\n\n" + content;
          else if (!previous.endsWith("\n\n")) content = "\n" + content;
        } else if (spaced && !/\s$/.test(previous) && !/^\s/.test(content))
          content = " " + content;
      }
      result += content;
      // A blank line can span adjacent children.
      previous = content === "\n" && previous.endsWith("\n") ? "\n\n" : content;
      previousBlock = block;
    }
    return result;
  }
  function selectedCode(block) {
    for (const child of selectedChildren(block))
      if (child.localName === "pre" && visibleDisplay(child)) {
        const text = flow(child, false, true);
        if (text) return markdown ? fenced(child, text) : text;
      }
    return "";
  }
  function fenced(pre, text) {
    const lang =
      pre.closest(".code-block")?.dataset.language ??
      pre.dataset.language ??
      (pre.matches(".diff") ? "diff" : pre.matches(".command") ? "sh" : "text");
    return fencedMarkdown(text, lang);
  }
  function list(node, rich, depth = 0) {
    const rows = [];
    let ordinal;
    for (const li of selectedChildren(node)) {
      if (li.localName !== "li" || !visibleDisplay(li)) continue;
      const indent = "    ".repeat(depth);
      let marker = "-";
      if (node.localName === "ol") {
        // Ordered lists in the renderer only set a start value on the list.
        ordinal ??=
          node.start + Array.prototype.indexOf.call(node.children, li);
        marker = `${ordinal++}.`;
      }
      const check = li.querySelector(":scope > input[type=checkbox]");
      if (check) marker += check.checked ? " [x]" : " [ ]";
      let text = "";
      let nested;
      for (const child of selectedChildren(li)) {
        if (child.localName === "ol" || child.localName === "ul") {
          if (visibleDisplay(child)) (nested ??= []).push(child);
        } else text += render(child, rich, false);
      }
      const status =
        node.classList.contains("plan-steps") && li.querySelector(".sr-only");
      if (text && status && range.intersectsNode(status))
        text = `${status.textContent}${text}`;
      if (text) rows.push(`${indent}${marker} ${text}`);
      for (const child of nested ?? []) {
        const content = list(child, rich, text ? depth + 1 : depth);
        if (content) rows.push(content);
      }
    }
    return rows.join("\n");
  }
  function table(node, rich) {
    const rows = [];
    let first = Infinity,
      last = -1;
    for (const section of selectedChildren(node)) {
      if (!section.matches?.("thead,tbody,tfoot") || !visibleDisplay(section))
        continue;
      for (const row of selectedChildren(section)) {
        if (row.localName !== "tr" || !visibleDisplay(row)) continue;
        const cells = [];
        for (const cell of selectedChildren(row)) {
          if (!cell.matches?.("td,th")) continue;
          const display = visibleDisplay(cell);
          if (!display) continue;
          const text = flow(cell, rich, false, display);
          first = Math.min(first, cell.cellIndex);
          last = Math.max(last, cell.cellIndex);
          cells.push({
            index: cell.cellIndex,
            text,
            header: cell.localName === "th",
            align: cell.dataset.markdownAlign,
          });
        }
        if (cells.length) rows.push(cells);
      }
    }
    if (!rows.some((cells) => cells.some((cell) => cell.text))) return "";
    if (!markdown)
      return rows
        .map((cells) => cells.map((cell) => cell.text).join("\t"))
        .join("\n");
    if (rows.length === 1 && rows[0].length === 1) return rows[0][0].text;
    const blank = Array(last - first + 1).fill("");
    const line = (cells) => `| ${cells.join(" | ")} |`;
    const lines = [];
    if (!rows[0][0].header) lines.push(line(blank));
    for (const cells of rows) {
      const values = [...blank];
      for (const { index, text } of cells)
        values[index - first] = text
          .replace(/\|/g, "\\|")
          .replace(/\n/g, "<br>");
      lines.push(line(values));
    }
    const dividers = blank.map(() => "---");
    for (const { index, header, align } of rows[0])
      if (header)
        dividers[index - first] =
          { left: ":---", center: ":---:", right: "---:" }[align] || "---";
    lines.splice(1, 0, line(dividers));
    return lines.join("\n");
  }
  function render(node, rich, raw) {
    if (node.nodeType === 3) {
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.length;
      const text = node.data.slice(start, end);
      // Whitespace between block elements in the HTML source is not transcript content.
      if (
        !raw &&
        !/\S/.test(node.data) &&
        node.parentElement.childElementCount &&
        (blocks.has(node.previousElementSibling?.localName) ||
          blocks.has(node.nextElementSibling?.localName))
      )
        return "";
      if (!rich || raw) return text;
      if (node.parentElement.hasAttribute("data-prose-range")) {
        const source = node.parentElement.dataset.proseSource;
        if (!source) return text;
        if (start === 0 && end === node.length) return source;
        return proseSourceSlice(source, start, end);
      }
      return text
        .replace(/[\\`*_[\]~<>]/g, "\\$&")
        .replace(/^( {0,3})([#>+-])(?=[\t ]|$)/gm, "$1\\$2")
        .replace(/^( {0,3}\d{1,9})([.)])(?=[\t ])/gm, "$1\\$2");
    }
    if (node.nodeType !== 1) return "";
    const display = visibleDisplay(node);
    if (!display) return "";
    const tag = node.localName;
    rich ||= markdown && node.matches(".rich:not(.user-content)");
    if (tag === "select") {
      const labels = [];
      for (const option of node.selectedOptions)
        if (range.intersectsNode(option) && !option.matches(excluded)) {
          const label = flow(
            option,
            false,
            false,
            getComputedStyle(option).display,
          );
          if (label) labels.push(label);
        }
      return labels.join(" ");
    }
    if ((rich || !markdown) && node.matches(".code-block")) {
      const code = selectedCode(node);
      if (code) return code;
    }
    if (!raw && tag === "pre") {
      const text = flow(node, false, true);
      return text && markdown ? fenced(node, text) : text;
    }
    if (!raw && rich && tag === "code") {
      const text = flow(node, false, true);
      return text ? codeSpan(text) : "";
    }
    if (!raw && (rich || !markdown) && (tag === "ol" || tag === "ul"))
      return list(node, rich);
    if (!raw && (rich || !markdown) && tag === "table")
      return table(node, rich);
    if (tag === "br") return "\n";
    if (tag === "hr") return rich ? "---" : "";
    const text = flow(node, rich, raw, display);
    if (!rich || raw || !text) return text;
    if (tag === "a") {
      const target = linkTarget(node);
      if (target && node.dataset.imageAlt !== undefined)
        return `![${node.dataset.imageAlt ? text : ""}](${target})`;
      return target ? `[${text}](${target})` : text;
    }
    if (tag === "blockquote") return text.replace(/^/gm, "> ");
    if (/^h[1-6]$/.test(tag)) {
      const level = Number(node.dataset.markdownLevel) || Number(tag[1]);
      return `${"#".repeat(Math.max(1, Math.min(6, level)))} ${text}`;
    }
    const mark = { strong: "**", em: "*", del: "~~" }[tag];
    if (mark && /\S/.test(text))
      return text.replace(
        /^(\s*)([\s\S]*?\S)(\s*)$/,
        (_, start, middle, end) => `${start}${mark}${middle}${mark}${end}`,
      );
    return text;
  }
  return render(root, false, false);
}
