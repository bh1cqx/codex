const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, { route = "", fragment = "fixture", stored, replace, close, fail, delayed, overflow, initError, valid = true }) {
  const page = await browser.newPage();
  const methods = [];
  let firstInit;
  const receivedInit = new Promise(resolve => { firstInit = resolve; });
  let reply;
  page.setDefaultTimeout(5000);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  try {
    if (stored) await page.addInitScript(token => sessionStorage.setItem("codex-web-token", token), stored);
    await fixture([], ({ id, method, peer }) => {
      methods.push(method);
      if (method === "initialize") firstInit();
      if (method === "initialize" && (delayed || overflow || initError)) {
        reply = () => peer.send(JSON.stringify({ id, result: {} }));
        if (overflow && methods.length === 1) {
          if (overflow === "count")
            for (let i = 0; i < 65; i++) peer.send(JSON.stringify({ method: "server/ping" }));
          else peer.send(JSON.stringify({ method: "server/ping", params: "x".repeat(1024 * 1024) }));
        }
        if (initError && methods.length === 1)
          peer.send(JSON.stringify({id, error: {code:-32000, message:"Fixture initialization failed"}}));
        else if (!delayed) reply();
        return true;
      }
      return false;
    }, origin, method => methods.push(method))(page);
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
      if (overflow) await page.waitForFunction(() => window.sockets[0]?.readyState === WebSocket.CLOSED);
      else await page.waitForFunction(() => window.sockets[0]?.readyState === WebSocket.OPEN);
      await receivedInit;
      assert.equal(await page.evaluate(() => window.sockets.length), 1);
    } else assert.equal(await page.evaluate(() => window.sockets.length), 0);
    assert.deepEqual(methods, valid ? ["initialize"] : []);
    if (close) {
      await page.evaluate(() => window.sockets[0].close());
      await page.waitForFunction(() => window.sockets[0].readyState === WebSocket.CLOSED);
    }
    if (replace) await page.evaluate(() => history.replaceState(null, "", "#token=changed"));
    release();
    if (delayed) {
      await page.waitForFunction(() => !location.hash);
      assert.deepEqual(methods, ["initialize"]);
      reply();
    }
    if (fail) {
      await page.locator("#boot-error[open]").waitFor();
      await page.waitForFunction(() => window.sockets[0].readyState === WebSocket.CLOSED);
    } else if (valid) {
      await page.locator('#connection[data-state="connected"]').waitFor({ state: "attached" });
      assert.equal(methods.filter(m => m === "initialize").length, replace || close || overflow || initError ? 2 : 1);
      assert.equal(await page.evaluate(() => window.sockets.length), replace || close || overflow || initError ? 2 : 1);
      if (replace) assert.equal(await page.evaluate(() => window.sockets[0].readyState), 3);
      assert.equal(await page.evaluate(() => location.hash), "");
    } else {
      await page.locator("#connection-label").filter({ hasText: "Disconnected" }).waitFor({ state: "attached" });
      assert.deepEqual(methods, []);
    }
  } finally {
    release();
    await page.close();
  }
}

async function checkStartupPreloads(browser, cacheRecord) {
  const styleFirst = cacheRecord !== "network";
  const page = await browser.newPage();
  let release, releaseEntry, releaseBody, requests = 0;
  const held = new Promise(resolve => { release = resolve; });
  const entry = new Promise(resolve => { releaseEntry = resolve; });
  const body = new Promise(resolve => { releaseBody = resolve; });
  try {
    await fixture([])(page);
    await page.addInitScript(cacheRecord => {
      document.addEventListener("load", event => {
        if (event.target.rel === "stylesheet") window.styleReady = true;
      }, true);
      // Request interception bypasses the browser's HTTP cache.
      const entries = performance.getEntriesByName.bind(performance);
      performance.getEntriesByName = (name, type) => {
        if (type !== "resource" || name !== location.origin + "/style.css") return entries(name, type);
        if (cacheRecord === "missing") return [];
        if (cacheRecord === "unreported") return [{ transferSize: 0, decodedBodySize: 0 }];
        const hit = { transferSize: 0, decodedBodySize: 25 };
        return cacheRecord === "cached" ? [hit] : [hit, { transferSize: 350, decodedBodySize: 25 }];
      };
    }, cacheRecord);
    await page.route(origin + "/", route => route.fulfill({ contentType: "text/html", body:
      `<!doctype html><script src="/boot.js"></script><link rel="stylesheet" href="/style.css">
       ${styleFirst ? '<script src="/parser.js"></script>' : ''}
       <script type="module" id="browser-app" src="/entry.js"></script>
       <template id="startup-modules"><link rel="modulepreload" href="/dependency.js"></template>
       <body><script src="/finish-body.js"></script></body>` }));
    await page.route("**/parser.js", async route => { await held; await route.fulfill({ contentType: "text/javascript", body: "" }); });
    await page.route("**/style.css", async route => {
      if (!styleFirst) await held;
      await route.fulfill({ contentType: "text/css", body: "body { color: black }" });
    });
    await page.route("**/entry.js", async route => {
      await entry;
      await route.fulfill({ contentType: "text/javascript", body: 'import "./dependency.js"; window.entryReady = true;' });
    });
    await page.route("**/finish-body.js", async route => {
      await body;
      await route.fulfill({ contentType: "text/javascript", body: "" });
    });
    await page.route("**/dependency.js", route => {
      requests++;
      return route.fulfill({ contentType: "text/javascript", body: "" });
    });
    await page.goto(origin + "/", { waitUntil: "commit" });
    if (styleFirst) await page.waitForFunction(() => window.styleReady, null, { polling: 20 });
    else await page.locator("#browser-app").waitFor({ state: "attached" });
    assert.equal(requests, 0);
    const dependency = page.waitForRequest(origin + "/dependency.js");
    release();
    if (cacheRecord !== "cached") {
      await page.waitForFunction(() => Boolean(window.styleReady && document.body), null, { polling: 20 });
      assert.equal(requests, 0);
      releaseBody();
    }
    await dependency;
    assert.equal(await page.evaluate(() => document.readyState), cacheRecord === "cached" ? "loading" : "interactive");
    releaseBody();
    releaseEntry();
    await page.waitForFunction(() => window.entryReady);
    assert.equal(requests, 1);
  } finally { release(); releaseBody(); releaseEntry(); await page.close(); }
}

async function checkFailedModule(browser, updated) {
  const page = await browser.newPage();
  const previous = "a".repeat(64), current = updated ? "b".repeat(64) : previous;
  let documents = 0, probes = 0;
  try {
    await fixture([])(page);
    await page.route(origin + "/**", route => {
      if (route.request().isNavigationRequest()) documents++;
      return route.fallback();
    });
    await page.addInitScript(previous => {
      document.addEventListener("readystatechange", () => {
        document.querySelector('meta[name="codex-web-revision"]').content = previous;
      }, { once: true });
    }, previous);
    await page.route("**/app.js", route => documents === 1
      ? route.fulfill({ status: 410, body: "" }) : route.fallback());
    await page.route("**/style.css", route => {
      if (route.request().method() !== "HEAD" || documents !== 1) return route.fallback();
      probes++;
      return route.fulfill(updated && probes === 1 ? { status: 503 } :
        { status: 200, headers: { "X-Codex-Web-Revision": current } });
    });
    await page.goto(origin + "/?view=session&thread=00000000-0000-4000-8000-000000000001#token=fixture", { waitUntil: "commit" });
    if (!updated) {
      await page.locator("#boot-reload").click();
    }
    await page.waitForFunction(() => !location.hash);
    assert.equal(documents, 2);
    assert.equal(probes, updated ? 2 : 1);
    assert.match(page.url(), /\?view=session&thread=/);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const options of [
      {}, { fragment: null, stored: "previous" }, { route: "?view=file" }, { route: "?view=session", valid: false },
      { fragment: "", stored: "previous", valid: false }, { replace: true }, { close: true }, { fail: true },
      { delayed: true }, { overflow: "count" }, { overflow: "size" }, { initError: true },
    ]) await check(browser, options);
    for (const record of ["cached", "network", "missing", "unreported"]) await checkStartupPreloads(browser, record);
    await checkFailedModule(browser, true);
    await checkFailedModule(browser, false);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
