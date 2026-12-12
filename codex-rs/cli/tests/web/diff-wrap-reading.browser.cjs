const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000181";
const frames = (page) =>
  page.evaluate(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
function change(path) {
  const n = 170;
  const lines = [
    `@@ -10,${n + 1} +20,${n + 1} @@ wrap ${path}`,
    "-old value",
    "+new value",
  ];
  for (let line = 1; line <= n; line++) {
    lines.push(
      ` // ${path} row ${line}. ${line % 3 === 0 ? "Compare the previous response with the current file contents before following this result. ".repeat(2) : "See the review."}`,
    );
  }
  return { path, kind: { type: "update" }, diff: lines.join("\n") + "\n" };
}
const files = Array.from({ length: 30 }, (_, n) =>
  change(`src/unit-${String(n + 1).padStart(2, "0")}.js`),
);
const turn = {
  id: "change",
  status: "completed",
  items: [
    { id: "edits", type: "fileChange", status: "completed", changes: files },
  ],
};
async function verify(browser, mobile, layout) {
  const p = await browser.newPage({
    viewport: { width: mobile ? 320 : 1320, height: mobile ? 720 : 840 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
  });
  p.setDefaultTimeout(7000);
  let socket;
  const prefs = {
    palette: "github",
    colorScheme: "light",
    desktopFontSizes: { other: 14 },
    mobileFontSizes: { other: 24 },
    diffLayout: layout,
  };
  const hit = (n) => (mobile ? n.tap() : n.click());
  const pane = p.locator("#diff-details"),
    wrap = p.locator("#diff-wrap");
  const path = "src/unit-16.js";
  const card = p
    .locator(".diff-file")
    .filter({ has: p.getByRole("button", { name: path, exact: true }) });
  async function measure(reference) {
    return reference.evaluate((n) => {
      const d = document.getElementById("diff-details"),
        r = n.getBoundingClientRect(),
        view = d.getBoundingClientRect(),
        w = Math.min(120, view.width / 2);
      return {
        offset: r.top - view.top,
        owner: n.closest(".diff-file").querySelector(".diff-file-toggle")
          .innerText,
        line: n.dataset.newLine,
        focus: document.activeElement.id || document.activeElement.className,
        mark: n.hasAttribute("data-line-selected"),
        hit: n.contains(
          document.elementFromPoint(
            view.left + w,
            r.top + Math.min(3, r.height / 2),
          ),
        ),
      };
    });
  }
  async function position(reference) {
    await reference.evaluate((n) => {
      const d = document.getElementById("diff-details");
      d.scrollTop +=
        n.getBoundingClientRect().top - d.getBoundingClientRect().top - 96;
    });
    await frames(p);
  }
  async function retained(reference, before) {
    await frames(p);
    await p.waitForTimeout(160);
    const after = await measure(reference);
    assert(
      after.hit,
      `Wrap lost ${before.owner} line ${before.line} (offset ${before.offset} -> ${after.offset})`,
    );
    assert(
      Math.abs(after.offset - before.offset) < 2,
      JSON.stringify({ before, after }),
    );
    return after;
  }
  try {
    await fixture([id], ({ method, id: request, params, peer }) => {
      socket = peer;
      let answer;
      if (method === "initialize") answer = { userAgent: "codex/0.174.0" };
      else if (method === "web/preferences/get") answer = prefs;
      else if (method === "thread/resume" || method === "thread/read")
        answer = {
          thread: {
            id,
            cwd: "/example",
            name: "Reading a long diff",
            status: { type: "idle" },
            canAcceptDirectInput: true,
          },
          initialTurnsPage: { data: [turn], nextCursor: null },
        };
      else return false;
      peer.send(JSON.stringify({ id: request, result: answer }));
      return true;
    })(p);
    await p.goto(`${origin}/?thread=${id}#token=test`);
    await hit(p.locator("#show-diff"));
    await card.waitFor({ state: "attached" });
    await card.evaluate((n) => {
      const d = document.getElementById("diff-details");
      d.scrollTop +=
        n.getBoundingClientRect().top - d.getBoundingClientRect().top;
    });
    const sample = card
      .locator(".diff-code.context")
      .filter({ hasText: `${path} row 55.` })
      .first();
    await sample.waitFor({ state: "attached" });
    assert((await pane.locator(".diff-deferred").count()) > 0);
    await position(sample);
    const before = await measure(sample);
    assert(before.hit);
    const prior = await wrap.getAttribute("aria-pressed");
    await sample.focus();
    const key = mobile ? "mobileViewerWrap" : "desktopViewerWrap";
    socket.send(
      JSON.stringify({
        method: "web/preferences/changed",
        params: { ...prefs, [key]: prior !== "true" },
      }),
    );
    await p.waitForFunction(
      (old) =>
        document.getElementById("diff-wrap").getAttribute("aria-pressed") !==
        old,
      prior,
    );
    await retained(sample, before);
    assert(await sample.evaluate((n) => n === document.activeElement));
    const excerpt = await sample.evaluate((n) => {
      const text = n.querySelector(".diff-line-text").firstChild;
      const selection = getSelection();
      selection.setBaseAndExtent(text, 4, text, 16);
      return selection.toString();
    });
    assert(excerpt.length > 0);
    await hit(wrap);
    await retained(sample, before);
    assert.equal(await wrap.getAttribute("aria-pressed"), prior);
    assert.equal(await p.evaluate(() => getSelection().toString()), excerpt);
    await p.evaluate(() => getSelection().removeAllRanges());
    assert(
      (await wrap.evaluate((e) => e === document.activeElement)) || mobile,
    );
    await hit(sample);
    assert((await measure(sample)).mark);
    await position(sample);
    const selected = await measure(sample);
    await wrap.focus();
    await p.keyboard.press("Enter");
    assert((await retained(sample, selected)).mark);
    assert(await wrap.evaluate((e) => e === document.activeElement));
    // Offscreen cards can lay out after a live patch update.
    const changed = [...files];
    changed[0] = {
      ...files[0],
      diff: files[0].diff.replace("old value", "earlier value"),
    };
    socket.send(
      JSON.stringify({
        method: "item/fileChange/patchUpdated",
        params: {
          threadId: id,
          turnId: "change",
          itemId: "edits",
          changes: changed,
        },
      }),
    );
    await retained(sample, selected);
    const top = await pane.evaluate((d) => d.scrollTop);
    await pane.focus();
    await p.keyboard.press("PageDown");
    await p.waitForFunction(
      (n) =>
        Math.abs(document.getElementById("diff-details").scrollTop - n) > 35,
      top,
    );
    await p.keyboard.press("n");
    await p.waitForFunction(() =>
      document.activeElement.classList.contains("diff-hunk-start"),
    );
  } finally {
    await p.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true])
      for (const layout of ["unified", "split"])
        await verify(b, mobile, layout);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e.stack);
  process.exitCode = 1;
});
