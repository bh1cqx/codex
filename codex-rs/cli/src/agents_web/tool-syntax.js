// Limit both scanning and DOM allocation when a tool streams a large result.
const MAX_SOURCE = 32 * 1024;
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
      kind =
        language === "json" && /^\s*:/.test(text.slice(end)) ? "key" : "string";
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

export function highlightToolText(pre, source, language) {
  const syntax = {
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
    !["shell", "python", "json"].includes(syntax) ||
    source.length > MAX_SOURCE
  ) {
    pre.textContent = source;
    return;
  }
  const doc = pre.ownerDocument;
  const fragment = doc.createDocumentFragment();
  let start = 0,
    count = 0;
  for (const token of sourceTokens(source, syntax)) {
    if (++count > MAX_TOKENS) break;
    if (start < token.start) fragment.append(source.slice(start, token.start));
    const node = doc.createElement("span");
    node.className = `tool-token-${token.kind}`;
    node.textContent = source.slice(token.start, token.end);
    fragment.append(node);
    start = token.end;
  }
  if (start < source.length) fragment.append(source.slice(start));
  pre.replaceChildren(fragment);
}
