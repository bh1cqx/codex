import assert from "node:assert/strict";
import test from "node:test";
import {
  followupLabels,
  prepareAssistantDirectives,
} from "../../src/agents_web/file-citations.js";
const directive = (label, prompt) =>
  `:codex-followup[${label}]{prompt="${prompt}"}`;
const suggestion = directive("Inspect **results**", "Show the fixture totals.");

test("extracts one exact suggested prompt while copying only its formatted label", () => {
  const source = `First ${suggestion}. Next ${directive("Inspect `items[0]`", 'Use \\"safe\\" and }')}.`;
  const items = [...prepareAssistantDirectives(source).links.values()];
  assert.deepEqual(
    items.map((i) => [i.label, i.prompt]),
    [
      ["Inspect **results**", "Show the fixture totals."],
      ["Inspect `items[0]`", 'Use "safe" and }'],
    ],
  );
  assert.equal(
    followupLabels(source),
    "First Inspect **results**. Next Inspect `items[0]`.",
  );
  for (const label of [
    "Look at `a]b` and [nested [labels]]",
    String.raw`Keep \] and \[ brackets`,
    "An unmatched ` tick",
    "Try ``items[`key`]``",
    "# Plain text",
    "  - inline only",
  ])
    assert.equal(followupLabels(directive(label, "prepare")), label, label);
  assert.equal(
    followupLabels(
      `:codex-followup[One]{} and :codex-followup[Two]{prompt=''}`,
    ),
    "One and Two",
  );
  assert.equal(
    followupLabels('::codex-file-citation{path="summary.txt"} ' + suggestion),
    '::codex-file-citation{path="summary.txt"} Inspect **results**',
  );
});

test("keeps literal syntax and examples separate from real suggestions", () => {
  for (const literal of [
    `\`${suggestion}\``,
    "```\n" + suggestion + "\n```",
    `\\${suggestion}`,
    `<!-- ${suggestion} -->`,
    `[${suggestion}](https://example.org/ref)`,
    ":codex-followup[unfinished",
    ":codex-followup[Missing]{prompt=one prompt=two}",
    "::codex-followup[One]{prompt=unused}",
    `:other{inner='${suggestion}'}`,
    ':codex-followup[   ]{prompt="unused"}',
  ])
    assert.equal(followupLabels(literal), literal, literal);
  const nested = directive(
    "See report",
    String.raw`Use :codex-file-citation{path=\"nested.pdf\"}`,
  );
  assert.equal(followupLabels(nested), "See report");
});

test("streaming defers unfinished metadata and displays it literally if the item ends unfinished", () => {
  for (const tail of [
    ":codex-followup[",
    ":codex-followup[Inspect]",
    ":codex-followup[Inspect]{",
    ":codex-followup[Inspect]{prompt",
    ":codex-followup[Inspect]{prompt=",
    ':codex-followup[Inspect]{prompt="hidden',
    ':codex-followup[Inspect]{prompt="hidden"',
  ]) {
    const text = "See " + tail;
    assert.equal(
      prepareAssistantDirectives(text, null, true)?.text,
      "See ",
      tail,
    );
    assert.equal(followupLabels(text), text);
    assert.equal(followupLabels(text, true), "See ");
  }
  const source = Array(512).fill(suggestion).join(" ");
  assert.equal(prepareAssistantDirectives(source).links.size, 512);
});
