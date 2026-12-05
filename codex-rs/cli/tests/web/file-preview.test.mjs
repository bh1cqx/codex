import assert from "node:assert/strict";
import test from "node:test";
import {
  previewLanguage,
  previewLineSpan,
  previewParent,
} from "../../src/agents_web/file-preview.js";
import { highlightToolText } from "../../src/agents_web/tool-syntax.js";

test("workspace parents and file labels use the supplied lexical path", () => {
  assert.equal(previewParent("/"), null);
  assert.equal(previewParent("relative.md"), null);
  assert.equal(previewParent("/readme"), "/");
  assert.equal(previewParent("/sample/design notes/"), "/sample");
  assert.equal(previewParent("C:\\sample\\folder\\"), "C:/sample");
  assert.equal(previewParent("D:/notes.md"), "D:/");
  assert.equal(previewParent("C:/"), null);
  assert.equal(previewParent("/sample/name\\with\\backslash"), "/sample");
  assert.equal(previewLanguage("README.MD")[1], "markdown");
  assert.equal(previewLanguage("source.TSX")[1], "typescript");
  assert.equal(previewLanguage("a.constructor")[1], "");
  assert.equal(previewLanguage("drawing.svg")[1], "html");
});

test("source locations retain surrounding blank lines, CRLF and final newline", () => {
  assert.deepEqual(previewLineSpan("a\r\n\r\nlast", 1, 2), {
    start: 0,
    end: 4,
    endLine: 2,
  });
  assert.deepEqual(previewLineSpan("a\n\n", 2), {
    start: 2,
    end: 2,
    endLine: 2,
  });
  assert.deepEqual(previewLineSpan("a\n", 2), { start: 2, end: 2, endLine: 2 });
  assert.deepEqual(previewLineSpan("tail", 1, 5000000), {
    start: 0,
    end: 4,
    endLine: 1,
  });
  assert.equal(previewLineSpan("a", 3), null);
  assert.equal(previewLineSpan("", 0), null);
});

test("program, config and markup highlighting always preserves the original text", () => {
  for (const [language, text, role] of [
    ["rust", 'pub fn text() { "safe" }\n', "keyword"],
    ["typescript", 'const x = "<a>"; // a comment\n', "comment"],
    ["html", '<svg onload="literal"><!-- comment --></svg>', "keyword"],
    ["yaml", 'sample: "report"\n', "key"],
    ["toml", 'workspace = "sample"\r\n', "key"],
    ["python", "def next():\n    return 2\n", "keyword"],
    ["diff", "@@ -1 +1 @@\n-old\n+new\n", "deletion"],
    ["javascript", `const data = 2;\n${" ".repeat(35000)}`, "keyword"],
  ]) {
    const nodes = [];
    const code = {
      ownerDocument: {
        createElement(tag) {
          assert.equal(tag, "span");
          return {};
        },
        createDocumentFragment() {
          return {
            append(value) {
              nodes.push(value);
            },
          };
        },
      },
      replaceChildren() {},
      set textContent(value) {
        nodes.push(value);
      },
    };
    highlightToolText(code, text, language, { filePreview: true });
    assert.equal(
      nodes.map((n) => (typeof n === "string" ? n : n.textContent)).join(""),
      text,
    );
    assert(
      nodes.some((n) => n.className === `tool-token-${role}`),
      language,
    );
  }
});
