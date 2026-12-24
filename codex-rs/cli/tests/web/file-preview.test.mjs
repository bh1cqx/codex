import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  parseFilePosition,
  previewFormattedJson,
  previewColumnSpan,
  previewDelimitedTable,
  previewLanguage,
  previewParent,
  validTextPage,
  verifiedPreviewLineSpan,
} from "../../src/agents_web/file-preview.js";
import { parseTableCell, previewLineHash, previewLineSpan, validTextPageCursor } from "../../src/agents_web/file-content.js";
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

test("formatting JSON preserves member order, duplicates and token spellings", () => {
  const raw = String.raw`{"2":900719925474099312345,"1":1.200e+400,"2":-0,"s":"\\u0061,{[]}:\" x","empty":[{},[]]}`;
  const expected = String.raw`{
  "2": 900719925474099312345,
  "1": 1.200e+400,
  "2": -0,
  "s": "\\u0061,{[]}:\" x",
  "empty": [
    {},
    []
  ]
}`;
  assert.deepEqual(previewFormattedJson(raw, false), { text: expected, partial: false });
  assert.equal(previewFormattedJson('"  one  two  "', false).text, '"  one  two  "');
  assert.equal(previewFormattedJson("true", false).text, "true");
  assert.equal(previewFormattedJson("[false,]", false).error, "Invalid JSON.");
  assert.ok(previewFormattedJson("[".repeat(2000) + "]".repeat(2000), false).error);
});

test("text page cursors keep exact byte offsets and progress within file bounds", () => {
  const start = "9007199254740993", end = "9007199254741993";
  const page = { start, end, previous: `before:${start}`, next: `after:${end}` };
  const data = { kind: "text", size: Number(end) + 2048, truncated: true, textPage: page,
    textPreviewPosition: "window", startsMidLine: false, endsMidLine: true };
  assert(validTextPageCursor("after:18446744073709551615"));
  for (const cursor of [null, "after:01", "after:18446744073709551616", "before:-1", "after:1\n"])
    assert.equal(validTextPageCursor(cursor), false);
  assert(validTextPage(data, `after:${start}`));
  assert(validTextPage(data, `before:${end}`));
  assert(validTextPage({ ...data, textPage: { ...page, total: String(data.size) } }, `after:${start}`));
  for (const total of [data.size, "09007199254740993", "18446744073709551616", "5"])
    assert(!validTextPage({ ...data, textPage: { ...page, total } }, `after:${start}`));
  assert(!validTextPage(data, page.next));
  assert(!validTextPage(data, page.previous));
  assert(!validTextPage(data, "after:12"));
  assert(!validTextPage({ ...data, textPreviewBytes: 20 }, `after:${start}`));
  assert(!validTextPage({ ...data, endsMidLine: undefined }, `after:${start}`));
  assert(!validTextPage({ ...data, textPage: { ...page, previous: null } }, `after:${start}`));
  assert(!validTextPage({ ...data, textPage: undefined }, `after:${start}`));
  const empty = { ...data, size: 8, endsMidLine: false,
    textPage: { start: "8", end: "8", previous: "before:8", next: null } };
  assert(validTextPage(empty, "after:20"));
  assert(!validTextPage({ ...empty, size: 5 }, "after:20"));
  const rounded = { ...data, size: Number(end), textPage: { ...page, total: end } };
  assert(!validTextPage(rounded, `after:${start}`));
  const last = { ...page, total: String(BigInt(end) - 1n), next: null };
  assert(!validTextPage({ ...rounded, textPage: last }, `after:${start}`));
});

test("file positions convert bytes and decimal percentages to exact bounded cursors", () => {
  const total = "18446744073709551615";
  const data = { size: Number(total), textPage: { total, next: "after:4096" } };
  const after = n => ({ textPage: `after:${n}` });
  const end = { previewPosition: "end" };
  for (const [value, position] of [
    ["1", after(0)], [" 0002 ", after(1)], ["0%", after(0)], ["100.00%", end],
    ["0.00000000000000001%", after(1)], [" 50% ", after("9223372036854775807")],
    ["12.5%", after("2305843009213693951")], [".5%", after("92233720368547758")],
    ["9007199254740993", after("9007199254740992")],
    ["18446744073709551614", after("18446744073709551613")], [total, end],
  ]) assert.deepEqual(parseFilePosition(value, data), position, value);
  for (const value of ["", "0", "-1", "+1", "1.5", "%", "1e2%", "100.001%", "101%", "18446744073709551616"])
    assert(parseFilePosition(value, data).error, value);
  const previousHost = { size: 103, textPage: { end: "10", next: "after:10" } };
  assert.deepEqual(parseFilePosition("50%", previousHost), after(51));
  assert(parseFilePosition("104", previousHost).error);
  const rounded = { size: Number(total), textPage: { end: "20", next: "after:20" } };
  assert(parseFilePosition("50%", rounded).error);
  assert.deepEqual(parseFilePosition("100%", rounded), end);
  assert.deepEqual(parseFilePosition(total, rounded), after("18446744073709551614"));
  assert.deepEqual(parseFilePosition("50%", { ...rounded, textPage: { end: total, next: null } }), after("9223372036854775807"));
});

test("middle JSON Lines sections omit only cut records on either edge", () => {
  const format = (value, first, last) => previewFormattedJson(value, true, true, first, last);
  assert.deepEqual(format('cut\n{}\r\n[]\ncu', true, true), { text: "{}\n\n[]", partial: true });
  assert.deepEqual(format('cut\n{}', true, false), { text: "{}", partial: true });
  assert.deepEqual(format('{}\ncut', false, true), { text: "{}", partial: true });
  assert.deepEqual(format('{}', false, false), { text: "{}", partial: false });
  assert.deepEqual(format('cut', true, true), { text: "", partial: true });
  assert.equal(format('cut\nbroken\ncut', true, true).error, "Invalid JSON record in this section.");
});

test("formatting JSON Lines keeps complete records and reports physical error lines", () => {
  const prefix = '{"a":1}\r\n\nfalse\n';
  assert.deepEqual(previewFormattedJson(prefix + '{"cut"', true, true),
    { text: '{\n  "a": 1\n}\n\nfalse', partial: true });
  assert.deepEqual(previewFormattedJson(prefix + '[]', true, false),
    { text: '{\n  "a": 1\n}\n\nfalse\n\n[]', partial: false });
  assert.equal(previewFormattedJson(prefix + "oops\n", true).error, "Invalid JSON on line 4.");
  assert.ok(previewFormattedJson('{"a":1}', false, true).error);
});

test("formatted record ends map to complete original JSON Lines with their whitespace and terminators", () => {
  const text = 'cut"}\r\n\r\n  {"coast":"北","coast":-0} \r\n\tfalse\n\t\r\n"coast"';
  const records = [];
  const formatted = previewFormattedJson(text, true, true, true, false, records);
  assert.deepEqual(records.map(({ sourceStart, sourceEnd }) => text.slice(sourceStart, sourceEnd)),
    ['  {"coast":"北","coast":-0} \r\n', '\tfalse\n', '"coast"']);
  assert.deepEqual(records.map(({ start, end }) => formatted.text.slice(start, end)), [
    '{\n  "coast": "北",\n  "coast": -0\n}', "false", '"coast"',
  ]);
  assert.equal(records.at(-1).end, formatted.text.length);
});

test("JSON Lines endings keep complete records through EOF and omit a cut first record", () => {
  const tail = (text, startsMidLine) => previewFormattedJson(text, true, true, startsMidLine);
  assert.deepEqual(tail('part"}\r\nfalse\n[]', true), { text: "false\n\n[]", partial: true });
  assert.deepEqual(tail('true\n[]', false), { text: "true\n\n[]", partial: false });
  assert.deepEqual(tail('false', true), { text: "", partial: true });
  assert.equal(tail("cut\ninvalid", true).error, "Invalid JSON record in this file ending.");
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

test("source columns count Unicode code points including tabs, with an inclusive end", () => {
  const text = "\nA🙂e\u0301Z\r\n\tX\rY\n";
  function selected(line, column, endLine, endColumn) {
    const span = previewLineSpan(text, line, endLine);
    const exact = previewColumnSpan(text, span, { line, column, endLine, endColumn });
    return exact && text.slice(exact.start, exact.end);
  }
  assert.equal(selected(2, 2), "🙂");
  assert.equal(selected(2, 3, 2, 4), "e\u0301");
  assert.equal(selected(2, 6), "");
  assert.equal(selected(2, 7), null);
  assert.equal(selected(2, 4, 2, 3), null);
  assert.equal(selected(2, 4, 3, 1), "\u0301Z\r\n\t");
  assert.equal(selected(2, 1, 3, 7), null);
  assert.equal(selected(2, 1, 7), null);
  assert.equal(selected(3, 3), "\r");
  assert.equal(selected(3, 2, 3), "X\rY");
  assert.equal(selected(3, undefined, 3, 2), "\tX");
  assert.equal(selected(1, 1, 1, 1), "");
  assert.equal(selected(4, 1), "");
  assert.equal(previewColumnSpan("cut", previewLineSpan("cut", 1), { line: 1, column: 4 }, true), null);
});

test("diff selections hash the exact Unicode line bodies joined by LF", async () => {
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  const literal = "β 🚲 \n\ninterior\rCR";
  assert.equal(await previewLineHash(literal), digest(literal));
  const file = {
    kind: "text",
    text: "before\r\nβ 🚲 \r\n\r\ninterior\rCR\r\nafter",
  };
  const target = { line: 2, endLine: 4, lineHash: digest(literal) };
  assert.equal(await verifiedPreviewLineSpan({ ...file, truncated: true, textPreviewPosition: "end" }, target), null);
  assert.equal(await verifiedPreviewLineSpan({ ...file, textPreviewPosition: "unrecognized" }, target), null);
  assert.deepEqual(
    await verifiedPreviewLineSpan(file, target),
    previewLineSpan(file.text, 2, 4),
  );
  assert.equal(
    await verifiedPreviewLineSpan(file, {
      ...target,
      lineHash: digest(literal + "\n"),
    }),
    null,
  );
  const eof = { kind: "text", text: "last\r" };
  assert.deepEqual(
    await verifiedPreviewLineSpan(eof, { line: 1, lineHash: digest("last\r") }),
    previewLineSpan(eof.text, 1),
  );
  const blank = { kind: "text", text: "\n\n" };
  assert.deepEqual(
    await verifiedPreviewLineSpan(blank, {
      line: 1,
      endLine: 2,
      lineHash: digest("\n"),
    }),
    previewLineSpan(blank.text, 1, 2),
  );
  assert.equal(
    await verifiedPreviewLineSpan(blank, { line: 3, lineHash: digest("") }),
    null,
  );
});

test("a diff target must fit completely in the returned file prefix", async () => {
  const file = { kind: "text", text: "one\ntwo", truncated: true };
  const lineHash = await previewLineHash("two");
  assert.equal(
    await verifiedPreviewLineSpan(file, { line: 2, lineHash }),
    null,
  );
  assert.deepEqual(
    await verifiedPreviewLineSpan(
      { ...file, text: file.text + "\n" },
      { line: 2, lineHash },
    ),
    { start: 4, end: 7, endLine: 2 },
  );
  assert.deepEqual(
    await verifiedPreviewLineSpan(
      { ...file, truncated: false },
      { line: 2, lineHash },
    ),
    { start: 4, end: 7, endLine: 2 },
  );
  assert.equal(
    await verifiedPreviewLineSpan(file, {
      line: 1,
      endLine: 3,
      lineHash: await previewLineHash("one\ntwo"),
    }),
    null,
  );
  assert.equal(
    await verifiedPreviewLineSpan({ kind: "binary" }, { line: 2, lineHash }),
    null,
  );
  assert.equal(
    await verifiedPreviewLineSpan(file, { line: 2, lineHash: "invalid" }),
    null,
  );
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

test("table cell references use spreadsheet columns and positive, exact row numbers", () => {
  for (const [input, cell, row, column] of [
    ["A1", "A1", 1, 1], ["z999", "Z999", 999, 26], ["  aa12 ", "AA12", 12, 27],
    ["AZ1", "AZ1", 1, 52], ["ba2", "BA2", 2, 53],
    ["BKTXHSOGHKKE9007199254740991", "BKTXHSOGHKKE9007199254740991", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  ]) assert.deepEqual(parseTableCell(input), { cell, row, column });
  for (const input of [null, 1, "", "A", "1", "A0", "A01", "A 1", "A-1", "1A", "$B$2", "K1",
    "A1.2", "A9007199254740992", "BKTXHSOGHKKF1"]) assert.equal(parseTableCell(input), undefined);
});

test("delimited records preserve field contents, empty fields and row widths", () => {
  assert.deepEqual(previewDelimitedTable('a,b,\r\n"x,y","line 1\r\nline 2","say ""yes"""\nshort\n,,\r\n', ",").rows,
    [["a", "b", ""], ["x,y", "line 1\r\nline 2", 'say "yes"'], ["short"], ["", "", ""]]);
  assert.deepEqual(previewDelimitedTable('Mañana\t"東\t京"\t', "\t").rows, [["Mañana", "東\t京", ""]]);
  assert.deepEqual(previewDelimitedTable("\n\r\r\n", ",").rows, [[""], [""], [""]]);
  assert.deepEqual(previewDelimitedTable("", ","), { rows: [], rowOffsets: [0], partial: false });
  assert.deepEqual(previewDelimitedTable('  x  ,001,=1+2,</td>', ",").rows, [["  x  ", "001", "=1+2", "</td>"]]);
});

test("a truncated table exposes only records with a known ending", () => {
  const rows = [["one", "two"]];
  for (const tail of ["partial", "field,", '"complete field"', '"incomplete\nquote', '"cut ""'])
    assert.deepEqual(previewDelimitedTable("one,two\r\n" + tail, ",", true), { rows, rowOffsets: [0, 9], partial: true });
  for (const ending of ["\r", "\n", "\r\n"])
    assert.deepEqual(previewDelimitedTable("one,two" + ending, ",", true), { rows, rowOffsets: [0, 7 + ending.length], partial: false });
  assert.deepEqual(previewDelimitedTable("one,two", ",", true), { rows: [], rowOffsets: [0], partial: true });
  assert.deepEqual(previewDelimitedTable('"final"', ",").rows, [["final"]]);
});

test("invalid quoting and delimiter-heavy previews fall back to Source", () => {
  for (const text of ['"unterminated', 'before"after', '"closed"trailing'])
    assert.ok(previewDelimitedTable(text, ",").error);
  assert.ok(previewDelimitedTable(",".repeat(131072), ",", true).error);
});

test("the table field limit keeps complete records, including trailing empty fields", () => {
  for (const delimiter of [",", "\t"]) {
    const record = delimiter.repeat(9999);
    for (const ending of ["", "\r\n"]) {
      const table = previewDelimitedTable(record + ending, delimiter);
      assert.equal(table.rows.length, 1);
      assert.equal(table.rows[0].length, 10000);
      assert.ok(!table.limited);
    }
    for (const [ending, truncated] of [["\r\nnext", false], ["\r\n", true]]) {
      const table = previewDelimitedTable(record + ending, delimiter, truncated);
      assert.equal(table.limited, true);
      assert.equal(table.rows.length, 1);
      assert.equal(table.rows[0].length, 10000);
    }
    assert.ok(previewDelimitedTable(record + delimiter, delimiter).error);

    const prefix = `"first\r\nrecord"${delimiter}01\r\n`;
    for (const truncated of [false, true]) {
      assert.deepEqual(previewDelimitedTable(prefix + delimiter.repeat(9998), delimiter, truncated), {
        rows: [["first\r\nrecord", "01"]], rowOffsets: [0, prefix.length], limited: true,
      });
    }
  }
});
