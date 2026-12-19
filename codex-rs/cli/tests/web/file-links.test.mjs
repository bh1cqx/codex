import assert from "node:assert/strict";
import test from "node:test";
import {
  proseFileRanges,
  imageFilePath,
  resolveLocalLink,
  terminalFileAt, terminalFileReference,
  terminalReportedDirectory,
} from "../../src/agents_web/diff.js";

test("assistant links resolve in the message's captured file environment", () => {
  const fileEnvironment = { environmentId: "local", cwd: "/when-written", workspaceRoots: ["/root"] };
  const remote = { ...fileEnvironment, environmentId: "build" };
  assert.deepEqual(resolveLocalLink("src/a.rs", "/now", { fileEnvironment }), { path: "/when-written/src/a.rs" });
  assert.equal(resolveLocalLink("src/a.rs", "/now", { fileEnvironment: { ...fileEnvironment, cwd: null } }), null);
  assert.equal(resolveLocalLink("/when-written/src/a.rs", "/now", { fileEnvironment: remote }), null);
  assert.deepEqual([...proseFileRanges("src/a.rs:1-2", "/now", remote)], []);
  assert.deepEqual([...proseFileRanges("src/a.rs:1-2", "/now", fileEnvironment)][0].target,
    { path: "/when-written/src/a.rs", line: 1, endLine: 2 });
  assert.deepEqual(resolveLocalLink("src/a.rs", "/now"), { path: "/now/src/a.rs" });
});

test("image paths retain their owner and display-only spellings never open a local file", () => {
  const recorded = imageFilePath({ type: "imageView", path: "/work/photo", pathUri: "env://build/work/photo" });
  assert.equal(recorded.path, "env://build/work/photo");
  assert.equal(recorded.local, false);
  assert.equal(resolveLocalLink(recorded.path, "/repo", { literal: true }), null);
  const generated = imageFilePath({ type: "imageGeneration", savedPathUri: "env://local/work/a%20b%23c.png" });
  assert.equal(generated.path, "/work/a b#c.png");
  assert.equal(generated.local, true);
  const display = imageFilePath({ type: "imageGeneration", savedPathDisplay: "D:/images/a.png" });
  assert.deepEqual(display, { path: "D:/images/a.png", local: false });
  assert.equal(imageFilePath({ type: "imageView", path: "/legacy" }).local, true);
  assert.equal(imageFilePath({ type: "imageView", path: "[remote] notes.png" }).local, false);
  assert.deepEqual(resolveLocalLink("env://LOCAL/C:/COM1/log.txt", null), { path: "C:/COM1/log.txt" });
  assert.deepEqual(resolveLocalLink("env://local/C:/NUL/report.txt", null), { path: "C:/NUL/report.txt" });
  for (const uri of ["env://local//server/share", "env://local/a%2Fb", "env://local/a%FF", "env://local/C:/NUL.txt",
    "env://local/C:/CONIN$", "env://local/C:/CONOUT$.txt", "env://local/C:/NUL%20.txt", "env://local/C|/a"])
    assert.equal(resolveLocalLink(uri, "/repo", { literal: true }), null);
});

test("a terminal click resolves the local reference under that cell", () => {
  const line = '界 first.rs:2 next ("/project/a file.rs":6-8) and src/final.rs:7: warning';
  for (const [word, path, number] of [["first", "first.rs", 2], ["file.rs", "/project/a file.rs", 6], ["final", "src/final.rs", 7]]) {
    const link = terminalFileAt(line, line.indexOf(word));
    assert.equal(link.target.path, path);
    assert.equal(link.target.line, number);
    assert.equal(line.slice(link.start, link.start + link.text.length), link.text);
  }
  assert.deepEqual(terminalFileAt(line, line.indexOf("a file") + 1).target, { path: "/project/a file.rs", line: 6, endLine: 8 });
  assert.deepEqual(terminalFileAt("at (src/tool.rs:4);", 6).target, { path: "src/tool.rs", line: 4 });
  assert.equal(terminalFileAt("/project/log1,", 2).target.path, "/project/log1,");
  for (const word of ["next", "(", ")", "and", " warning"]) assert.equal(terminalFileAt(line, line.indexOf(word)), null);
  for (const invalid of ["https://example.invalid/src/a.rs:4", "127.0.0.1:8070", "user@example.invalid", "10:40", "./a.rs:0"])
    assert.equal(terminalFileAt(invalid, 2), null);
});

test("terminal references keep literal filenames and resolve compiler and stack locations", () => {
  for (const [input, path, range = {}] of [
    ["/work tree/log%20name#part.rs:12:5", "/work tree/log%20name#part.rs", { line: 12, column: 5 }],
    ['"src/my file.rs":11–14', "src/my file.rs", { line: 11, endLine: 14 }],
    ["--> src/main.rs:8:3", "src/main.rs", { line: 8, column: 3 }],
    ["src/main.rs:8:3: error: missing item", "src/main.rs", { line: 8, column: 3 }],
    [String.raw`at load (C:\work tree\src\a.ts:24:8)`, String.raw`C:\work tree\src\a.ts`, { line: 24, column: 8 }],
    ["file:///C:/my%20file.js#L3C2-L5C8", "C:/my file.js", { line: 3, column: 2, endLine: 5, endColumn: 8 }],
    ["Makefile:9", "Makefile", { line: 9 }], ["./127.0.0.1:2", "./127.0.0.1", { line: 2 }],
    [".gitignore", ".gitignore"], ["a%20b.txt", "a%20b.txt"],
  ]) assert.deepEqual(terminalFileReference(input), { path, ...range }, input);
  for (const input of ["output ready", "a.rs:2\nb.rs:3", "a.rs:2 b.rs:3", "file://remote/a.rs",
    "https://example.invalid/a.rs:12", "https:42", "//host/share/a", String.raw`\\host\a.js`, "cat /tmp/a.js",
    "a.rs:0", "a.rs:11-2", "a.rs:6:8-6:2", "a.rs:1:2:3", "/tmp/a\x00b",
    "file:///tmp/a%0Ab", "file:///tmp/a%2fb", "user@host:path.js", "127.0.0.1:8080", "localhost:3000", "[::1]:443",
    "person@example.invalid", "12:30:59"]) assert.equal(terminalFileReference(input), null, input);
});

test("terminal directory reports decode local file URIs", () => {
  assert.equal(terminalReportedDirectory("file:///"), "/");
  assert.equal(terminalReportedDirectory("file://localhost/"), "/");
  assert.equal(terminalReportedDirectory("file:///work/a%20folder"), "/work/a folder");
  assert.equal(terminalReportedDirectory("file://localhost/C:/Project/"), "C:/Project");
  assert.equal(terminalReportedDirectory("file://build-host/work/a", "Build-Host."), "/work/a");
  assert.equal(terminalReportedDirectory("file://unrelated/work/a", "build-host"), null);
  for (const value of ["/work/folder", "file://", "file://localhost", "file://other/work/folder", "file:///a%2fb", "file:///a%00b", "file:///a#b", "file:///a?b"])
    assert.equal(terminalReportedDirectory(value), null, value);
});

test("whole prose tokens preserve balanced path characters, Windows drives and range coordinates", () => {
  const cases = [
    [
      "(pkg/[id]/(auth)/route.js:3–6).",
      "pkg/[id]/(auth)/route.js:3–6",
      "/repo/pkg/[id]/(auth)/route.js",
      3,
      6,
    ],
    [
      "See (((group)/page.ts:1-2)).",
      "(group)/page.ts:1-2",
      "/repo/(group)/page.ts",
      1,
      2,
    ],
    [
      "[id]/route.rs#L42C5-L44C10;",
      "[id]/route.rs#L42C5-L44C10",
      "/repo/[id]/route.rs",
      42, 44, 5, 10,
    ],
    [
      String.raw`"C:\work\logs\main.rs:5:2-7:9".`,
      String.raw`C:\work\logs\main.rs:5:2-7:9`,
      "C:/work/logs/main.rs",
      5, 7, 2, 9,
    ],
    ["C:/work/io.c:4-4", "C:/work/io.c:4-4", "C:/work/io.c", 4, undefined],
    [
      "file:///repo/search.ts#L42-L44",
      "file:///repo/search.ts#L42-L44",
      "/repo/search.ts",
      42,
      44,
    ],
    [
      "docs/user%20guide.md:5-7",
      "docs/user%20guide.md:5-7",
      "/repo/docs/user guide.md",
      5,
      7,
    ],
    ["docs/%2520.md:5-7", "docs/%2520.md:5-7", "/repo/docs/%20.md", 5, 7],
    [
      String.raw`docs\guide.md:5-7`,
      String.raw`docs\guide.md:5-7`,
      "/repo/docs/guide.md",
      5,
      7,
    ],
    [
      "file:///C:/docs/my%20file.md#L2-L3",
      "file:///C:/docs/my%20file.md#L2-L3",
      "C:/docs/my file.md",
      2,
      3,
    ],
    [
      "'./src/C#/f:7:2-7:5'",
      "./src/C#/f:7:2-7:5",
      "/repo/src/C#/f",
      7, 7, 2, 5,
    ],
  ];
  for (const [source, label, path, line, endLine, column, endColumn] of cases) {
    const spans = [...proseFileRanges(source, "/repo")];
    assert.equal(spans.length, 1, source);
    const [span] = spans;
    assert.equal(source.slice(span.start, span.end), label);
    assert.deepEqual(span.target, { path, line, ...(column && { column }), ...(endLine && { endLine }), ...(endColumn && { endColumn }) });
  }
  for (const source of [
    "https://example.invalid/src/report.rs:3-6",
    "file:///work/item.rs:3-6",
    "file://host/share/item.rs#L3-L6",
    "file:////host/share/item.rs#L3-L6",
    "file:///work/%2fitem.rs#L3-L6",
    "docs%5cname/guide.md:3-6",
    "file:///work/%00item.rs#L3-L6",
    "src/%0Aitem.rs:3-6",
    "user@example.invalid:3-6",
    "www.example.invalid/src/test.js:3-6",
    "//host/share/f.rs:3-6",
    String.raw`\\server\share\f.rs:3-6`,
    "mailto:user@site.example#L1-L2",
    "src/main.rs:8-4",
    "src/main.rs:0-3",
    "src/main.rs:3-40000000000000000000000",
    "src/main.rs:2:8-2:3",
    "src/main.rs:8-9-11",
    "src/main.rs#L8-L9:2",
    "src/main.rs#L8-L",
    "src/main.rs:2:3:4-5",
    "127.0.0.1:80-90",
    "[a](./src/no.js:1-2)",
    "src/main.rs:3-bad",
    "src/main.rs:3",
    "3-4",
    "src/:3-4",
    "folder?query=app.rs:3-4",
  ])
    assert.deepEqual([...proseFileRanges(source, "/repo")], [], source);
});

test("resolves local links from the session or containing document and decodes escapes once", () => {
  const base = "/project";
  const doc = { documentPath: "/project/docs/read #1.md" };
  assert.deepEqual(
    resolveLocalLink("../source/a%2520b.rs#L2C3-L5", base, doc),
    {
      path: "/project/source/a%20b.rs",
      line: 2,
      column: 3,
      endLine: 5,
    },
  );
  assert.deepEqual(resolveLocalLink("#examples", base, doc), {
    path: doc.documentPath,
    anchor: "examples",
  });
  assert.deepEqual(
    resolveLocalLink("file://localhost/reports/my%20file.md:12:3", base),
    {
      path: "/reports/my file.md",
      line: 12,
      column: 3,
    },
  );
  assert.deepEqual(resolveLocalLink("~/.config/", base), { path: "~/.config" });
  assert.deepEqual(resolveLocalLink("folder/", base), {
    path: "/project/folder",
  });
  assert.deepEqual(resolveLocalLink("a%23b:9", base, { literal: true }), {
    path: "/project/a%23b:9",
  });
  assert.deepEqual(resolveLocalLink("C:\\files\\a.md:8", "C:\\src"), {
    path: "C:/files/a.md",
    line: 8,
  });
  assert.deepEqual(resolveLocalLink("C:/", "C:\\src"), { path: "C:/" });
  assert.deepEqual(resolveLocalLink("/", base), { path: "/" });
});

test("keeps internet and remote host addresses out of local file previews", () => {
  for (const link of [
    "https://example.com/report",
    "//example.com/report",
    "file://server/path",
    "file:////server/share",
    "mailto:user@example.org",
    "data:text/html,test",
    "#section",
    "%00notes",
  ])
    assert.equal(resolveLocalLink(link, "/project"), null, link);
  assert.equal(resolveLocalLink("docs/source.js", null), null);
});

test("opens the complete line range in a local source citation", () => {
  for (const [suffix, columns] of [[":42-44"], [":42–44"], [":42:5-44:10", { column: 5, endColumn: 10 }], ["#L42-L44"]]) {
    for (const [href, path] of [
      ["Makefile", "/repo/Makefile"],
      ["src/tool.rs", "/repo/src/tool.rs"],
      ["file:///repo/a%20b.rs", "/repo/a b.rs"],
      ["C:\\src\\tool.rs", "C:/src/tool.rs"],
    ]) {
      assert.deepEqual(resolveLocalLink(href + suffix, "/repo"), {
        path,
        line: 42,
        endLine: 44,
        ...columns,
      });
    }
  }
  assert.deepEqual(terminalFileAt("src/a.rs:12:6", 3).target, { path: "src/a.rs", line: 12, column: 6 });
  assert.deepEqual(resolveLocalLink("a.rs:4:2-4", "/repo"), { path: "/repo/a.rs", line: 4, column: 2, endLine: 4 });
  assert.deepEqual(resolveLocalLink("a.rs:42-42", "/repo"), {
    path: "/repo/a.rs",
    line: 42,
  });
  assert.deepEqual(resolveLocalLink("src/C#/tool.cs#L42-L44", "/repo"), {
    path: "/repo/src/C#/tool.cs",
    line: 42,
    endLine: 44,
  });
  for (const suffix of [
    ":44-42",
    ":0-2",
    ":42:8-42:3",
    ":42-99999999999999999",
  ])
    assert.equal(resolveLocalLink("./a.rs" + suffix, "/repo"), null);
  assert.deepEqual(resolveLocalLink("./a%3A42-44", "/repo"), {
    path: "/repo/a:42-44",
  });
  assert.deepEqual(resolveLocalLink("a:42-44", "/repo", { literal: true }), {
    path: "/repo/a:42-44",
  });
  assert.equal(resolveLocalLink("https:42-44", "/repo"), null);
});
