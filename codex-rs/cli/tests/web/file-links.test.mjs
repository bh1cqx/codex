import assert from "node:assert/strict";
import test from "node:test";
import {
  proseFileRanges,
  resolveLocalLink,
} from "../../src/agents_web/diff.js";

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
      42,
      44,
    ],
    [
      String.raw`"C:\work\logs\main.rs:5:2-7:9".`,
      String.raw`C:\work\logs\main.rs:5:2-7:9`,
      "C:/work/logs/main.rs",
      5,
      7,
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
      7,
      undefined,
    ],
  ];
  for (const [source, label, path, line, endLine] of cases) {
    const spans = [...proseFileRanges(source, "/repo")];
    assert.equal(spans.length, 1, source);
    const [span] = spans;
    assert.equal(source.slice(span.start, span.end), label);
    assert.deepEqual(span.target, { path, line, ...(endLine && { endLine }) });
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
  for (const suffix of [":42-44", ":42–44", ":42:5-44:10", "#L42-L44"]) {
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
      });
    }
  }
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
