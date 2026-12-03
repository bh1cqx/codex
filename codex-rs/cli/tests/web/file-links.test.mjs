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
