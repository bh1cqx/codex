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

test("catalog excerpts keep accents, joined emoji, flags, and line breaks together", () => {
  const match = sessionSearchPattern("HIT");
  const after = "x".repeat(119) + "e\u0301";
  for (const before of ["q\u0301abcde", "👩🏽‍💻abcd", "🇯🇵abcd", "\r\nabcde"]) {
    const text = `earlier ${before}HIT${after} later`;
    assert.deepEqual(catalogMatchParts(text, match, true), [
      `…${before}`,
      "HIT",
      after,
    ]);
  }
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

test("copied destinations retain their order and mixed session-link text stays local", () => {
  const page = new URL("https://console.example/app/");
  const main = "f5200000-0000-4000-a000-000000000001";
  const side = "f5200000-0000-4000-a000-000000000002";
  const second = "f5200000-0000-4000-a000-000000000003";
  const link = (id) => `${page}?thread=${id}`;
  const parse = (text) => pastedSessionLink(text, page);
  for (const separator of ["\r\n", " ", "\t"]) {
    assert.deepEqual(
      parse(
        [
          link(main),
          `${link(main)}&side=${side}`,
          link(second),
          link(main.toUpperCase()),
        ].join(separator),
      ),
      {
        links: [
          { main, side: null },
          { main, side },
          { main: second, side: null },
        ],
      },
    );
  }
  for (const text of [
    `Review these ${link(main)} ${link(second)}`,
    `${link(main)}\nfor review`,
    `Markdown [example](${link(main)})`,
    `${link(main)}\nhttps://foreign.example/app/?thread=${main}`,
    `${link(main)} ${link(second)}#token=fixture`,
    `Review ${link(main)}&tracking=fixture`,
    `See ${page}#token=fixture`,
    `${link(main)} https://docs.example/guide`,
    `${link(main)},${link(second)}`,
  ])
    assert.equal(typeof parse(text)?.error, "string", text);
  assert.equal(
    parse("Read https://docs.example/guide?part=9 before the meeting"),
    null,
  );
});
