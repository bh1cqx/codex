const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { origin } = require("./row-actions.browser.cjs");
const { installToolsFixture, threads } = require("./session-tools-loading.browser.cjs");

async function check(browser, mode) {
  const page = await browser.newPage();
  const { requests, writes, methods, release } = await installToolsFixture(page, mode === "warm-failure");
  const background = "thread/backgroundTerminals/list";
  try {
    if (mode === "data-saver") await page.addInitScript(() => {
      Object.defineProperty(navigator, "connection", { value: { saveData: true } });
    });
    await page.goto(origin + "/#token=test");
    await page.locator('.session-row[data-thread-id="' + threads[0].id + '"]').click();
    await expect(page.locator("#conversation-title")).toHaveText(threads[0].name);
    const actions = page.getByRole("button", { name: "Session actions", exact: true });
    const target = page.getByRole("menuitem", { name: "Background commands", exact: true });
    const modal = page.getByRole("dialog", { name: "Background commands" });
    assert.deepEqual(requests, []);

    if (mode === "slash") {
      const message = page.locator("#message");
      await message.fill("/ps");
      const option = page.getByRole("option", { name: /^\/ps\b/ });
      await expect(option).toBeVisible();
      assert.deepEqual(requests, []);
      await message.press("ArrowDown");
      if (await option.getAttribute("aria-selected") !== "true") await message.press("ArrowUp");
      await expect.poll(() => requests.length).toBe(1);
      await expect(modal).toBeHidden();
      assert.equal(methods.includes(background), false);
      assert.deepEqual(writes, []);
      return;
    }
    await actions.press("Enter");
    await expect(target).toBeVisible();
    if (mode === "focus" || mode === "warm-failure" || mode === "data-saver") {
      await page.keyboard.type("background");
      await expect(target).toBeFocused();
    } else {
      await target.scrollIntoViewIfNeeded();
      await page.mouse.move(1, 1);
      await page.clock.install();
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      const box = await target.boundingBox();
      const hover = () => page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await hover();
      if (mode === "flyover") {
        await page.mouse.move(1, 1);
        await page.clock.runFor(200);
        assert.deepEqual(requests, [], "A brief flyover should issue no request");
        await hover();
      }
      await page.clock.runFor(200);
      await page.clock.resume();
    }
    if (mode === "data-saver") assert.deepEqual(requests, [], "Data saving suppresses speculative requests");
    if (mode !== "data-saver") await expect.poll(() => requests.length, { message: `Module request after ${mode}` }).toBe(1);
    await expect(modal).toBeHidden();
    assert.equal(methods.includes(background), false);
    assert.deepEqual(writes, []);
    if (mode === "data-saver") {
      await page.getByRole("menuitem", { name: "Roll back session…", exact: true }).click();
      const picker = page.getByRole("dialog", { name: "Choose a checkpoint", exact: true });
      await expect(picker.getByRole("combobox")).toHaveValue(threads[0].id);
      assert.deepEqual(requests, []);
      await picker.getByRole("button", { name: "Cancel", exact: true }).click();
      await actions.click();
      await target.click();
      await expect(modal.getByRole("status")).toHaveText("Loading controls…");
      release();
    } else {
      const failed = mode === "warm-failure" && page.waitForEvent("requestfailed", req => req.url().endsWith("/pinned-tools.js"));
      release();
      if (failed) {
        await failed;
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      } else {
        await page.waitForFunction(() => window.sessionToolsEvaluated);
      }
      await target.press("Enter");
    }
    await expect(modal.getByRole("button", { name: "Close", exact: true })).toBeVisible();
    await expect.poll(() => methods.filter(name => name === background).length).toBe(1);
    assert.deepEqual(requests, mode === "warm-failure" ? ["", "?retry=1"] : [""]);
    assert.deepEqual(writes, []);
  } finally {
    release();
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const mode of ["focus", "hover", "flyover", "data-saver", "warm-failure", "slash"]) await check(browser, mode);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
