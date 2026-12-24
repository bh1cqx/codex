const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];

async function verify(browser, mode) {
  const page = await browser.newPage();
  const requests = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  try {
    await fixture(ids)(page);
    await page.route("**/session-finder.js*", async route => {
      requests.push(route.request().url());
      if (requests.length === 1) {
        await held;
        if (mode === "retry") return route.abort();
      }
      return route.fallback();
    });
    await page.goto(origin + "/#token=fixture");
    const row = id => page.locator(`.session-row[data-thread-id="${id}"]`);
    const dialog = page.locator("#navigator");
    const search = page.locator("#find-prompt");
    await row(ids[0]).click();
    await expect(page.locator("#message")).toBeEnabled();
    assert.equal(requests.length, 0);
    await search.click();
    await expect.poll(() => requests.length).toBe(1);
    if (mode === "cancel") await page.keyboard.press("Escape");
    if (mode === "switch") await row(ids[1]).click();
    if (mode === "focus") await page.locator("#message").focus();
    release();
    if (mode === "retry") {
      await expect(page.locator("#notice")).toBeVisible();
      await search.click();
    } else {
      await page.waitForFunction(() => typeof document.getElementById("close-navigator").onclick === "function");
      await expect(dialog).toBeHidden();
      await search.click();
    }
    await expect(dialog).toBeVisible();
    await expect(page.locator("#navigator-title")).toHaveText("Search this conversation");
    assert.equal(requests.length, mode === "retry" ? 2 : 1);
    if (mode === "retry") assert.notEqual(requests[0], requests[1]);
    await page.keyboard.press("Escape");
    await page.locator("#switch-session").click();
    await expect(page.locator("#navigator-title")).toHaveText("Switch sessions");
    await expect(page.locator("#navigator-search")).toBeFocused();
  } finally {
    release();
    await page.close();
  }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try {
    for (const mode of ["cancel", "switch", "focus", "retry"]) await verify(browser, mode);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
