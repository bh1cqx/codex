const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const thread = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const repeated = "https://results.example.invalid/report?q=one#record";
const find = "https://viewed.example.invalid/topic";
const record = (id, action, results = []) => ({ id, type: "webSearch", action, results });
const turn = (id, items) => ({ id, status: "completed", itemsView: "full", items, durationMs: 100 });

async function inspect(browser, width) {
  const mobile = width === 320;
  const ctx = await browser.newContext({
    viewport: { width, height: 820 }, isMobile: mobile, hasTouch: mobile, reducedMotion: "reduce",
  });
  const page = await ctx.newPage();
  await page.clock.install();
  page.setDefaultTimeout(6500);
  const calls = [], outgoing = [];
  let peer, resumed = 0;
  const search = turn("target", [
    record("queries", { type: "search", query: "header", queries: ["first", "first", "<b>literal</b>"] }),
    record("opened", { type: "openPage", url: "http://viewed.example.invalid/open" }),
    record("find", { type: "findInPage", url: find, pattern: "Find token" }),
    record("results", { type: "search", query: "final query" }, [
      { title: "First title", url: repeated, snippet: "A real snippet" },
      { title: "Second title", url: repeated },
      { url: "https://untitled.example.invalid/path" },
      { title: "Title only" }, { snippet: "Snippet only" },
      ...["javascript:fixture", "relative/path", "https://reader:fixture@site.example.invalid/page",
        "//elsewhere.example.invalid", "file:///plain.txt", "https:////elsewhere.example.invalid/",
        "https://site.example.invalid/line\nwrap"].map(url => ({ url })),
      ...Array.from({ length: 72 }, (_, index) => ({ url: "https://batch.example.invalid/" + index, title: "Source " + index })),
    ]),
  ]);
  const none = turn("empty", [record("malformed", { type: "search", queries: [" ", null, 12] }, [{}, null])]);
  const distinct = turn("another", [record("independent", { type: "search", query: "Separate turn" })]);
  const use = control => mobile ? control.tap() : control.click();
  try {
    await fixture([thread, other], ({ id, method, params, peer: socket }) => {
      peer = socket;
      calls.push(method);
      const send = result => socket.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.175.0" });
      else if (method === "web/preferences/get") send({ colorScheme: "dark", palette: "aurora",
        desktopFontSizes: { other: 24 }, mobileFontSizes: { other: 24 } });
      else if (method === "thread/resume" || method === "thread/read") {
        resumed++;
        const same = params.threadId === thread;
        send({ thread: { id: params.threadId, name: same ? "Saved comparison" : "Another session",
          cwd: "/fixture", status: { type: "idle" }, historyMode: "paginated", canAcceptDirectInput: false },
          initialTurnsPage: { data: same ? [none, search, distinct] : [distinct], nextCursor: null } });
      } else return false;
      return true;
    })(page);
    await ctx.route(/^https?:\/\/(?!127\.0\.0\.1:3001)/, route => {
      outgoing.push(route.request().url());
      return route.fulfill({ contentType: "text/plain", body: "Explicit source navigation" });
    });
    await page.goto(origin + "/?thread=" + thread + "#token=test");
    const recap = id => page.locator('.turn-recap[data-turn-id="' + id + '"]');
    const button = id => recap(id).getByRole("button", { name: "Search sources", exact: true });
    const dialog = page.getByRole("dialog", { name: "Search sources" });
    const entries = dialog.getByRole("listitem");
    await recap("target").waitFor();
    await recap("empty").waitFor();
    assert.equal(await button("empty").count(), 0);
    assert.equal(await button("target").getAttribute("aria-haspopup"), "dialog");
    await button("target").scrollIntoViewIfNeeded();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const scroll = () => page.locator("#history").evaluate(el => el.scrollTop);
    // Keep periodic catalog refreshes out of the dialog request check.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
    const before = await scroll(), start = calls.length;
    if (mobile) await button("target").tap();
    else { await button("target").focus(); await page.keyboard.press("Enter"); }
    await dialog.waitFor();
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    assert.deepEqual(calls.slice(start), []);
    assert(await close.evaluate(el => el === document.activeElement));
    assert.equal(await entries.count(), 40);
    assert.deepEqual((await entries.allTextContents()).slice(0, 7), [
      "Queryheader", "Queryfirst", "Queryfirst", "Query<b>literal</b>",
      "Visited pagehttp://viewed.example.invalid/open", "Find on pageFind token"+find, "Queryfinal query",
    ]);
    assert.equal(await entries.locator("b,big,script,img,iframe").count(), 0);
    assert.match(await entries.nth(7).innerText(), /First title[\s\S]*A real snippet/);
    assert.equal(await dialog.locator('a[href="' + repeated + '"]').count(), 2);
    assert.equal(await dialog.getByText("Title only", { exact: true }).count(), 1);
    assert.equal(await dialog.getByText("Snippet only", { exact: true }).count(), 1);
    const hrefs = await dialog.locator("a").evaluateAll(links => links.map(a => a.href));
    assert(hrefs.every(href => /^https?:\/\//.test(href) && !href.includes("fixture@") && !href.includes("elsewhere")));
    assert.equal(await dialog.locator("a").filter({ hasText: "relative/path" }).count(), 0);
    assert.deepEqual(outgoing, []);
    const bounds = await dialog.evaluate(el => ({
      overflow: el.scrollWidth - el.clientWidth,
      closeVisible: el.querySelector("#dialog-actions").getBoundingClientRect().bottom <= innerHeight,
    }));
    assert(bounds.overflow <= 1 && bounds.closeVisible);
    const more = dialog.getByRole("button", { name: "Show more sources" });
    await use(more); assert.equal(await entries.count(), 80);
    await use(more); await more.waitFor({ state: "hidden" });
    assert.equal(await entries.count(), 91);
    assert(await entries.nth(80).evaluate(el => el === document.activeElement));
    assert((await entries.last().textContent()).endsWith("/71"));
    assert.deepEqual(outgoing, []);
    assert(!calls.slice(start).some(method => [
      "thread/resume", "thread/read", "thread/items/list", "thread/turns/list",
      "thread/metadata/list", "turn/start", "thread/settings/update",
    ].includes(method)));
    await page.clock.resume();
    const link = dialog.locator('a[href="' + repeated + '"]').first();
    const [otherPage] = await Promise.all([ctx.waitForEvent("page"), use(link)]);
    await otherPage.waitForLoadState("domcontentloaded");
    assert.equal(otherPage.url(), repeated);
    assert.equal(await otherPage.evaluate(() => window.opener), null);
    assert.equal(await otherPage.evaluate(() => document.referrer), "");
    await otherPage.close();
    assert.deepEqual(outgoing, [repeated.split("#")[0]]);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert(await button("target").evaluate(el => el === document.activeElement));
    assert(Math.abs(await scroll() - before) <= 2);
    await use(button("another")); await dialog.waitFor();
    assert.deepEqual(await entries.allTextContents(), ["QuerySeparate turn"]);
    await use(close);
    const initialURL = page.url();
    await use(button("target")); await dialog.waitFor();
    await page.evaluate((id) => {
      history.pushState(null, "", "?thread=" + id);
      dispatchEvent(new PopStateEvent("popstate"));
    }, other);
    await dialog.waitFor({ state: "hidden" });
    await recap("another").waitFor();
    assert.equal(await page.locator("#dialog-body").getByText("A real snippet", { exact: true }).count(), 0);
    await page.goto(initialURL);
    await use(button("target")); await dialog.waitFor();
    const stale = await dialog.locator('a[href="' + repeated + '"]').first().elementHandle();
    peer.send(JSON.stringify({ method: "account/updated", params: {} }));
    await dialog.waitFor({state:"hidden"});
    assert.equal(await page.locator("#dialog-body").getByText("A real snippet", {exact:true}).count(), 0);
    await stale.evaluate(a => a.click());
    assert.deepEqual(outgoing, [repeated.split("#")[0]]);
    assert(resumed > 0);
  } finally { await ctx.close(); }
}

(async () => {
  const b = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const width of [1360, 320]) await inspect(b, width); }
  finally { await b.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
