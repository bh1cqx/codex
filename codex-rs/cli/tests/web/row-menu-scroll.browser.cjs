const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1360, height: 768 },
    hasTouch: touch,
    isMobile: touch,
  });
  const ids = Array.from(
    { length: 45 },
    (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  );
  const target = ids[3];
  let socket;
  try {
    await fixture(ids, ({ peer }) => {
      socket = peer;
    })(page);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text) => {
            window.copied = text;
          },
        },
      });
    });
    await page.goto(origin + "/#token=test");
    const entry = page.locator(`#session-entry-${target}`),
      row = entry.locator(".session-row"),
      more = entry.locator(".row-more"),
      menu = page.locator("#row-menu"),
      catalog = page.locator("#catalog");
    const open = async (pointer = false) => {
      await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
      if (touch) await more.tap();
      else if (pointer)
        await row.click({ button: "right", position: { x: 90, y: 12 } });
      else await row.press("Shift+F10");
      await menu.waitFor();
    };
    // WebKit can adjust the catalog offset as a renamed row is replaced.
    const originalTitle = await row.locator(".row-title").getAttribute("title");
    const renamed = "Revised inventory and shipping reference "
      .repeat(8)
      .trim();
    await open(true);
    const topBeforeRename = await entry.evaluate((node) => {
      const catalog = document.getElementById("catalog");
      const before = catalog.scrollTop;
      const replace = node.replaceWith.bind(node);
      node.replaceWith = (next) => {
        replace(next);
        catalog.scrollTop += 12;
      };
      return before;
    });
    socket.send(
      JSON.stringify({
        method: "thread/name/updated",
        params: { threadId: target, threadName: renamed },
      }),
    );
    await row.locator(".row-title > bdi").filter({ hasText: renamed }).waitFor({
      state: "attached",
    });
    assert(
      (await catalog.evaluate((node) => node.scrollTop)) > topBeforeRename,
    );
    assert.equal(
      await menu.getAttribute("aria-label"),
      `Actions for ${renamed}`,
    );
    assert(
      await menu.isVisible(),
      "Renaming the visible owner closed its menu",
    );
    await page.keyboard.press("Escape");
    socket.send(
      JSON.stringify({
        method: "thread/name/updated",
        params: { threadId: target, threadName: originalTitle },
      }),
    );
    await row
      .locator(".row-title > bdi")
      .filter({ hasText: originalTitle })
      .waitFor({
        state: "attached",
      });
    await catalog.evaluate((el) => {
      el.style.overflowAnchor = "none";
    });
    await open();
    // Adding a preview above the opener can leave a fractional shift after scroll compensation.
    const displacement = await entry.evaluate(async (entry) => {
      const catalog = document.querySelector("#catalog"),
        start = entry.getBoundingClientRect().top;
      const scrolled = new Promise((resolve) =>
        catalog.addEventListener("scroll", resolve, { once: true }),
      );
      document.querySelector(".session-entry").style.paddingBottom = "21.25px";
      catalog.scrollTop += 21;
      await scrolled;
      return entry.getBoundingClientRect().top - start;
    });
    assert.equal(displacement, 0.25);
    assert(await menu.isVisible(), "Scroll compensation closed the row menu");
    const copy = menu.getByRole("menuitem", {
      name: "Copy session link",
      exact: true,
    });
    if (touch) await copy.tap();
    else await copy.press("Enter");
    assert.equal(
      await page.evaluate(() => window.copied),
      `${origin}/?thread=${target}`,
    );

    await open();
    const stillOpen = await entry.evaluate((entry) =>
      [0.25, 0.5, 0.75, 1].map((shift) => {
        entry.style.translate = `${-shift}px 0`;
        document.querySelector("#catalog").dispatchEvent(new Event("scroll"));
        return !document.querySelector("#row-menu").hidden;
      }),
    );
    assert.deepEqual(stillOpen, [true, true, true, false]);
    await entry.evaluate((el) => {
      el.style.translate = "";
    });
    if (touch) await open();
    else await row.click({ button: "right" });
    await menu.waitFor();
    await catalog.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await menu.waitFor({ state: "hidden" });
    assert(
      await entry.evaluate(
        (el) =>
          el.getBoundingClientRect().bottom <=
          document.querySelector("#catalog").getBoundingClientRect().top,
      ),
    );
    const wentOffscreen = await entry.evaluate((entry) => {
      const catalog = document.querySelector("#catalog"),
        row = entry.querySelector(".session-row"),
        menu = document.querySelector("#row-menu");
      const offset =
        catalog.getBoundingClientRect().top -
        row.getBoundingClientRect().bottom;
      entry.style.translate = `0 ${offset + 0.25}px`;
      row.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true }),
      );
      const opened = !menu.hidden;
      entry.style.translate = `0 ${offset - 0.25}px`;
      catalog.dispatchEvent(new Event("scroll"));
      entry.style.translate = "";
      return opened && menu.hidden;
    });
    assert(wentOffscreen, "A fully clipped opener must dismiss its menu");
    const initialSize = page.viewportSize();
    const resize = async (width, height) => {
      await page.setViewportSize({ width, height });
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
    };
    const focusedInside = async (item) => {
      assert(
        await menu.isVisible(),
        "Resizing dismissed the visible owner's menu",
      );
      assert(
        await item.evaluate((el) => document.activeElement === el),
        "Resizing must preserve the focused menu item",
      );
      const fits = await menu.evaluate((el) => {
        const rect = el.getBoundingClientRect(),
          view = visualViewport;
        return (
          rect.left >= view.offsetLeft &&
          rect.top >= view.offsetTop &&
          rect.right <= view.offsetLeft + view.width + 1 &&
          rect.bottom <= view.offsetTop + view.height + 1
        );
      });
      assert(fits, "The menu must fit in the visible viewport");
    };
    // Mouse context, keyboard and touch all keep their original command and owner.
    for (const pointer of touch ? [false] : [false, true]) {
      await open(pointer);
      await copy.focus();
      await page.evaluate(() => {
        window.copied = null;
      });
      await resize(
        touch ? 720 : initialSize.width - 1,
        touch ? 500 : initialSize.height - 12,
      );
      const opener = await (touch ? more : row).boundingBox();
      assert(
        opener.y < page.viewportSize().height && opener.y + opener.height > 0,
      );
      await focusedInside(copy);
      assert.equal(
        await menu.getAttribute("aria-label"),
        "Actions for Fixture 3",
      );
      if (touch) await copy.tap();
      else await page.keyboard.press("Enter");
      assert.equal(
        await page.evaluate(() => window.copied),
        `${origin}/?thread=${target}`,
      );
      await resize(initialSize.width, initialSize.height);
    }

    const use = (node) => (touch ? node.tap() : node.press("Enter"));
    await use(page.locator("#select-sessions"));
    await use(page.locator(`#session-entry-${ids[1]} .session-row`));
    await use(row);
    await catalog.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    const toolbar = page.locator("#selection-actions");
    await use(toolbar);
    const links = menu.getByRole("menuitem", {
      name: "Copy session links",
      exact: true,
    });
    await links.focus();
    await resize(initialSize.width - 1, initialSize.height - 1);
    await focusedInside(links);
    assert.equal(await toolbar.getAttribute("aria-expanded"), "true");
    if (touch) await links.tap();
    else await page.keyboard.press("Enter");
    assert.equal(
      await page.evaluate(() => window.copied),
      [ids[1], target].map((id) => `${origin}/?thread=${id}`).join("\n"),
    );
    await use(page.locator("#select-sessions"));
    await resize(initialSize.width, initialSize.height);
    await open();
    socket.send(
      JSON.stringify({
        method: "thread/archived",
        params: { threadId: target },
      }),
    );
    await entry.waitFor({ state: "detached" });
    await menu.waitFor({ state: "hidden" });
  } finally {
    await page.close();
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
