// Real keyboard/touch events and daemon refreshes on a catalog of synthetic sessions.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
function catalog() {
  const defs = [
    ["Atlas notes", "idle", "atlas", "Core"],
    ["Atlas rollout", "active", "atlas", "Core"],
    ["Atlas preview", "idle", "atlas", "Review"],
    ["Boreal fixes", "idle", "boreal", "Core"],
    ["Review export", "notLoaded", "boreal", "Review"],
  ];
  const threads = defs.map(([name, state, dir, model], i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name,
    status: { type: state },
    model,
    cwd: "/work/" + dir,
    updatedAt: 100 - i,
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  const pinned = new Set([threads[0].id]);
  return {
    threads,
    pinned,
    setup: fixture(
      threads.map((t) => t.id),
      ({ id, peer, method, params }) => {
        if (method !== "thread/list") return false;
        const rows = params.sectionId
          ? threads.filter((row) => pinned.has(row.id))
          : threads;
        peer.send(
          JSON.stringify({
            id,
            result: {
              data: params.sourceKinds?.length ? [] : rows,
              nextCursor: null,
            },
          }),
        );
        return true;
      },
    ),
  };
}
async function assertGroups(page, expected) {
  await page.waitForFunction((groups) => {
    const headings = [
      ...document.querySelectorAll("#session-list h2 button.group-toggle"),
    ];
    return (
      headings.length === Object.keys(groups).length &&
      headings.every((h) => {
        const label = h.querySelector(".group-label")?.textContent;
        return (
          label &&
          Object.hasOwn(groups, label) &&
          Number(h.querySelector(".group-count")?.textContent.trim()) ===
            groups[label]
        );
      })
    );
  }, expected);
  const controls = await page
    .locator("#session-list h2 button.group-toggle")
    .evaluateAll((buttons) =>
      buttons.map((button) => {
        const ids = (button.getAttribute("aria-controls") || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        return {
          count: Number(button.querySelector(".group-count").textContent),
          ids,
          match: ids.every((id) => {
            const row = document.getElementById(id);
            return (
              row?.classList.contains("session-entry") &&
              row.hidden === (button.getAttribute("aria-expanded") === "false")
            );
          }),
        };
      }),
    );
  for (const group of controls) {
    assert.equal(new Set(group.ids).size, group.count);
    assert(group.match);
  }
}
const toggle = (page, label) =>
  page.locator("#session-list h2 button.group-toggle").filter({
    has: page
      .locator(".group-label")
      .filter({ hasText: new RegExp("^" + label + "$") }),
  });
async function verify(browser, touch) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: touch ? 720 : 820 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const { threads, pinned, setup } = catalog();
    const page = await ctx.newPage();
    await setup(page);
    await page.goto(origin + "/#token=test");
    const row = (i) =>
      page.locator(`.session-row[data-thread-id="${threads[i].id}"]`);
    const group = page.locator("#grouping");
    await assertGroups(page, { Pinned: 1, Recent: 4 });
    const pinnedHeading = toggle(page, "Pinned");
    await pinnedHeading.focus();
    if (touch) await pinnedHeading.tap();
    else await page.keyboard.press("Enter");
    await row(0).waitFor({ state: "hidden" });
    assert.equal(await pinnedHeading.getAttribute("aria-expanded"), "false");
    assert(await row(1).isVisible());
    await pinnedHeading.focus();
    await page.keyboard.press("ArrowDown");
    assert(
      await toggle(page, "Recent").evaluate(
        (el) => el === document.activeElement,
      ),
    );
    await page.keyboard.press("ArrowDown");
    assert(await row(1).evaluate((el) => el === document.activeElement));
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    assert(await pinnedHeading.evaluate((el) => el === document.activeElement));
    await page.locator("#refresh").click();
    await assertGroups(page, { Pinned: 1, Recent: 4 });
    assert(!(await row(0).isVisible()));
    if (touch) await pinnedHeading.tap();
    else await pinnedHeading.press("Space");
    await row(0).waitFor();
    await group.selectOption("status");
    await assertGroups(page, { Pinned: 1, Working: 1, Ready: 2, Inactive: 1 });
    const ready = toggle(page, "Ready");
    if (touch) await ready.tap();
    else await ready.press("Enter");
    await row(2).waitFor({ state: "hidden" });
    await row(3).waitFor({ state: "hidden" });
    await page.locator("#query").fill("Atlas");
    await assertGroups(page, { Pinned: 1, Working: 1, Ready: 1 });
    await row(2).waitFor();
    assert.equal(await ready.getAttribute("aria-expanded"), "true");
    // Search disclosure changes apply to this search, not the remembered unfiltered list.
    await ready.click();
    await row(2).waitFor({ state: "hidden" });
    await ready.click();
    await row(2).waitFor();
    await page.locator("#query").fill("");
    await assertGroups(page, { Pinned: 1, Working: 1, Ready: 2, Inactive: 1 });
    await row(2).waitFor({ state: "hidden" });
    await group.selectOption("model");
    await assertGroups(page, { Pinned: 1, Core: 2, Review: 2 });
    await group.selectOption("status");
    await row(2).waitFor({ state: "hidden" });
    assert.equal(await ready.getAttribute("aria-expanded"), "false");
    // A later poll changes a collapsed group's population while the header stays interactive.
    threads[1].status = { type: "idle" };
    await page.locator("#refresh").click();
    await assertGroups(page, { Pinned: 1, Ready: 3, Inactive: 1 });
    await row(1).waitFor({ state: "hidden" });
    await ready.focus();
    await page.keyboard.press("Space");
    await row(1).waitFor();
    assert.equal(await ready.getAttribute("aria-expanded"), "true");
    assert(await ready.evaluate((x) => x === document.activeElement));
    await page.locator('#filters [data-filter="saved"]').click();
    await assertGroups(page, { Inactive: 1 });
    await page.locator('#filters [data-filter="all"]').click();
    await group.selectOption("directory");
    await assertGroups(page, {
      "Pinned": 1,
      "/work/atlas": 2,
      "/work/boreal": 2,
    });
    await group.selectOption("project");
    await assertGroups(page, {
      "Pinned": 1,
      "/work/atlas": 2,
      "/work/boreal": 2,
    });
    pinned.clear();
    await page.locator("#refresh").click();
    await group.selectOption("recent");
    await assertGroups(page, {});
    assert.equal(await page.locator("#session-list .session-row").count(), 5);
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const b = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      for (const touch of [false, true]) await verify(b, touch);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
