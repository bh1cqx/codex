const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch, largeText = false) {
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1280, height: 740 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    const rows = Array.from({ length: 180 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      cwd: `/project/${i % 2 ? "editor" : "library"}`,
      name: `Task ${i}`,
      updatedAt: 1700000000 - i,
      status: i % 3 ? { type: "active", activeFlags: [] } : { type: "idle" },
      historyMode: "paginated",
    }));
    const ids = rows.map((row) => row.id);
    let failPage = false;
    let recovery;
    await fixture(ids, ({ method, params, id, peer }) => {
      let result;
      if (method === "web/preferences/get")
        result = {
          palette: "github",
          colorScheme: "system",
          sessionListWidth: 260,
          mobileFontSizes: largeText ? { other: 24 } : {},
        };
      else if (method === "thread/loaded/list")
        result = { data: ids, nextCursor: null };
      else if (method === "thread/list") {
        if (
          failPage &&
          !params.sectionId &&
          !params.includedThreadIds &&
          !params.sourceKinds?.length
        ) {
          peer.send(
            JSON.stringify({
              id,
              error: { code: -32000, message: "Fixture page unavailable" },
            }),
          );
          return true;
        }
        const data = params.includedThreadIds
          ? rows.filter((row) => params.includedThreadIds.includes(row.id))
          : params.sectionId || params.sourceKinds.length
            ? []
            : rows.slice(0, params.limit);
        result = {
          data,
          nextCursor:
            !params.includedThreadIds && data.length === params.limit
              ? "more"
              : null,
          readStates: {},
        };
      } else return false;
      const send = () => peer.send(JSON.stringify({ id, result }));
      if (recovery && method === "thread/list") recovery.promise.then(send);
      else send();
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const catalog = page.locator("#catalog"),
      list = page.locator("#session-list"),
      jump = page.getByRole("button", { name: "Back to filters" });
    await page.waitForFunction(
      (n) => document.querySelectorAll(".session-row").length === n,
      rows.length,
    );
    assert(!(await jump.isVisible()));
    const hit = (control) => (touch ? control.tap() : control.click());
    async function clipFilters(fraction) {
      await catalog.evaluate((pane, fraction) => {
        const bar = document.getElementById("filters").getBoundingClientRect();
        pane.scrollTop +=
          bar.top - pane.getBoundingClientRect().top + bar.height * fraction;
      }, fraction);
      await page.waitForFunction((fraction) => {
        const top = document
          .getElementById("catalog")
          .getBoundingClientRect().top;
        const bar = document.getElementById("filters").getBoundingClientRect();
        return Math.abs(top - bar.top - bar.height * fraction) < 2;
      }, fraction);
    }
    await clipFilters(0.25);
    assert(!(await jump.isVisible()));
    await clipFilters(0.75);
    await jump.waitFor();
    await hit(jump);
    await page.waitForFunction(
      () => document.getElementById("catalog").scrollTop === 0,
    );
    async function goDown(fraction = 1) {
      await catalog.evaluate((node, fraction) => {
        node.scrollTop = node.scrollHeight * fraction;
      }, fraction);
      // Verify its position before Playwright gets a chance to scroll the target into view.
      await page.waitForFunction(() => {
        const button = document.getElementById("catalog-filter-jump");
        if (!button || button.hidden) return false;
        const b = button.getBoundingClientRect(),
          p = document.getElementById("catalog").getBoundingClientRect();
        return (
          b.top >= p.top &&
          b.bottom <= p.bottom &&
          b.left >= p.left &&
          b.right <= p.right &&
          document
            .elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
            ?.closest("button") === button
        );
      });
    }
    if (!touch) {
      await hit(list.locator(".session-row").first());
      await page.waitForSelector("#workspace.reading");
      assert((await catalog.boundingBox()).width < 300);
    }
    const more = page.locator("#more-sessions"),
      retry = page.locator("#retry-catalog");
    async function checkHits(action) {
      await action.scrollIntoViewIfNeeded();
      const { hits, covered, font } = await action.evaluate(async (button) => {
        const pane = document.getElementById("catalog"),
          clip = pane.getBoundingClientRect();
        let hits = 0,
          covered = 0;
        for (const offset of [0, 12, 24, 36, 48, 60, 72, 84, 96]) {
          pane.scrollTop = pane.scrollHeight - pane.clientHeight - offset;
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const b = button.getBoundingClientRect();
          const top = Math.max(b.top, clip.top) + 1,
            bottom = Math.min(b.bottom, clip.bottom) - 1;
          if (top > bottom) continue;
          for (const y of [top, (top + bottom) / 2, bottom]) {
            const inset = y - b.top < 8 || b.bottom - y < 8 ? 8 : 1;
            for (let x = b.left + inset; x < b.right - inset; x += 4) {
              if (!button.contains(document.elementFromPoint(x, y))) covered++;
              hits++;
            }
          }
        }
        return { hits, covered, font: getComputedStyle(button).fontSize };
      });
      assert(hits > 0);
      assert.equal(
        covered,
        0,
        `Another element covered part of ${await action.innerText()}`,
      );
      if (largeText) assert.equal(font, "24px");
    }
    await goDown(0.5);
    const buttonSize = await jump.boundingBox();
    assert(buttonSize.height >= (touch ? 44 : 32));
    await checkHits(more);
    failPage = true;
    await hit(more);
    await retry.waitFor();
    await checkHits(retry);
    // A foreground refresh can also recover the catalog while Retry is still on screen.
    recovery = Promise.withResolvers();
    failPage = false;
    await hit(retry);
    recovery.resolve();
    recovery = null;
    await more.waitFor();
    await goDown(0.5);
    await hit(jump);
    const atFilters = () =>
      page.waitForFunction(
        () =>
          document.getElementById("catalog").scrollTop === 0 &&
          Boolean(document.activeElement.closest("#filters")) &&
          document.getElementById("catalog-filter-jump").hidden,
      );
    await atFilters();
    const working = page.locator('#filters [data-filter="working"]');
    if (await working.isVisible()) await hit(working);
    else await page.locator("#more-filters").selectOption("working");
    await hit(page.locator("#filter-directory"));
    await hit(page.locator('.directory-choice[aria-label="/project/editor"]'));
    await page.waitForFunction(
      (n) => document.querySelectorAll(".session-row").length === n,
      60,
    );
    if (!touch) {
      await list.locator(".session-row").first().click();
      await page.waitForSelector("#workspace.reading");
    }
    await hit(page.locator("#select-sessions"));
    const first = list.locator(".session-row").first();
    await hit(first);
    await goDown();
    const last = list.locator(".session-row").last();
    await hit(last);
    assert.equal(
      await list.locator('.session-row[aria-pressed="true"]').count(),
      2,
    );
    await last.focus();
    await page.keyboard.press("Home");
    await atFilters();
    assert.equal(
      await list.locator('.session-row[aria-pressed="true"]').count(),
      2,
    );
    assert.equal(
      await page
        .locator('#filters [data-filter="working"]')
        .getAttribute("aria-pressed"),
      "true",
    );
    assert(await page.locator("#clear-directory").isVisible());
    assert.equal(await page.locator("#query").inputValue(), "");
    const query = page.locator("#query");
    await query.fill("Task");
    await query.press("Home");
    assert(await query.evaluate((field) => document.activeElement === field));
    if (!touch) assert(await page.locator("#workspace.reading").count());
    console.log(
      `${touch ? "Touch" : "Desktop"} reaches filters from the end of the list`,
    );
  } finally {
    await context.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await verify(browser, touch);
    await verify(browser, true, true);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
