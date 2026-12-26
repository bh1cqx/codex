const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser) {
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
    await header.click();
    await dialog.getByRole("heading", { name: "Host resources" }).waitFor();
    assert(await dialog.getByRole("slider").count() > 0);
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
  try { await verify(browser); }
  finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
