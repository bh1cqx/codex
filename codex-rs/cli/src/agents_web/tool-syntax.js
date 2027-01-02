// Limit both scanning and DOM allocation when a tool streams a large result.
const MAX_SOURCE = 32 * 1024;
const MAX_FILE_SOURCE = 128 * 1024;
const MAX_TOKENS = 1000;
const shellWords = new Set(
  "if then else elif fi for while until do done in case esac function select".split(
    " ",
  ),
);
const pythonWords = new Set(
  "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield".split(
    " ",
  ),
);
const sourceWords = new Set(
  "abstract alignas as async await break case catch chan char class const constexpr continue crate default defer delete do dyn else enum export extends extern false final finally fn for foreach from func function go goto if impl implements import in inline instanceof int interface let loop map match mod move mut namespace new nil none null nullptr of override package private protected pub public range ref return rune select self Self static string struct super switch synchronized this throw throws trait true try type typedef typeof union unsafe use using var virtual void where while yield".split(
    " ",
  ),
);
const codeLanguages = new Set([
  "rust",
  "javascript",
  "typescript",
  "c",
  "cpp",
  "java",
  "go",
  "css",
]);
const codeTokens =
  /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\r\n])*"?|'(?:\\[\s\S]|[^'\\\r\n])*'?|`(?:\\[\s\S]|[^`\\])*`?|\b(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?)\b|[A-Za-z_$][\w$]*/g;
const configTokens =
  /#[^\r\n]*|"(?:\\[^\r\n]|[^"\\\r\n])*"?|'[^'\r\n]*'?|\b[\w][\w.-]*/g;
const markupTokens =
  /<!--[\s\S]*?(?:-->|$)|<\/?[A-Za-z][\w:.-]*|"[^"\r\n]*"?|'[^'\r\n]*'?/g;
const configKeyEnd = /[ \t]*[:=]/y;

function* fileTokens(text, language) {
  if (language === "diff") {
    for (const m of text.matchAll(/^(?:@@[^\r\n]*|[+-][^\r\n]*)/gm))
      yield {
        start: m.index,
        end: m.index + m[0].length,
        kind:
          m[0][0] === "+" ? "string" : m[0][0] === "-" ? "deletion" : "keyword",
      };
    return;
  }
  const config = language === "yaml" || language === "toml";
  const pattern = config
    ? configTokens
    : language === "html"
      ? markupTokens
      : codeTokens;
  for (const match of text.matchAll(pattern)) {
    const word = match[0];
    const end = match.index + word.length;
    configKeyEnd.lastIndex = end;
    let kind;
    if (/^(?:#|\/\/|\/\*|<!--)/.test(word)) kind = "comment";
    else if (config && configKeyEnd.test(text)) kind = "key";
    else if (/^["'`]/.test(word)) kind = "string";
    else if (/^\d/.test(word)) kind = "number";
    else if (language === "html" || sourceWords.has(word)) kind = "keyword";
    else continue;
    yield { start: match.index, end, kind };
  }
}
const beforeCommand = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "!",
  "{",
]);
const separators = new Set(["\n", ";", "&", "&&", "|", "||", "("]);

const jsonTokens =
  /"(?:\\[\s\S]|[^"\\])*(?:"|$)|-?\b(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|\b(?:false|true|null)\b|[{}\[\],:]/g;
const jsonKeyEnd = /\s*:/y;
const pythonTokens =
  /#[^\r\n]*|"""(?:\\[\s\S]|(?!""")[^\\])*(?:"""|$)|'''(?:\\[\s\S]|(?!''')[^\\])*(?:'''|$)|"(?:\\[^\r\n]|[^"\\\r\n])*"?|'(?:\\[^\r\n]|[^'\\\r\n])*'?|\b(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?[\d_]+)?)|[A-Za-z_]\w*|[-+*\/%=<>!&|^~:@]+/g;
const shellTokens =
  /\\[\s\S]|'[^']*'?|"(?:\\[\s\S]|[^"\\])*"?|`(?:\\[\s\S]|[^`\\])*`?|\$\{[^}\r\n]*\}?|\$(?:[A-Za-z_]\w*|\d+|[@*#$?!-])|(?<![^\s;&|()<>])#[^\r\n]*|[A-Za-z0-9_./-]+|<<-|<<<|<<|>>|&&|\|\||[|&;<>()={}!\n]/g;
const simpleHeredoc =
  /^[ \t]*(?:\/[\w./-]+\/)?(python(?:[23](?:\.\d+)?)?|bash|sh|dash|zsh|cat)(?:[ \t]+-[-\w]*)*[ \t]*(<<-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))[ \t]*(?:#[^\r\n]*)?\r?(?:\n|$)/;

function* tokens(text, language, offset = 0) {
  const pattern = {
    json: jsonTokens,
    python: pythonTokens,
    shell: shellTokens,
  }[language];
  let commandPosition = true;
  for (const match of text.matchAll(pattern)) {
    const word = match[0];
    const start = match.index;
    const end = start + word.length;
    let kind;
    const command = language === "shell" && commandPosition;
    if (language === "shell") {
      commandPosition =
        separators.has(word) || (command && beforeCommand.has(word));
      // An escaped newline continues the same shell command.
      if (word === "\\\n") commandPosition = command;
      if (word === "\n") continue;
    }
    if (word[0] === "\\") continue;
    if (word[0] === "#") kind = "comment";
    else if (/^["'`]/.test(word)) {
      jsonKeyEnd.lastIndex = end;
      kind = language === "json" && jsonKeyEnd.test(text) ? "key" : "string";
    } else if (language === "shell" && /^[\w./-]+$/.test(word)) {
      if (command && shellWords.has(word)) kind = "keyword";
      else if (
        command &&
        /^([A-Za-z_]|(?:\.{0,2}\/))/.test(word) &&
        (!start || /[\s;&|({]/.test(text[start - 1])) &&
        (end === text.length ||
          /[\s;&|()<>]/.test(text[end]) ||
          text.startsWith("\\\n", end))
      )
        kind = "command";
      else if (/^\d+$/.test(word)) kind = "number";
      else continue;
    } else if (/^-?\d/.test(word)) kind = "number";
    else if (word[0] === "$") kind = "variable";
    else if (/^[A-Za-z_]/.test(word)) {
      if (language === "python" && !pythonWords.has(word)) continue;
      kind = "keyword";
    } else kind = "operator";
    yield { start: offset + start, end: offset + end, kind };
  }
}

// A native command may be presented as /bin/bash -lc followed by one quoted script.
// Preserve the spelling of each character in the displayed argv, including its quotes and escapes.
function unwrapShell(source) {
  const command =
    /^(?:\/[\w./-]+\/)?(?:sh|bash|dash|zsh)[ \t]+-(?:lc|cl|c)[ \t]+(?=["'])/.exec(
      source,
    );
  if (!command) return null;
  const offsets = [];
  let script = "",
    quote = "",
    pos = command[0].length;
  while (pos < source.length) {
    const ch = source[pos++];
    if (ch === quote) quote = "";
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
    else {
      if (!quote && /[\s;&|()<>$`]/.test(ch)) return null;
      if (
        ch === "\\" &&
        quote !== "'" &&
        (!quote || /[\\$"`\n]/.test(source[pos] || ""))
      ) {
        if (pos === source.length) return null;
        if (source[pos] === "\n") {
          pos++;
          continue;
        }
        offsets.push(pos);
        script += source[pos++];
      } else {
        if (quote === '"' && /[$`]/.test(ch)) return null;
        offsets.push(pos - 1);
        script += ch;
      }
    }
  }
  return quote
    ? null
    : { script, offsets, commandEnd: command[0].search(/[ \t]/) };
}

function* shellScript(text) {
  let pending,
    start = 0;
  const lines = /[^\n]*\n|[^\n]+$/g;
  for (const line of text.matchAll(lines)) {
    if (pending) {
      const bodyLine = line[0].replace(/\r?\n$/, "");
      if (
        (pending.strip ? bodyLine.replace(/^\t+/, "") : bodyLine) !==
        pending.delimiter
      )
        continue;
      if (pending.language)
        yield* tokens(text.slice(start, line.index), pending.language, start);
      yield {
        start: line.index,
        end: line.index + bodyLine.length,
        kind: "string",
      };
      pending = null;
      start = line.index + line[0].length;
    } else if (line[0].includes("<<")) {
      const header = simpleHeredoc.exec(line[0]);
      if (!header) continue;
      const after = line.index + line[0].length;
      yield* tokens(text.slice(start, after), "shell", start);
      pending = {
        language:
          header[1] === "cat"
            ? null
            : header[1].startsWith("python")
              ? "python"
              : "shell",
        strip: header[2] === "<<-",
        delimiter: header[3] ?? header[4] ?? header[5],
      };
      start = after;
    }
  }
  if (!pending || pending.language) {
    yield* tokens(text.slice(start), pending?.language ?? "shell", start);
  }
}

function* sourceTokens(source, language) {
  if (language !== "shell") {
    yield* tokens(source, language);
    return;
  }
  const wrapped = unwrapShell(source);
  if (!wrapped) {
    yield* shellScript(source);
    return;
  }
  yield { start: 0, end: wrapped.commandEnd, kind: "command" };
  for (const token of shellScript(wrapped.script)) {
    yield {
      start: wrapped.offsets[token.start],
      end: wrapped.offsets[token.end - 1] + 1,
      kind: token.kind,
    };
  }
}

function retainText(node, value) {
  if (node?.nodeType !== 3 || !value.startsWith(node.data)) return false;
  if (value.length > node.length) node.appendData(value.slice(node.length));
  return true;
}

export function highlightFencedCode(pre, source, language, previous, added) {
  if (source.length <= MAX_SOURCE) {
    delete pre.plainTail;
    return highlightToolText(pre, source, language);
  }
  const tail = pre.plainTail;
  if (tail && added !== undefined) {
    tail.appendData(added);
    return;
  }
  // Keep a complete code point at the boundary between colored and plain text.
  const end = source.codePointAt(MAX_SOURCE - 1) > 0xffff ? MAX_SOURCE - 1 : MAX_SOURCE;
  const prefix = source.slice(0, end);
  if (tail && previous && previous.length - tail.length === end && previous.startsWith(prefix)) {
    const rest = source.slice(end);
    if (!retainText(tail, rest)) {
      if (tail.data.startsWith(rest)) tail.deleteData(rest.length, tail.length - rest.length);
      else tail.data = rest;
    }
    return;
  }
  highlightToolText(pre, prefix, language);
  pre.plainTail = pre.ownerDocument.createTextNode(source.slice(end));
  pre.append(pre.plainTail);
}

export function highlightToolText(
  pre,
  source,
  language,
  { filePreview = false } = {},
) {
  const extra =
    codeLanguages.has(language) ||
    ["yaml", "toml", "html", "diff"].includes(language);
  const syntax = extra
    ? language
    : {
        bash: "shell",
        dash: "shell",
        sh: "shell",
        shell: "shell",
        zsh: "shell",
        python: "python",
        python3: "python",
        py: "python",
        json: "json",
      }[language];
  if (
    (!extra && !["shell", "python", "json"].includes(syntax)) ||
    source.length > (filePreview ? MAX_FILE_SOURCE : MAX_SOURCE)
  ) {
    if (!pre.firstChild || pre.firstChild.nextSibling || !retainText(pre.firstChild, source))
      pre.textContent = source;
    return;
  }
  const doc = pre.ownerDocument;
  const fragment = doc.createDocumentFragment();
  let current = pre.firstChild;
  function append(value, kind) {
    const cls = kind && `tool-token-${kind}`;
    const text = cls ? current?.className === cls && current.firstChild : current;
    if (!fragment.firstChild && retainText(text, value)) {
      current = current.nextSibling;
    } else if (cls) {
      const node = doc.createElement("span");
      node.className = cls;
      node.textContent = value;
      fragment.append(node);
    } else fragment.append(value);
  }
  let start = 0,
    count = 0;
  for (const token of extra
    ? fileTokens(source, syntax)
    : sourceTokens(source, syntax)) {
    if (++count > MAX_TOKENS) break;
    if (start < token.start) append(source.slice(start, token.start));
    append(source.slice(token.start, token.end), token.kind);
    start = token.end;
  }
  if (start < source.length) append(source.slice(start));
  if (!pre.firstChild) pre.replaceChildren(fragment);
  else {
    while (current) {
      const next = current.nextSibling;
      current.remove();
      current = next;
    }
    if (fragment.firstChild) pre.append(fragment);
  }
}
