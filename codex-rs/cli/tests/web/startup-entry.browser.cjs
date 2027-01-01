const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, { query = "", direct = false, holdParser = false, failStyle = false }) {
  const page = await browser.newPage();
  let releaseStyle, releaseParser, entryRequests = 0;
  const style = new Promise(resolve => { releaseStyle = resolve; });
  const parser = new Promise(resolve => { releaseParser = resolve; });
  try {
    await fixture([])(page);
    await page.route(origin + "/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") return route.fulfill({ contentType: "text/html", body:
        '<!doctype html><script src="/boot.js"></script><link rel="stylesheet" href="/style.css">' +
        `<script id="browser-app" type="module" ${direct ? "src" : "data-after-css"}="/entry.js"></script><body>` +
        (holdParser ? '<script src="/finish-body.js"></script>' : '') + '<div id="tail"></div></body>' });
      if (path === "/style.css") {
        await style;
        return failStyle ? route.abort() : route.fulfill({ contentType: "text/css", body: "body { color: black }" });
      }
      if (path === "/finish-body.js") {
        await parser;
        return route.fulfill({ contentType: "text/javascript", body: "" });
      }
      if (path === "/entry.js") {
        entryRequests++;
        return route.fulfill({ contentType: "text/javascript", body:
          'window.entryStarted = { parsed: Boolean(document.getElementById("tail")), count: (window.entryStarted?.count ?? 0) + 1 };' });
      }
      return route.fallback();
    });
    const requested = page.waitForRequest(origin + "/entry.js", { timeout: 8000 });
    await page.goto(origin + "/" + query, { waitUntil: "commit" });
    await page.waitForFunction(held => document.body && (held || document.readyState !== "loading"), holdParser, { polling: 10 });
    if (direct) await requested;
    else assert.equal(entryRequests, 0);
    releaseStyle();
    await requested;
    if (holdParser) assert.equal(await page.evaluate(() => window.entryStarted), undefined);
    releaseParser();
    await page.waitForFunction(() => window.entryStarted);
    assert.deepEqual(await page.evaluate(() => window.entryStarted), { parsed: true, count: 1 });
    assert.equal(entryRequests, 1);
  } finally {
    releaseStyle();
    releaseParser();
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await check(browser, {});
    await check(browser, { query: "?open=list", holdParser: true });
    await check(browser, { failStyle: true });
    await check(browser, { query: "?thread=00000000-0000-4000-8000-000000000001", direct: true, holdParser: true });
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
