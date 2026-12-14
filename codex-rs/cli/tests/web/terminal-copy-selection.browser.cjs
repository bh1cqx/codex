const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

function cellPoint(row, column, fraction = 0.5) {
  return row.evaluate((el, { column, fraction }) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (column < text.length) {
        const range = new Range();
        range.setStart(text, column);
        range.setEnd(text, column + 1);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width * fraction, y: (rect.top + rect.bottom) / 2 };
      }
      column -= text.length;
    }
    throw Error("Terminal cell is missing");
  }, { column, fraction });
}

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1000, height: 700 },
    hasTouch: touch, isMobile: touch,
  });
  page.setDefaultTimeout(8000);
  const shells = [], writes = [];
  const hit = control => touch ? control.tap() : control.click();
  try {
    await page.addInitScript(() => {
      window.copied = [];
      Object.defineProperty(navigator, "clipboard", { value: {
        async writeText(value) {
          if (window.delayCopy) await new Promise(done => { window.finishCopy = done; });
          if (window.denyCopy) throw new Error("Clipboard unavailable");
          window.copied.push(value);
        },
      } });
    });
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ peer, id, method, params }) => {
      const send = message => peer.send(JSON.stringify(message));
      if (method === "web/terminal/open") {
        shells.push(send);
        send({ id, result: { shell: "sh", cwd: "/project" } });
        const line = shells.length === 1 ? "Résumé on screen\r\nagain after" : "Second shell";
        send({ method: "web/terminal/output", params: { data: Buffer.from(line + "\r\n$ ").toString("base64") } });
      } else if (method === "web/terminal/write") {
        writes.push(Buffer.from(params.data, "base64").toString());
        send({ id, result: {} });
      } else if (method === "web/terminal/resize") send({ id, result: {} });
      else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await hit(page.getByRole("button", { name: "Toggle workspace terminal" }));
    const panel = page.locator("#workspace-terminal"), tab = panel.getByRole("combobox");
    const copy = panel.getByRole("button", { name: "Copy terminal selection" });
    const rows = panel.locator(".terminal-screen:visible .xterm-rows");
    const field = panel.locator(".terminal-screen:visible .xterm-helper-textarea");
    await expect(rows).toContainText("Résumé");
    await expect(copy).toBeHidden();
    const row = rows.locator(":scope > div").filter({ hasText: "Résumé on screen" });
    const point = await cellPoint(row, 1);
    if (touch) {
      await page.touchscreen.tap(point.x, point.y);
      await page.touchscreen.tap(point.x, point.y);
    } else await page.mouse.dblclick(point.x, point.y);
    await expect(copy).toBeVisible();
    assert.deepEqual(await page.evaluate(() => window.copied), []);
    await hit(copy);
    await expect.poll(() => page.evaluate(() => window.copied)).toEqual(["Résumé"]);
    if (touch) {
      const bounds = await copy.boundingBox();
      assert(bounds.width >= 44 && bounds.height >= 44);
      assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      assert.equal(await tab.evaluate(el => el.getBoundingClientRect().width >= 44), true);
    } else {
      await field.press("Control+Shift+C");
      await expect.poll(() => page.evaluate(() => window.copied)).toEqual(["Résumé", "Résumé"]);
    }
    assert.deepEqual(writes, []);

    await page.evaluate(() => { window.denyCopy = true; });
    await hit(copy);
    const dialog = page.getByRole("dialog", { name: "Clipboard unavailable" });
    const manual = dialog.getByRole("textbox");
    await expect(manual).toHaveValue("Résumé");
    assert.deepEqual(await manual.evaluate(el => [el.selectionStart, el.selectionEnd]), [0, 6]);
    await hit(dialog.getByRole("button", { name: "Close" }));

    // A clipboard denial can arrive after the user has switched shells.
    await page.evaluate(() => { window.delayCopy = true; });
    await hit(copy);
    await expect.poll(() => page.evaluate(() => typeof window.finishCopy)).toBe("function");
    await hit(panel.getByRole("button", { name: "New terminal" }));
    await expect(rows).toContainText("Second shell");
    await page.evaluate(() => window.finishCopy());
    await expect(copy).toBeHidden();
    await expect(dialog).toBeHidden();
    await field.press("Control+c");
    await expect.poll(() => writes.join("")).toBe("\x03");
    await tab.selectOption("1");
    await expect(copy).toBeVisible();
    shells[0]({ method: "web/terminal/exit", params: { exitCode: 0 } });
    await expect(panel.getByRole("status")).toHaveText(/exited/);
    await page.evaluate(() => { window.denyCopy = window.delayCopy = false; });
    const before = await page.evaluate(() => window.copied.length);
    await hit(copy);
    await expect.poll(() => page.evaluate(() => window.copied.length)).toBe(before + 1);
    assert.equal(await page.evaluate(() => window.copied.at(-1)), "Résumé");
    if (!touch) {
      const start = await cellPoint(row, 0, 0.1);
      const end = await cellPoint(rows.locator(":scope > div").filter({ hasText: "again after" }), 4, 0.9);
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 8 });
      await page.mouse.up();
      await hit(copy);
      await expect.poll(() => page.evaluate(() => window.copied.at(-1))).toBe("Résumé on screen\nagain");
      await page.evaluate(() => { window.denyCopy = true; });
      await hit(copy);
      await expect(manual).toHaveValue("Résumé on screen\nagain");
      assert.equal(await manual.evaluate(el => el.selectionEnd), "Résumé on screen\nagain".length);
      await hit(dialog.getByRole("button", { name: "Close" }));
    }
    await page.evaluate(() => { window.denyCopy = false; });
    async function copyLine(lineRow, expected) {
      const { x, y } = await cellPoint(lineRow, 2);
      if (touch) {
        for (let tap = 0; tap < 3; tap++) await page.touchscreen.tap(x, y);
      } else {
        await page.mouse.click(x, y, { clickCount: 3 });
      }
      await expect(copy).toBeVisible();
      await hit(copy);
      await expect.poll(() => page.evaluate(() => window.copied.at(-1))).toBe(expected);
    }
    await copyLine(row, "Résumé on screen");

    await tab.selectOption("2");
    await hit(panel.getByRole("button", { name: "Maximize terminal panel" }));
    const longLine = "Build started " + "checking files ".repeat(12) + "and finished";
    shells[1]({ method: "web/terminal/output", params: {
      data: Buffer.from("\r\n" + longLine + "\r\nReady\r\n$ ").toString("base64"),
    } });
    const startRow = rows.locator(":scope > div").filter({ hasText: "Build started" });
    await expect(startRow).toBeVisible();
    await expect(startRow).not.toContainText("and finished");
    await copyLine(startRow, longLine);
    if (touch) {
      const cell = await cellPoint(startRow, 2);
      await page.touchscreen.tap(cell.x, cell.y);
      await page.touchscreen.tap(cell.x, cell.y);
      await hit(copy);
      await expect.poll(() => page.evaluate(() => window.copied.at(-1))).toBe("Build");
      await page.touchscreen.tap(cell.x, cell.y);
      await expect(copy).toBeHidden();
    }
    assert.deepEqual(writes, ["\x03"]);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await check(browser, false);
    await check(browser, true);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
