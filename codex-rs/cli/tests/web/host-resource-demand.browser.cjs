const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, legacy = false, warm = false) {
  const page = await browser.newPage({ viewport: { width: 1360, height: 850 } });
  try {
    const session = "00000000-0000-4000-8000-000000000052";
    const disk = "/studio";
    const requests = [];
    await page.clock.install();
    await page.addInitScript(() => {
      window.resourceGridBuilds = 0;
      const replace = Element.prototype.replaceChildren;
      Element.prototype.replaceChildren = function (...nodes) {
        if (this.classList.contains("resource-grid")) window.resourceGridBuilds++;
        return replace.apply(this, nodes);
      };
    });
    await fixture([session], ({ id, method, params, peer }) => {
      let result;
      if (method === "web/preferences/get") {
        result = {
          palette: "github", colorScheme: "system",
          desktopHeader: { resources: false }, mobileHeader: { resources: true },
        };
      } else if (method === "web/resources/read") {
        requests.push(params);
        result = {
          intervalMs: 3000, mounts: ["/", disk], selectedMounts: [disk],
          samples: [{ atMs: 3000 * requests.length, cpuPercent: requests.length }],
        };
      } else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    let detailsReads = 0, resume;
    const release = new Promise(resolve => { resume = resolve; });
    await page.route("**/resource-details.js", async route => {
      if (++detailsReads === 1 && !legacy) return route.abort();
      await release;
      if (legacy) return route.fulfill({ contentType: "text/javascript", body: `
        export function installResourceMonitor(button, show) {
          let visible;
          button.onclick = () => {
            if (visible && !document.querySelector("dialog[open]")) {
              const overview = document.createElement("section");
              overview.id = "resource-overview";
              show(overview);
            }
          };
          return {
            update(data, enabled) { visible = Boolean(enabled && data?.samples?.length); button.hidden = !visible; },
            updateTime() {}, processRequest() { return null; }, updateProcesses() {}
          };
        }` });
      return route.fallback();
    });
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    const header = page.locator("#host-resources");
    const dialog = page.locator("#dialog");
    async function expectPollingStopped() {
      const count = requests.length;
      await page.clock.runFor(3100);
      assert.equal(requests.length, count);
    }
    await expectPollingStopped();
    assert.equal(requests.length, 0);
    assert(await header.isHidden());
    assert.equal(await header.locator(".resource-mini").count(), 0);
    assert.equal(await page.evaluate(() => window.resourceGridBuilds), 0);

    await page.locator("#preferences").click();
    await dialog.getByRole("heading", { name: "Preferences" }).waitFor();
    await expectPollingStopped();
    const settings = dialog.locator("#header-preferences > summary");
    await settings.click();
    await dialog.getByRole("checkbox", { name: "Monitor /studio", exact: true }).waitFor();
    assert(requests.length > 0);
    await settings.click();
    await expectPollingStopped();
    await dialog.getByRole("button", { name: "Cancel" }).click();

    const before = requests.length;
    await page.setViewportSize({ width: 390, height: 850 });
    await header.waitFor();
    await page.waitForFunction((count) => document.getElementById("host-resources").title.endsWith((count + 1) + "%"), before);
    assert.equal(await page.evaluate(() => window.resourceGridBuilds), 0);
    await header.dispatchEvent("pointermove", { pointerType: "touch" });
    assert.equal(await page.locator('link[rel="modulepreload"][href*="resource-details"]').count(), 0);
    assert.equal(detailsReads, 0);
    if (warm) {
      const failed = page.waitForEvent("requestfailed", {
        predicate: req => new URL(req.url()).pathname.endsWith("/resource-details.js"),
      });
      await header.hover();
      await failed;
      assert(await dialog.isHidden());
      assert.equal(await page.evaluate(() => window.resourceGridBuilds), 0);
      await header.press("Enter");
    } else if (legacy) {
      const pending = page.waitForRequest(req => new URL(req.url()).pathname.endsWith("/resource-details.js"));
      await page.keyboard.press("Tab");
      await header.focus();
      await pending;
      assert(await dialog.isHidden());
      assert.equal(await page.evaluate(() => window.resourceGridBuilds), 0);
      await page.keyboard.press("Enter");
    } else {
      await header.evaluate(button => button.click());
    }
    if (legacy) {
      await dialog.getByText("Loading host resources…", { exact: true }).waitFor();
      await page.setViewportSize({ width: 1360, height: 850 });
      await header.waitFor({ state: "hidden" });
      resume();
      await dialog.locator("#resource-overview").waitFor({ state: "attached" });
      assert.equal(await dialog.isVisible(), true);
      assert.equal(await header.isHidden(), true);
      await dialog.getByRole("button", { name: "Close" }).click();
      await expectPollingStopped();
      return;
    }
    if (!warm) {
      await dialog.getByText("Could not load host resources.", { exact: false }).waitFor();
      await dialog.getByRole("button", { name: "Close" }).click();
      await header.click();
    }
    await dialog.getByText("Loading host resources…", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    resume();
    await header.click();
    await dialog.getByRole("slider").first().waitFor();
    assert.equal(detailsReads, 2);
    assert.equal(await page.evaluate(() => window.resourceGridBuilds), 1);
    await page.setViewportSize({ width: 1360, height: 850 });
    await header.waitFor({ state: "hidden" });
    const prior = requests.length;
    await page.clock.runFor(3100);
    assert(requests.length > prior, "The open chart should keep receiving samples");
    await dialog.getByRole("button", { name: "Close" }).click();
    await expectPollingStopped();
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { await verify(browser); await verify(browser, true); await verify(browser, false, true); }
  finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
