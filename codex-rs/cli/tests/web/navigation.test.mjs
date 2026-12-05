import assert from "node:assert/strict";
import test from "node:test";
import {
  catalogMatchParts,
  pastedSessionLink,
  sessionSearchPattern,
} from "../../src/agents_web/navigation.js";

test("catalog excerpts keep whole characters on both sides of the source match", () => {
  const suffix = "x".repeat(119);
  const text = `lead 🚀abcde…${suffix}🌙 tail`;
  const match = sessionSearchPattern("…");
  assert.deepEqual(catalogMatchParts(text, match, true), [
    "…🚀abcde",
    "…",
    `${suffix}🌙`,
  ]);
  assert.deepEqual(catalogMatchParts(text, match, false), [
    "lead 🚀abcde",
    "…",
    `${suffix}🌙 tail`,
  ]);
});

test("pasted session links identify one main session and optional saved chat on this installation", () => {
  const page = new URL("https://console.example/agent/");
  const main = "abcdef23-4567-4567-abcd-0123456789ab";
  const side = "abcdefff-4567-4567-abcd-0123456789ab";
  const parse = (value) => pastedSessionLink(value, page);
  assert.deepEqual(parse(`${page}?thread=${main.toUpperCase()}`), {
    main,
    side: null,
  });
  assert.deepEqual(parse(`${page}?side=${side}&view=session&thread=${main}`), {
    main,
    side,
  });
  for (const input of [
    "branch/studio",
    main,
    "https://docs.example/guide?part=9",
  ])
    assert.equal(parse(input), null);
  for (const value of [
    `https://other.example/agent/?thread=${main}`,
    `https://console.example/elsewhere/?thread=${main}`,
    `//console.example/agent/?thread=${main}`,
    `https://guest@console.example/agent/?thread=${main}`,
    `${page}?thread=${main}#token=fixture`,
    `${page}#token=fixture`,
    `${page}?thread=${main}&thread=${side}`,
    `${page}?thread=${main}&side=${side}&side=${main}`,
    `${page}?thread=${main}&side=${main}`,
    `${page}?thread=${main}&view=diff`,
    `${page}?thread=${main}&key=unknown`,
    `${page}?thread=older`,
    `${page}?thread=${main}&side=`,
    `${page}?side=${side}`,
  ])
    assert.deepEqual(Object.keys(parse(value)), ["error"]);
});
