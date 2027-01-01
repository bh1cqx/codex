const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const thread = "00000000-0000-4000-8000-000000000001";

async function check(browser, view, valid = true) {
  const page = await browser.newPage();
  let releaseApp, releaseViewer;
  const app = new Promise(resolve => { releaseApp = resolve; });
  const viewer = new Promise(resolve => { releaseViewer = resolve; });
  try {
    await fixture([thread])(page);
    await page.route(origin + "/app.js", async route => { await app; await route.fallback(); });
    const entry = view === "file" ? "file-preview.js" : "diff-panel.js";
    await page.route(origin + "/" + entry, async route => { await viewer; await route.fallback(); });
    const url = new URL(origin + "/#token=test");
    if (view) url.searchParams.set("view", view);
    if (view && valid) {
      url.searchParams.set("thread", thread);
      url.searchParams.set(view === "file" ? "file" : "diff", view === "file" ? "/project/notes.md" : "");
    }
    await page.goto(url.href, { waitUntil: "commit" });
    const status = page.locator("#viewer-opening");
    if (!view) {
      await expect(page.locator("#catalog-title")).toBeVisible();
      await expect(status).toBeHidden();
      return;
    }
    await expect(status).toBeVisible();
    await expect(status).toHaveText("Opening preview…");
    releaseApp();
    if (valid) {
      await expect(page.locator("#workspace")).toHaveAttribute("data-connected", "");
      await expect(status).toBeVisible();
      releaseViewer();
      await expect(page.locator(view === "file" ? "#file-preview" : "#diff-panel")).toBeVisible();
    } else {
      await expect(page.locator("#session-window-heading")).toHaveText("Session unavailable");
    }
    await expect(status).toHaveCount(0);
  } finally {
    releaseApp();
    releaseViewer();
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await check(browser, null);
    await check(browser, "file");
    await check(browser, "diff");
    await check(browser, "diff", false);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
