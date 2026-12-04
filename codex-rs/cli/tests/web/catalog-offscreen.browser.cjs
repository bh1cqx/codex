const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1280, height: 740 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const page = await context.newPage();
    const rows = Array.from({ length: 320 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      name: `Review ${index}`,
      updatedAt: 1700000000 - index,
      cwd: "/project",
      status: { type: "idle" },
      source: "cli",
      historyMode: "paginated",
    }));
    const ids = rows.map((row) => row.id);
    await fixture(ids, ({ peer, id, method, params }) => {
      if (method === "thread/resume") {
        const thread = rows.find((entry) => entry.id === params.threadId);
        peer.send(
          JSON.stringify({
            id,
            result: {
              thread,
              initialTurnsPage: { data: [], nextCursor: null },
            },
          }),
        );
        return true;
      }
      if (method === "thread/loaded/list") {
        peer.send(
          JSON.stringify({ id, result: { data: ids, nextCursor: null } }),
        );
        return true;
      }
      if (method !== "thread/list") return false;
      const data = params.includedThreadIds
        ? rows.filter((row) => params.includedThreadIds.includes(row.id))
        : params.sectionId || params.sourceKinds.length
          ? []
          : rows.slice(0, params.limit);
      peer.send(
        JSON.stringify({
          id,
          result: { data, nextCursor: null, readStates: {} },
        }),
      );
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const last = page.locator(`#session-entry-${ids.at(-1)}`);
    await last.waitFor({ state: "attached" });
    if (
      !touch &&
      (await page.evaluate(() => CSS.supports("content-visibility", "auto")))
    ) {
      // The last row stays mounted and contributes height while its contents skip layout.
      await page.waitForFunction(
        () => {
          const row = document.querySelector(
            "#session-list .session-entry:last-child .session-row",
          );
          return (
            row &&
            !row.checkVisibility({ contentVisibilityAuto: true }) &&
            row.closest("li").getBoundingClientRect().height >= 48
          );
        },
        undefined,
        { timeout: 4000 },
      );
    }
    const row = last.locator(".session-row");
    await row.focus();
    await page.waitForFunction((id) => {
      const button = document.activeElement;
      const bounds = button.getBoundingClientRect();
      return (
        button.dataset.threadId === id &&
        bounds.top >= 0 &&
        bounds.bottom <= innerHeight
      );
    }, ids.at(-1));
    await page.keyboard.press("Shift+ArrowUp");
    const selected = await page
      .locator('#session-list .session-row[aria-pressed="true"]')
      .evaluateAll((nodes) => nodes.map((n) => n.dataset.threadId));
    assert.deepEqual(selected, ids.slice(-2));
    const activate = (control) => (touch ? control.tap() : control.click());
    await activate(last.locator(".row-more"));
    await page.locator("#row-menu").waitFor();
    await page.keyboard.press("Escape");
    // scrollIntoView queues a scroll event even though the row has already moved.
    const menuAfterScroll = await last.evaluate(async (entry) => {
      const catalog = document.getElementById("catalog");
      const menu = document.getElementById("row-menu");
      const row = entry.querySelector(".session-row");
      const nextScroll = () =>
        new Promise((done) =>
          catalog.addEventListener("scroll", done, { once: true }),
        );
      const top = nextScroll();
      catalog.scrollTop = 0;
      await top;
      const arrival = nextScroll();
      row.scrollIntoView({ block: "center" });
      row.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
      await arrival;
      const stayed = !menu.hidden;
      const departure = nextScroll();
      catalog.scrollTop -= 80;
      await departure;
      return { stayed, dismissed: menu.hidden };
    });
    assert.deepEqual(menuAfterScroll, { stayed: true, dismissed: true });
    await page.locator("#query").fill(rows.at(-1).name);
    await page.waitForFunction(
      () =>
        document.querySelectorAll("#session-list .session-row").length === 1,
    );
    await activate(row);
    await page.waitForFunction(
      (name) =>
        document.querySelector("#conversation-title").textContent === name &&
        !document.querySelector("#message").disabled,
      rows.at(-1).name,
    );
    assert.equal(new URL(page.url()).searchParams.get("thread"), ids.at(-1));
    await activate(page.locator("#back"));
    await page.locator("#query").fill("");
    await page.waitForFunction(
      (n) =>
        document.querySelectorAll("#session-list .session-row").length === n,
      rows.length,
    );
    console.log(
      `${touch ? "Touch" : "Desktop"} catalog keeps offscreen sessions reachable`,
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
    for (const touch of [false, true]) await check(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
