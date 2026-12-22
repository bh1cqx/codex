const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const directory = "/studio/field notes";
const phrase = "lantern log";
const sessions = [
  ["Open notebook", directory, "cli"],
  ["Active lantern", directory, "exec"],
  ["Bound report", directory, "cli"],
  ["Winter report", directory, "exec"],
  ["Map ledger", directory + "/maps", "cli"],
  ["East ledger", directory + " east", "exec"],
  ["Metadata only", directory, "cli"],
].map(([name, cwd, source], index) => ({
  id: "00000000-0000-4000-8000-" + String(index + 1).padStart(12, "0"),
  name, cwd, source, archived: index >= 2, updatedAt: 100 - index,
  status: { type: "notLoaded" }, historyMode: "paginated", canAcceptDirectInput: true,
}));
const [catalog, activeHit, first, last, child, sibling, titleOnly] = sessions;

async function verify(browser, phone, scopedServer) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 800 }, hasTouch: phone, isMobile: phone,
  });
  const searches = [], changes = [];
  let restored = false;
  try {
    await fixture([], ({ id, method, params, peer }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") {
        reply({ userAgent: "codex/0.180.0" });
      } else if (method === "thread/list") {
        const rows = params.sectionId ? [] : sessions.filter(row => {
          const kinds = params.sourceKinds;
          const source = kinds?.length ? kinds.includes(row.source) ||
            (row.source === "cli" && kinds.includes("interactive")) : row.source === "cli";
          return source && (params.archived === true) === (row.archived && !(restored && row === last)) &&
            (!params.cwd || params.cwd === row.cwd) &&
            (!params.includedThreadIds || params.includedThreadIds.includes(row.id));
        });
        const offset = Number(params.cursor || 0), end = offset + params.limit;
        reply({ data: rows.slice(offset, end), nextCursor: rows.length > end ? String(end) : null });
      } else if (method === "thread/search") {
        searches.push(params);
        const hits = rows => rows.map(thread => ({ thread, snippet: "A " + phrase + " from " + thread.name }));
        if (!params.archived) {
          reply({ data: hits([activeHit]), nextCursor: null, cwdFilterApplied: Boolean(params.cwd && scopedServer) });
        } else if (!params.searchTerm.toLowerCase().includes(phrase)) {
          reply({ data: [], nextCursor: null, cwdFilterApplied: Boolean(params.cwd && scopedServer) });
        } else {
          const index = [undefined, "more+/=", "last"].indexOf(params.cursor);
          assert(index >= 0);
          const pages = scopedServer ? [[], [first], [last]] : [[child, sibling], [first, child], [last]];
          reply({ data: hits(pages[index]), nextCursor: ["more+/=", "last", null][index],
            ...(params.cwd && scopedServer && { cwdFilterApplied: true }) });
        }
      } else if (method === "thread/turns/list") {
        reply({ data: [{ id: "survey-turn", status: "completed", itemsView: "full",
          items: [{ id: "answer", type: "agentMessage", text: "A saved lantern log from winter." }] }], nextCursor: null });
      } else if (method === "thread/unarchive") {
        assert.equal(params.threadId, last.id);
        changes.push(["restore", params.threadId]);
        restored = true;
        reply({ thread: { ...last, archived: false } });
      } else if (method === "thread/read" || method === "thread/resume") {
        if (method === "thread/resume") changes.push(["resume", params.threadId]);
        reply({ thread: sessions.find(row => row.id === params.threadId), initialTurnsPage: { data: [], nextCursor: null } });
      } else return false;
      return true;
    })(page);
    const go = el => phone ? el.tap() : el.click();
    const button = (name, root = page) => root.getByRole("button", { name, exact: true });
    const box = page.locator("#navigator[open]"), input = box.locator("#navigator-search");
    const archive = box.locator("#navigator-archive"), more = box.locator("#navigator-more");
    const cells = box.locator(".navigator-option");
    const result = session => cells.filter({ hasText: session.name });
    const query = page.locator("#query"), archivedSearches = () => searches.filter(req => req.archived);
    await page.goto(origin + "/#token=test");
    const row = page.locator('.session-row[data-thread-id="' + catalog.id + '"]');
    await row.waitFor();
    if (phone) await row.locator("xpath=ancestor::li[1]").locator(".row-more").tap();
    else await row.press("Shift+F10");
    await go(page.getByRole("menuitem", { name: "Filter to this directory" }));
    await query.fill(phrase);
    await go(button("Search messages in this directory"));
    await expect(result(activeHit)).toBeVisible();
    await go(archive);
    await expect(box.getByRole("heading", { name: "Archived messages" })).toBeVisible();
    await expect(input).toHaveValue(phrase);
    await expect(box.locator("#navigator-project")).toHaveText(directory);
    for (let pageNumber = 1; pageNumber <= 2; pageNumber++) {
      await expect.poll(async () => archivedSearches().length > pageNumber ||
        await more.isVisible() && await more.isEnabled()).toBe(true);
      await expect(result(activeHit)).toHaveCount(0);
      await expect(result(child)).toHaveCount(0);
      await expect(result(sibling)).toHaveCount(0);
      if (archivedSearches().length === pageNumber) await go(more);
      await expect.poll(() => archivedSearches().length).toBeGreaterThan(pageNumber);
    }
    await expect(result(first)).toBeVisible();
    await expect(result(last)).toBeVisible();
    await expect(result(last).locator("small mark")).toHaveText(phrase);
    await expect(result(titleOnly)).toHaveCount(0);
    const pages = archivedSearches();
    assert.deepEqual(pages.map(req => req.cursor), [undefined, "more+/=", "last"]);
    assert.equal(pages[0].cwd, directory);
    assert(pages.every(req => req.currentAccountOnly && !req.sourceKinds.includes("interactive")));
    if (phone) await result(last).tap();
    else {
      await input.focus();
      await input.press("ArrowDown");
      await expect(result(last)).toHaveAttribute("aria-selected", "true");
      await input.press("Enter");
    }
    const preview = page.getByRole("dialog", { name: "Archived session preview", exact: true });
    await expect(preview.getByRole("article")).toContainText("A saved lantern log from winter.");
    assert.deepEqual(changes, []);
    await go(preview.locator("#archive-preview-close"));
    await expect(result(last)).toBeVisible();
    await input.fill("lantern log follow-up");
    await expect.poll(() => archivedSearches().some(req => req.searchTerm === "lantern log follow-up")).toBe(true);
    await input.fill(phrase);
    await go(button("Session details", box));
    await input.fill("");
    await expect(result(titleOnly)).toBeVisible();
    await expect(result(child)).toHaveCount(0);
    await expect(result(activeHit)).toHaveCount(0);
    await go(archive);
    await expect(box.getByRole("heading", { name: "Search messages" })).toBeVisible();
    await input.fill(phrase);
    await expect(result(activeHit)).toBeVisible();
    await go(archive);
    await expect(button("Session details", box)).toBeVisible();
    await go(button("Session details", box));
    await input.fill(last.name);
    const restore = box.getByRole("gridcell", { name: new RegExp("^Restore and open " + last.name) });
    await go(restore);
    await expect(page.locator("#conversation-title")).toContainText(last.name);
    assert.deepEqual(changes, [["restore", last.id], ["resume", last.id]]);
    await go(page.locator("#back"));
    await go(page.locator("#clear-directory"));
    await query.fill(phrase);
    const options = button("More search options");
    if (await options.isVisible() && await options.getAttribute("aria-expanded") === "false") await go(options);
    await go(button("Search all sessions"));
    await expect(result(activeHit)).toBeVisible();
    assert.equal(Object.hasOwn(searches.at(-1), "cwd"), false);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const phone of [false, true]) {
      for (const scopedServer of [true, false]) await verify(browser, phone, scopedServer);
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
