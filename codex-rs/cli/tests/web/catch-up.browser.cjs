// Run with Playwright. The native messages and session IDs are local fixtures.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const first = "11111111-1111-7111-8111-111111111111",
  second = "22222222-2222-7222-8222-222222222222";
async function visits(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  try {
    await fixture([first, second])(ctx);
    const page = await ctx.newPage();
    await page.goto(`${origin}/#token=test`);
    const open = (id) =>
      page.locator(`.session-row[data-thread-id="${id}"]`).click();
    const switcher = () => page.locator("#switch-session").click();
    await open(first);
    await page.waitForFunction(
      () => !document.querySelector("#conversation").hidden,
    );
    await switcher();
    await page.locator(".navigator-here").waitFor();
    assert.equal(await page.locator("#navigator-previous").isVisible(), false);
    await page.locator("#close-navigator").click();
    await open(second);
    await switcher();
    await page.locator("#navigator-previous").click();
    await page.waitForURL(`**thread=${first}*`);
    await page.reload();
    await switcher();
    assert.equal(
      await page.locator("#navigator-previous").getAttribute("title"),
      "Fixture 1",
    );
    assert.equal(
      await page
        .locator("#navigator-list [role=option]")
        .filter({ hasText: "Open here" })
        .count(),
      1,
    );
    const fresh = await ctx.newPage();
    await fresh.goto(`${origin}/#token=test`);
    await fresh.locator("#switch-session").click();
    assert.equal(await fresh.locator("#navigator-previous").isVisible(), false);
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const b = await chromium.launch();
    try {
      await visits(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
