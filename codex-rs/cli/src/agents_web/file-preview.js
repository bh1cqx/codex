import { highlightToolText } from "./tool-syntax.js";
import { installViewerDisplay } from "./viewer-display.js";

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
  json: ["JSON", "json"],
  jsonl: ["JSON lines", "json"],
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
  delete child.line;
  delete child.endLine;
  delete child.anchor;
  delete child.column;
  return child;
}

function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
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
    if (end < 0) return { start, end: text.length };
    if (n < last) end++;
  }
  return { start, end };
}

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

function headingFor(root, anchor) {
  const name = anchor.replace(/^#/, "").toLowerCase();
  const used = new Set();
  const suffix = new Map();
  for (const heading of root.querySelectorAll(
    "[data-markdown-level],h1,h2,h3,h4,h5,h6",
  )) {
    const base = heading.textContent
      .toLowerCase()
      .trim()
      .replace(/[^\p{L}\p{N}\p{M}_\s-]/gu, "")
      .replace(/\s/g, "-");
    let slug = base;
    if (used.has(slug)) {
      let i = suffix.get(base) ?? 1;
      while (used.has(slug)) slug = `${base}-${i++}`;
      suffix.set(base, i);
    }
    used.add(slug);
    if (slug === name || heading.id === anchor) return heading;
  }
  return null;
}

function byteSize(size) {
  if (!Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} ${size === 1 ? "byte" : "bytes"}`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / 1024 ** 2).toFixed(1)} MiB`;
}

// The host supplies at most 4 MiB of encoded raster input before base64 expansion.
function rasterUrl(data) {
  const value = data.dataUrl;
  if (
    typeof value !== "string" ||
    value.length > Math.ceil((4 * 1024 ** 2) / 3) * 4 + 32
  )
    return null;
  return /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(
    value,
  )
    ? value
    : null;
}

let activeInlineImage;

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
      const url = data.kind === "image" && rasterUrl(data);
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

export function installFilePreview({
  read,
  download,
  navigate,
  hrefFor,
  onClose,
  onPopOut,
  canReviewWorktree,
  onReviewWorktree,
  renderMarkdown,
  reportError,
  getPreferences = () => null,
  detached = false,
}) {
  const $ = (id) =>
    document.getElementById(`file-preview${id ? "-" + id : ""}`);
  const panel = $(""),
    pane = $("content"),
    menu = $("menu");
  const display = installViewerDisplay(panel, $("wrap"), getPreferences);
  let current, controller, source, opener, menuTarget, menuAnchor;

  const goTo = $("goto"),
    lineForm = $("line-form"),
    lineInput = $("line-input");
  function setLineForm(open, restoreFocus = false) {
    lineForm.hidden = !open;
    goTo.setAttribute("aria-expanded", String(open));
    $("line-error").textContent = "";
    lineInput.removeAttribute("aria-invalid");
    if (open) {
      lineInput.value = current?.line
        ? [current.line, current.endLine].filter(Boolean).join("–")
        : "";
      lineInput.focus();
      lineInput.select();
    } else if (restoreFocus) goTo.focus({ preventScroll: true });
  }
  goTo.onclick = () => setLineForm(lineForm.hidden);
  $("line-cancel").onclick = () => setLineForm(false, true);
  lineForm.onsubmit = (event) => {
    event.preventDefault();
    if (source?.data.kind !== "text") return;
    const match = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(lineInput.value.trim());
    const line = Number(match?.[1]),
      end = Number(match?.[2] ?? line);
    let error = "";
    if (
      !Number.isSafeInteger(line) ||
      !Number.isSafeInteger(end) ||
      line < 1 ||
      end < line
    )
      error = "Enter a line or an ascending range.";
    else if (!previewLineSpan(source.data.text, end))
      error = `Line ${end} is outside this preview.`;
    if (error) {
      $("line-error").textContent = error;
      lineInput.setAttribute("aria-invalid", "true");
      lineInput.focus();
      return;
    }
    const target = { ...childTarget(current, current.path), line };
    if (end > line) target.endLine = end;
    setLineForm(false, true);
    source.mode = "source";
    if (current.line === line && current.endLine === target.endLine) render();
    else navigate(target);
  };
  panel.addEventListener("keydown", (event) => {
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "g" &&
      !goTo.hidden &&
      !event.isComposing
    ) {
      event.preventDefault();
      setLineForm(true);
    }
  });
  function notice(text = "") {
    $("notice").textContent = text;
    $("notice").hidden = !text;
  }
  function problem(text = "", retry = false) {
    $("error").textContent = text;
    $("problem").hidden = !text;
    $("retry").hidden = !retry;
  }
  function closeMenu(restore = false) {
    const wasOpen = !menu.hidden;
    menu.hidden = true;
    const old = menuAnchor;
    menuTarget = menuAnchor = null;
    if (restore && wasOpen && old?.isConnected)
      old.focus({ preventScroll: true });
  }
  async function startDownload(target) {
    try {
      await download(target);
    } catch (error) {
      const message = error?.message || "Download failed.";
      if (
        panel.open &&
        [current?.path, source?.data.path].includes(target.path)
      )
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
    const path = source?.data.path;
    return typeof path === "string" && path
      ? { ...current, path: displayPath(path) }
      : current;
  }
  function syncWorktree() {
    const directory = source?.data.kind === "directory" && sourceTarget();
    $("worktree").hidden = !directory || !canReviewWorktree?.(directory.path);
  }
  $("worktree").onclick = () => {
    const target = sourceTarget();
    if (source?.data.kind === "directory" && canReviewWorktree?.(target.path))
      onReviewWorktree?.(target.path);
  };
  function directory(data, target) {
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
        }[entry.kind] || "Special file";
      entryEl.append(node("small", "", kind));
      row.append(entryEl);
      list.append(row);
    }
    return list.childElementCount
      ? list
      : node("p", "preview-empty", "This folder is empty.");
  }
  function render() {
    if (!source || !current) return;
    const { data, mode } = source;
    const target = sourceTarget();
    syncWorktree();
    showLocation(target);
    const [name, syntax] = previewLanguage(data.name);
    const markdown = data.kind === "text" && syntax === "markdown";
    goTo.hidden = data.kind !== "text" || !data.text;
    const notes = [];
    if (data.truncated)
      notes.push(
        data.kind === "directory"
          ? `Showing ${data.entries.length} entries. Download the folder for the full listing.`
          : "Showing the beginning of this file. Download the file to read it all.",
      );
    $("modes").hidden = !markdown;
    $("source").setAttribute("aria-pressed", String(mode === "source"));
    $("rendered").setAttribute("aria-pressed", String(mode === "rendered"));
    $("download").hidden = false;
    $("download").textContent =
      data.kind === "directory" ? "Download folder" : "Download file";
    const type =
      data.kind === "directory"
        ? "Folder"
        : data.kind === "binary" || data.kind === "image"
          ? data.kind === "image"
            ? "Image"
            : "Binary file"
          : name;
    const detail =
      data.kind === "directory"
        ? `${data.entries.length}${data.truncated ? "+" : ""} ${data.entries.length === 1 && !data.truncated ? "entry" : "entries"}`
        : byteSize(data.size);
    $("meta").textContent = [type, detail].filter(Boolean).join(" · ");
    let body, destination;
    if (data.kind === "directory") body = directory(data, target);
    else if (data.kind === "binary" || data.kind === "image") {
      body = node(
        "p",
        "preview-empty",
        "Download this file to open it in a compatible application.",
      );
      const url = data.kind === "image" && rasterUrl(data);
      if (url) {
        const fallback = body;
        const image = node("img", "preview-image");
        image.alt = data.name;
        image.decoding = "async";
        image.onerror = () => image.replaceWith(fallback);
        image.src = url;
        body = image;
      }
    } else if (markdown && mode === "rendered") {
      body = renderMarkdown(data.text, target);
      if (current.anchor) {
        destination = headingFor(body, current.anchor);
        if (!destination)
          notes.push("The linked heading is outside this preview.");
      }
      if (!data.text) body = node("p", "preview-empty", "This file is empty.");
    } else {
      body = node("pre", "preview-source");
      const code = node("code");
      body.append(code);
      highlightToolText(code, data.text, syntax, { filePreview: true });
      if (current.line) {
        const span = previewLineSpan(data.text, current.line, current.endLine);
        if (span) destination = markLines(code, span, current.line);
        else notes.push(`Line ${current.line} is outside this preview.`);
      }
      if (!data.text && !destination)
        body = node("p", "preview-empty", "This file is empty.");
    }
    pane.replaceChildren(body);
    pane.scroll(0, 0);
    notice(notes.join(" "));
    if (destination)
      destination.scrollIntoView({ block: "center", inline: "nearest" });
  }
  async function show(target, force = false) {
    const sameFile =
      current?.path === target.path && current?.threadId === target.threadId;
    const changedPosition =
      current?.line !== target.line ||
      current?.endLine !== target.endLine ||
      current?.anchor !== target.anchor;
    if (panel.open && sameFile && !force) {
      if (changedPosition) {
        current = { ...target };
        if (source && target.line) source.mode = "source";
        else if (source && target.anchor) source.mode = "rendered";
        render();
      }
      return;
    }
    controller?.abort();
    const job = new AbortController();
    controller = job;
    setLineForm(false);
    goTo.hidden = true;
    closeMenu();
    current = { ...target };
    source = null;
    syncWorktree();
    const name = target.path.replace(/\/+$/, "").split("/").at(-1) || "/";
    $("title").textContent = name;
    showLocation(target);
    $("popout").hidden = detached || !onPopOut;
    $("modes").hidden = $("download").hidden = true;
    $("meta").textContent = "";
    pane.replaceChildren();
    pane.setAttribute("aria-busy", "true");
    problem();
    notice("Loading preview…");
    if (!panel.open) {
      opener = document.activeElement;
      display.sync();
      panel.showModal();
      $("close").focus({ preventScroll: true });
    }
    try {
      const data = await read(target, { signal: job.signal });
      if (job.signal.aborted) return;
      if (
        !data ||
        typeof data.name !== "string" ||
        !["text", "binary", "image", "directory"].includes(data.kind) ||
        (data.kind === "text" && typeof data.text !== "string") ||
        (data.kind === "directory" && !Array.isArray(data.entries))
      )
        throw new Error("The host returned an invalid preview.");
      source = { data, mode: current.line ? "source" : "rendered" };
      render();
    } catch (error) {
      if (job.signal.aborted) return;
      source = null;
      notice();
      $("modes").hidden = $("download").hidden = goTo.hidden = true;
      pane.replaceChildren();
      problem(error?.message || "Could not open this file.", true);
    } finally {
      if (!job.signal.aborted) pane.removeAttribute("aria-busy");
    }
  }
  function close() {
    controller?.abort();
    setLineForm(false);
    closeMenu();
    display.reset();
    current = source = controller = null;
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
    menuTarget = { ...target };
    menuAnchor = anchor;
    (anchor.closest("dialog[open]") || document.body).append(menu);
    menu.querySelector('[data-action="copy"]').hidden =
      !navigator.clipboard?.writeText;
    menu.hidden = false;
    const rect = anchor.getBoundingClientRect();
    const point = event.clientX || event.clientY;
    const left = point ? event.clientX : rect.left;
    const top = point ? event.clientY : rect.bottom;
    const size = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(left, innerWidth - size.width - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(top, innerHeight - size.height - 4))}px`;
    menu.querySelector("button").focus({ preventScroll: true });
  }
  menu.onclick = async (event) => {
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (!action || !menuTarget) return;
    const target = menuTarget;
    closeMenu(true);
    if (action === "open") navigate(target);
    else if (action === "download") await startDownload(target);
    else {
      try {
        await navigator.clipboard.writeText(target.path);
      } catch (error) {
        reportError?.(error);
      }
    }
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
  window.addEventListener("resize", () => closeMenu());
  $("close").onclick = onClose;
  panel.oncancel = (e) => {
    e.preventDefault();
    if (!menu.hidden) closeMenu(true);
    else if (!lineForm.hidden) setLineForm(false, true);
    else onClose();
  };
  $("retry").onclick = () => {
    if (current) void show(current, true);
  };
  $("source").onclick = () => {
    if (source) {
      source.mode = "source";
      render();
    }
  };
  $("rendered").onclick = () => {
    if (source) {
      source.mode = "rendered";
      render();
    }
  };
  $("download").onclick = () => {
    if (current) void startDownload(sourceTarget());
  };
  $("popout").onclick = () => {
    if (current && !detached) onPopOut?.(current);
  };
  return { show, close, openMenu, syncDisplay: display.sync, syncWorktree };
}
