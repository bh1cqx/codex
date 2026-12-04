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
      cwd: index < 280 ? "/project" : "/review",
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
      const offset = Number(params.cursor || 0);
      const data = params.includedThreadIds
        ? rows.filter((row) => params.includedThreadIds.includes(row.id))
        : params.sectionId || params.sourceKinds.length
          ? []
          : rows.slice(offset, offset + params.limit);
      peer.send(
        JSON.stringify({
          id,
          result: {
            data,
            nextCursor:
              data.length > 0 &&
              !params.includedThreadIds &&
              offset + data.length < rows.length
                ? String(offset + data.length)
                : null,
            readStates: {},
          },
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
    const sessions = page.locator("#session-list .session-row");
    const catalog = page.locator("#catalog");
    const focusId = () =>
      page.evaluate(() => document.activeElement.dataset.threadId);
    const scrollTop = () => catalog.evaluate((node) => node.scrollTop);
    await sessions.nth(4).focus();
    const before = await scrollTop();
    await page.keyboard.press("PageDown");
    const down = await scrollTop();
    const next = ids.indexOf(await focusId());
    assert(next > 5 && next < ids.length - 1);
    assert(down - before > (await catalog.boundingBox()).height / 2);
    await page.keyboard.press("ArrowDown");
    assert.equal(await focusId(), ids[next + 1]);
    assert(
      Math.abs((await scrollTop()) - down) <
        (await sessions.nth(next).boundingBox()).height,
    );
    await page.keyboard.press("PageUp");
    assert(ids.indexOf(await focusId()) < next);
    assert((await scrollTop()) < down);
    await page.keyboard.press("End");
    const row = last.locator(".session-row");
    const visibleLast = () =>
      page.waitForFunction((id) => {
        const button = document.activeElement;
        const bounds = button.getBoundingClientRect();
        return (
          button.dataset.threadId === id &&
          bounds.top >=
            document.getElementById("catalog").getBoundingClientRect().top &&
          bounds.bottom <= innerHeight &&
          button.contains(
            document.elementFromPoint(
              bounds.x + bounds.width / 2,
              bounds.y + bounds.height / 2,
            ),
          )
        );
      }, ids.at(-1));
    await visibleLast();
    await page.locator("#more-sessions").waitFor();
    await page.locator("#catalog-filter-jump").waitFor();
    // Scrolling by hand leaves keyboard focus on the last session.
    await catalog.evaluate((node) => {
      node.scrollTop = 0;
    });
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
    assert.equal(await scrollTop(), 0);
    assert.equal(await focusId(), ids.at(-1));
    await page.keyboard.press("End");
    await visibleLast();
    await page.keyboard.press("Shift+ArrowUp");
    const selected = await page
      .locator('#session-list .session-row[aria-pressed="true"]')
      .evaluateAll((nodes) => nodes.map((n) => n.dataset.threadId));
    assert.deepEqual(selected, ids.slice(-2));
    await page.keyboard.press("PageUp");
    await page.keyboard.press("End");
    assert.equal(await focusId(), ids.at(-1));
    assert.equal(
      await page
        .locator('#session-list .session-row[aria-pressed="true"]')
        .count(),
      2,
    );
    assert.equal(new URL(page.url()).searchParams.has("thread"), false);
    const activate = (control) => (touch ? control.tap() : control.click());
    await activate(last.locator(".row-more"));
    await page.locator("#row-menu").waitFor();
    await page.keyboard.press("Escape");
    // scrollIntoView queues a scroll event even though the row has already moved.
    const menuAfterScroll = await last.evaluate(async (entry) => {
      const catalog = document.getElementById("catalog");
      const menu = document.getElementById("row-menu");
      const nextScroll = (action) =>
        new Promise((resolve, reject) => {
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            catalog.removeEventListener("scroll", done);
            reject(new Error(`Catalog did not scroll ${action}`));
          }, 4000);
          catalog.addEventListener("scroll", done, { once: true });
        });
      const top = nextScroll("to the top");
      catalog.scrollTop = 0;
      await top;
      const row = document
        .getElementById(entry.id)
        .querySelector(".session-row");
      const arrival = nextScroll("to the last session");
      row.scrollIntoView({ block: "center" });
      row.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
      await arrival;
      const stayed = !menu.hidden;
      const departure = nextScroll("away from the open menu");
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
    await page.locator("#grouping").selectOption("directory");
    const heading = page.getByRole("button", { name: "/review, 40 sessions" });
    await activate(heading);
    await page
      .locator('#session-list .group-toggle[aria-expanded="false"]')
      .waitFor();
    await sessions.first().press("End");
    assert(await heading.evaluate((node) => node === document.activeElement));
    const query = page.locator("#query");
    await query.fill("Review");
    await query.evaluate((input) => input.setSelectionRange(0, 0));
    await query.press("End");
    assert(
      await query.evaluate(
        (input) =>
          input === document.activeElement &&
          input.selectionStart === input.value.length,
      ),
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
