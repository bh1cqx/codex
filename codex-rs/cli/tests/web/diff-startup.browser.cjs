const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { expect } = require("playwright/test");

const thread = "00000000-0000-4000-8000-000000000001";

async function verify(browser) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  let count = 0;
  let rendererRequests = 0;
  try {
    await fixture([thread])(page);
    page.on("request", request => {
      if (new URL(request.url()).pathname === "/patch-view.js") rendererRequests++;
    });
    await page.route("**/diff-panel.js", async route => {
      count++;
      await hold;
      await route.fallback();
    });
    await page.goto(origin + "/#token=fixture");
    const row = page.locator("[data-thread-id]").first();
    await expect(row).toBeVisible();
    assert.equal(await page.locator("#diff-options").count(), 0);
    assert.equal(count, 0);
    assert.equal(rendererRequests, 0);
    await row.click();
    const diff = page.locator("#show-diff");
    await expect(diff).toBeVisible();
    assert.equal(count, 0);
    assert.equal(rendererRequests, 0);
    await diff.click();
    await expect.poll(() => count).toBe(1);
    await expect.poll(() => rendererRequests).toBe(1);
    assert.equal(await page.locator("#diff-options").count(), 0);
    await page.goBack();
    await expect.poll(() => new URL(page.url()).searchParams.has("diff")).toBe(false);
    release();
    await page.waitForFunction(() => typeof document.getElementById("diff-close").onclick === "function");
    await expect(page.locator("#diff-panel")).toBeHidden();
    assert.equal(await page.locator("#diff-options").count(), 1);
    await diff.click();
    await expect(page.locator("#diff-panel")).toBeVisible();
    assert.equal(count, 1);
    assert.equal(rendererRequests, 1);
  } finally {
    release();
    await page.close();
  }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch({
    executablePath: engine === chromium ? process.env.CHROMIUM_EXECUTABLE_PATH : undefined,
  });
  try { await verify(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
