const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, phone) {
  const context = await browser.newContext({
    viewport: { width: phone ? 320 : 1280, height: 640 },
    isMobile: phone,
    hasTouch: phone,
  });
  try {
    const page = await context.newPage();
    const threads = Array.from({ length: 24 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      name: `Weekly report ${i + 1}`,
      cwd: "/projects/reports",
      source: "cli",
      status: { type: "active", activeFlags: [] },
      updatedAt: 1700000000 - i,
      historyMode: "paginated",
      canAcceptDirectInput: true,
    }));
    let socket;
    const archived = new Set();
    await fixture(
      threads.map((t) => t.id),
      ({ method, params, id, peer }) => {
        socket = peer;
        let result;
        if (method === "thread/list")
          result = {
            data:
              params.sectionId || params.sourceKinds?.length
                ? []
                : threads.filter((t) => !archived.has(t.id)),
            nextCursor: null,
          };
        else if (method === "thread/resume" || method === "thread/read")
          result = {
            thread: threads.find((t) => t.id === params.threadId),
            initialTurnsPage: { data: [], nextCursor: null },
          };
        else return false;
        peer.send(JSON.stringify({ id, result }));
        return true;
      },
    )(page);
    await page.addInitScript(() => {
      document.addEventListener(
        "click",
        (event) => {
          const row = event.target.closest?.(".session-row");
          if (!row) return;
          const catalog = document.getElementById("catalog");
          window.openedCatalogRow = {
            id: row.dataset.threadId,
            y: Math.round(
              row.getBoundingClientRect().top -
                catalog.getBoundingClientRect().top,
            ),
          };
        },
        true,
      );
    });
    await page.goto(origin + "/#token=test");
    const row = (i) =>
      page.locator(`.session-row[data-thread-id="${threads[i].id}"]`);
    const position = (target) =>
      target.evaluate((el) => {
        const catalog = document.getElementById("catalog");
        return Math.round(
          el.getBoundingClientRect().top - catalog.getBoundingClientRect().top,
        );
      });
    const center = (target) =>
      target.evaluate((el) => {
        el.focus({ preventScroll: true });
        const catalog = document.getElementById("catalog");
        const offset = () =>
          el.getBoundingClientRect().top - catalog.getBoundingClientRect().top;
        catalog.scrollTop +=
          offset() - (catalog.clientHeight - el.offsetHeight) / 2;
      });
    const openingPosition = async (i) => {
      const opened = await page.evaluate(() => window.openedCatalogRow);
      assert.equal(opened.id, threads[i].id);
      assert(
        opened.y >= 0 && opened.y < 640,
        "the session was activated on screen",
      );
      return opened.y;
    };
    const open = async (i) => {
      const target = row(i);
      await center(target);
      await target.press("Enter");
      await page
        .locator("#conversation-title")
        .getByText(threads[i].name, { exact: true })
        .waitFor();
      return openingPosition(i);
    };
    const returned = async (target, y) => {
      await page.locator("#workspace.reading").waitFor({ state: "hidden" });
      assert(await target.evaluate((el) => el === document.activeElement));
      const actual = await position(target);
      assert(
        Math.abs(actual - y) <= 2,
        `Expected the focused row at ${y}px, got ${actual}px`,
      );
    };
    await row(21).waitFor();
    for (const viaHistory of [false, true]) {
      const y = await open(16);
      if (viaHistory) await page.goBack();
      else await page.locator("#back").click();
      await returned(row(16), y);
    }
    const yUpdated = await open(15);
    threads[15].name = "Review the updated report";
    socket.send(
      JSON.stringify({
        method: "thread/name/updated",
        params: { threadId: threads[15].id, threadName: threads[15].name },
      }),
    );
    await page
      .locator("#conversation-title")
      .getByText(threads[15].name)
      .waitFor();
    await page.locator("#back").click();
    await returned(row(15), yUpdated);
    if (!phone) {
      await open(14);
      const sidebarRow = row(13);
      await center(sidebarRow);
      await sidebarRow.click();
      await page
        .locator("#conversation-title")
        .getByText(threads[13].name, { exact: true })
        .waitFor();
      await page.locator("#back").click();
      await returned(sidebarRow, await openingPosition(13));
    }
    // The active filter can lose the session while the reader is in its conversation.
    await page.locator('[data-filter="working"]').click();
    // Scroll anchoring can move the catalog between a row click and the scheduled render.
    await page.evaluate(() =>
      document.getElementById("session-list").addEventListener(
        "click",
        () => {
          document.getElementById("catalog").scrollTop = 0;
        },
        { once: true },
      ),
    );
    const y = await open(17);
    threads[17].status = { type: "idle" };
    socket.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { threadId: threads[17].id, status: threads[17].status },
      }),
    );
    await row(17).waitFor({ state: "detached" });
    await page.locator("#back").click();
    await returned(row(18), y);
    await row(18).press("ArrowDown");
    assert(await row(19).evaluate((el) => el === document.activeElement));
    const yArchived = await open(13);
    archived.add(threads[13].id);
    socket.send(
      JSON.stringify({
        method: "thread/archived",
        params: { threadId: threads[13].id },
      }),
    );
    await returned(row(14), yArchived);
  } finally {
    await context.close();
  }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch(
    engine === chromium
      ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
      : {},
  );
  try {
    for (const phone of [false, true]) await check(browser, phone);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
