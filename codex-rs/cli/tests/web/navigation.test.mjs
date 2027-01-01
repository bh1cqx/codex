import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import assert from "node:assert/strict";
import test from "node:test";
import {
  catalogMatchParts,
  exactTerminalNumber,
  indexedMessageMatches,
  savedExcerptMatches,
  savedMarkdownMatches,
  savedUserLinks,
  lineStartOffsets,
  literalSearchRanges,
  loadedMessageMatch,
  mergeOutlineTurns,
  messageExcerpt,
  pastedSessionLink,
  linkedSessionLabels,
  relatedSearchQueries,
  validTurnLinkId,
  sessionSearchPattern,
} from "../../src/agents_web/navigation.js";

const boot = readFileSync(new URL("../../src/agents_web/boot.js", import.meta.url), "utf8");
runInThisContext("(window, document, location) => { " + boot + "\nglobalThis.ccxBoot = ccxBoot; }")(
  new EventTarget(), new EventTarget(), new URL("http://localhost/"),
);

test("earlier outline pages keep history order and prefer turns already loaded", () => {
  const turn = id => ({ id, items: [] });
  const oldest = turn("oldest"), middle = turn("middle"), newest = turn("newest");
  const earlier = [turn("newest"), turn("middle"), oldest];
  const recent = [newest];
  assert.deepEqual(mergeOutlineTurns(recent, middle, earlier), [oldest, middle, newest]);
  assert.equal(mergeOutlineTurns(recent, middle, earlier)[1], middle);
  assert.equal(mergeOutlineTurns(recent, null, earlier).at(-1), newest);
  assert.deepEqual(mergeOutlineTurns(recent, newest, earlier), [oldest, earlier[1], newest]);
  assert.deepEqual(mergeOutlineTurns(recent, middle, [oldest, oldest]), [oldest, middle, newest]);
  assert.deepEqual(recent, [newest]);
  assert.deepEqual(earlier.map(entry => entry.id), ["newest", "middle", "oldest"]);
});

test("exact terminal numbers use the entire trimmed query", () => {
  assert.equal(exactTerminalNumber("  #0010  "), 10);
  assert.equal(exactTerminalNumber("#0"), 0);
  for (const text of ["", "#", "#-1", "#2.0", "report #2", "#2 notes"]) {
    assert.equal(exactTerminalNumber(text), null);
  }
});

test("literal search returns original non-overlapping Unicode spans", () => {
  const text = "🙂K.[7] k.[7] ſ ı";
  assert.deepEqual(literalSearchRanges(text, "K.[7]"), { starts: [2, 8], ends: [7, 13] });
  assert.deepEqual(literalSearchRanges(text, "s"), { starts: [14], ends: [15] });
  assert.deepEqual(literalSearchRanges("ı", "i"), { starts: [], ends: [] });
  assert.deepEqual(literalSearchRanges("aaaaa", "aa"), { starts: [0, 2], ends: [2, 4] });
  assert.deepEqual(literalSearchRanges("anything", ""), { starts: [], ends: [] });
});

test("per-line ranges skip absent lines and later matches on a matching line", (t) => {
  const rows = Array.from({ length: 512 }, (_, i) => i % 128 === 0 ? "🙂 K9 k9 K9" : "quiet");
  const text = rows.join("\n"), lines = [0], starts = [];
  for (const [index, row] of rows.entries()) {
    if (index % 128 === 0) starts.push(lines[index] + 3);
    if (index + 1 < rows.length) lines.push(lines[index] + row.length + 1);
  }
  const exec = RegExp.prototype.exec;
  let probes = 0;
  t.mock.method(RegExp.prototype, "exec", function (value) {
    if (this.global && this.source === "k9") probes++;
    return exec.call(this, value);
  });
  assert.deepEqual(literalSearchRanges(text, "k9", {}, lines), {
    starts, ends: starts.map(start => start + 2),
  });
  assert(probes <= starts.length + 1, `probed the output ${probes} times for ${starts.length} matching lines`);
});

test("per-line search skips distant gaps and advances through adjacent matching lines", () => {
  const matching = "🙂 hit hit\n".repeat(128);
  const text = matching + "quiet\n".repeat(8192) + matching;
  const starts = [...text.matchAll(/hit hit/g)].map(match => match.index);
  let reads = 0;
  const lines = new Proxy(lineStartOffsets(text), {
    get(target, key) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return target[key];
    },
  });
  assert.deepEqual(literalSearchRanges(text, "hit", {}, lines), {
    starts, ends: starts.map(start => start + 3),
  });
  assert(reads < 4 * starts.length, `read ${reads} boundaries for ${starts.length} matches`);
});

test("per-line ranges keep literal matches inside a single logical line", () => {
  for (const query of ["K", "K".repeat(260), "K".repeat(2050)]) {
    const rows = [`𐐀${query} ${query.toLowerCase()}`, "", `${query} ${query}`, ""];
    const text = rows.join("\n");
    const lines = [0, rows[0].length + 1, rows[0].length + 2, text.length];
    for (const wholeWords of [false, true]) {
      for (const caseSensitive of [false, true]) {
        const options = { wholeWords, caseSensitive };
        const starts = [], ends = [];
        for (const [i, from] of lines.entries()) {
          const first = literalSearchRanges(text.slice(from, lines[i + 1]), query, options);
          if (first.starts.length) {
            starts.push(from + first.starts[0]);
            ends.push(from + first.ends[0]);
          }
        }
        assert.deepEqual(literalSearchRanges(text, query, options, lines), { starts, ends });
      }
    }
  }
  const text = "head\n\ntail\ntail\n";
  const lines = [0, 5, 6, 11, 16];
  assert.deepEqual(literalSearchRanges(text, "\n", { wholeWords: true }, lines), { starts: [5], ends: [6] });
  assert.deepEqual(literalSearchRanges(text, "tail\n", {}, lines), { starts: [6, 11], ends: [11, 16] });
  assert.deepEqual(literalSearchRanges(text, "\ntail", {}, lines), { starts: [], ends: [] });
});

test("a saved excerpt identifies the selected visible occurrence", () => {
  const text = "🌊 Straße before\nSTRASSE after.";
  const second = [...indexedMessageMatches(text, "strasse")][1];
  const excerpt = "🌊 Straße before STRASSE after.";
  const range = second;
  assert(savedExcerptMatches(text, second.start, second.end, excerpt, range, true));
  const stale = "STRASSE added. " + text;
  const shifted = [...indexedMessageMatches(stale, "strasse")][1];
  assert(!savedExcerptMatches(stale, shifted.start, shifted.end, excerpt, range));
  assert(!savedExcerptMatches("test test", 0, 4, "test", { start: 0, end: 4 }));
  assert(savedExcerptMatches("... test ...", 4, 8, "... test ...", { start: 4, end: 8 }));
  for (const [original, start, changed] of [
    ["... tide", 4, "changed prefix tide"], ["tide ...", 0, "tide changed suffix"],
    ["…tide", 1, "changed prefix tide"], ["tide…", 0, "tide changed suffix"],
  ]) {
    const at = changed.indexOf("tide");
    assert(!savedExcerptMatches(changed, at, at + 4, original, { start, end: start + 4 }));
  }
  const before = "🌊".repeat(49), after = "☀".repeat(96), long = "x" + before + "tide" + after + "y";
  const native = "... " + before + "tide" + after + " ...";
  assert(savedExcerptMatches(long, 1 + before.length, 5 + before.length, native,
    { start: 4 + before.length, end: 8 + before.length }));
  const local = messageExcerpt(long, 1 + before.length, 4);
  assert(savedExcerptMatches(long, 1 + before.length, 5 + before.length, local.title, local.range, false, true));
});

test("saved user link labels map to literal text without counting destinations", () => {
  const raw = "Keep [**amberdock**](https://example.com/amberdock) then amberdock and `[p](url)`.";
  const view = savedUserLinks(raw);
  assert.equal(view.text, "Keep amberdock then amberdock and `[p](url)`.");
  const slice = q => [...indexedMessageMatches(view.text, q)].map(m => view.sourceRanges(m.start, m.end));
  assert.deepEqual(slice("amberdock").map(r => r[0].start), [raw.indexOf("amberdock"), raw.lastIndexOf("amberdock")]);
  assert.deepEqual(slice("amberdock then")[0].map(r => raw.slice(r.start, r.end)), ["amberdock", " then"]);
  assert.equal(savedUserLinks("`[label](url)`"), undefined);
  assert.equal(savedUserLinks(raw, []), undefined);
  const entity = "🎣 [A &amp; B](target \"title\")";
  const edits = [
    { start: 3, end: 4, text: "" }, { start: 6, end: 11, text: "&" },
    { start: 13, end: entity.length, text: "" },
  ];
  const verified = savedUserLinks(entity, edits);
  assert.equal(verified.text, "🎣 A & B");
  assert.deepEqual(verified.sourceRanges(5, 6), [{ start: 6, end: 11 }]);
  assert.deepEqual(verified.sourceRanges(3, 8), [{ start: 4, end: 13 }]);
  assert.throws(() => savedUserLinks(entity, [...edits, edits[0]]), /prompt changed/i);
});

test("saved assistant matches map normalized Markdown whitespace back to UTF-16 ranges", () => {
  const text = "🌕 Straße\u00a0inlet / STRASSE  \n\tinlet. A\u0085B A\ufeffB";
  const query = "strasse inlet";
  assert.deepEqual([...savedMarkdownMatches(text, query)].map(m => text.slice(m.start, m.end)),
    ["Straße\u00a0inlet", "STRASSE  \n\tinlet"]);
  assert.deepEqual([...savedMarkdownMatches(text, "A B")].map(m => text.slice(m.start, m.end)), ["A\u0085B"]);
  assert.deepEqual([...indexedMessageMatches(text, query)], []);
  assert(!savedExcerptMatches("raw  A", 5, 6, "raw A", { start: 4, end: 5 }));
});

test("indexed conversation search counts all spellings and preserves source offsets", () => {
  const spans = (text, query) => Array.from(indexedMessageMatches(text, query), m => [m.start, m.end]);
  assert.deepEqual(spans("🙂 Straße STRASSE Straße", "strasse"), [[3, 9], [10, 17], [18, 24]]);
  assert.deepEqual(spans("ﬃ FFI ﬃ", "f"), [[0, 1], [2, 3], [3, 4], [6, 7]]);
  assert.deepEqual(spans("ﬃ FFI ﬃ", "fi"), [[0, 1], [3, 5], [6, 7]]);
  assert.deepEqual(spans("ID_12 / ID_12", "id_12"), [[0, 5], [8, 13]]);
  const mixed = "ﬃ: read 文 ID_12\r\nnext\tß!";
  assert.deepEqual(spans(mixed, "fi: READ 文 id_12\r\nNEXT\ts"), [[0, mixed.length - 1]]);
  assert.deepEqual(spans("İ i ı I", "i"), [[0, 1], [2, 3], [6, 7]]);
  assert.deepEqual(spans("İ i ı I", "\u0307"), [[0, 1]]);
  assert.deepEqual(spans("ςΣſ", "σσs"), [[0, 3]]);
  assert.deepEqual(spans("𐐀ab𐐨", "𐐨"), [[0, 2], [4, 6]]);
  for (const [upper, lower] of [
    ["\u1c89", "\u1c8a"], ["\ua7cb", "\u0264"],
    ["\u{10d50}", "\u{10d70}"], ["\u{16ea0}", "\u{16ebb}"],
  ]) {
    assert.deepEqual(spans(upper + lower, lower), [[0, upper.length], [upper.length, upper.length + lower.length]]);
  }
  assert.deepEqual(spans("anything", ""), []);
});

test("turn search folds text on both sides of an exceptional case mapping", () => {
  const term = "ΟΣİı\u{16ea0}StraßeΣ";
  const text = "ςσİI\u{16ebb}STRASSEσ / οςi\u0307ı\u{16ebb}STRASSEς";
  const start = text.indexOf("/") + 2;
  assert.deepEqual([...indexedMessageMatches(text, term)], [{ start, end: text.length }]);
});

test("search maps repeated characters of different widths back to the original message", () => {
  const part = "ß漢🙂ﬃ𐐀", text = part.repeat(512) + " Finish";
  const last = part.length * 511;
  const matches = [...indexedMessageMatches(text, "ss漢🙂ffi𐐨")];
  assert.equal(matches.length, 512);
  assert.deepEqual(matches.at(-1), { start: last, end: last + part.length });
  assert.deepEqual([...indexedMessageMatches(text, "finish", { wholeWord: true })],
    [{ start: text.length - 6, end: text.length }]);
});

test("saved message options find overlapping candidates and map whole words to original Unicode text", () => {
  const spans = (text, query, options) => [...indexedMessageMatches(text, query, options)].map(({ start, end }) => [start, end]);
  const exact = { caseSensitive: true }, words = { wholeWord: true };
  assert.deepEqual(spans("aAA", "AA", exact), [[1, 3]]);
  assert.deepEqual(spans("xa-a-a ", "a-a", words), [[3, 6]]);
  assert.deepEqual(spans("ﬃ Straße STRASSE", "strasse", words), [[2, 8], [9, 16]]);
  assert.deepEqual(spans("ﬃﬃ! ﬃ", "fi", words), [[4, 5]]);
  assert.deepEqual(spans("Straße STRASSE", "strasse", { ...exact, ...words }), []);
  assert.deepEqual(spans("é _é é1 漢é é́ 🙂é", "é", words), [[0, 1], [16, 17]]);
  const text = "xA-A-A\n\nＡＡ";
  assert.deepEqual([...savedMarkdownMatches(text, "A-A", { ...exact, ...words })], [{ start: 3, end: 6 }]);
});

test("long wrapped selections retain Unicode case folding and exact offsets", () => {
  const prefix = "文".repeat(40000), query = prefix + "K🙂", hit = prefix + "k🙂";
  const text = "文".repeat(17) + hit + hit;
  assert.deepEqual(literalSearchRanges(text, query), {
    starts: [17, 17 + hit.length], ends: [17 + hit.length, text.length],
  });
  assert.deepEqual(literalSearchRanges(text, prefix + "x"), { starts: [], ends: [] });
});

test("literal case-sensitive matches retain original Unicode offsets for short and long terms", () => {
  const exact = { caseSensitive: true };
  const text = "🙂 K.[7] K.[7] k.[7]";
  assert.deepEqual(literalSearchRanges(text, "K.[7]", exact), { starts: [9], ends: [14] });
  const query = "Σ🙂".repeat(800) + "[K]";
  const lower = query.toLowerCase(), long = lower + query + lower;
  assert.deepEqual(literalSearchRanges(long, query, exact), { starts: [lower.length], ends: [lower.length + query.length] });
  assert.equal(literalSearchRanges(long, query).starts.length, 3);
});

test("related Find queries use the active literal case rules", () => {
  const long = "a".repeat(2049) + "K";
  for (const [short, longQuery] of [
    ["marker", "COBALT-MARKER"], ["σ", "ς"], ["ſ.[", "S.[x"], [long, long.toUpperCase() + "x"],
  ]) {
    assert.equal(relatedSearchQueries(short, longQuery, false), true);
    assert.equal(relatedSearchQueries(longQuery, short, false), true);
    assert.equal(relatedSearchQueries(short, longQuery, true), false);
  }
  for (const [previous, current] of [["", "marker"], ["", ""], ["ß", "SS"], ["ı", "I"], ["cobalt", "marker"]])
    assert.equal(relatedSearchQueries(previous, current, false), false);
  assert.equal(relatedSearchQueries("marker", "cobalt-marker", true), true);
});

test("whole words exclude Unicode identifier neighbors and respect Match case", () => {
  for (const query of ["port", "port".repeat(513)]) {
    const prefix = [
      "re" + query, query + "_name", query + "2",
      "𐐀" + query, query + "字", query + "\u0301", "\u0301" + query,
    ].join(" ") + " 🙂";
    const text = prefix + query + "." + query.toUpperCase();
    const first = prefix.length, second = first + query.length + 1;
    assert.deepEqual(literalSearchRanges(text, query, { wholeWords: true }), {
      starts: [first, second], ends: [first + query.length, text.length],
    });
    assert.deepEqual(literalSearchRanges(text, query, { wholeWords: true, caseSensitive: true }), {
      starts: [first], ends: [first + query.length],
    });
  }
});

test("a rejected whole-word candidate can overlap the next literal match", () => {
  for (const query of ["a-a", "a-".repeat(128) + "a", "a-".repeat(1024) + "a"]) {
    const text = "x" + query + "-a " + query + "-a";
    const second = query.length + 4;
    assert.deepEqual(literalSearchRanges(text, query, { wholeWords: true }), {
      starts: [3, second], ends: [3 + query.length, second + query.length],
    });
  }
});

test("loaded matches map the first locale-lowercase match back to its original UTF-16 span", () => {
  const range = (text, query, locale = "en-US") =>
    loadedMessageMatch(text, query.toLocaleLowerCase(locale), locale);
  assert.deepEqual(range("İstanbul 🧵 CHALK, chalk", "chalk"), {
    start: 12,
    end: 17,
  });
  assert.deepEqual(range("İ before later i", "i"), { start: 0, end: 1 });
  assert.deepEqual(range("İ before later i", "i\u0307"), { start: 0, end: 1 });
  assert.deepEqual(range("İstanbul", "\u0307s"), { start: 0, end: 2 });
  assert.deepEqual(range("İstanbul", "\u0307s", "und"), { start: 0, end: 2 });
  assert.deepEqual(range("I\u0307", "\u0307", "und"), { start: 1, end: 2 });
  assert.deepEqual(range("Xİ", "xi"), { start: 0, end: 2 });
  assert.deepEqual(range("/ [.*] /", "[.*]"), { start: 2, end: 6 });
  assert.deepEqual(range("ΟΣ Σήμερα", "σ"), { start: 3, end: 4 });
  assert.deepEqual(range("I\u0307 chalk", "chalk", "tr"), { start: 3, end: 8 });
  assert.deepEqual(range("I\u0307", "i", "tr"), { start: 0, end: 2 });
  assert.deepEqual(range("Paper I\u0327\u0307 dots", "\u0327", "tr"), {
    start: 7,
    end: 8,
  });
  assert.deepEqual(range("I\u0323\u0307", "\u0323", "tr"), {
    start: 1,
    end: 2,
  });
  assert.deepEqual(range("I\u0307\u0307", "\u0307", "tr"), {
    start: 2,
    end: 3,
  });
  assert.deepEqual(range("I\u0301 chalk", "chalk", "lt"), { start: 3, end: 8 });
  assert.deepEqual(range("I\u0301", "\u0301", "lt"), { start: 1, end: 2 });
  assert.equal(range("İstanbul", "absent"), null);
});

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

test("message finder and turn outline excerpts keep whole characters and highlight the original match", () => {
  for (const before of [8, 40]) {
    for (const edge of ["🚀", "e\u0301", "👩🏽‍💻", "🇯🇵", "\r\n"]) {
      const left = edge + "a".repeat(before - 1);
      const right = "b".repeat(99) + edge;
      const text = "earlier " + left + "HIT" + right + " later";
      const { title, range } = messageExcerpt(text, text.indexOf("HIT"), 3, before);
      assert.equal(title, "…" + left + "HIT" + right + "…");
      assert.equal(title.slice(range.start, range.end), "HIT");
    }
  }
});

test("search excerpts find a safe cut near the match without a grapheme segmenter", (t) => {
  const segmenter = Intl.Segmenter;
  t.after(() => { Intl.Segmenter = segmenter; });
  Intl.Segmenter = undefined;
  const chunk = "x".repeat(200);
  const text = chunk + " 🚀" + "a".repeat(39) + "HIT" + "b".repeat(99) + "🚀 " + chunk;
  const { title, range } = messageExcerpt(text, text.indexOf("HIT"), 3);
  assert.equal(title, "… 🚀" + "a".repeat(39) + "HIT" + "b".repeat(99) + "🚀 …");
  assert.equal(title.slice(range.start, range.end), "HIT");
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

test("session prose excerpts keep whole nearby words and the exact source match", () => {
  const parts = (text, query) =>
    catalogMatchParts(text, sessionSearchPattern(query), "words");
  assert.deepEqual(parts("The report service was temporarily unavailable while refreshing totals.", "TEMPORARILY UNAVAILABLE"), [
    "…was ", "temporarily unavailable", " while refreshing totals.",
  ]);
  assert.deepEqual(parts("The provider sent a result.", "sent"), [
    "…provider ", "sent", " a result.",
  ]);
  assert.deepEqual(parts("Loading was unavailable.", "available"), [
    "…was un", "available", ".",
  ]);
  assert.deepEqual(catalogMatchParts("The provider finished syncing.", sessionSearchPattern("finished"), "compact-words"), [
    "…", "finished", " syncing.",
  ]);
  assert.deepEqual(catalogMatchParts("The provider failed.", sessionSearchPattern("failed"), "compact-words"), [
    "…", "failed", ".",
  ]);
  const padding = " review".repeat(17);
  assert.deepEqual(parts("Ready" + padding + " pending.", "ready"), [
    "", "Ready", padding,
  ]);
  const trailing = " " + "x".repeat(115);
  assert.deepEqual(parts("Ready" + trailing + " checking.", "ready"), [
    "", "Ready", trailing,
  ]);
});

test("prose excerpts keep unbroken tokens and complete graphemes at the edges", () => {
  const token = "/lib/fixtures/" + "m".repeat(10000) + "012345MatchID" + "x".repeat(300);
  const pattern = sessionSearchPattern("MatchID");
  assert.deepEqual(catalogMatchParts(token, pattern, "words"), [
    "…012345", "MatchID", "x".repeat(120),
  ]);
  const joined = "👩🏽‍💻";
  const text = "Check " + joined + " marked" + "x".repeat(119) + joined;
  assert.deepEqual(catalogMatchParts(text, sessionSearchPattern("marked"), "words"), [
    "…" + joined + " ", "marked", "x".repeat(119) + joined,
  ]);
  assert.deepEqual(catalogMatchParts("הדוח נמנע בעקבות תקלה was RetryLimit.", sessionSearchPattern("retrylimit"), "words"), [
    "…was ", "RetryLimit", ".",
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

test("pasted session IDs preserve the first occurrence and leave ordinary searches alone", () => {
  const page = new URL("https://console.example/");
  const a = "abc00000-0000-4000-a000-000000000001";
  const b = "abc00000-0000-4000-a000-000000000002";
  const parse = text => pastedSessionLink(text, page);
  for (const separator of [" ", "\r\n", "\t"]) {
    assert.deepEqual(parse([b.toUpperCase(), a, b].join(separator)), {
      idsOnly: true, links: [{ main: b, side: null }, { main: a, side: null }],
    });
  }
  assert.deepEqual(parse(`${a} ${a}`), { idsOnly: true, links: [{ main: a, side: null }] });
  assert.equal(parse(`${a}\n`), null);
  assert.equal(parse(`mentions ${a} ${b}`), null);
  assert.equal(parse(`${a} ${b.slice(0, -1)}`), null);
  assert.ok(parse(`${a} ${page}?thread=${b}#token=example`).error);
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

test("Markdown session exports use their validated destinations in copied order", () => {
  const page = new URL("https://console.example/install(a)&amp;/");
  const first = "f5200000-0000-4000-a000-000000000001";
  const second = "f5200000-0000-4000-a000-000000000002";
  const encoded = "https://console.example/install(a)&amp;amp;/";
  const url = (id) => `${encoded}?thread=${id}`;
  const bullet = (label, target) => `- [${label}](<${target}>)`;
  const label = String.raw`Ledger \[v2\] \\ \&amp; 🧪 https://elsewhere\.example/path?(review)`;
  const a = bullet(label, url(second));
  const b = bullet("Old name", url(first));
  for (const separator of ["\n", "\r\n", " ", "\t"]) {
    assert.deepEqual(pastedSessionLink([a, b, a].join(separator), page), {
      links: [
        { main: second, side: null },
        { main: first, side: null },
      ],
    });
  }
  assert.deepEqual(pastedSessionLink(a, page), { main: second, side: null });
  assert.deepEqual(pastedSessionLink(a.slice(2), page), { main: second, side: null });
  const plain = new URL("https://console.example/");
  assert.deepEqual(
    pastedSessionLink(`[Review this turn](${plain}?thread=${first}&amp;side=${second}&amp;focusTurn=first%20draft)`, plain),
    { main: first, side: second, turn: "first draft" },
  );
  assert.deepEqual(
    pastedSessionLink(`- [Note](${plain}?thread=${first})`, plain),
    {
      main: first,
      side: null,
    },
  );
  for (const text of [
    `${b} trailing text`,
    `${b.slice(2)} trailing text`,
    `${b.slice(2)} ${a}`,
    `${b} ${a.slice(2)}`,
    `Prose ${a}`,
    `${b} ${page}?thread=${first}`,
    `${b} - [Missing delimiter](${url(second)}`,
    `${b} - [Other](https://example.org/guide)`,
    bullet(
      "Other installation",
      url(first).replace("console.example", "example.org"),
    ),
    bullet(
      "Credentials",
      url(first).replace("console.example", "guest@console.example"),
    ),
    bullet("Fragment", `${url(first)}#token=fixture`),
    bullet("Extra parameter", `${url(first)}&amp;token=fixture`),
    bullet("Repeated thread", `${url(first)}&amp;thread=${second}`),
    bullet("Missing ID", `${encoded}?thread=bad`),
    `- [${page}?thread=${first}](https://docs.example/guide)`,
    `- [${page}#token=fixture](https://docs.example/guide)`,
  ]) {
    assert.equal(typeof pastedSessionLink(text, page)?.error, "string", text);
  }
  assert.equal(
    pastedSessionLink("- [Docs](https://example.org/guide)", page),
    null,
  );
});

test("pasted turn links preserve opaque identifiers and distinguish destinations within one main or side", () => {
  const page = new URL("https://console.example/agent/");
  const main = "f1690000-0000-4000-a000-000000000001";
  const side = "f1690000-0000-4000-a000-000000000002";
  function link(turn, sideId = null) {
    const url = new URL(page);
    url.searchParams.set("thread", main);
    if (sideId) url.searchParams.set("side", sideId);
    if (turn != null) url.searchParams.set("focusTurn", turn);
    return url.href;
  }
  const parse = (s) => pastedSessionLink(s, page);
  const opaque = "turn: A + ?/#\\=§ % 🪴 ";
  for (const turn of [
    opaque,
    "abc",
    "ABC",
    "🪴".repeat(512),
    "a".repeat(512),
  ]) {
    assert(validTurnLinkId(turn));
    assert.deepEqual(parse(link(turn)), { main, side: null, turn });
    assert.deepEqual(parse(link(turn, side)), { main, side, turn });
  }
  for (const value of [
    null,
    undefined,
    {},
    true,
    1,
    "",
    "   ",
    "a\u0000b",
    "a\u001fb",
    "\u007f",
    "a\u0085b",
    "\u009f",
    "\ud800",
    "\udfff",
    "🪴".repeat(513),
    "a".repeat(513),
  ])
    assert.equal(validTurnLinkId(value), false);
  const multi = [
    link(opaque),
    link(opaque, side),
    link("A"),
    link("a"),
    link(null),
    link("A"),
    link(opaque),
  ];
  assert.deepEqual(parse(multi.join("\n")).links, [
    { main, side: null, turn: opaque },
    { main, side, turn: opaque },
    { main, side: null, turn: "A" },
    { main, side: null, turn: "a" },
    { main, side: null },
  ]);
  for (const value of [
    link(""),
    link(" "),
    link("a\rb"),
    link("x".repeat(513)),
    link("abc") + "&focusTurn=again",
    link(null).replace("thread=", "focusTurn="),
    link(opaque) + "&unknown=1",
    link("abc") + "#token=fake",
    link(opaque).replace("console.example", "other.example"),
  ]) {
    assert.equal(typeof parse(value)?.error, "string", value);
    assert.equal(typeof parse(link("ok") + "\n" + value)?.error, "string");
  }
  const parent = { name: "Triage", cwd: "/sample" };
  assert.deepEqual(
    linkedSessionLabels(parent, null, (t) => t.name),
    { title: "Triage", detail: "Linked session · /sample" },
  );
  assert.deepEqual(
    linkedSessionLabels(parent, { name: "Review" }, (t) => t.name, opaque),
    { title: "Review", detail: `Turn ${opaque} · Side chat · Triage` },
  );
});

test("describes requested recorded-diff rows from a canonical selection", () => {
  const thread = { name: "Review", cwd: "/project" };
  const file = "folder/part/compare #.js";
  const review = { path: "", turn: null, scope: null, pick: null };
  const token = (mask, path = file) => JSON.stringify(["turn-A", path, "a".repeat(64), mask]);
  const label = (fields) => linkedSessionLabels(thread, null, (t) => t.name, null, { ...review, ...fields });
  assert.equal(label({ pick: token("4A==") }).requested, "3 rows requested · compare #.js");
  assert.equal(label({ pick: token("AAE="), path: file, turn: "turn-A" }).requested, "1 row requested · compare #.js");
  assert.equal(label({ pick: token("gQAB") }).requested, "3 rows requested · compare #.js");
  assert.equal(label({ pick: token("AQ==", null) }).requested, "1 row requested");
  assert.equal(label({ pick: token("AQ==", "C:\\work\\<read>.txt") }).requested, "1 row requested · <read>.txt");
  assert.equal(label({ pick: token("AQ==", "/project/" + "long-".repeat(12) + "final-test.ts") }).requested.endsWith("final-test.ts"), true);
  for (const invalid of [token(""), token("AA=="), token("AQA="), token("%%%"), token("AQ"), token("AR=="), token("AQ==", "bad\nname"), token(btoa("x".repeat(501))), "[]", "{"]) {
    assert.equal(label({ pick: invalid }).requested, "Selection requested");
  }
  assert.equal(label({ pick: token("4A=="), path: "outer.js" }).requested, "Selection requested · outer.js");
  assert.equal(label({ pick: token("4A=="), turn: "elsewhere" }).requested, "Selection requested");
  assert.equal(label({ pick: null }).requested, undefined);
});

test("recorded diff links retain file, turn and selection while rejecting mixed routes", () => {
  const page = new URL("https://console.example/app/"),
    main = "f5200000-0000-4000-a000-000000000001",
    side = "f5200000-0000-4000-a000-000000000002";
  const path = "src/a + #?.rs", turn = "turn A +, §";
  const pick = JSON.stringify([turn, path, "0".repeat(64), "AQ=="]);
  const route = new URL(page);
  route.search = new URLSearchParams({ thread: main, side, view: "diff", diff: path, turn, scope: "turn", pick });
  const parse = (s) => pastedSessionLink(s, page);
  const review = { path, turn, scope: "turn", pick };
  assert.deepEqual(parse(route.href), { main, side, review });
  const next = new URL(route);
  next.searchParams.set("pick", pick.replace("AQ==", "Ag=="));
  assert.deepEqual(parse([route, next, route].join("\n")).links, [
    { main, side, review },
    { main, side, review: { ...review, pick: next.searchParams.get("pick") } },
  ]);
  assert.deepEqual(parse(`${page}?thread=${main}&view=diff&diff=`), {
    main, side: null, review: { path: "", turn: null, scope: null, pick: null },
  });
  for (const invalid of [
    "worktree=/project", "compare=staged", "file=other.rs", "focusTurn=else",
    "turn=else", "diff=else", "pick=else", "scope=turn", "token=fixture",
  ]) assert(parse(route.href + "&" + invalid).error, invalid);
  for (const key of ["thread", "diff", "view", "turn"]) {
    const missing = new URL(route);
    missing.searchParams.delete(key);
    assert(parse(missing.href).error, key);
  }
  assert(parse(route.href + "#token=fixture").error);
  assert(parse(route.href.replace("console.example", "another.example")).error);
  assert(parse(route.href.replace("/app/", "/elsewhere/")).error);
  const scope = new URL(route);
  scope.searchParams.set("scope", "worktree");
  assert(parse(scope.href).error);
  const primary = new URL(route);
  primary.searchParams.set("thread", " " + main);
  assert(parse(primary.href).error);
});
