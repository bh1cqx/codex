import assert from "node:assert/strict";
import test from "node:test";
import {
  sessionDiff,
  worktreeDiff,
  resolveDiffFile,
  isLocalDiffTarget,
  fileChangePaths,
} from "../../src/agents_web/diff.js";

const cwd = "/repo";
const change = (path, type, diff, move_path = null) => ({
  path,
  kind: type === "update" ? { type, move_path } : { type },
  diff,
});
const turn = (id, changes = [], diff = "") => ({
  id,
  items: [
    { id: `item-${id}`, type: "fileChange", status: "completed", changes },
  ],
  diff,
});
const patch = (path, lines) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${lines}`;
const movedPatch = (from, to) =>
  `diff --git a/${from} b/${to}\n--- a/${from}\n+++ b/${to}\n@@ -1 +1 @@\n-old\n+new\n`;
const recordedChange = (entry, index) => turn(String(index), [entry]).items[0];
const fileHistory = ({ path, formerPaths = [], patches }) =>
  [path, formerPaths, patches.map(patch => patch.text)];

test("same-named files on different executors keep separate patches and preview targets", () => {
  const changes = ["build", "local"].map(owner => ({
    ...change("same.txt", "update", owner),
    pathUri: `env://${owner}/repo/same.txt`,
  }));
  const aggregate = patch("same.txt", "@@ -1 +1 @@\n-old\n+new\n");
  const items = changes.map((entry, i) => turn(String(i), [entry]).items[0]);
  const { files, other } = sessionDiff([{ id: "t", items, diff: aggregate }], cwd);
  assert.deepEqual(files.map(f => [f.path, f.patches[0].text]), [
    ["env://build/repo/same.txt", "build"], ["same.txt", "local"],
  ]);
  assert.equal(files[0].canPreview, false);
  assert.deepEqual(other, [{ turnId: "t", text: aggregate }]);
  assert.equal(resolveDiffFile(files, "env://build/repo/same.txt", cwd, true), files[0]);
  assert.equal(resolveDiffFile(files, "same.txt", cwd, true), files[1]);
  const qualified = patch("build/same.txt", "@@ -1 +1 @@\n-old\n+new\n");
  const mapped = sessionDiff([{ id: "t", items, diff: qualified }], cwd);
  assert.deepEqual(mapped.other, []);
  assert.deepEqual(mapped.files.map(f => [f.path, f.patches.map(p => p.text)]), [
    ["env://build/repo/same.txt", [qualified]], ["same.txt", ["local"]],
  ]);
});

test("unmatched aggregate files retain their name and only offer a preview when the turn has a local owner", () => {
  const aggregate = patch("other.txt", "@@ -1 +1 @@\n-old\n+unrelated\n");
  for (const owner of ["local", "build"]) {
    const recorded = { ...change("same.txt", "add", "recorded"), pathUri: `env://${owner}/repo/same.txt` };
    const { files, other } = sessionDiff([turn("t", [recorded], aggregate)], cwd);
    assert.deepEqual(other, []);
    const file = resolveDiffFile(files, "other.txt", cwd, true);
    assert.equal(file.patches[0].text, aggregate);
    assert.equal(file.canPreview !== false, owner === "local");
  }
});

test("renames preserve each qualified endpoint and omit the matching legacy diff footer", () => {
  const hunk = "@@ -1 +1 @@\n-a\n+b\n";
  const rename = {
    ...change("old.txt", "update", hunk + "\n\nMoved to: new.txt", "new.txt"),
    pathUri: "env://build/elsewhere/old.txt",
    kind: { type: "update", move_path: "new.txt", movePathUri: "env://build/elsewhere/new.txt" },
  };
  const [source, destination] = fileChangePaths(rename);
  assert.equal(source.local, false);
  assert.equal(destination.local, false);
  const [file] = sessionDiff([turn("t", [rename])], cwd).files;
  assert.deepEqual(file.aliases, [source.path, destination.path]);
  assert.equal(file.path, destination.path);
  assert.equal(file.patches[0].text, hunk);
  const [partial] = sessionDiff([turn("t", [{
    ...rename, kind: { type: "update", move_path: "new.txt" },
  }])], cwd).files;
  assert.deepEqual(partial.aliases, [source.path, "[build] new.txt"]);
  assert.equal(partial.canPreview, false);
  const [local] = sessionDiff([turn("t", [{
    ...change("relative", "add", "data"), pathUri: "env://local/other/actual%23file",
  }])], cwd).files;
  assert.equal(local.path, "/other/actual#file");
});

// The native item builder supplies raw add/delete bodies and unified update hunks. TurnDiffTracker has the aggregate.
test("combines aggregate and persisted changes per file and preserves edits across turns", () => {
  const aggregate = patch("src/read me.rs", "@@ -1 +1 @@\n-old\n+new\n");
  const observed = sessionDiff(
    [
      turn("t1", [change("/repo/src/read me.rs", "add", "+exists\r\ntwo")]),
      turn(
        "t2",
        [
          change("src/read me.rs", "update", "@@ -1 +1 @@\n-older\n+new\n"),
          change("src/other", "delete", "a\r\nb\n\n"),
        ],
        aggregate,
      ),
      turn("t3", [
        change("src/read me.rs", "update", "@@ more"),
        change("src/read me.rs", "update", "@@ again"),
      ]),
      turn("t4", [
        change("empty", "add", ""),
        change("also-empty", "delete", ""),
      ]),
    ],
    cwd,
  );
  assert.deepEqual(
    observed.files.map((f) => f.path),
    ["src/read me.rs", "src/other", "empty", "also-empty"],
  );
  assert.deepEqual(
    observed.files[0].patches.map((p) => [p.turnId, p.kind, p.text]),
    [
      ["t1", "add", "++exists\r\n+two"],
      ["t2", "update", aggregate],
      ["t3", "update", "@@ more"],
      ["t3", "update", "@@ again"],
    ],
  );
  assert.equal(observed.files[1].patches[0].text, "-a\r\n-b\n-\n");
  assert.deepEqual(
    observed.files.slice(2).map((f) => f.patches[0].text),
    ["", ""],
  );
  assert.deepEqual(observed.other, []);
});

test("an aggregate patch can supply a file without reading the duplicate item body", () => {
  const aggregate = patch("notes.txt", "@@ -0,0 +1 @@\n+note\n");
  const covered = {
    path: "notes.txt",
    kind: { type: "add" },
    get diff() {
      assert.fail("read duplicate item body");
    },
  };
  const { files } = sessionDiff(
    [turn("t", [covered, change("other.txt", "add", "other\n")], aggregate)],
    cwd,
  );
  assert.deepEqual(
    files.map((file) => file.patches[0].text),
    [aggregate, "+other\n"],
  );
});

test("listing changed files leaves their patch bodies unread until a reader opens them", () => {
  for (const [type, expected] of [["add", "+first\r\n+\n+last"], ["delete", "-first\r\n-\n-last"]]) {
    let reads = 0;
    const file = {
      path: "survey.txt",
      kind: { type },
      get diff() {
        reads++;
        return "first\r\n\nlast";
      },
    };
    const diff = sessionDiff([turn("t", [file])], cwd);
    assert.deepEqual(diff.files.map(f => f.path), ["survey.txt"]);
    assert.equal(reads, 0);
    const patch = diff.files[0].patches[0];
    assert.equal(patch.text, expected);
    assert.equal(JSON.parse(JSON.stringify(patch)).text, expected);
    assert.equal(reads, 1);
  }
});

test("parses native moves and Git quoted rename/edit headers, including reused aliases", () => {
  const raw = String.raw`diff --git "a/old \303\251" "b/new \303\251"
similarity index 90%
rename from "old \303\251"
rename to "new \303\251"
--- "a/old \303\251"
+++ "b/new \303\251"
@@ -1 +1 @@
-old
+new
`;
  const { files } = sessionDiff(
    [
      turn("before", [change("old é", "add", "hi\n")]),
      turn(
        "rename",
        [
          change(
            "/repo/old é",
            "update",
            "@@ x\n\nMoved to: /repo/new é",
            "/repo/new é",
          ),
        ],
        raw,
      ),
      turn("later", [change("old é", "add", "unrelated")]),
    ],
    cwd,
  );
  assert.deepEqual(
    files.map((f) => f.path),
    ["new é", "old é"],
  );
  assert.deepEqual(files[0].aliases, ["old é", "new é"]);
  assert.deepEqual(files[0].patches[1], {
    turnId: "rename",
    kind: "rename",
    oldPath: "old é",
    newPath: "new é",
    text: raw,
  });
  assert.equal(resolveDiffFile(files, "old%20%C3%A9", cwd), null);
  assert.equal(resolveDiffFile(files, "old é", cwd, true, "before"), files[0]);
  assert.equal(resolveDiffFile(files, "old é", cwd, true, "later"), files[1]);
  const native =
    "diff --git a/src.txt b/dst.txt\nindex abc..def\n--- a/src.txt\n+++ b/dst.txt\n@@ -1 +1 @@\n-line\n+line2\n";
  assert.equal(
    sessionDiff([turn("n", [], native)], cwd).files[0].patches[0].kind,
    "rename",
  );
  const moveOnly = sessionDiff(
    [turn("m", [change("old", "update", "\n\nMoved to: new", "new")])],
    cwd,
  ).files[0];
  assert.deepEqual(moveOnly.aliases, ["old", "new"]);
  assert.equal(moveOnly.path, "new");
});

test("a native saved completion distinguishes a chained move from moving its existing midpoint out first", () => {
  const moved = (from, to, order) => ({ ...change(from, "update", "@@ -1 +1 @@\n-before\n+after\n", to), appliedOrder: order });
  for (const reverse of [false, true]) {
    const a = moved("z-old", "mid", reverse ? 1 : 0), b = moved("mid", "dst", reverse ? 0 : 1);
    const t = turn("t", [b, a]);
    let files = sessionDiff([t], cwd).files;
    assert.deepEqual(files.map(f => f.path), reverse ? ["dst", "mid"] : ["dst"]);
    assert.deepEqual(files[0].aliases, reverse ? ["mid","dst"] : ["z-old","mid","dst"]);
    if (!reverse) {
      t.items.push(recordedChange(change("mid","add","new occupant"),"replacement"));
      files = sessionDiff([t],cwd).files;
      assert.deepEqual(files.map(f => f.patches.map(p => p.itemId)), [["item-t","item-t"],["item-replacement"]]);
    }
  }
});

test("a partial aggregate leaves the applied order of uncovered moves intact", () => {
  const first = {...change("z-old","update","first","mid"), appliedOrder:1};
  const last = {...change("mid","update","last","dst"), appliedOrder:2};
  const unrelated = {...change("outside","update","excluded"), appliedOrder:0};
  const aggregate = patch("outside", "@@ -1 +1 @@\n-old\n+new\n");
  const { files } = sessionDiff([turn("t", [last,unrelated,first], aggregate)],cwd);
  assert.deepEqual(files.map(f=>[f.path,f.patches.map(p=>p.text)]), [["outside",[aggregate]],["dst",["first","last"]]]);
});

test("unordered moves do not borrow a different occupant, ambiguous input, or a cyclic destination", () => {
  const move = (from, to, ids = "") => change(from, "update",
    ids ? `diff --git a/${from} b/${to}\nindex ${ids}\n@@ -1 +1 @@\n-old\n+new\n` : "", to);
  const history = (moves, before = []) => sessionDiff([...before, turn("moves", moves)], cwd).files
    .map(f => [f.path, f.patches.map(p => [p.oldPath,p.newPath])]).sort();
  for (const [first,last] of [
    [move("a","b","aaaaaaa..bbbbbbb"),move("b","c","ddddddd..ccccccc")],
    [move("a","b","aaaaaaa..bbbbbbb"),move("b","c","bbbbbbb..ccccccc")],
    [move("a","b","aaaaaaa..aaaaaaa"),move("b","c","aaaaaaa..aaaaaaa")],
    [move("a","b"),move("b","c")],
  ]) {
    for (const moves of [[first,last],[last,first]])
      assert.deepEqual(history(moves), [["b",[["a","b"]]],["c",[["b","c"]]]]);
  }
  const a = move("a","b","1111111..2222222"), b = move("b","a","2222222..1111111");
  for (const moves of [[a,b],[b,a]])
    assert.deepEqual(history(moves), [["a",[["b","a"]]],["b",[["a","b"]]]]);
  const past = turn("already here", [change("b","add","previous b")]);
  assert.deepEqual(history([a, move("b","c","2222222..3333333")], [past]), [
    ["b",[["a","b"]]],["c",[[null,"b"],["b","c"]]],
  ]);
});

test("one aggregate rename covers its intermediate moves even in source path order", () => {
  const aggregate = movedPatch("start", "finish");
  const moves = [["a", "b"], ["b", "finish"], ["start", "a"]].map(([from, to]) => ({
    path: from,
    kind: { type: "update", move_path: to },
    get diff() { assert.fail("read an item patch covered by the aggregate rename"); },
  }));
  const { files } = sessionDiff([turn("move", moves, aggregate)], cwd);
  assert.deepEqual(files.map(file => file.path), ["finish"]);
  assert.deepEqual(files[0].formerPaths, ["a", "b"]);
  assert.deepEqual(files[0].aliases, ["start", "finish"]);
  assert.deepEqual(files[0].patches.map(patch => patch.text), [aggregate]);
});

test("two rename chains can pass through the same name before another file takes it", () => {
  const first = movedPatch("a", "c"), second = movedPatch("x", "d");
  const changes = [
    change("a", "update", "", "temp"),
    change("temp", "update", "intermediate edit"),
    change("temp", "update", "", "c"),
    change("x", "update", "", "temp"),
    change("temp", "update", "", "d"),
    change("temp", "add", "new file"),
  ];
  const items = changes.map(recordedChange);
  const { files } = sessionDiff([{ id: "move", items, diff: first + second }], cwd);
  assert.deepEqual(files.map(fileHistory), [
    ["c", ["temp"], [first]],
    ["d", ["temp"], [second]],
    ["temp", [], ["+new file"]],
  ]);
  assert.equal(resolveDiffFile(files, "temp", cwd, true), files[2]);
});

test("an intervening add or competing destination breaks a recorded rename chain", () => {
  const start = change("start", "update", "", "middle");
  const finish = change("middle", "update", "", "finish");
  const aggregate = movedPatch("start", "finish");
  for (const groups of [
    [[start], [change("middle", "add", "replacement")], [finish]],
    [[start, change("other", "update", "", "middle")], [finish]],
  ]) {
    const items = groups.map((changes, i) => turn(String(i), changes).items[0]);
    const file = sessionDiff([{ id: "move", items, diff: aggregate }], cwd).files
      .find(file => file.path === "finish");
    assert.deepEqual(file.aliases, ["start", "finish"]);
    assert.equal(file.formerPaths, undefined);
  }
});

test("a move back through the original name still covers the intermediate edit", () => {
  const aggregate = movedPatch("a", "c");
  const changes = [
    change("a", "update", "", "b"),
    change("b", "update", "intermediate edit"),
    change("b", "update", "", "a"),
    change("a", "update", "", "c"),
  ];
  const items = changes.map(recordedChange);
  const { files } = sessionDiff([{ id: "t", items, diff: aggregate }], cwd);
  assert.deepEqual(files.map(fileHistory), [["c", ["b"], [aggregate]]]);
});

test("an aggregate addition can cover moves from a newly added or reused name", () => {
  const addition = "diff --git a/dst b/dst\nnew file mode 100644\n--- /dev/null\n+++ b/dst\n@@ -0,0 +1 @@\n+new\n";
  const move = change("src", "update", "", "dst");
  const add = change("src", "add", "new file");
  const update = patch("src", "@@ -1 +1 @@\n-old\n+replacement\n");
  for (const [changes, diff, expected] of [
    [[add, move], addition, [["dst", ["src"], [addition]]]],
    [[move, add], update + addition, [["src", [], [update]], ["dst", ["src"], [addition]]]],
  ]) {
    const items = changes.map(recordedChange);
    const { files } = sessionDiff([{ id: "t", items, diff }], cwd);
    assert.deepEqual(files.map(fileHistory), expected);
  }
});

test("aggregate endpoints distinguish two occupants of a path in one patch call", () => {
  const first = movedPatch("a", "c"), second = movedPatch("x", "b");
  const items = [
    ...turn("first", [change("a", "update", "", "b")]).items,
    ...turn("second", [change("b", "update", "", "c"), change("x", "update", "", "b")]).items,
  ];
  const { files } = sessionDiff([{ id: "t", items, diff: first + second }], cwd);
  assert.deepEqual(files.map(fileHistory), [
    ["c", ["b"], [first]], ["b", [], [second]],
  ]);
  assert.equal(resolveDiffFile(files, "b", cwd, true), files[1]);
});

test("mode-only, binary, /dev/null and Git paths containing a literal b/ are attributable without text", () => {
  const tricky = "file b/more.txt";
  const move = `diff --git a/${tricky} b/${tricky}\nold mode 100644\nnew mode 100755\n`;
  const del =
    "diff --git a/blob.bin b/blob.bin\ndeleted file mode 100644\nBinary files a/blob.bin and /dev/null differ\n";
  const add = String.raw`diff --git "a/\316\273.bin" "b/\316\273.bin"
GIT binary patch
literal 0
HcmV?d00001
`;
  const empty =
    "diff --git a/foo b/foo\nnew file mode 100644\nindex 000..abc\n";
  const both =
    "diff --git a/run b/run\nold mode 100644\nnew mode 100755\n--- a/run\n+++ b/run\n@@ -1 +1 @@\n-x\n+y\n";
  const { files, other } = sessionDiff(
    [turn("one", [], move + del + add + empty + both)],
    cwd,
  );
  assert.deepEqual(
    files.map((f) => [f.path, f.patches[0].kind]),
    [
      [tricky, "mode"],
      ["blob.bin", "delete"],
      ["λ.bin", "binary"],
      ["foo", "add"],
      ["run", "update"],
    ],
  );
  assert.deepEqual(
    files.map((f) => f.patches[0].text),
    [move, del, add, empty, both],
  );
  assert.deepEqual(other, []);
});

test("unidentified hunks remain copyable, acquire only unique positive item evidence", () => {
  const text = "@@ -1 +1 @@\n--- old header lookalike\n+++ new lookalike\n";
  const data = sessionDiff(
    [
      turn("t1", [], text),
      turn("t2", [change("a", "update", "single")], text),
      turn(
        "t3",
        [change("a", "update", "both A"), change("b", "update", "both B")],
        text,
      ),
    ],
    cwd,
  );
  assert.deepEqual(data.other, [
    { turnId: "t1", text },
    { turnId: "t3", text },
  ]);
  assert.deepEqual(
    data.files[0].patches.map((x) => x.text),
    [text, "both A"],
  );
  const anon = "record with unknown headers\r\n";
  const headed = "--- a/a\r\n+++ b/a\r\n@@ -1 +1 @@\r\n--- X\r\n+++ Y\r\n";
  const second = "--- /dev/null\n+++ b/b\n@@ -0,0 +1 @@\n+text";
  const parsed = sessionDiff([turn("t", [], anon + headed + second)], cwd);
  assert.deepEqual(parsed.other, [{ turnId: "t", text: anon }]);
  assert.deepEqual(
    parsed.files.map((f) => f.patches[0].text),
    [headed, second],
  );
});

test("resolves local exact links and source line anchors without guessing a basename or allowing external hosts", () => {
  const { files } = sessionDiff(
    [
      turn("t", [
        change("/repo/dir/a b.md", "add", ""),
        change("/repo/dir/%20.md", "add", ""),
        change("/repo/dir/a:3", "add", ""),
        change("/repository/outside", "update", ""),
      ]),
    ],
    cwd,
  );
  for (const href of [
    "dir/a%20b.md",
    "/repo/dir/./a b.md:12:5",
    "dir/a%20b.md:12:5-15:2",
    "dir/a%20b.md:12–15",
    "file:///repo/dir/a%20b.md#L1-L10",
    "file://localhost/repo/dir/a%20b.md#L12",
    "./dir/sub/../a b.md#L8C4-L10C9",
  ])
    assert.equal(resolveDiffFile(files, href, cwd), files[0], href);
  assert.equal(resolveDiffFile(files, "dir/%2520.md", cwd), files[1]);
  assert.equal(resolveDiffFile(files, "dir/a:3", cwd, true), files[2]);
  assert.equal(
    resolveDiffFile(files, "../repository/outside:2", cwd),
    files[3],
  );
  assert.equal(resolveDiffFile(files, "a b.md", cwd), null);
  for (const href of [
    "https://example.org/repo/dir/a%20b.md",
    "file://server/repo/dir/a%20b.md",
    "//repo/dir/a.md",
    "javascript:alert(1)",
    "data:,x",
    "#L12",
    "/dir/",
    "file:////server/repo",
  ]) {
    assert.equal(isLocalDiffTarget(href), false, href);
    assert.equal(resolveDiffFile(files, href, cwd), null, href);
  }
  const windows = sessionDiff(
    [turn("t", [change("C:\\Repo\\main.ts", "update", "")])],
    "C:\\Repo",
  ).files;
  assert.equal(
    resolveDiffFile(windows, "file:///C:/Repo/main.ts#L1", "C:\\Repo"),
    windows[0],
  );
});

test("a persisted move overwriting an edited destination keeps one file panel", () => {
  const { files } = sessionDiff(
    [
      turn("first", [change("dst", "update", "@@ prior destination")]),
      turn("second", [change("src", "update", "@@ prior source")]),
      turn("move", [
        change("src", "update", "@@ edit\n\nMoved to: dst", "dst"),
      ]),
    ],
    cwd,
  );
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "dst");
  assert.deepEqual(
    files[0].patches.map(({ turnId }) => turnId),
    ["first", "second", "move"],
  );
  assert.equal(resolveDiffFile(files, "src", cwd), files[0]);
});

test("Git snapshots preserve complete raw records, rename paths, and non-text changes", () => {
  const rename = String.raw`diff --git "a/old \303\251" "b/new \303\251"
similarity index 90%
rename from "old \303\251"
rename to "new \303\251"
@@ -1 +1 @@
-before
+after
`;
  const binary =
    "diff --git a/picture.png b/picture.png\nBinary files a/picture.png and b/picture.png differ\n";
  const mode =
    "diff --git a/tools/run b/tools/run\nold mode 100644\nnew mode 100755\n";
  const unknown = "An unattributed change\n";
  const { files, other } = worktreeDiff(
    unknown + rename + binary + mode,
    "/fixture",
  );
  assert.deepEqual(
    files.map((f) => [f.path, f.patches[0].kind]),
    [
      ["new é", "rename"],
      ["picture.png", "binary"],
      ["tools/run", "mode"],
    ],
  );
  assert.deepEqual(files[0].aliases, ["old é", "new é"]);
  assert.deepEqual(
    files.map((f) => f.patches[0].text),
    [rename, binary, mode],
  );
  assert.equal(other[0].text, unknown);
  assert.equal(files[0].patches[0].turnId, undefined);
  assert.deepEqual(worktreeDiff("", "/fixture"), { files: [], other: [] });
});
