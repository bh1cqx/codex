import assert from "node:assert/strict";
import test from "node:test";
import { resolveLocalLink } from "../../src/agents_web/diff.js";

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
