const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");

async function check(browser, mode) {
  const page = await browser.newPage();
  let releaseApp, releaseForm, reads = 0;
  const app = new Promise(resolve => { releaseApp = resolve; });
  const form = new Promise(resolve => { releaseForm = resolve; });
  const host = mockPreferences();
  host.replaceOnDisk({ ...host.current, fontFamilies: { title: "georgia" } });
  try {
    await fixture([], host.handle)(page);
    if (mode === "data-saver") await page.addInitScript(() => {
      Object.defineProperty(navigator, "connection", { value: { saveData: true } });
    });
    await page.route("**/app.js", async route => { await app; await route.fallback(); });
    if (mode === "header") {
      const html = await readFile(path.join(__dirname, "../../src/agents_web/index.html"), "utf8");
      await page.route(origin + "/", route => route.fulfill({
        contentType: "text/html", body: html.slice(0, html.indexOf('<div id="daemon-drain"')),
      }));
    }
    await page.route("**/preferences.js*", async route => {
      reads++;
      if ((mode === "retry" && reads <= 2) || (mode === "warm-failure" && reads === 1)) return route.abort();
      await form;
      await route.fallback();
    });
    await page.goto(origin + "/#token=fixture", { waitUntil: "commit" });
    const button = page.getByRole("button", { name: "Preferences", exact: true });
    const editor = page.getByRole("dialog", { name: "Preferences" });
    const title = editor.getByRole("combobox", { name: "Session titles" });
    await expect(button).toBeVisible();
    if (mode === "unused") {
      releaseApp();
      await page.locator('#connection[data-state="connected"]').waitFor({ state: "attached" });
      assert.equal(reads, 0);
      return;
    }
    if (["focus", "warm-failure", "hover", "flyover", "data-saver"].includes(mode)) {
      await page.clock.install();
      const hover = () => button.locator("svg").hover();
      if (mode === "focus" || mode === "warm-failure") {
        await page.locator("#switch-session").focus();
        await page.keyboard.press("Tab");
        await expect(button).toBeFocused();
      } else {
        await hover();
        if (mode === "flyover") await page.mouse.move(1, 1);
        await page.clock.runFor(250);
      }
      if (mode === "data-saver" || mode === "flyover") {
        assert.equal(reads, 0);
        if (mode === "flyover") {
          await hover();
          await page.clock.runFor(250);
        }
      }
      if (mode !== "data-saver") await expect.poll(() => reads).toBe(1);
      await expect(editor).toBeHidden();
      if (mode === "focus" || mode === "warm-failure") await page.keyboard.press("Enter");
      else await button.click();
    } else if (mode === "retry") await button.click();
    else await button.press("Enter");
    await expect(editor.getByRole("status")).toHaveText("Loading preferences…");
    if (mode !== "warm-failure") await expect.poll(() => reads).toBe(1);
    if (mode === "header") {
      await page.keyboard.press("Escape");
      await expect(editor).toBeHidden();
      await expect(button).toBeFocused();
      return;
    }
    if (mode === "cancel") await page.keyboard.press("Escape");
    releaseApp();
    if (mode === "cancel") {
      releaseForm();
      await page.locator('#connection[data-state="connected"]').waitFor({ state: "attached" });
      await expect(editor).toBeHidden();
      await button.click();
    } else if (mode === "retry") {
      releaseForm();
      await editor.getByRole("button", { name: "Retry" }).click();
    } else {
      await page.locator('#connection[data-state="connected"]').waitFor({ state: "attached" });
      await expect(editor.getByRole("button", { name: "Cancel" })).toBeFocused();
      releaseForm();
    }
    await expect(title).toBeVisible();
    await expect(title).toHaveValue("georgia");
    assert(await editor.evaluate(node => node.contains(document.activeElement)));
    const expectedReads = mode === "retry" ? 3 : mode === "warm-failure" ? 2 : 1;
    assert.equal(reads, expectedReads);
    await editor.getByRole("button", { name: "Cancel" }).click();
    await expect(editor).toBeHidden();
    await button.click();
    await expect(title).toHaveValue("georgia");
    assert.equal(reads, expectedReads);
  } finally {
    releaseApp();
    releaseForm();
    await page.close();
  }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch(engine === chromium ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {});
  try {
    for (const mode of ["unused", "header", "open", "cancel", "retry", "focus", "warm-failure", "hover", "flyover", "data-saver"]) await check(browser, mode);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
