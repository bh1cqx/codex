import assert from "node:assert/strict";
import test from "node:test";
import { prepareFileCitations } from "../../src/agents_web/file-citations.js";
import { resolveLocalLink } from "../../src/agents_web/diff.js";

const cite = (path) => `:codex-file-citation{path="${path}"}`;
function render(source, cwd = "/project") {
  const prepared = prepareFileCitations(source, cwd);
  return (
    prepared?.text.replace(
      /\[file\]\((#file-citation-\d+)\)/g,
      (marker, id) => {
        const link = prepared.links.get(id);
        return link?.href
          ? `[${link.label}](<${link.href}>)`
          : (link?.label ?? marker);
      },
    ) ?? source
  );
}

function target(source, cwd = "/project") {
  const href = /\]\(<([^>]+)>\)$/.exec(render(source, cwd))?.[1];
  return href && resolveLocalLink(href, cwd);
}

test("citation paths keep percent, query, anchor, location and Markdown characters literal", () => {
  for (const path of [
    "a%20b.md",
    "artifact:part.md",
    "notes#L10",
    "raw.js:10:2-20:4",
    "raw.js:10–20",
    "report?x",
    "$x$/a*b*.md",
    "a[b]`c`<d>|e.txt",
    "u/é 🗂.md",
    "#topic.md",
  ]) {
    assert.deepEqual(target(cite(path)), { path: `/project/${path}` });
    assert.deepEqual(target(cite(`file:///project/${path}`)), {
      path: `/project/${path}`,
    });
  }
  assert.equal(
    render(cite("file://localhost/C:/repo/chapter?two.md"), "C:\\repo"),
    "[chapter?two.md](<C:/repo/chapter%3Ftwo.md>)",
  );
  assert.deepEqual(
    target(String.raw`:codex-file-citation{path="C:\repo\" purpose="output"}`),
    { path: "C:/repo" },
  );
  assert.deepEqual(
    target(
      String.raw`:codex-file-citation{path="/tmp/a\"b" label="team's \"report\""}`,
    ),
    { path: '/tmp/a"b' },
  );
  assert.deepEqual(
    target(":::codex-file-citation{sheet=Q1 path = 'a}b.md' range=A1:B2}"),
    { path: "/project/a}b.md" },
  );
  assert.deepEqual(
    target("::codex-file-citation{purpose=output path=a*b.md}"),
    { path: "/project/a*b.md" },
  );
});

test("web citations keep queries and anchors; other URI schemes and network paths stay inert", () => {
  const url = "https://example.org/file:10?tab=A%20B&dl=1#L4-L7";
  assert.equal(render(cite(url)), `[${url}](<${url}>)`);
  for (const raw of [
    "javascript:noop",
    "data:text/plain,hello",
    "file://otherhost/share",
    "//server/share",
    "https://name:password@example.org/x",
    "file://[",
  ])
    assert.equal(render(cite(raw)), raw);
});

test("render only complete directives outside code, markup, other directives and links", () => {
  const live = cite("ok.md");
  for (const source of [
    `\`${live}\``,
    `\`\`code \` ${live}\`\``,
    `\`code\n${live}\ncode\``,
    `\`\`\`md\n${live}\n\`\`\``,
    `  ~~~\n${live}\n  ~~~`,
    `    ${live}`,
    `<pre>
${live}
</pre>`,
    `<!-- x\n${live}\n-->`,
    `<span title='${live}'>`,
    `[${live}](https://example.org)`,
    `[a [${live}]](https://example.org)`,
    `[text](<${live}>)`,
    `[${live}][ref]\n\n[ref]: link`,
    `[ref]: ${live}`,
    `\\${live}`,
    `:::${live}`,
    `&#58;${live.slice(1)}`,
    `:unknown{inner='${live}'}`,
    `:codex-followup[Task]{prompt='${live}'}`,
    `:codex-file-citation{path=a path=b}`,
    ":codex-file-citation[caption]{path=file}",
    ":codex-file-citation{path=''}",
    ":codex-file-citation{path='incomplete",
    ":codex-file-citation{path='multiline\nname'}",
  ])
    assert.equal(render(source), source, source);
  assert.equal(
    render(`1. Report\n    See ${live}`),
    `1. Report\n    See [ok.md](</project/ok.md>)`,
  );
  assert.equal(
    render(`[file](#file-citation-0) ${live}`),
    `[file](#file-citation-0) [ok.md](</project/ok.md>)`,
  );
  assert.equal(
    render(`\\${live} and **${live}**`),
    `\\${live} and **[ok.md](</project/ok.md>)**`,
  );
  assert.equal(
    render(`\`\`\`\n${live}\n\`\`\`\n\n${live}`),
    `\`\`\`\n${live}\n\`\`\`\n\n[ok.md](</project/ok.md>)`,
  );
});

test("long messages can contain many valid citations and overlapping malformed directives", () => {
  const valid = cite("ok.md"),
    malformed = ":a{k=".repeat(16000) + " wrong}";
  assert.equal(
    render(Array(512).fill(valid).join(" ")),
    Array(512).fill("[ok.md](</project/ok.md>)").join(" "),
  );
  assert.equal(
    render(valid + " " + malformed),
    "[ok.md](</project/ok.md>) " + malformed,
  );
});
