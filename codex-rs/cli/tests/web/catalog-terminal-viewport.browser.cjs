const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  const ids = Array.from({ length: 45 }, (_, i) =>
    "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"));
  let opened = 0, writes = 0;
  try {
    await fixture(ids, ({ peer, id, method }) => {
      if (method === "web/terminal/open") {
        opened++;
        peer.send(JSON.stringify({ id, result: { shell: "sh", cwd: "/project" } }));
        peer.send(JSON.stringify({ method: "web/terminal/output", params: {
          data: Buffer.from("Workspace shell ready").toString("base64"),
        } }));
        return true;
      }
      if (method === "web/terminal/write") writes++;
      if (method !== "web/terminal/write" && method !== "web/terminal/resize") return false;
      peer.send(JSON.stringify({ id, result: {} }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const catalog = page.locator("#catalog");
    const rows = catalog.locator(".session-row");
    const launch = page.getByRole("button", { name: "Toggle workspace terminal" });
    const panel = page.locator("#workspace-terminal");
    const divider = panel.getByRole("separator");
    const hit = control => touch ? control.tap() : control.click();
    const scroll = () => catalog.evaluate(el => el.scrollTop);
    const visible = () => catalog.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      return [...el.querySelectorAll(".session-row[data-thread-id]")].filter(row => {
        const b = row.getBoundingClientRect();
        return b.height && b.top >= bounds.top && b.bottom <= bounds.bottom &&
          row.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2));
      }).map(row => row.dataset.threadId);
    });
    const canReach = target => target.evaluate(row => {
      const pane = row.closest("#catalog").getBoundingClientRect(), box = row.getBoundingClientRect();
      const y = (Math.max(pane.top, box.top) + Math.min(pane.bottom, box.bottom)) / 2;
      const fits = box.height <= pane.height
        ? box.top >= pane.top - 1 && box.bottom <= pane.bottom + 1
        : Math.abs(box.top - pane.top) <= 1;
      return fits && row.contains(document.elementFromPoint(box.left + box.width / 2, y));
    });
    const frames = () => page.evaluate(async () => {
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    });
    const open = async () => {
      await hit(launch);
      await expect(panel.locator(".xterm-rows")).toContainText("Workspace shell ready");
      await frames();
    };
    const close = async () => {
      await page.keyboard.press("Control+Backquote");
      await expect(panel).toBeHidden();
      await frames();
    };

    await rows.first().waitFor();
    const initial = await visible();
    assert(initial.includes(ids[0]));
    await open();
    await expect.poll(async () => (await visible()).includes(initial[0])).toBe(true);
    if (height === 360) assert((await scroll()) > 0);
    else assert.equal(await scroll(), 0);
    await close();
    await expect.poll(scroll).toBe(0);
    await expect(launch).toBeFocused();

    // The row that opened the terminal can be far below the first visible row.
    const target = rows.nth(15);
    const opener = touch ? catalog.locator(`#session-entry-${ids[15]} .row-more`) : target;
    await opener.focus();
    // Leave part of the focused row visible on touch, as after a short swipe.
    await target.evaluate((row, inset) => {
      const pane = row.closest("#catalog");
      pane.scrollTop += row.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom + inset;
    }, touch ? -8 : 4);
    await frames();
    const returnScroll = await scroll();
    await page.keyboard.press("Control+Backquote");
    await expect(panel.locator(".xterm-helper-textarea")).toBeFocused();
    await expect.poll(() => canReach(target)).toBe(true);
    await divider.press("End");
    await expect.poll(() => canReach(target)).toBe(true);
    await close();
    await expect(opener).toBeFocused();
    await expect.poll(async () => Math.abs(await scroll() - returnScroll)).toBeLessThanOrEqual(1);
    await open();
    await divider.dblclick();
    await close();
    // A reader can scroll away from the focused row before opening the dock.
    await target.focus();
    await catalog.evaluate(el => el.scrollTop = 0);
    await frames();
    assert(!(await canReach(target)));
    await page.keyboard.press("Control+Backquote");
    await expect.poll(async () => (await visible()).includes(initial[0])).toBe(true);
    await close();
    await expect.poll(scroll).toBe(0);

    // Several toggles can land before a pending resize observation is delivered.
    await launch.evaluate(button => { button.click(); button.click(); });
    await expect(panel).toBeHidden();
    await frames();
    assert.equal(await scroll(), 0);

    await open();
    await divider.press("End");
    await expect.poll(() => canReach(rows.first())).toBe(true);
    await divider.press("Home");
    await frames();
    await expect.poll(async () => (await visible()).includes(initial[0])).toBe(true);
    if (height !== 360) await expect.poll(scroll).toBe(0);
    await divider.dblclick();
    await frames();
    await expect.poll(async () => (await visible()).includes(initial[0])).toBe(true);

    const beforeMove = await scroll();
    if (touch && browser.browserType().name() === "webkit") {
      // Mobile WebKit's automation driver supports catalog keyboard navigation here.
      await rows.first().press("End");
    } else {
      const box = await rows.first().boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 480);
    }
    await expect.poll(scroll).toBeGreaterThan(beforeMove + 80);
    await frames();
    const chosen = await visible();
    assert(chosen.length && !chosen.includes(initial[0]));
    await close();
    await expect.poll(async () => (await visible()).some(id => chosen.includes(id))).toBe(true);
    assert((await scroll()) > 0);

    // A keyboard user can leave the catalog search open and return directly to it.
    await catalog.evaluate(el => el.scrollTop = 0);
    const query = page.locator("#query");
    await query.focus();
    await query.press("Control+Backquote");
    await expect(panel).toBeVisible();
    await frames();
    assert.equal(await scroll(), 0);
    await close();
    await expect(query).toBeFocused();
    assert.equal(await scroll(), 0);

    if (height === 360) {
      await open();
      const adjusted = await scroll();
      assert(adjusted > 0);
      await rows.first().evaluate(row => row.focus({ preventScroll: true }));
      await close();
      await expect(rows.first()).toBeFocused();
      assert(Math.abs(await scroll() - adjusted) <= 1);
      await catalog.evaluate(el => el.scrollTop = 0);
    }
    // User interaction and a changed filter take ownership of the catalog.
    await open();
    await query.fill("Fixture 3");
    await expect(rows.first()).toContainText("Fixture 3");
    await query.evaluate(el => el.setSelectionRange(8, 9));
    await close();
    await expect(query).toBeFocused();
    await page.keyboard.insertText("4");
    await expect(query).toHaveValue("Fixture 4");
    for (const hide of [panel.locator("#terminal-hide"), launch]) {
      await open();
      await hit(query);
      await query.fill("Fixture 4");
      await query.evaluate(el => el.setSelectionRange(8, 9));
      await hit(hide);
      await expect(query).toBeFocused();
      await page.keyboard.insertText("3");
      await expect(query).toHaveValue("Fixture 3");
    }
    await open();
    await hit(query);
    await query.evaluate(el => el.setSelectionRange(8, 9));
    await panel.locator(".xterm-helper-textarea").focus();
    await close();
    await expect(query).toBeFocused();
    await page.keyboard.insertText("4");
    await expect(query).toHaveValue("Fixture 4");
    if (height === 360) {
      await query.fill("");
      const returning = catalog.locator(`.session-row[data-thread-id="${ids[10]}"]`);
      await hit(returning);
      await expect(page.locator("#conversation-title")).toBeVisible();
      const composer = page.locator("#message");
      await composer.fill("/terminal");
      await composer.press("Enter");
      await expect(panel).toBeVisible();
      await hit(page.locator("#back"));
      await expect(returning).toBeFocused();
      await expect.poll(async () => (await visible()).includes(ids[10])).toBe(true);
    }
    if (await panel.isVisible()) await close();
    await query.fill("");
    await page.locator("#grouping").selectOption("directory");
    const group = catalog.locator(".group-toggle").first();
    await group.press("Control+Backquote");
    await expect(panel).toBeVisible();
    await divider.press("End");
    await expect.poll(() => canReach(group)).toBe(true);
    await close();
    await expect(group).toBeFocused();
    await hit(rows.first());
    const composer = page.locator("#message");
    await page.locator("#conversation-title").press("Control+Backquote");
    await divider.press("Home");
    await composer.fill("review draft");
    await composer.evaluate(el => el.setSelectionRange(7, 12));
    await close();
    await expect(composer).toBeFocused();
    await page.keyboard.insertText("change");
    await expect(composer).toHaveValue("review change");
    assert.equal(opened, 1);
    assert.equal(writes, 0);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await check(browser, 740, 360, true);
    await check(browser, 740, 560, true);
    await check(browser, 1280, 760, false);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
