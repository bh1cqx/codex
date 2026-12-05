import assert from "node:assert/strict";
import test from "node:test";
import {
  catalogMatchParts,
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
