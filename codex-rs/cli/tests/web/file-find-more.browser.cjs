const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { checkTouchTargets } = require("./file-find.browser.cjs");
const { download } = require("./file-preview.browser.cjs");

const initial = 128 * 1024, maximum = 1024 * 1024;
const passage = "The field team followed the marked trail.\n";
const prefix = "Station west\nStation east\nwaypoint WaypointExtra\n"
  .padEnd(initial - 4, passage) + " Way";
const text = (prefix + "point Waypoint\nStation north\n").padEnd(maximum + 10, passage);
const id = "00000000-0000-4000-8000-000000000076";

async function verify(browser, mobile) {
  const context = await browser.newContext({
    viewport: { width: mobile ? 320 : 1100, height: 800 },
    hasTouch: mobile, isMobile: mobile, reducedMotion: "reduce",
  });
  try {
    await fixture([id], ({ method, id, peer }) => {
      if (method !== "web/preferences/get") return false;
      peer.send(JSON.stringify({ id, result: {
        colorScheme: "system", palette: "github", mobileFontSizes: { other: 24 },
      } }));
      return true;
    })(context);
    let fail = false, held;
    const reads = [];
    await context.route("**/local-file/preview", async (route) => {
      const request = route.request(), path = request.postDataJSON().path;
      const bytes = Number(request.headers()["x-codex-preview-text-bytes"]);
      reads.push(bytes);
      if (bytes > initial) {
        if (held) await held;
        if (fail) return route.fulfill({ status: 503, json: { error: "Try the file again." } });
      }
      const limit = path.endsWith("/retry.txt") ? 512 * 1024 : maximum;
      const size = Math.min(bytes, limit);
      await route.fulfill({ json: {
        kind: "text", path, name: path.split("/").at(-1), size: text.length,
        text: text.slice(0, size), truncated: true,
        ...(!path.endsWith("/older.txt") && {
          textPreviewBytes: size, maxTextPreviewBytes: limit,
          textPreviewPosition: request.headers()["x-codex-preview-text-position"],
        }),
      } });
    });
    const page = await context.newPage();
    const panel = page.locator("#file-preview"), pane = panel.locator("#file-preview-content");
    const form = panel.locator("#file-preview-find-form");
    const query = form.locator("#file-preview-query"), more = form.getByRole("button", { name: "Search more", exact: true });
    const counter = form.locator("#file-preview-find-count");
    const matchCase = form.getByLabel("Match case"), wholeWords = form.getByLabel("Whole words");
    const perLine = form.getByRole("checkbox", { name: "One match per line" });
    await page.goto(`${origin}/?thread=${id}#token=fixture`);
    await page.locator('#connection[data-state="connected"]').waitFor({ state: "attached" });
    async function open(name) {
      reads.length = 0;
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith("/local-file/preview")),
        page.evaluate(name => {
          const url = new URL(location.href);
          url.searchParams.set("file", `/project/${name}.txt`);
          url.searchParams.delete("previewBytes");
          history.pushState(null, "", url);
          dispatchEvent(new PopStateEvent("popstate"));
        }, name),
      ]);
      await panel.getByRole("button", { name: "Find in file" }).click();
      await query.waitFor();
      assert(await more.isHidden() || await more.isDisabled());
    }
    await open("boundary");
    if (mobile) {
      await query.fill("Station");
      await more.waitFor();
      await checkTouchTargets(form);
    }
    const matchingLines = form.getByRole("button", { name: "Download matching lines in preview", exact: true });
    await query.fill("Way");
    await matchCase.check();
    await wholeWords.check();
    await perLine.check();
    await counter.filter({ hasText: /^1 of 1 line in preview$/ }).waitFor();
    assert(await matchingLines.isDisabled());
    await query.fill("Waypoint");
    await counter.filter({ hasText: /^No matching lines in preview$/ }).waitFor();
    assert.deepEqual(reads, [initial]);
    if (mobile) {
      await page.setViewportSize({ width: 568, height: 320 });
      assert.equal(await form.evaluate(el => getComputedStyle(el).fontSize), "24px");
      await query.fill("Station");
      await counter.filter({ hasText: /^1 of 2 lines in preview$/ }).waitFor();
      await checkTouchTargets(form);
      await query.fill("Waypoint");
      const visibleHeight = await pane.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0);
      });
      assert(visibleHeight >= 44, `File contents have ${visibleHeight}px of visible height`);
      await more.tap();
    } else {
      await query.focus();
      for (let n = 0; n < 8 && !await more.evaluate(el => el === document.activeElement); n++)
        await page.keyboard.press("Tab");
      assert(await more.evaluate(el => el === document.activeElement));
      await more.press("Enter");
    }
    await counter.filter({ hasText: /^1 of 1 line in preview$/ }).waitFor();
    await page.waitForFunction(() => {
      const [range] = CSS.highlights.get("file-preview-find") || [];
      if (range?.toString() !== "Waypoint") return false;
      const hit = range.getBoundingClientRect();
      const viewport = document.getElementById("file-preview-content").getBoundingClientRect();
      return hit.height > 0 && hit.top >= Math.max(viewport.top, 0) &&
        hit.bottom <= Math.min(viewport.bottom, innerHeight);
    });
    assert.deepEqual(reads, [initial, maximum]);
    assert.equal(new URL(page.url()).searchParams.get("previewBytes"), String(maximum));
    assert.equal(await panel.locator("#file-preview-notice-text").textContent(),
      "Showing the first 1.0 MiB. Download the file to read it all.");
    assert.equal(await query.inputValue(), "Waypoint");
    assert(await matchCase.isChecked() && await wholeWords.isChecked() && await perLine.isChecked());
    assert(await more.isHidden() || await more.isDisabled());
    await download(page, () => mobile ? matchingLines.tap() : matchingLines.press("Enter"), "boundary.txt-preview-matches.txt",
      text.slice(text.lastIndexOf("\n", initial - 1) + 1, text.indexOf("\n", initial) + 1));

    if (mobile) await page.setViewportSize({ width: 320, height: 800 });
    await open("retry");
    await query.fill("Station");
    await query.press("Enter");
    await counter.filter({ hasText: /^2 of 2 in preview$/ }).waitFor();
    fail = true;
    await more.click();
    await panel.getByText("Could not refresh. Showing the last preview.").waitFor();
    assert.equal(await query.inputValue(), "Station");
    fail = false;
    await more.click();
    await counter.filter({ hasText: /^2 of 3 in preview$/ }).waitFor();
    assert.deepEqual(reads, [initial, 512 * 1024, 512 * 1024]);

    await open("pending");
    await query.fill("Waypoint");
    let release;
    held = new Promise(resolve => { release = resolve; });
    await Promise.all([
      page.waitForRequest(req => req.url().endsWith("/local-file/preview") &&
        Number(req.headers()["x-codex-preview-text-bytes"]) === maximum),
      more.click(),
    ]);
    await query.press("Escape");
    await form.waitFor({ state: "hidden" });
    release();
    await pane.locator("code").filter({ hasText: "Station north" }).waitFor();
    assert(await form.isHidden());
    assert.equal(await query.inputValue(), "");
    assert.equal(await page.evaluate(() => CSS.highlights.has("file-preview-find")), false);
    assert.deepEqual(reads, [initial, maximum]);

    await open("older");
    await query.fill("Station");
    await counter.filter({ hasText: /^1 of 2 in preview$/ }).waitFor();
    assert(await more.isHidden() || await more.isDisabled());
    assert.deepEqual(reads, [initial]);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const mobile of [false, true]) await verify(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
