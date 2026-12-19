const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const directory = "/atelier/海岸 notes";
const phrase = "tidal record";
const threads = [
  ["Field notebook", directory, "cli"],
  ["Child notebook", directory + "/maps", "cli"],
  ["Eastern notebook", directory + " east", "exec"],
  ["Survey notebook", directory, "exec"],
  ["Tidal record index", directory, "cli"],
  ["Custom notebook", directory, { custom: "atlas" }],
].map(([name, cwd, source], i) => ({
  id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
  name, cwd, updatedAt: 100 - i, status: { type: "notLoaded" },
  source, historyMode: "paginated", canAcceptDirectInput: true,
}));
const [first, child, sibling, second, titleOnly, custom] = threads;
const hits = rows => rows.map(thread => ({ thread, snippet: "A tidal record from " + thread.name }));

async function verify(browser, phone, scopedServer) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 800 },
    hasTouch: phone, isMobile: phone,
  });
  const searches = [], resumed = [];
  let scoped = true;
  try {
    await fixture([], ({ method, params, id, peer }) => {
      const send = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") {
        send({ userAgent: "codex/0.180.0" });
      } else if (method === "thread/list") {
        const rows = params.archived || params.sectionId ? [] : threads.filter(row => {
          const interactive = row.source === "cli" || typeof row.source === "object";
          const kinds = params.sourceKinds;
          const inSource = kinds?.length
            ? kinds.includes(row.source) || (interactive && kinds.includes("interactive"))
            : interactive;
          return inSource && (!params.cwd || row.cwd === params.cwd) &&
            (!params.includedThreadIds || params.includedThreadIds.includes(row.id));
        });
        send({ data: rows, nextCursor: null });
      } else if (method === "thread/search") {
        searches.push(params);
        assert.equal(params.searchTerm, phrase);
        assert.equal(params.currentAccountOnly, true);
        if (!scoped) {
          assert.equal(Object.hasOwn(params, "cwd"), false);
          send({ data: hits([first, child, sibling, second]), nextCursor: null });
        } else {
          if (scopedServer) assert.equal(params.cwd, directory);
          assert(params.sourceKinds.includes("interactive"));
          assert(params.sourceKinds.includes("exec"));
          const pages = scopedServer
            ? [[[], "next"], [[first], "last"], [[second, custom], null]]
            : [[[child, sibling], "next"], [[first, sibling], "last"], [[second, custom], null]];
          const index = [undefined, "next", "last"].indexOf(params.cursor);
          assert(index >= 0, "Unexpected search cursor");
          const [rows, nextCursor] = pages[index];
          send({ data: hits(rows), nextCursor, ...(scopedServer && { cwdFilterApplied: true }) });
        }
      } else if (method === "thread/read" || method === "thread/resume") {
        if (method === "thread/resume") resumed.push(params.threadId);
        send({ thread: threads.find(row => row.id === params.threadId), initialTurnsPage: { data: [], nextCursor: null } });
      } else return false;
      return true;
    })(page);
    const button = name => page.getByRole("button", { name, exact: true });
    const act = control => phone ? control.tap() : control.press("Enter");
    const reveal = async () => {
      const options = button("More search options");
      if (await options.isVisible() && await options.getAttribute("aria-expanded") === "false") await act(options);
    };
    const results = page.locator("#navigator[open] .navigator-option");
    const match = thread => results.filter({ hasText: thread.name });
    const more = page.getByRole("button", { name: "More matches", exact: true });
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await act(button("Filter by working directory"));
    await act(button(directory));
    await page.locator("#query").fill(phrase);
    await reveal();
    await act(button("Search messages in this directory"));
    await expect(page.locator("#navigator-title")).toHaveText("Search messages");
    await expect(page.locator("#navigator[open]")).toContainText(directory);
    await expect(page.locator("#navigator-search")).toHaveValue(phrase);
    for (let pageNumber = 1; pageNumber <= 2; pageNumber++) {
      await expect.poll(async () => searches.length > pageNumber ||
        await more.isVisible() && await more.isEnabled()).toBe(true);
      await expect(match(child)).toHaveCount(0);
      await expect(match(sibling)).toHaveCount(0);
      await expect(match(titleOnly)).toHaveCount(0);
      if (searches.length === pageNumber) await act(more);
      await expect.poll(() => searches.length).toBeGreaterThan(pageNumber);
    }
    await expect(match(first)).toBeVisible();
    await expect(match(second)).toBeVisible();
    await expect(match(custom)).toBeVisible();
    await expect(match(second).locator("small")).toContainText(phrase);
    await expect(match(second).locator("small mark")).toHaveText(phrase);
    await expect(match(child)).toHaveCount(0);
    await expect(match(sibling)).toHaveCount(0);
    await expect(match(titleOnly)).toHaveCount(0);
    assert.equal(searches[0].cwd, directory);
    assert.deepEqual(searches.map(p => p.cursor), [undefined, "next", "last"]);
    if (phone) await match(second).tap();
    else await match(second).click();
    await expect(page.locator("#conversation-title")).toContainText(second.name);
    assert.deepEqual(resumed, [second.id]);
    await act(page.locator("#back"));
    await expect(page.locator("#workspace")).not.toHaveClass(/\breading\b/);
    scoped = false;
    await act(page.locator("#clear-directory"));
    await page.locator("#query").fill(phrase);
    await reveal();
    await act(button("Search all sessions"));
    await expect(match(child)).toBeVisible();
    await expect(match(sibling)).toBeVisible();
    await expect(match(custom)).toHaveCount(0);
    assert.equal(Object.hasOwn(searches.at(-1), "cwd"), false);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const phone of [false, true]) {
      for (const scopedServer of [true, false]) await verify(browser, phone, scopedServer);
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
