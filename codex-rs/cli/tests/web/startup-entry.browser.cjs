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

async function deferredStyles(browser, failure, warm) {
  const page = await browser.newPage();
  const deferred = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const base = "button { color: green } @media all {} button { font-weight: 500 }";
  let fullReads = 0;
  try {
    if (warm) await page.addInitScript(() => {
      Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
      const original = performance.getEntriesByName.bind(performance);
      performance.getEntriesByName = (name, type) => name.endsWith("/catalog.css") && type === "resource"
        ? [{ transferSize: 0, decodedBodySize: 128 }] : original(name, type);
    });
    await fixture([])(page);
    await page.route(origin + "/**", async route => {
      switch (new URL(route.request().url()).pathname) {
        case "/":
          return route.fulfill({ contentType: "text/html", body:
            '<script src="/boot.js"></script>' +
            '<link rel="stylesheet" href="/catalog.css" data-deferred-css="/catalog-styles.json" data-full-css="/full.css">' +
            '<script id="browser-app" type="module" data-after-css="/entry.js"></script>' +
            (warm ? '<main id="workspace"><button>Open</button></main>' : '<button>Open</button>') });
        case "/catalog.css":
          return route.fulfill({ contentType: "text/css", body: base });
        case "/catalog-styles.json":
          requested.resolve();
          await deferred.promise;
          return failure ? route.abort() : route.fulfill({ json: ["button { color: blue; font-weight: 600 }"] });
        case "/full.css":
          fullReads++;
          if (failure === "both" && fullReads === 1) return route.abort();
          return route.fulfill({ contentType: "text/css", body: base.replace("@media all {}", "button { color: blue; font-weight: 600 }") });
        case "/entry.js":
          return route.fulfill({ contentType: "text/javascript", body:
            'const style = getComputedStyle(document.querySelector("button")); window.atEntry = [style.color, style.fontWeight];' });
        default:
          return route.fallback();
      }
    });
    await page.goto(origin, { waitUntil: "commit" });
    await requested.promise;
    await page.getByRole("button").waitFor();
    assert.equal(await page.getByRole("button").evaluate(el => getComputedStyle(el).color), "rgb(0, 128, 0)");
    assert.equal(await page.evaluate(() => window.atEntry), undefined);
    deferred.resolve();
    await page.waitForFunction(() => window.atEntry);
    if (warm) {
      assert.deepEqual(await page.evaluate(() => window.atEntry), ["rgb(0, 128, 0)", "500"]);
      if (warm === "click") {
        const onClick = await page.getByRole("button").evaluate(button => {
          let ink;
          button.onclick = () => { ink = getComputedStyle(button).color; };
          button.click();
          return ink;
        });
        assert.equal(onClick, "rgb(0, 0, 255)");
      } else if (warm === "offline") await page.evaluate(() => window.dispatchEvent(new Event("offline")));
      else await page.evaluate(() => ccxBoot.finishCatalogStyles(true));
      await page.waitForFunction(() => !ccxBoot.finishCatalogStyles && getComputedStyle(document.querySelector("button")).color === "rgb(0, 0, 255)");
      assert.equal(fullReads, 0);
    } else if (failure === "both") {
      assert.deepEqual(await page.evaluate(() => window.atEntry), ["rgb(0, 128, 0)", "500"]);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.waitForFunction(() => getComputedStyle(document.querySelector("button")).color === "rgb(0, 0, 255)");
      assert.equal(fullReads, 2);
    } else {
      assert.deepEqual(await page.evaluate(() => window.atEntry), ["rgb(0, 0, 255)", "500"]);
      assert.equal(fullReads, failure ? 1 : 0);
    }
  } finally {
    deferred.resolve();
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await check(browser, {});
    await check(browser, { query: "?open=list", holdParser: true });
    await check(browser, { failStyle: true });
    await deferredStyles(browser, false);
    await deferredStyles(browser, true);
    await deferredStyles(browser, "both");
    for (const warm of ["click", "catalog", "offline"]) await deferredStyles(browser, false, warm);
    await check(browser, { query: "?thread=00000000-0000-4000-8000-000000000001", direct: true, holdParser: true });
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
