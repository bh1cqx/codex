const assert = require("node:assert/strict");
const { chromium, webkit, devices } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const tid = "00000000-0000-4000-8000-000000000001",
  target = "src/reader.ts";
const wide = "// A generated example " + "abcdefghijklmno".repeat(180);
function edit(path, rows, wideLine = false) {
  const lines = Array.from(
    { length: rows },
    (_, i) => ` const key${i} = entries[${i}];`,
  );
  lines[4] = "-return entry;";
  lines[5] = "+return checkedEntry;";
  if (wideLine) lines[8] = " " + wide;
  return {
    path,
    kind: { type: "update" },
    diff: `@@ -1,${rows - 1} +1,${rows - 1} @@\n${lines.join("\n")}\n`,
  };
}
function turn(id, changes) {
  return {
    id,
    status: "completed",
    items: [
      { id: id + "-files", type: "fileChange", status: "completed", changes },
    ],
  };
}
const file = (n) =>
    `src/features/section-${String(n).padStart(2, "0")}/details.ts`,
  old = (key, from, count) =>
    turn(
      key,
      Array.from({ length: count }, (_, n) =>
        edit(file(from + n), n % 7 === 0 ? 245 : 64, n % 5 === 0),
      ),
    );
function source(otherSize) {
  const pending = new Map();
  let prefs = {
    palette: "codex",
    colorScheme: "dark",
    diffLayout: "auto",
    ...(otherSize && { mobileFontSizes: { other: otherSize } }),
    mobileViewerWrap: false,
    desktopViewerWrap: false,
  };
  return {
    release(cursor, value) {
      const job = pending.get(cursor);
      assert(job, `Waiting for ${cursor}`);
      job(value);
      pending.delete(cursor);
    },
    async held(cursor) {
      for (let n = 0; !pending.has(cursor) && n < 250; n++)
        await new Promise((r) => setTimeout(r, 10));
      assert(pending.has(cursor), `Daemon requested ${cursor}`);
    },
    setup: fixture([tid], ({ id, method, params, peer }) => {
      const deliver = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "web/preferences/get") deliver(prefs);
      else if (method === "web/preferences/update") {
        Object.assign(prefs, params);
        deliver(prefs);
      } else if (method === "thread/resume")
        deliver({
          thread: {
            id: tid,
            cwd: "/workspace/report",
            name: "Review report calculations",
            status: { type: "idle" },
            canAcceptDirectInput: true,
          },
          initialTurnsPage: {
            data: [turn("latest", [edit(target, 320, true)])],
            nextCursor: "older-1",
          },
        });
      else if (method === "thread/turns/list" && params.cursor)
        pending.set(params.cursor, deliver);
      else return false;
      return true;
    }),
  };
}
async function probe(browser, width, capture = async () => {}) {
  const mobile = width < 800,
    ctx = await browser.newContext({
      ...(mobile ? devices["iPhone 13"] : {}),
      viewport: { width, height: mobile ? 844 : 860 },
      hasTouch: mobile,
      isMobile: mobile,
      deviceScaleFactor: mobile ? 3 : 1,
      colorScheme: "dark",
      locale: "en-US",
      timezoneId: "UTC",
      reducedMotion: "reduce",
    });
  try {
    const p = await ctx.newPage(),
      s = source(width === 320 ? 24 : undefined),
      errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("crash", () => errors.push("Renderer process crashed"));
    p.setDefaultTimeout(5500);
    await s.setup(p);
    await p.goto(`${origin}/?thread=${tid}#token=test`);
    await p.locator("#conversation-title").waitFor();
    await p.locator("#message").fill("Review draft");
    const full = p.getByRole("button", { name: "Full diff", exact: true });
    await (mobile ? full.tap() : full.click());
    const panel = p.locator("#diff-panel[open]");
    await panel.waitFor();
    await p.locator(".diff-file .diff-code").first().waitFor();
    await s.held("older-1");
    const files = p.locator("#diff-files-toggle");
    const options = p.locator("#diff-options-toggle");
    const filter = p.getByRole("searchbox", { name: "Filter changed files" });
    const layout = p.getByRole("combobox", { name: "Diff layout" });
    if (mobile) {
      assert.equal(await files.getAttribute("aria-expanded"), "false");
      assert.equal(await options.getAttribute("aria-expanded"), "false");
      assert(!(await filter.isVisible()));
      assert(!(await layout.isVisible()));
      assert(!(await p.locator("#diff-ask").isVisible()));
      await options.tap();
      assert.equal(await options.getAttribute("aria-expanded"), "true");
      await layout.focus();
      assert.equal(await p.evaluate(() => visualViewport.scale), 1);
      await options.tap();
    }
    const group = p
      .locator("#diff-changes .diff-file")
      .filter({ has: p.getByRole("button", { name: target, exact: true }) });
    const code = group
      .locator(".diff-line-text")
      .filter({ hasText: "return checkedEntry;" })
      .first();
    const frame = async () =>
      p.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
    await code.scrollIntoViewIfNeeded();
    await (mobile ? code.tap() : code.click());
    await frame();
    async function stats(stage) {
      await frame();
      const measures = await code.evaluate((n) => {
        const glyphText = n.querySelector(".diff-inline-change") || n;
        const text = document
            .createTreeWalker(glyphText, NodeFilter.SHOW_TEXT)
            .nextNode(),
          range = new Range();
        range.setStart(text, 0);
        range.setEnd(text, 1);
        const glyph = range.getBoundingClientRect(),
          rect = n.getBoundingClientRect(),
          pane = document
            .getElementById("diff-details")
            .getBoundingClientRect(),
          panel = document.getElementById("diff-panel").getBoundingClientRect();
        const row = n.closest(".diff-code"),
          pre = row.closest("pre"),
          viewport = visualViewport;
        const x = Math.max(
            0,
            Math.min(glyph.left + glyph.width / 2, innerWidth - 1),
          ),
          y = glyph.top + glyph.height / 2;
        return {
          inset: rect.top - pane.top,
          codeTop: rect.top,
          paneTop: pane.top,
          paneHeight: pane.height,
          visible: rect.top >= pane.top - 1 && rect.bottom <= pane.bottom + 1,
          hit: document.elementFromPoint(x, y)?.closest(".diff-code") === row,
          font: getComputedStyle(n).fontSize,
          glyphWidth: glyph.width,
          glyphHeight: glyph.height,
          lineHeight: rect.height,
          scale: viewport.scale,
          viewportWidth: viewport.width,
          panelWidth: panel.width,
          rootWidth: innerWidth,
          overflow: document.documentElement.scrollWidth - innerWidth,
          selected: row.hasAttribute("data-line-selected"),
          focusOnPatch: pre === document.activeElement,
          wide: pre.scrollWidth > pre.clientWidth + 500,
          linesMounted: document.querySelectorAll("#diff-changes .diff-code")
            .length,
          layoutFont: getComputedStyle(document.getElementById("diff-layout"))
            .fontSize,
          filterFont: getComputedStyle(document.getElementById("diff-filter"))
            .fontSize,
        };
      });
      await capture(p, { stage, width, ...measures });
      return { stage, ...measures };
    }
    const values = [await stats("initial")];
    const count = panel.locator(mobile ? "#diff-count" : "#diff-desktop-count");
    s.release("older-1", { data: [old("more", 0, 14)], nextCursor: "older-2" });
    await s.held("older-2");
    await count.getByText(mobile ? "15" : "15 files", { exact: true }).waitFor();
    if (width === 320) {
      const filePicker = panel.getByRole("button", {
        name: "Changed files",
        exact: true,
      });
      assert.equal(
        await filePicker.getAttribute("aria-describedby"),
        "diff-desktop-count",
      );
      assert.equal(await panel.locator("#diff-desktop-count").textContent(), "15 files");
      const close = panel.getByRole("button", { name: "Close", exact: true });
      const closeBox = await close.boundingBox();
      assert(closeBox.width >= 44 && closeBox.height >= 44);
      assert(await panel.locator("#diff-title").evaluate((title) => {
        const text = document.createRange();
        text.selectNodeContents(title);
        return text.getBoundingClientRect().width <= title.clientWidth + 1;
      }), "The title fits with large controls and a two-digit file count");
    }
    values.push(await stats("second"));
    s.release("older-2", { data: [old("oldest", 14, 28)], nextCursor: null });
    await count.getByText(mobile ? "43" : "43 files", { exact: true }).waitFor();
    values.push(await stats("last"));
    await panel.getByRole("button", { name: "Ask Codex about this" }).click();
    await panel.waitFor({ state: "hidden" });
    const draft = await p.locator("#message").inputValue();
    assert(
      draft.startsWith("Review draft") &&
        draft.includes(target) &&
        draft.includes("+return checkedEntry;"),
    );
    assert(!new URL(p.url()).searchParams.has("diff"));
    await p
      .getByRole("heading", { name: "Review report calculations" })
      .waitFor();
    await p.locator('[data-item-id="latest-files"]').waitFor();
    if (mobile) {
      await full.tap();
      await files.tap();
      await filter.fill("reader.ts");
      assert.equal(await p.evaluate(() => visualViewport.scale), 1);
      await panel
        .getByRole("navigation", { name: "Changed files" })
        .getByRole("button", { name: target, exact: true })
        .tap();
      assert.equal(await files.getAttribute("aria-expanded"), "false");
      assert.equal(new URL(p.url()).searchParams.get("diff"), target);
      await panel.getByRole("button", { name: "Close", exact: true }).tap();
      assert.equal(await p.locator("#message").inputValue(), draft);
    }
    return { width, values, errors };
  } finally {
    await ctx.close();
  }
}
async function verify(browser, width) {
  const { values, errors } = await probe(browser, width),
    initial = values[0];
  assert.deepEqual(errors, []);
  for (const r of values) {
    const label = `${browser.browserType().name()} ${width}px ${r.stage}`;
    assert(
      r.visible && r.hit && r.selected && r.focusOnPatch,
      `${label}: selected code lost at ${r.codeTop}px, pane starts ${r.paneTop}px`,
    );
    assert(
      Math.abs(r.inset - initial.inset) <= 2,
      `${label}: selected line moved within its pane`,
    );
    assert.equal(r.glyphHeight, initial.glyphHeight);
    assert.equal(r.glyphWidth, initial.glyphWidth);
    assert.equal(r.lineHeight, initial.lineHeight);
    assert(r.glyphHeight > 0 && r.glyphWidth > 0);
    assert(r.wide);
    assert(r.paneHeight >= 150);
    assert(Math.abs(r.scale - 1) < 0.01);
    assert(
      Math.abs(r.viewportWidth - width) <= 1 &&
        Math.abs(r.panelWidth - width) <= 1 &&
        r.overflow <= 1,
    );
    if (width < 800) {
      assert.equal(r.font, "12px");
      assert.equal(r.lineHeight, 18);
      assert(
        parseFloat(r.layoutFont) >= 16 && parseFloat(r.filterFont) >= 16,
        `${label}: mobile form fonts ${r.layoutFont}, ${r.filterFont}`,
      );
    }
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
      for (const w of [390, 320, 1280]) await verify(b, w);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { probe };
