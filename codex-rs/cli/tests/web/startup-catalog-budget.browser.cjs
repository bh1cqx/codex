// Run with Playwright installed. Requests and conversations are local fixtures.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const section = "01984de2-8f74-7c91-a3b2-5c5e937cf318";
const rows = ["First pin", "Later pin", "Ordinary session", "New account"].map((name, i) => ({
  id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
  name, cwd: "/studio", source: "cli", updatedAt: 100 - i,
  historyMode: "paginated", status: { type: "idle" },
  ...(i < 2 && { section: { id: section } }),
}));
const [first, later, ordinary, other] = rows;
const pageOf = (data, nextCursor = null) => ({ data, nextCursor, readStates: {} });

async function check(browser, mode, early = true) {
  const page = await browser.newPage();
  let releaseApp, peer, initializations = 0, switched = false;
  const gated = new Promise(resolve => { releaseApp = resolve; });
  const pinReads = [];
  let continuePins;
  const send = (id, result) => peer.send(JSON.stringify({ id, result }));
  try {
    await fixture(rows.map(row => row.id), msg => {
      const { method, id, params } = msg;
      peer = msg.peer;
      if (method === "initialize") {
        initializations++;
        assert.equal(params.webCatalogPages, true);
        const buffered = id === "web-boot-init";
        assert.equal(params.webBoundedCatalogPages, buffered ? true : undefined);
        assert.equal(params.webCatalogPagePrefix, buffered ? undefined : true);
        send(id, { userAgent: "codex/0.181.0", webCatalogBoot: true, webCatalogPages: true, webBoundedCatalogPages: true });
        send("web-boot-catalog-0", pageOf([later, mode === "cumulative" ? { ...ordinary, preview: "x".repeat(600000) } : ordinary]));
      } else if (method === "thread/list" && !params.includedThreadIds && !params.ancestorThreadId) {
        if (params.sectionId) {
          pinReads.push({ cursor: params.cursor, switched });
          if (params.cursor === "rest") {
            continuePins = () => send(id, pageOf([later]));
          } else send(id, pageOf(switched ? [] : [first, later]));
        } else send(id, pageOf(switched ? [other] : [later, ordinary]));
      } else return false;
      return true;
    })(page);
    if (early) await page.route("**/app.js", async route => { await gated; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: early ? "commit" : "load" });
    await expect.poll(() => initializations).toBe(1);
    const list = page.locator("#session-list .session-row");
    const order = () => list.evaluateAll(nodes => nodes.map(node => node.dataset.threadId));
    await expect.poll(order).toEqual([ordinary.id]);
    await list.first().focus();
    if (mode === "partial") {
      send("web-boot-catalog-1", pageOf([first], "rest"));
      if (early) await expect.poll(order).toEqual([first.id, ordinary.id]);
    } else if (mode === "large" || mode === "cumulative" || mode.startsWith("account")) {
      if (mode.startsWith("account")) {
        switched = true;
        peer.send(JSON.stringify({ method: "account/updated", params: { reason: "logout" } }));
        await expect.poll(order).toEqual([]);
      }
      send("web-boot-catalog-1", pageOf([{ ...first, preview: mode === "account-small" ? "small" : "x".repeat(mode === "cumulative" ? 600000 : 1048576) }, later]));
    } else send("web-boot-catalog-1", { webCatalogDeferred: true });
    releaseApp();
    if (mode === "partial") {
      await expect.poll(() => Boolean(continuePins)).toBe(true);
      await expect.poll(order).toEqual([first.id, ordinary.id]);
      continuePins();
    }
    await page.locator("#session-list:not([data-boot-rows]) .session-row").first().waitFor();
    await expect.poll(order).toEqual(switched ? [other.id] : [first.id, later.id, ordinary.id]);
    assert.equal(initializations, 1);
    if (switched) {
      assert(pinReads.length && pinReads.every(read => read.switched && read.cursor === null));
      return pinReads.length;
    }
    assert.deepEqual(pinReads.map(read => read.cursor), [mode === "partial" ? "rest" : null]);
    await expect(list.filter({ hasText: ordinary.name })).toBeFocused();
  } finally { releaseApp(); await page.close(); }
}
async function checkRecentTies(browser, early) {
  const page = await browser.newPage();
  const recent = rows.map(({ id, name, cwd, historyMode, source, status }, i) => ({
    id, name, cwd, historyMode, source, status, updatedAt: 1, recencyAt: i < 2 ? 10 : 9,
  }));
  const expected = [recent[1], recent[0], recent[3], recent[2]].map(row => row.id);
  let releaseApp, continueRecent;
  const gated = new Promise(resolve => { releaseApp = resolve; });
  try {
    await fixture(recent.map(row => row.id), ({ id, method, params, peer }) => {
      const send = (request, result) => peer.send(JSON.stringify({ id: request, result }));
      if (method === "initialize") {
        send(id, { userAgent: "codex/0.181.0", webCatalogBoot: true, webCatalogPages: true, webBoundedCatalogPages: true });
        send("web-boot-catalog-1", pageOf([]));
        send("web-boot-catalog-0", pageOf(recent.slice(0, 3), "boundary"));
      } else if (method === "thread/list" && params.cursor === "boundary") {
        continueRecent = () => send(id, pageOf(recent.slice(3)));
      } else return false;
      return true;
    })(page);
    if (early) await page.route("**/app.js", async route => { await gated; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: early ? "commit" : "load" });
    const list = page.locator("#session-list .session-row");
    const order = () => list.evaluateAll(nodes => nodes.map(node => node.dataset.threadId));
    await expect.poll(order).toEqual(expected.slice(0, 2));
    await list.first().focus();
    releaseApp();
    await expect.poll(() => Boolean(continueRecent)).toBe(true);
    await expect.poll(order).toEqual(expected.slice(0, 2));
    continueRecent();
    await expect.poll(order).toEqual(expected);
    await expect(list.first()).toBeFocused();
  } finally { releaseApp(); await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const early of [true, false]) {
      await checkRecentTies(browser, early);
      await check(browser, "partial", early);
      await check(browser, "deferred", early);
    }
    await check(browser, "large");
    await check(browser, "cumulative");
    assert.equal(await check(browser, "account"), await check(browser, "account-small"));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
