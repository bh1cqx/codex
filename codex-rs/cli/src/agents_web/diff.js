// Keep path matching lexical. A session diff never reads a file from the browser or the host.
function normalizedPath(path, cwd = "") {
  if (typeof path !== "string" || !path || path === "/dev/null") return null;
  if (/^env:\/\//i.test(path)) return path;
  const win = /^[A-Za-z]:[/\\]/.test(path) || /^[A-Za-z]:[/\\]/.test(cwd);
  if (win) {
    path = path.replaceAll("\\", "/");
    cwd = cwd.replaceAll("\\", "/");
  }
  const absolute = /^\/|^[A-Za-z]:\//.test(path);
  const joined = absolute || !cwd ? path : `${cwd}/${path}`;
  const root = joined.match(/^(?:[A-Za-z]:)?\//)?.[0] || "";
  const parts = [];
  for (const part of joined.slice(root.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
    else if (part !== ".." || !root) parts.push(part);
  }
  const result = root + parts.join("/");
  if (cwd && root) {
    const prefix = (normalizedPath(cwd) || "").replace(/\/?$/, "/");
    if (
      (win ? result.toLowerCase() : result).startsWith(
        win ? prefix.toLowerCase() : prefix,
      )
    )
      return result.slice(prefix.length) || null;
  }
  return result || null;
}

function pathKey(path, cwd) {
  return /^[A-Za-z]:[/\\]/.test(cwd) && !/^env:\/\//i.test(path) ? path.toLowerCase() : path;
}

function localEnvironmentPath(uri) {
  const match = /^env:\/\/local(\/[^?#\\]*)$/i.exec(uri);
  if (!match || /\/\/|\s|%2f/i.test(match[1])) return null;
  let path;
  try {
    path = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (/^[\/\\]{2}|[\x00-\x1f\x7f]/.test(path) ||
      path.split("/").some(part => part === "." || part === "..")) return null;
  if (/^\/[a-z](?::(?!\/)|\|)/i.test(path)) return null;
  if (/^\/[a-z]:\//i.test(path)) {
    const parts = path.slice(4).split("/");
    const last = parts.at(-1);
    const stem = last.split(".", 1)[0].replace(/ +$/, "");
    if (parts.some(part => /[<>:"|?*\\]/.test(part) || part.endsWith(".")) ||
        last.endsWith(" ") || /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[1-9¹²³])$/i.test(stem)) {
      return null;
    }
    return path.slice(1);
  }
  return path;
}

function recordedPath(raw, uri, otherUri) {
  if (!raw && !uri) return null;
  const owner = /^env:\/\/([^/]+)\//i.exec(uri || otherUri)?.[1];
  if (uri) {
    const local = localEnvironmentPath(uri);
    return { path: local ?? uri, raw, owner, local: local !== null };
  }
  return { path: owner ? `[${owner}] ${raw}` : raw, raw, owner, local: !owner };
}

export function fileChangePaths(change) {
  const move = change.kind?.move_path ?? change.kind?.movePath;
  return [
    recordedPath(change.path, change.pathUri, change.kind?.movePathUri),
    recordedPath(move, change.kind?.movePathUri, change.pathUri),
  ];
}

export function imageFilePath(item) {
  if (item.type === "imageView") {
    if (!item.pathUri && item.path?.startsWith("[remote] ")) return { path: item.path, local: false };
    return recordedPath(item.path, item.pathUri);
  }
  if (item.type !== "imageGeneration") return null;
  return recordedPath(item.savedPath, item.savedPathUri) ??
    (item.savedPathDisplay ? { path: item.savedPathDisplay, local: false } : null);
}

export function fileChangeDiff(change) {
  const text = change.diff || "";
  const move = change.kind?.move_path ?? change.kind?.movePath;
  const suffix = move && `\n\nMoved to: ${move}`;
  return suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

const colonLocation =
  /:(\d+)(?::(\d+))?(?:(?:[-–]|%e2%80%93)(\d+)(?::(\d+))?)?$/i;
const hashLocation = /#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C(\d+))?)?$/i;

function localTarget(href, directories = false) {
  if (
    typeof href !== "string" ||
    !href ||
    /[\u0000-\u001f\u007f]/.test(href) ||
    /^[#?]|^[/\\]{2}/.test(href) ||
    (!directories && href.endsWith("/"))
  )
    return null;
  if (/^[A-Za-z]:[/\\]/.test(href)) return href;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href)) return href;
  // A bare filename with a location, such as Makefile:14-20, resembles a URL scheme.
  const beforeHash = href.split("#", 1)[0];
  if (
    !/^(?:javascript|data|https?|ftp|mailto|tel|about|blob):/i.test(href) &&
    colonLocation.exec(beforeHash)?.index === href.indexOf(":")
  )
    return href;
  if (!/^file:\//i.test(href) || /^file:\/{4}|\\/i.test(href)) return null;
  try {
    const url = new URL(href);
    if (
      url.protocol !== "file:" ||
      url.hostname ||
      url.search ||
      (!directories && url.pathname.endsWith("/"))
    )
      return null;
    return url.pathname.replace(/^\/(?=[A-Za-z]:\/)/, "") + url.hash;
  } catch {
    return null;
  }
}

export function isLocalDiffTarget(href) {
  return localTarget(href) !== null;
}

// Bare references need a complete range and an unambiguous file-shaped path.
export function* proseFileRanges(text, cwd, fileEnvironment) {
  if (!/\d[-–](?:L)?\d/.test(text)) return;
  for (const { 0: token, index } of text.matchAll(/\S+/g)) {
    if (token.length > 8192 || !/[:#]/.test(token)) continue;
    let end = token.length;
    while (end && /[)\]>"'.,;:!?]/.test(token[end - 1])) end--;
    const trimmed = token.slice(0, end);
    const suffix =
      /(?::\d+(?::\d+)?[-–]\d+(?::\d+)?|#L\d+(?:C\d+)?-L\d+(?:C\d+)?)$/.exec(
        trimmed,
      );
    if (!suffix) continue;
    let parens = 0,
      brackets = 0;
    for (const char of trimmed) {
      if (char === "(") parens++;
      else if (char === ")") parens--;
      else if (char === "[") brackets++;
      else if (char === "]") brackets--;
    }
    let start = 0;
    while (start < suffix.index) {
      const c = trimmed[start];
      if (c === "(" && parens > 0) parens--;
      else if (c === "[" && brackets > 0) brackets--;
      else if (!`<"'`.includes(c)) break;
      start++;
    }
    const encoded = trimmed.slice(start, suffix.index);
    if (/^[/\\]{2}/.test(encoded)) continue;
    const label = /^[a-z]:[/\\]/i.test(encoded)
      ? encoded
      : encoded.replace(/\\([`*_{}\[\]()#+.!:|<>~-])/g, "$1");
    const uri = encoded.startsWith("file://");
    if (/\?|%(?:2f|5c)/i.test(encoded)) continue;
    if (
      uri &&
      (!/^file:\/\/\/[^/\\]/.test(encoded) ||
        suffix[0][0] !== "#" ||
        /[\\#]/.test(encoded))
    )
      continue;
    const path = decodedPath(
      uri
        ? encoded.slice("file://".length).replace(/^\/(?=[a-z]:\/)/i, "")
        : label.replaceAll("\\", "/"),
    );
    const drive = /^[a-z]:[/\\]/i.test(path);
    if (
      !/[./\\]/.test(path) ||
      path.length > 4096 ||
      /[`*<>@"'|?=]|:\/\/|[\x00-\x1f\x7f-\x9f]|^[~!]|^[/\\]{2}|[/\\]$|\]\(/.test(
        path,
      ) ||
      (/^(?:[a-z][a-z\d+.-]*:|www\.)/i.test(path) && !drive) ||
      /[:#]L?\d+[-–]|:\d+(?::\d+)?$/.test(path.split(/[\\/]/).at(-1)) ||
      /^(?:[0-9]+[.]){3}[0-9]+$/.test(path)
    )
      continue;
    const target = resolveLocalLink(path, cwd, { literal: true, fileEnvironment });
    const location = (suffix[0][0] === "#" ? hashLocation : colonLocation).exec(
      suffix[0],
    );
    const range = lineRange(location);
    if (!target || !range) continue;
    yield {
      start: index + start,
      end: index + trimmed.length,
      label: label + suffix[0],
      target: { ...target, ...range },
    };
  }
}

function decodedPath(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function lineRange(hint) {
  const line = Number(hint[1]),
    end = Number(hint[3]);
  const coordinates = hint
    .slice(1)
    .filter((n) => n !== undefined)
    .map(Number);
  if (
    coordinates.some((n) => !Number.isSafeInteger(n) || n < 1) ||
    end < line ||
    (end === line && Number(hint[4]) < Number(hint[2]))
  )
    return null;
  const target = { line };
  if (hint[2]) target.column = Number(hint[2]);
  if (hint[3] && (end !== line || hint[2] || hint[4])) target.endLine = end;
  if (hint[4]) target.endColumn = Number(hint[4]);
  return target;
}

// The file service accepts 8 KiB paths. Allow URI escaping and line coordinates.
export const MAX_TERMINAL_FILE_REFERENCE_LENGTH = 32 * 1024;

// A selected terminal path is literal shell output. Only a file URI uses URL escapes.
export function terminalFileReference(value) {
  if (typeof value !== "string" || value.length > MAX_TERMINAL_FILE_REFERENCE_LENGTH) return null;
  let text = value.trim();
  if (!text || /[\u0000-\u001f\u007f-\u009f]/.test(text)) return null;
  // Common compiler diagnostics and JavaScript stack frames surround a single location.
  const stack = /^at (?:[^()]+ \((.+)\)|([^()]+))$/.exec(text);
  if (stack) text = stack[1] ?? stack[2];
  else text = text.replace(/^-->\s+/, "");
  const diagnostic = /^(.+?(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)):\s+(?:error|warning|note)\b/i.exec(text);
  if (diagnostic) text = diagnostic[1];
  const unquote = s => s.length > 1 && ['"', "'", "`"].includes(s[0]) && s.at(-1) === s[0] ? s.slice(1, -1) : s;
  let quoted = unquote(text) !== text;
  if (quoted) text = unquote(text);
  if (/^(?:https?|ftp|ssh|mailto|tel|javascript|data|about|blob):/i.test(text)) return null;
  const uri = /^file:/i.test(text);
  if (uri) {
    text = localTarget(text, true);
    if (!text || /%(?:2f|5c)/i.test(text)) return null;
  }
  const hint = hashLocation.exec(text) ?? colonLocation.exec(text);
  const range = hint && lineRange(hint);
  if (hint && !range) return null;
  const raw = hint ? text.slice(0, hint.index) : text;
  let path = unquote(raw);
  quoted ||= path !== raw;
  if (uri) {
    try { path = decodeURIComponent(path); } catch { return null; }
  }
  const drive = /^[a-z]:[/\\]/i.test(path);
  if (!path || /[\u0000-\u001f\u007f-\u009f]/.test(path) || /^[/\\]{2}|^www\./i.test(path) ||
      (!drive && /^[a-z][a-z\d+.-]*:/i.test(path)) || /^[^/\\]*@[^/\\]*:/.test(path)) return null;
  if (!quoted && !uri && (/[<>|`?*]|#L\d|:\d+[-–:]/.test(path) || /(?::\d+|#L\d+)(?:\s|$)/i.test(path) ||
      (!drive && !path.startsWith("/") && /\s[/\\]/.test(path)) || /^\$/.test(path))) return null;
  const bare = !quoted && !uri && !/[/\\]/.test(path);
  if (bare && (/^(?:localhost\.?|(?:\d+\.){3}\d+|\[[\da-f.]*:[\da-f:.]+\]|\d+)$/i.test(path) ||
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(path))) return null;
  if (!range && !quoted && !/[/\\]/.test(path) && !/^(?:\.[\p{L}\d_-]+|[^\s]+\.[\p{L}\d_-]+)$/u.test(path) &&
      !/^(?:Makefile|Dockerfile|README|LICENSE)$/i.test(path)) return null;
  return { path, ...range };
}

// Mouse activation applies to the path under the pointer. A selection can also
// name a file containing unquoted spaces or other shell output delimiters.
export function terminalFileAt(text, offset) {
  if (text.length > MAX_TERMINAL_FILE_REFERENCE_LENGTH || offset < 0 || offset >= text.length) return null;
  const words = /\(?(?:"[^"\r\n]+"|'[^'\r\n]+'|\x60[^\x60\r\n]+\x60)(?:[:#][^\s),;]*)?\)?|\S+/gu;
  for (const match of text.matchAll(words)) {
    let token = match[0], start = match.index;
    if (start > offset) break;
    if (offset >= start + token.length) continue;
    if (token[0] === "(" && /\)[,;]?$/.test(token)) { token = token.slice(1, token.lastIndexOf(")")); start++; }
    if (/[:,;]$/.test(token)) {
      const location = token.slice(0, -1);
      if (colonLocation.test(location) || hashLocation.test(location)) token = location;
    }
    if (offset < start || offset >= start + token.length) return null;
    const target = terminalFileReference(token);
    return target ? { text: token, start, target } : null;
  }
  return null;
}

export function terminalReportedDirectory(value, fileHost) {
  if (typeof value !== "string" || value.length > MAX_TERMINAL_FILE_REFERENCE_LENGTH || !/^file:\/\/[^/]*\//i.test(value) || /[?#\\\u0000-\u001f\u007f]/.test(value) ||
      /%(?:2f|5c)/i.test(value)) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const local = fileHost?.toLowerCase().replace(/\.$/, "");
    if (host && host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]" && host !== local) return null;
    const path = decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:\/)/i, "");
    return resolveLocalLink(path, null, { literal: true })?.path ?? null;
  } catch { return null; }
}

// File changes supply literal paths. Markdown destinations use URL escapes and optional line or heading fragments.
export function resolveLocalLink(
  href,
  cwd,
  { literal = false, documentPath, fileEnvironment } = {},
) {
  if (fileEnvironment) {
    if (fileEnvironment.environmentId !== "local") return null;
    cwd = fileEnvironment.cwd;
  }
  if (/^env:\/\//i.test(href)) {
    const path = localEnvironmentPath(href);
    return path && resolveLocalLink(path, cwd, { literal: true });
  }
  if (literal && /^[/\\]{2}/.test(href)) return null;
  const target = literal
    ? href
    : documentPath && /^#[^#]+$/.test(href)
      ? `${encodeURI(documentPath).replaceAll("#", "%23")}${href}`
      : localTarget(href, true);
  if (!target || /[\u0000-\u001f\u007f]/.test(target)) return null;
  let path = target;
  let fragment = "";
  let lineHint;
  if (!literal) {
    const hash = target.lastIndexOf("#");
    if (hash >= 0) {
      fragment = decodedPath(target.slice(hash + 1));
      path = target.slice(0, hash);
    }
    lineHint = fragment
      ? hashLocation.exec(`#${fragment}`)
      : colonLocation.exec(path);
    if (fragment && lineHint?.index !== 0) lineHint = null;
    if (!fragment && lineHint) path = path.slice(0, lineHint.index);
    path = decodedPath(path);
  }
  if (
    !path ||
    /[\u0000-\u001f\u007f]/.test(path + fragment) ||
    /^[/\\]{2}/.test(path)
  )
    return null;
  let base = documentPath
    ? documentPath.slice(0, documentPath.lastIndexOf("/") + 1)
    : cwd;
  const windows = /^[A-Za-z]:[/\\]/;
  if (windows.test(path) || windows.test(base ?? "")) {
    path = path.replaceAll("\\", "/");
    base = base?.replaceAll("\\", "/");
  }
  const rooted = (value) =>
    value && (/^\/|^~(?:\/|$)/.test(value) || windows.test(value));
  if (!rooted(path)) {
    if (!rooted(base)) return null;
    path = `${base.replace(/\/$/, "")}/${path}`;
  }
  if (/^\w:\/$/.test(path)) return { path };
  const home = /^~(?:\/|$)/.test(path);
  path = normalizedPath(home ? `/${path.slice(1)}` : path);
  if (!path) return null;
  if (home) path = path === "/" ? "~" : `~${path}`;
  const line = Number(lineHint?.[1]);
  if (lineHint?.[2] || lineHint?.[3]) {
    const range = lineRange(lineHint);
    return range && { path, ...range };
  }
  if (Number.isSafeInteger(line) && line >= 1) return { path, line };
  return fragment && !lineHint ? { path, anchor: fragment } : { path };
}

export function resolveDiffFile(
  files,
  href,
  cwd = "",
  literal = false,
  turnId = null,
) {
  const target = literal ? href : localTarget(href);
  if (!target) return null;
  const candidates = [target];
  if (!literal) {
    try {
      candidates.push(decodeURIComponent(target));
    } catch {
      /* An undecodable % can be part of a filename. */
    }
    for (const path of [...candidates]) {
      const suffix = hashLocation.exec(path) ?? colonLocation.exec(path);
      if (suffix) candidates.push(path.slice(0, suffix.index));
    }
  }
  for (const path of new Set(candidates)) {
    if (!literal && /[\u0000-\u001f\u007f]/.test(path)) continue;
    const normalized = normalizedPath(path, cwd);
    if (!normalized) continue;
    const key = pathKey(normalized, cwd);
    const matches = files.filter((file) =>
      file.aliases.some((alias) => pathKey(alias, cwd) === key),
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const inTurn = matches.filter((file) =>
        file.patches.some((patch) => patch.turnId === turnId),
      );
      return inTurn.length === 1 ? inTurn[0] : null;
    }
  }
  return null;
}

// Git quotes paths byte-by-byte, including UTF-8 bytes written as octal escapes.
function gitPath(input) {
  if (!input.startsWith('"')) return input || null;
  if (!/^"(?:[^"\\]|\\(?:[0-7]{3}|["\\abfnrtv]))*"$/.test(input)) return null;
  const bytes = [];
  const escapes = {
    "a": 7,
    "b": 8,
    "f": 12,
    "n": 10,
    "r": 13,
    "t": 9,
    "v": 11,
    '"': 34,
    "\\": 92,
  };
  for (const [, plain, octal, escaped] of input
    .slice(1, -1)
    .matchAll(/([^\\]+)|\\([0-7]{3})|\\(.)/gs)) {
    if (plain)
      for (const byte of new TextEncoder().encode(plain)) bytes.push(byte);
    else bytes.push(octal ? parseInt(octal, 8) : escapes[escaped]);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(bytes),
    );
  } catch {
    return null;
  }
}

function unprefix(path, prefix) {
  return path == null || path === "/dev/null"
    ? null
    : path.startsWith(prefix)
      ? path.slice(2)
      : path;
}

function gitPair(input) {
  const quoted = input.match(/^"(?:[^"\\]|\\.)*"(?= )/)?.[0];
  if (quoted) return [gitPath(quoted), gitPath(input.slice(quoted.length + 1))];
  const separators = [...input.matchAll(/ (?=b\/|"b\/)/g)];
  for (const separator of separators) {
    const first = input.slice(0, separator.index),
      second = gitPath(input.slice(separator.index + 1));
    if (
      first.startsWith("a/") &&
      second?.startsWith("b/") &&
      first.slice(2) === second.slice(2)
    )
      return [first, second];
  }
  if (separators.length !== 1 || !input.startsWith("a/")) return [null, null];
  const i = separators[0].index;
  return [input.slice(0, i), gitPath(input.slice(i + 1))];
}

function rawChange(text, cwd) {
  let left = null,
    right = null,
    kind = "update",
    from,
    to;
  // A removed source line can itself begin with "--- ". Only interpret actual headers.
  for (const [line] of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const header = line.replace(/\r?\n$/, "");
    if (header.startsWith("@@")) {
      if (kind === "mode") kind = "update";
      break;
    }
    if (header === "GIT binary patch" || header.startsWith("Binary files ")) {
      if (kind === "update") kind = "binary";
      break;
    }
    if (header.startsWith("diff --git ")) {
      const [a, b] = gitPair(header.slice(11));
      left = unprefix(a, "a/");
      right = unprefix(b, "b/");
    } else if (header.startsWith("--- ")) {
      const path = gitPath(header.slice(4).split("\t", 1)[0]);
      left = unprefix(path, "a/");
      if (path === "/dev/null") kind = "add";
    } else if (header.startsWith("+++ ")) {
      const path = gitPath(header.slice(4).split("\t", 1)[0]);
      right = unprefix(path, "b/");
      if (path === "/dev/null") kind = "delete";
    } else if (header.startsWith("rename from "))
      from = gitPath(header.slice(12));
    else if (header.startsWith("rename to ")) to = gitPath(header.slice(10));
    else if (header.startsWith("new file mode ")) kind = "add";
    else if (header.startsWith("deleted file mode ")) kind = "delete";
    else if (header.startsWith("old mode ") || header.startsWith("new mode "))
      kind = "mode";
  }
  if (kind === "add") left = null;
  if (kind === "delete") right = null;
  const oldPath = normalizedPath(from ?? left, cwd),
    newPath = normalizedPath(to ?? right, cwd);
  if (oldPath && newPath && oldPath !== newPath) kind = "rename";
  return { oldPath, newPath, kind, text };
}

function rawBlocks(text) {
  if (!text) return [];
  const starts = [...text.matchAll(/^diff --git /gm)].map(
    (match) => match.index,
  );
  if (!starts.length) {
    // Without a git file header, use hunk counts to distinguish ---/+++ in file contents.
    let old = 0,
      added = 0,
      oldHeader = -1;
    for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
      const line = match[0];
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        old = Number(hunk[1] ?? 1);
        added = Number(hunk[2] ?? 1);
        oldHeader = -1;
      } else if (old > 0 || added > 0) {
        if (line[0] === "-" || line[0] === " ") old--;
        if (line[0] === "+" || line[0] === " ") added--;
      } else if (line.startsWith("--- ")) oldHeader = match.index;
      else {
        if (oldHeader >= 0 && line.startsWith("+++ ")) starts.push(oldHeader);
        oldHeader = -1;
      }
    }
  }
  if (!starts.length || starts[0] !== 0) starts.unshift(0);
  return starts.map((start, i) => text.slice(start, starts[i + 1]));
}

function itemChange(change, cwd, itemId) {
  const [source, destination] = fileChangePaths(change);
  const path = normalizedPath(source?.path, cwd);
  const move = normalizedPath(destination?.path, cwd);
  const kind = move ? "rename" : change.kind?.type || "update";
  return {
    itemId,
    appliedOrder: change.appliedOrder,
    oldPath: kind === "add" ? null : path,
    newPath: kind === "delete" ? null : move || path,
    kind,
    source,
    destination,
    canPreview: (destination ?? source)?.local,
    get text() {
      const text = fileChangeDiff(change);
      if (!text || (kind !== "add" && kind !== "delete")) return text;
      return text.replace(/[^\n]*\n|[^\n]+$/g, kind === "add" ? "+$&" : "-$&");
    },
  };
}

// Turn diff headers can use a bare path or prefix it with the executor's ID.
function qualifyAggregatePaths(raw, items, cwd) {
  if (!raw.length) return;
  const ends = items.flatMap(item => [item.source, item.destination]).filter(Boolean);
  if (!ends.some(end => end.owner)) return;
  const byName = new Map();
  const hasRemote = ends.some(end => end.owner && end.owner !== "local");
  for (const end of ends) {
    const path = normalizedPath(end.path, cwd);
    const names = [end.raw, end.path];
    if (end.owner && end.raw) {
      names.push(`${end.owner}/${end.raw}`);
      const relative = normalizedPath(end.raw, cwd);
      if (relative) names.push(`${end.owner}/${relative}`);
    }
    for (const name of names) {
      const normalized = normalizedPath(name, cwd);
      if (!normalized) continue;
      const key = pathKey(normalized, cwd);
      if (!byName.has(key)) byName.set(key, { path, local: end.local, owner: end.owner });
      else if (byName.get(key)?.path !== path) byName.set(key, null);
    }
  }
  for (const block of raw) {
    if (!block.oldPath && !block.newPath) continue;
    const old = block.oldPath && byName.get(pathKey(block.oldPath, cwd));
    const next = block.newPath && byName.get(pathKey(block.newPath, cwd));
    if ((block.oldPath && old === null) || (block.newPath && next === null) ||
        (old?.owner && next?.owner && old.owner !== next.owner)) {
      block.oldPath = block.newPath = null;
      continue;
    }
    if (old) block.oldPath = old.path;
    if (next) block.newPath = next.path;
    block.canPreview = (block.newPath ? next : old)?.local ?? !hasRemote;
  }
}

function tracesToSource(write, source, chain) {
  const pending = [write];
  const visited = new Set();
  while (pending.length) {
    const step = pending.pop();
    if (!step || chain.has(step) || visited.has(step)) continue;
    visited.add(step);
    if (step.change.kind === "rename" && step.from === source) return true;
    pending.push(step.before, step.within);
  }
  return false;
}

// Trace each aggregate destination through moves recorded by individual patch calls.
function coverAggregateRenames(raw, changesByItem, cwd) {
  if (!raw.length || !changesByItem.some(changes => changes.some(change => change.kind === "rename"))) return;
  const latest = new Map();
  for (const changes of changesByItem) {
    const writes = new Map();
    for (const change of changes) {
      const path = change.newPath || change.oldPath;
      if (!path) continue;
      const key = pathKey(path, cwd);
      // Multiple writes to one destination leave its final occupant unknown.
      writes.set(key, change.newPath && !writes.has(key) ? { change } : null);
    }
    // A single item's moves can be listed in path order.
    for (const [key, write] of writes) {
      if (!write?.change.oldPath) continue;
      const from = pathKey(write.change.oldPath, cwd);
      write.from = from;
      write.before = latest.get(from);
      if (from !== key) write.within = writes.get(from);
    }
    for (const change of changes)
      if (change.kind === "rename" && change.oldPath) latest.delete(pathKey(change.oldPath, cwd));
    for (const [key, write] of writes) latest.set(key, write);
  }
  const matches = [];
  for (const block of raw) {
    if (!block.newPath) continue;
    const source = block.kind === "rename" && block.oldPath ? pathKey(block.oldPath, cwd) : null;
    const steps = [];
    const seen = new Set();
    let matched = 0;
    let write = latest.get(pathKey(block.newPath, cwd));
    while (write && !seen.has(write)) {
      const { change } = write;
      seen.add(write);
      steps.push(write);
      if (change.kind === "rename" && (!source || write.from === source)) matched = steps.length;
      if (write.before && write.within) {
        if (!source) break;
        const prior = tracesToSource(write.before, source, seen);
        const within = tracesToSource(write.within, source, seen);
        if (prior === within) break;
        write = prior ? write.before : write.within;
      } else {
        write = write.before ?? write.within;
      }
    }
    if (matched) {
      const chain = source ? steps.slice(0, matched) : steps;
      for (const step of chain) step.claims = (step.claims ?? 0) + 1;
      matches.push([block, chain.reverse()]);
    }
  }
  const covered = new Set();
  for (const [block, steps] of matches) {
    // Only disjoint histories establish intermediate paths.
    if (steps.some((step) => step.claims > 1)) continue;
    const names = new Set();
    for (const { change } of steps) {
      if (change.oldPath) names.add(change.oldPath);
      if (change.newPath) names.add(change.newPath);
      covered.add(change);
    }
    names.delete(block.oldPath);
    names.delete(block.newPath);
    if (names.size) block.formerPaths = [...names];
  }
  return covered;
}

function keepFormerPaths(file, names) {
  if (names) file.formerPaths = [...new Set([...(file.formerPaths ?? []), ...names])];
}

export function sessionDiff(turns, cwd = "") {
  const files = [],
    other = [],
    current = new Map(),
    turnOrder = new Map(turns.map((turn, index) => [turn.id, index]));
  function record(change, turnId, sourceFile, priorFile) {
    const { oldPath, newPath, kind, itemId } = change;
    const path = newPath || oldPath;
    if (!path) {
      const text = change.text;
      if (text) other.push({ turnId, text, ...(itemId && { itemId }) });
      return;
    }
    const oldKey = oldPath && pathKey(oldPath, cwd),
      key = pathKey(path, cwd);
    // If an old name is reused after a rename it denotes another file. Both retain the alias.
    const initial = sourceFile === undefined ? current.get(oldKey || key) : sourceFile;
    let file = initial;
    const priorDestination = priorFile === undefined ? current.get(key) : priorFile;
    if (!file) {
      file = { path, aliases: [], patches: [] };
      files.push(file);
    }
    // A move can overwrite a previously edited destination. Keep one panel for that display path.
    if (kind === "rename" && priorDestination && priorDestination !== file) {
      for (const alias of priorDestination.aliases)
        if (!file.aliases.includes(alias)) file.aliases.push(alias);
      keepFormerPaths(file, priorDestination.formerPaths);
      for (const patch of priorDestination.patches) file.patches.push(patch);
      file.patches.sort(
        (a, b) => turnOrder.get(a.turnId) - turnOrder.get(b.turnId),
      );
      files.splice(files.indexOf(priorDestination), 1);
    }
    if (oldKey && oldKey !== key && current.get(oldKey) === initial) current.delete(oldKey);
    file.path = path;
    if (change.canPreview === false) file.canPreview = false;
    else delete file.canPreview;
    for (const alias of [oldPath, newPath])
      if (alias && !file.aliases.includes(alias)) file.aliases.push(alias);
    keepFormerPaths(file, change.formerPaths);
    let text;
    file.patches.push({
      turnId, kind, oldPath, newPath, ...(itemId && { itemId }),
      get text() {
        return text ??= change.text;
      },
    });
    current.set(key, file);
  }
  function recordItem(changes, turnId, ordered) {
    if (changes.length < 2 || !changes.some(c => c.kind === "rename")) {
      for (const c of changes) record(c, turnId);
      return;
    }
    if (ordered) {
      for (const c of changes.sort((a, b) => a.appliedOrder - b.appliedOrder)) record(c, turnId);
      return;
    }

    // Source-path order cannot tell whether a move consumed the preceding destination or another file.
    const sources = new Map();
    for (const c of changes) if (c.kind === "rename" && c.oldPath) {
      const key = pathKey(c.oldPath, cwd);
      sources.set(key, current.get(key) ?? null);
    }
    for (const c of changes) {
      if (c.kind === "rename" && c.oldPath && c.newPath)
        record(c, turnId, sources.get(pathKey(c.oldPath, cwd)), sources.has(pathKey(c.newPath, cwd)) ? null : undefined);
      else record(c, turnId);
    }
  }
  for (const turn of turns) {
    const raw = rawBlocks(turn.diff).map((block) => rawChange(block, cwd));
    const changesByItem = (turn.items || [])
      .filter(
        (item) =>
          item.type === "fileChange" &&
          item.status !== "failed" &&
          item.status !== "declined",
      )
      .map((item) =>
        (item.changes || []).map((change) => itemChange(change, cwd, item.id)),
      );
    const items = changesByItem.flat();
    qualifyAggregatePaths(raw, items, cwd);
    // Older producers sometimes stream a hunk without file headers. Attribute it only with unique evidence.
    if (
      items.length &&
      raw.length === 1 &&
      !raw[0].oldPath &&
      !raw[0].newPath &&
      /^@@ [-+]/.test(raw[0].text)
    ) {
      const first = items[0];
      if (
        items.every(
          (change) =>
            change.oldPath === first.oldPath &&
            change.newPath === first.newPath,
        )
      )
        Object.assign(raw[0], { oldPath: first.oldPath, newPath: first.newPath, kind: first.kind, canPreview: first.canPreview });
    }
    const renamedItems = coverAggregateRenames(raw, changesByItem, cwd);
    const covered = new Set(
      raw
        .flatMap(({ oldPath, newPath }) => [oldPath, newPath])
        .filter(Boolean)
        .map((path) => pathKey(path, cwd)),
    );
    for (const change of raw) record(change, turn.id);
    for (const changes of changesByItem) {
      const ordered = changes.every(c => Number.isInteger(c.appliedOrder) && c.appliedOrder >= 0 && c.appliedOrder < changes.length) &&
        new Set(changes.map(c => c.appliedOrder)).size === changes.length;
      const uncovered = raw.length ? changes.filter(change =>
        !renamedItems?.has(change) &&
        ![change.oldPath, change.newPath].some(path => path && covered.has(pathKey(path, cwd))),
      ) : changes;
      recordItem(uncovered, turn.id, ordered);
    }
  }
  return { files, other };
}

// Git supplies one snapshot with file headers. Unrecognized records retain their raw patch.
export const worktreeComparisons = Object.freeze({
  branch: "branch",
  working: "uncommitted",
  staged: "staged",
  unstaged: "unstaged and untracked",
});

export function worktreeDiff(text, root) {
  const files = [],
    other = [];
  for (const block of rawBlocks(text)) {
    const { oldPath, newPath, kind, text: raw } = rawChange(block, root);
    const path = newPath || oldPath;
    const patch = { text: raw, oldPath, newPath, kind };
    if (path)
      files.push({
        path,
        aliases: [...new Set([oldPath, newPath].filter(Boolean))],
        patches: [patch],
      });
    else other.push(patch);
  }
  return { files, other };
}

export const MAX_PATCH_LINES = 4000;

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
      mask.length > 4 * Math.ceil(MAX_PATCH_LINES / 24)
    )
      return null;
    const bits = atob(mask);
    if (bits.length > Math.ceil(MAX_PATCH_LINES / 8) ||
        !bits.charCodeAt(bits.length - 1) || btoa(bits) !== mask) return null;
    return { turn, path, digest, mask, bits };
  } catch {
    return null;
  }
}
