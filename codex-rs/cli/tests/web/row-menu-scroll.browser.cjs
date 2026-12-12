const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const {
  fixture,
  origin,
  scrollDuringNextRename,
} = require("./row-actions.browser.cjs");

async function checkLatePreviews(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1360, height: 830 },
    isMobile: touch, hasTouch: touch, reducedMotion: "reduce",
  });
  const ids = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
  const reader = "00000000-0000-4000-8000-000000000004";
  const held = new Map();
  try {
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (text) => { window.copied = text; } },
      });
    });
    await fixture([...ids, reader], ({ peer, method, params, id }) => {
      if (!ids.includes(params?.threadId)) return false;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/turns/list") {
        send({ data: [{ id: "recent", status: "completed", items: [] }], nextCursor: null });
      } else if (method === "thread/items/list") {
        held.set(params.threadId, () => send({
          data: [
            { item: { id: "reply", type: "agentMessage", text: "The revised notes are ready." } },
            { item: { id: "prompt", type: "userMessage", content: [{ type: "text", text: "Review the notebook." }] } },
          ],
          nextCursor: null,
        }));
      } else return false;
      return true;
    })(page);
    await page.goto(origin + (touch ? "/" : "/?thread=" + reader) + "#token=test");
    if (!touch) await page.locator("#message:enabled").waitFor();
    await expect.poll(() => held.size).toBe(ids.length);
    const entry = page.locator(`#session-entry-${ids[2]}`);
    const more = entry.locator(".row-more");
    const menu = page.locator("#row-menu");
    if (touch) await more.tap();
    else await more.click();
    const copy = menu.getByRole("menuitem", { name: "Copy session link", exact: true });
    await copy.focus();
    await copy.scrollIntoViewIfNeeded();
    const before = await copy.boundingBox();
    const openerY = (await more.boundingBox()).y;
    if (!touch) {
      await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
      await page.mouse.down();
    }
    for (const deliver of held.values()) deliver();
    await expect(page.locator("#session-list .snippet-line.agent")).toHaveCount(ids.length);
    assert(await copy.isVisible(), "A late excerpt closed the menu of the same visible session");
    const after = await copy.boundingBox();
    assert(Math.abs((await more.boundingBox()).y - openerY) > 1, "The loaded excerpts must actually move the opener");
    assert(Math.abs(after.x - before.x) <= 1 && Math.abs(after.y - before.y) <= 1,
      "Loading excerpts must keep the visible action under the pointer");
    if (touch) await copy.tap();
    else await page.mouse.up();
    assert.equal(await page.evaluate(() => window.copied), `${origin}/?thread=${ids[2]}`);
    assert.equal(new URL(page.url()).searchParams.get("thread"), touch ? null : reader);
  } finally {
    await page.close();
  }
}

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
    // The catalog can scroll during a rename while the same row still owns its menu.
    const originalTitle = await row.locator(".row-title").getAttribute("title");
    const renamed = "Revised inventory and shipping reference "
      .repeat(8)
      .trim();
    await open(true);
    const topBeforeRename = await scrollDuringNextRename(entry, 12);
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
async function checkWindowBounds(browser, touch) {
  const page = await browser.newPage({
    viewport: {width: touch ? 390 : 1360, height: 800}, isMobile: touch, hasTouch: touch,
  });
  const id = "00000000-0000-4000-8000-000000000043";
  try {
    await fixture([id])(page);
    await page.goto(origin + "/#token=test");
    const entry = page.locator("#session-entry-" + id);
    const hit = node => touch ? node.tap() : node.click();
    await entry.locator(".session-row").waitFor();
    for (const kind of ["row", "header"]) {
      if (kind === "header") await hit(entry.locator(".session-row"));
      const trigger = kind === "row" ? entry.locator(".row-more") : page.locator("#thread-actions");
      const menu = page.locator(kind === "row" ? "#row-menu" : "#thread-actions-menu");
      await hit(trigger);
      await menu.waitFor();
      // WebKit can commit the window surface before publishing its visual viewport or resize events.
      const bounds = await page.evaluate(() => {
        window.beforeWindowBounds = ["innerWidth","innerHeight"].map(key => Object.getOwnPropertyDescriptor(window,key));
        const width = window.innerWidth - 85, height = 480;
        Object.defineProperties(window, {
          innerWidth: {configurable: true, value: width},
          innerHeight: {configurable: true, value: height},
        });
        return {width,height};
      });
      await page.waitForFunction(({id,width,height}) => {
        const menu = document.getElementById(id), box = menu.getBoundingClientRect();
        return !menu.hidden && box.width > 0 && box.height > 0 &&
          box.left >= 0 && box.top >= 0 && box.right <= width && box.bottom <= height;
      }, {id: await menu.getAttribute("id"), ...bounds}, {timeout:4500});
      assert.equal(await trigger.getAttribute("aria-expanded"),"true");
      await page.keyboard.press("Escape");
      await menu.waitFor({state:"hidden"});
      await page.evaluate(() => {
        for(const [i,key] of ["innerWidth","innerHeight"].entries()) {
          const original=window.beforeWindowBounds[i];
          if (original) Object.defineProperty(window,key,original);
          else delete window[key];
        }
      });
    }
  } finally {await page.close();}
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) {
      await checkWindowBounds(browser, touch);
      await checkLatePreviews(browser, touch);
      await check(browser, touch);
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
