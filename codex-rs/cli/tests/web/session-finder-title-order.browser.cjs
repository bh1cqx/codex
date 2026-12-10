const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 820 }, isMobile: phone, hasTouch: phone,
  });
  const record = (n, name, recencyAt, createdAt = recencyAt) => ({
    id: `c1230000-0000-4000-a000-${String(n).padStart(12, "0")}`,
    name, preview: "", cwd: "/projects", status: { type: "idle" }, source: "cli",
    createdAt, recencyAt, updatedAt: recencyAt, historyMode: "paginated",
  });
  const other = { ...record(1, "Quarterly budget", 80), cwd: "/projects/invoice" };
  const contains = record(2, "Retail invoice review", 60, 70);
  const older = record(3, "Invoice repair", 20, 90), prefix = record(4, "Invoice cleanup", 35);
  const exact = record(5, "INVOICE", 10), saved = record(6, "Invoice", 15);
  const transcript = record(7, "Letters", 95), loaded = [other, contains, prefix, older, exact];
  const active = { type: "active", activeFlags: [] };
  for (const r of loaded) r.status = active;
  const calls = [], opens = []; let socket, release;
  const activate = (n) => phone ? n.tap() : n.click();
  try {
    await fixture([], ({ peer, id, method, params }) => {
      socket = peer;
      const send = (data, nextCursor = null) => peer.send(JSON.stringify({ id, result: { data, nextCursor } }));
      if (method === "initialize") peer.send(JSON.stringify({ id, result: { userAgent: "codex/0.176.0" } }));
      else if (method === "thread/list")
        send(params.sectionId || params.sourceKinds?.length || params.archived ? [] : loaded);
      else if (method === "thread/search") {
        calls.push([params.searchTerm, params.sortKey, params.cursor]);
        const hits = (threads) => threads.map((thread) => ({ thread: { ...thread }, snippet: "Recorded invoice note" }));
        if (params.cursor) {
          const page = hits([saved, transcript, contains]);
          release = () => send(page);
        } else send(hits([contains]), "older");
      } else if (method === "thread/resume") {
        opens.push(params.threadId);
        peer.send(JSON.stringify({ id, result: { thread: loaded.find((r) => r.id === params.threadId), initialTurnsPage: { data: [], nextCursor: null } } }));
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator("#session-list .session-row").first().waitFor();
    const original = await page.locator("#session-list .row-title bdi").allTextContents();
    await page.locator("#query").fill("iNvoiCe");
    if (phone) await activate(page.locator("#catalog-search-options"));
    await activate(page.locator("#search-all-sessions"));
    const finder = page.locator("#navigator[open]"), field = finder.getByRole("combobox"),
      sort = finder.locator("#navigator-sort"), more = finder.getByRole("button", { name: "More matches" });
    const options = finder.locator(".navigator-option"), selected = options.and(page.locator('[aria-selected="true"]'));
    const titles = () => options.locator("strong").allTextContents();
    const order = (...threads) => expect.poll(titles).toEqual(threads.map((r) => r.name));
    await more.waitFor();
    await order(exact, prefix, older, contains, other);
    assert.deepEqual(calls, [["iNvoiCe", "recency_at", undefined]]);
    await expect(sort).toHaveText("Relevance");
    await expect(options.first().locator("time")).toHaveAttribute("title", /^Last active:/);
    await field.press("ArrowDown");
    await expect(selected.locator("strong")).toHaveText(prefix.name);
    await activate(more);
    await expect.poll(() => typeof release).toBe("function");
    await order(exact, prefix, older, contains, other);
    contains.name = "Invoice detail";
    socket.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: contains.id, threadName: contains.name } }));
    await order(exact, contains, prefix, older, other);
    const rename = (row, name) => {
      row.name = name;
      socket.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: row.id, threadName: name } }));
    };
    rename(transcript, "Invoice follow-up");
    release();
    await order(saved, exact, transcript, contains, prefix, older, other);
    await expect(selected.locator("strong")).toHaveText(prefix.name);
    assert.deepEqual(calls.at(-1), ["iNvoiCe", "recency_at", "older"]);
    rename(contains, "Retail invoice review");
    rename(transcript, "Letters");
    await order(saved, exact, prefix, older, contains, transcript, other);
    rename(contains, "Invoice detail revised");
    await order(saved, exact, contains, prefix, older, transcript, other);
    await expect(selected.locator("strong")).toHaveText(prefix.name);
    await activate(sort);
    await expect(sort).toHaveText("Created");
    await order(older, other, contains, prefix, exact);
    await activate(sort);
    await expect(sort).toHaveText("Last active");
    await order(other, contains, prefix, older, exact);
    await activate(sort);
    await expect(sort).toHaveText("Relevance");
    await order(exact, contains, prefix, older, other);
    await expect(selected.locator("strong")).toHaveText(prefix.name);
    await finder.locator("#close-navigator").click();
    await page.locator("#query").fill("");
    await expect.poll(() => page.locator("#session-list .row-title bdi").allTextContents()).toEqual(original.map((n) => n === "Retail invoice review" ? contains.name : n));
    assert.deepEqual(opens, []);
    if (!phone) {
      await activate(page.locator('#session-activity [data-scope="working"]'));
      await field.fill("invoice");
      await order(exact, contains, prefix, older, other);
      assert(await sort.isHidden());
    }
  } finally { await page.close(); }
}

(async () => {
  const b = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const phone of [false, true]) await check(b, phone); } finally { await b.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
