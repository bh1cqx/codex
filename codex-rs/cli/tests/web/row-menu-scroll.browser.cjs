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
    const open = async () => {
      await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
      if (touch) await more.tap();
      else await row.press("Shift+F10");
      await menu.waitFor();
    };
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
