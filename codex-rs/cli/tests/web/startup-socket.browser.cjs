const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, { route = "", fragment = "fixture", stored, replace, close, fail, valid = true }) {
  const page = await browser.newPage();
  let initialized = 0;
  page.setDefaultTimeout(5000);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  try {
    if (stored) await page.addInitScript(token => sessionStorage.setItem("codex-web-token", token), stored);
    await fixture([], ({ method }) => {
      if (method === "initialize") initialized++;
      return false;
    })(page);
    // Count handshakes independently of when the application initializes the peer.
    await page.addInitScript(() => {
      window.sockets = [];
      const NativeSocket = WebSocket;
      window.WebSocket = class extends NativeSocket {
        constructor(url, protocols) {
          super(url, protocols);
          window.sockets.push(this);
        }
      };
    });
    await page.route("**/app.js", async route => {
      await held;
      if (fail) await route.abort();
      else await route.fallback();
    });
    await page.goto(origin + "/" + route + (fragment === null ? "" : "#token=" + fragment), { waitUntil: "commit" });
    await page.locator("#browser-app").waitFor({ state: "attached" });
    if (valid) {
      await page.waitForFunction(() => window.sockets[0]?.readyState === WebSocket.OPEN);
      assert.equal(await page.evaluate(() => window.sockets.length), 1);
    } else assert.equal(await page.evaluate(() => window.sockets.length), 0);
    assert.equal(initialized, 0);
    if (close) {
      await page.evaluate(() => window.sockets[0].close());
      await page.waitForFunction(() => window.sockets[0].readyState === WebSocket.CLOSED);
    }
    if (replace) await page.evaluate(() => history.replaceState(null, "", "#token=changed"));
    release();
    if (fail) {
      await page.locator("#boot-error[open]").waitFor();
      await page.waitForFunction(() => window.sockets[0].readyState === WebSocket.CLOSED);
    } else if (valid) {
      await page.locator('#connection[data-state="connected"]').waitFor({ state: "attached" });
      assert.equal(initialized, 1);
      assert.equal(await page.evaluate(() => window.sockets.length), replace || close ? 2 : 1);
      if (replace) assert.equal(await page.evaluate(() => window.sockets[0].readyState), 3);
      assert.equal(await page.evaluate(() => location.hash), "");
    } else {
      await page.locator("#connection-label").filter({ hasText: "Disconnected" }).waitFor({ state: "attached" });
      assert.equal(initialized, 0);
    }
  } finally {
    release();
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const options of [
      {}, { fragment: null, stored: "previous" }, { route: "?view=file" }, { route: "?view=session", valid: false },
      { fragment: "", stored: "previous", valid: false }, { replace: true }, { close: true }, { fail: true },
    ]) await check(browser, options);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
