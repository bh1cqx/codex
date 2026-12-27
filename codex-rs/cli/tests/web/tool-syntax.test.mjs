import assert from "node:assert/strict";
import test from "node:test";
import { highlightToolText } from "../../src/agents_web/tool-syntax.js";

// These are the only DOM operations available to the renderer in this test.
function rendered(source, language) {
  let children;
  const pre = {
    ownerDocument: {
      createDocumentFragment: () => ({
        append: (child) => children.push(child),
      }),
      createElement(tag) {
        assert.equal(tag, "span");
        return {};
      },
    },
    replaceChildren(fragment) {
      assert.equal(typeof fragment.append, "function");
    },
    set textContent(value) {
      children = [value];
    },
  };
  children = [];
  highlightToolText(pre, source, language);
  assert.equal(
    children.map((n) => (typeof n === "string" ? n : n.textContent)).join(""),
    source,
  );
  return children
    .filter((n) => typeof n !== "string")
    .map((n) => [n.className, n.textContent]);
}

test("separates JSON keys, strings and scalar types without parsing markup or rewriting whitespace", () => {
  const raw =
    '{\r\n  "message" : "</span><script>test</script>",\r\n  "list"\r\n\t: [true, null, -0.73e+2, "\\\\\\""]\r\n}\n';
  const spans = rendered(raw, "json");
  assert.deepEqual(
    spans.filter(([t]) => t === "tool-token-key").map(([, s]) => s),
    ['"message"', '"list"'],
  );
  for (const [kind, text] of [
    ["number", "-0.73e+2"],
    ["string", '"</span><script>test</script>"'],
    ["keyword", "true"],
    ["keyword", "null"],
  ])
    assert.ok(spans.some(([t, s]) => t === `tool-token-${kind}` && s === text));
});

test("marks shell variables, separators and genuine comments", () => {
  const raw =
    "if test \"$x\" = 'quoted #'; then\n  echo item#tag $HOME && echo ${user} # end\nfi";
  const spans = rendered(raw, "sh");
  assert.deepEqual(
    spans.filter(([t]) => t === "tool-token-variable").map(([, s]) => s),
    ["$HOME", "${user}"],
  );
  assert.deepEqual(
    spans.filter(([t]) => t === "tool-token-comment").map(([, s]) => s),
    ["# end"],
  );
  assert.ok(spans.some(([k, s]) => k === "tool-token-keyword" && s === "then"));
  assert.ok(spans.some(([k, s]) => k === "tool-token-operator" && s === "&&"));
});

test("highlights a literal executable only at shell command positions", () => {
  for (const [source, expected] of [
    ["ls -l", ["ls"]],
    ["git status && cargo build | rg error", ["git", "cargo", "rg"]],
    ["git diff | /usr/bin/sed -n '1,8p'", ["git", "/usr/bin/sed"]],
    ["if ./build.sh; then cargo check; fi", ["./build.sh", "cargo"]],
    ["echo {one,two} ! git\n# ls is prose\nls -l", ["echo", "ls"]],
    ["$TOOL git && 'quoted-tool' status", []],
    ["git\\\n status ; npm run test", ["git", "npm"]],
    ["python3 - <<'PY'\nimport os\nPY\nls -l", ["python3", "ls"]],
    ["/bin/bash -lc 'git log | rg main'", ["/bin/bash", "git", "rg"]],
  ]) {
    assert.deepEqual(
      rendered(source, "shell")
        .filter(([kind]) => kind === "tool-token-command")
        .map(([, text]) => text),
      expected,
      source,
    );
  }
});

test("identifies direct and shell-wrapped Python heredocs and resumes shell coloring at the terminator", () => {
  const body = "import os  # env\r\nprint('🐍', 17)\r\n";
  for (const source of [
    "python3 - <<'PY'\r\n" + body + "PY\r\necho $HOME\n",
    "/bin/bash -lc \"python3 - <<'PY'\r\n" + body + 'PY\r\n"',
    '/usr/bin/python3.12 -u - <<-"EOS"\r\n' + body + "\tEOS\r\n",
    "/bin/zsh -c 'python3 - <<'\"'\"'PY'\"'\"'\r\nimport os  # env\r\nprint(17)\r\nPY\r\n'",
  ]) {
    const spans = rendered(source, "bash");
    for (const [kind, expected] of [
      ["keyword", "import"],
      ["number", "17"],
      ["comment", "# env"],
    ])
      assert.ok(
        spans.some(
          ([name, text]) => name === `tool-token-${kind}` && text === expected,
        ),
      );
    if (source.includes("$HOME"))
      assert.ok(
        spans.some(
          ([kind, text]) => kind === "tool-token-variable" && text === "$HOME",
        ),
      );
  }
  const literal = rendered(
    "cat <<'PY'\nimport json # simply text\nPY\n",
    "shell",
  );
  assert.ok(
    !literal.some(([, text]) => text === "import" || text.startsWith("#")),
  );
});

test("highlights multi-line Python strings without interpreting their contents as code", () => {
  const src = 'if True:\n    text = """a\n# literal\nb"""\n    return text\n';
  const spans = rendered(src, "python");
  assert.ok(
    spans.some(
      ([kind, text]) =>
        kind === "tool-token-string" && text === '"""a\n# literal\nb"""',
    ),
  );
  assert.equal(
    spans.some(([kind]) => kind === "tool-token-comment"),
    false,
  );
});

test("bounds highlighting and leaves unknown, ANSI and oversized output plain", () => {
  for (const [src, lang] of [
    ["<img src=x onerror=alert(1)>", "text"],
    ["\u001b[31mX\u001b[0m", ""],
    ["if".repeat(33000), "python"],
    ["\n", "constructor"],
    ["", "json"],
  ])
    assert.deepEqual(rendered(src, lang), []);
  for (const src of [
    "[" + "0,".repeat(7000) + "]",
    "'".repeat(32500),
    '"""\\'.repeat(6500),
  ])
    assert.ok(
      rendered(src, src.startsWith("[") ? "json" : "python").length <= 1000,
    );
});
