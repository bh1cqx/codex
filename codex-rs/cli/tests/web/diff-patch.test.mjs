import assert from "node:assert/strict";
import test from "node:test";
import {
  parsePatch,
  patchSourceRange,
} from "../../src/agents_web/patch-view.js";

test("checks hunk lengths before assigning original and new line numbers", () => {
  const text =
    "diff --git a/x b/x\r\n--- a/x\r\n+++ b/x\r\n@@ -9,3 +25,4 @@ fn\r\n same\r\n--- looks like a file header\r\n+++ looks like one too\r\n+extra\r\n end\r\n@@ -12,0 +30 @@\r\n+";
  const patch = parsePatch(text, "update");
  assert.deepEqual([patch.added, patch.removed], [3, 1]);
  assert.equal(patch.lines.map((line) => line.text).join(""), text);
  assert.deepEqual(
    patch.lines
      .filter((line) => line.oldLine || line.newLine)
      .map((line) => [line.type, line.oldLine, line.newLine]),
    [
      ["context", 9, 25],
      ["removed", 10, undefined],
      ["added", undefined, 26],
      ["added", undefined, 27],
      ["context", 11, 28],
      ["added", undefined, 30],
    ],
  );
  assert.equal(patch.lines.filter((line) => line.type === "hunk").length, 2);
});

test("aligns ordinal replacement lines and highlights Unicode-safe changed text only", () => {
  const patch = parsePatch(
    "@@ -1,3 +1,2 @@\n-config old here\n-fish 😀\n-gone\n+config new here\n+fish 😺\n",
  );
  assert.deepEqual(
    patch.rows.slice(1).map(({ old, next }) => [old?.text, next?.text]),
    [
      ["-config old here\n", "+config new here\n"],
      ["-fish 😀\n", "+fish 😺\n"],
      ["-gone\n", undefined],
    ],
  );
  const changed = (line) => line.text.slice(...line.highlight);
  assert.deepEqual(
    [changed(patch.rows[1].old), changed(patch.rows[1].next)],
    ["old", "new"],
  );
  assert.deepEqual(
    [changed(patch.rows[2].old), changed(patch.rows[2].next)],
    ["😀", "😺"],
  );
  const long = "x".repeat(5000);
  assert.equal(
    parsePatch(`@@ -1 +1 @@\n-${long}a\n+${long}b`).rows[1].old.highlight,
    undefined,
  );
});

test("listing patch counts leaves line pairing until the patch is displayed", () => {
  const patch = parsePatch("@@ -1 +1 @@\n-const old = 3\n+const new = 3\n");
  assert.deepEqual([patch.added, patch.removed], [1, 1]);
  const old = patch.lines[1];
  assert.equal(old.highlight, undefined);
  const rows = patch.rows;
  assert.equal(rows[1].old, old);
  assert.equal(old.text.slice(...old.highlight), "old");
  assert.equal(patch.rows, rows);
});

test("retains blank rows and GNU no-newline records without counting them as changes", () => {
  const text =
    "@@ -2,2 +4,2 @@\n \n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n";
  const model = parsePatch(text);
  assert.equal(model.text, text);
  assert.deepEqual([model.added, model.removed], [1, 1]);
  assert.deepEqual(
    model.lines.map((l) => l.type),
    ["hunk", "context", "removed", "note", "added", "note"],
  );
  const deletion = parsePatch("@@ -1 +0,0 @@\n-only");
  assert.deepEqual([deletion.added, deletion.removed], [0, 1]);
  assert.equal(deletion.lines.at(-1).newLine, undefined);
});

test("native added and deleted file content is already signed and starts at line one", () => {
  for (const [kind, sign] of [
    ["add", "+"],
    ["delete", "-"],
  ]) {
    const text = `${sign}\r\n${sign}${sign}${sign} an actual source line\n${sign}`;
    const result = parsePatch(text, kind);
    assert.equal(result.lines.map((l) => l.text).join(""), text);
    assert.deepEqual(
      result.lines.map((l) => l.newLine ?? l.oldLine),
      [1, 2, 3],
    );
    assert.deepEqual(
      [result.added, result.removed],
      kind === "add" ? [3, 0] : [0, 3],
    );
  }
  const mixed = parsePatch(
    "diff --git a/x b/y\nrename from x\nrename to y\n@@ -1 +1 @@\n-a\n+b",
    "rename",
  );
  assert.deepEqual([mixed.added, mixed.removed], [1, 1]);
});

test("unsupported, malformed and oversized records retain source without fabricated ranges or totals", () => {
  for (const [text, kind] of [
    ["Binary files a/x and b/x differ\n", "update"],
    ["GIT binary patch\nliteral 12\n+encoded\n", "update"],
    ["diff --git a/x b/y\nrename from x\nrename to y\n", "rename"],
    ["old mode 100644\nnew mode 100755\n", "mode"],
    ["+++ unknown update\n-foo\n", "update"],
    ["@@ -1,3 +2 @@\n-old\n+new\n", "update"],
    ["@@ -1 +1 @@\n-old\n+new\n-extra\n", "update"],
    ["@@ -1 +1 @@\n-old\n+new\n--- extra\n+++ surplus\n", "update"],
    ["@@ -10 +12 @@\n-one\n+two\n@@ -9 +13 @@\n-one\n+two\n", "update"],
    ["@@ -0 +0 @@\n-old\n+new", "update"],
    ["@@ -9007199254740991 +2 @@\n-x\n+y", "update"],
    ["@@@ -1,1 -2,2 +3,3 @@@\n-a\n+b", "update"],
    ["@@ -4 +5 @@\n!oops\n", "update"],
    ["+a\n".repeat(4001), "add"],
    ["+" + "x".repeat(1024 * 1024), "add"],
    ["", "delete"],
  ]) {
    const model = parsePatch(text, kind);
    assert.equal(model.text, text);
    assert.equal(model.lines, null);
    assert.equal(model.rows, null);
    assert.deepEqual([model.added, model.removed], [null, null]);
  }
});

test("current-source selection uses contiguous after-side lines and their exact contents", () => {
  const patch = parsePatch(
    "@@ -2,2 +4,2 @@\n-before\r\n+after  \r\n context\r\n\\ No newline at end of file\n@@ -9,0 +12 @@\n+later\n",
  );
  const select = (...indices) =>
    patchSourceRange(
      patch,
      indices.map((patchLine) => ({ dataset: { patchLine } })),
    );
  assert.deepEqual(select(3, 2, 1, 3), {
    line: 4,
    endLine: 5,
    text: "after  \ncontext\r",
  });
  assert.deepEqual(select(2), { line: 4, text: "after  " });
  assert.equal(select(0, 1), null);
  assert.equal(select(2, 6), null);
});
