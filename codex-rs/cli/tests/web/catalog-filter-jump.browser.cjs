const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch) {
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
    await fixture(ids, ({ method, params, id, peer }) => {
      let result;
      if (method === "thread/loaded/list")
        result = { data: ids, nextCursor: null };
      else if (method === "thread/list") {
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
      peer.send(JSON.stringify({ id, result }));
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
    async function goDown() {
      await catalog.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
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
    await goDown();
    // Rendering distant rows can change the scroll extent after the initial jump.
    await page.locator("#more-sessions").scrollIntoViewIfNeeded();
    await page.waitForFunction(() => {
      const more = document.getElementById("more-sessions");
      const b = more.getBoundingClientRect();
      return (
        document
          .elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
          ?.closest("button") === more
      );
    });
    const buttonSize = await jump.boundingBox();
    assert(buttonSize.height >= (touch ? 44 : 32));
    await hit(jump);
    const atFilters = () =>
      page.waitForFunction(
        () =>
          document.getElementById("catalog").scrollTop === 0 &&
          Boolean(document.activeElement.closest("#filters")) &&
          document.getElementById("catalog-filter-jump").hidden,
      );
    await atFilters();
    await hit(page.locator('#filters [data-filter="working"]'));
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
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
