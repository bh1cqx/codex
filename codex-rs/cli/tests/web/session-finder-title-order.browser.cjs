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
  const raw = "A literal <cwd>/invoice</cwd> in a saved message.";
  const transcript = record(7, "Letters", 95), loaded = [other, contains, prefix, older, exact];
  const names = ['Cost "東京".csv', "Q2, review.docx"], filenameTitle = names.join(", ");
  const uploaded = record(8, null, 101);
  uploaded.preview = names.map(n => "Attached file " + JSON.stringify("/work/attachments/prompt-" + "f".repeat(64) + "/" + n)).join("");
  contains.preview = uploaded.preview;
  const titleQueries = [];
  const active = { type: "active", activeFlags: [] };
  for (const r of loaded) r.status = active;
  const calls = [], opens = []; let socket, release;
  const activate = (n) => phone ? n.tap() : n.click();
  try {
    await fixture([], ({ peer, id, method, params }) => {
      socket = peer;
      const send = (data, nextCursor = null) => peer.send(JSON.stringify({ id, result: { data, nextCursor } }));
      if (method === "initialize") peer.send(JSON.stringify({ id, result: { webCatalogOccurrenceSearch: true, userAgent: "codex/0.176.0" } }));
      else if (method === "thread/list" && params.searchTerm) {
        titleQueries.push(params.searchTerm);
        send(params.searchTerm === filenameTitle ? [uploaded, contains] : params.searchTerm === saved.name ? [saved] : []);
      } else if (method === "thread/list")
        send(params.sectionId || params.sourceKinds?.length || params.archived ? [] : loaded);
      else if (method === "thread/search") {
        calls.push([params.searchTerm, params.sortKey, params.cursor]);
        const hits = (threads) => threads.map((thread) => ({
          thread: { ...thread },
          snippet: thread === other ? `<cwd>${other.cwd}</cwd> <shell>zsh</shell>` :
            thread === transcript ? raw : "Recorded invoice note",
        }));
        if (params.searchTerm === filenameTitle || params.searchTerm === saved.name || params.role) send([]);
        else if (params.cursor) {
          const page = hits([saved, transcript, contains]);
          release = () => send(page);
        } else send(hits([contains, other]), "older");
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
    const finder = page.locator("#navigator[open]"), field = finder.locator("#navigator-search"),
      sort = finder.locator("#navigator-sort"), more = finder.getByRole("button", { name: "More matches" });
    const options = finder.locator(".navigator-option"), selected = options.and(page.locator('[aria-selected="true"]'));
    const titles = () => options.locator("strong").allTextContents();
    const order = (...threads) => expect.poll(titles).toEqual(threads.map((r) => r.name));
    await more.waitFor();
    await order(exact, prefix, older, contains, other);
    const row = (r) => finder.locator(`#navigator-session-${r.id}`);
    const title = (r) => row(r).locator("strong");
    const detail = (r) => row(r).locator(".option-name small");
    await expect(title(exact).locator("mark")).toHaveText("INVOICE");
    await expect(title(prefix).locator("mark")).toHaveText("Invoice");
    await expect(title(contains).locator("mark")).toHaveText("invoice");
    await expect(title(contains)).toHaveText(contains.name);
    assert.equal(await title(contains).innerText(), contains.name);
    await expect(detail(contains).locator("mark")).toHaveText("invoice");
    await expect(detail(other)).toHaveText("Directory · /projects/invoice");
    await expect(detail(other).locator("mark")).toHaveText("invoice");
    await expect(detail(other)).toHaveAttribute("title", other.cwd);
    await expect(title(other)).toHaveAttribute("title", other.name);
    await expect(title(other)).toHaveCSS("font-size", "16px");
    await expect(title(other)).toHaveCSS("font-weight", "700");
    await expect(finder.getByRole("button", { name: "Find matches in Quarterly budget" }))
      .toHaveAttribute("aria-description", `<cwd>${other.cwd}</cwd> <shell>zsh</shell>`);
    assert.deepEqual(calls, [["iNvoiCe", "recency_at", undefined]]);
    await expect(sort).toHaveText("Relevance");
    await expect(options.first().locator("time")).toHaveAttribute("title", /^Last active:/);
    if (phone) {
      const result = finder.locator(".navigator-result").first();
      const size = await page.addStyleTag({ content: "#navigator { --other-font-size: 24px; }" });
      try {
        const action = result.locator(".find-in-result");
        await action.scrollIntoViewIfNeeded();
        await expect(title(other)).toHaveCSS("font-size", "26px");
        await expect.poll(() => result.evaluate((row) => {
          const area = row.closest("#navigator-list").getBoundingClientRect();
          return [row.querySelector(".pill"), row.querySelector("time")].every((label) => {
            const text = document.createRange();
            text.selectNodeContents(label);
            const rects = [...text.getClientRects()].filter((rect) => rect.width && rect.height);
            return rects.length > 0 && rects.every((rect) =>
              rect.left >= area.left - 1 && rect.right <= area.right + 1);
          });
        })).toBe(true);
        const bounds = await action.boundingBox();
        assert(bounds.width >= 44 && bounds.height >= 44);
        await action.tap({ trial: true });
      } finally {
        await size.evaluate((node) => node.remove());
      }
    }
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
    await expect(title(transcript).locator("mark")).toHaveCount(0);
    await expect(detail(transcript)).toHaveAttribute("title", raw);
    await expect(detail(transcript).locator("mark")).toHaveText("invoice");
    await expect(detail(transcript)).toContainText("invoice</cwd>");
    await expect(detail(transcript).locator("cwd")).toHaveCount(0);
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
    await expect.poll(() => calls.some(call => call[0] === "map")).toBe(false);
    await field.fill("map");
    await expect.poll(() => calls.at(-1)?.[0]).toBe("map");
    const completedSearches = calls.length;
    const compose = (text, start = false) => field.evaluate((node, [value, begin]) => {
      if (begin) node.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      node.value = value;
      node.dispatchEvent(new InputEvent("input", {
        bubbles: true, data: value, inputType: "insertCompositionText", isComposing: true,
      }));
    }, [text, start]);
    await compose("地", true);
    await expect.poll(() => field.inputValue()).toBe("地");
    // Let the normal saved-search debounce expire while the input method is still open.
    await page.waitForTimeout(350);
    await compose("地図");
    assert.equal(calls.length, completedSearches);
    await field.evaluate(node => node.dispatchEvent(new CompositionEvent("compositionend", {
      bubbles: true, data: node.value,
    })));
    await expect.poll(() => calls.slice(completedSearches).map(call => call[0])).toEqual(["地図"]);
    await compose("地図案", true);
    await field.evaluate(node => {
      node.value = "地図";
      node.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
    });
    await page.waitForTimeout(350);
    assert.deepEqual(calls.slice(completedSearches).map(call => call[0]), ["地図"]);
    await field.fill("iNvoiCe");
    await order(exact, contains, prefix, older, other);
    const longTitle = "A long statement with repeated project details ".repeat(5) +
      "\ninvoice closing notes";
    rename(contains, longTitle);
    await order(exact, prefix, older, contains, other);
    await expect(title(contains)).toHaveText(longTitle);
    await expect(title(contains)).toHaveAttribute("title", longTitle);
    await expect.poll(() => title(contains).evaluate((node, text) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = node.getBoundingClientRect(), mark = node.querySelector("mark").getBoundingClientRect();
      return node.isConnected && range.toString() === text && node.innerText === text &&
        mark.width > 0 && mark.left >= box.left - 1 && mark.right <= box.right + 1 &&
        mark.bottom <= box.bottom + 1;
    }, longTitle)).toBe(true);
    rename(contains, "Invoice detail revised");
    await order(exact, contains, prefix, older, other);
    await field.fill(filenameTitle);
    await order(contains);
    const savedTitles = finder.getByRole("button", { name: "Search titles", exact: true });
    await activate(savedTitles);
    await expect(field).toBeFocused();
    await expect.poll(titles).toEqual([filenameTitle, contains.name]);
    await expect(title(uploaded)).toHaveText(filenameTitle);
    await expect(title(contains)).toHaveText(contains.name);
    assert.deepEqual(titleQueries, [filenameTitle]);
    await field.fill(saved.name);
    await expect(options.locator("strong")).toHaveText(saved.name);
    rename(saved, "Renamed ledger");
    await expect(options).toHaveCount(0);
    await activate(finder.getByRole("button", { name: "Back to all matches" }));
    await expect(field).toBeFocused();
    await field.fill("only in the catalog");
    await finder.locator("#navigator-author select").selectOption("agentMessage");
    await expect(savedTitles).toBeHidden();
    assert.deepEqual(titleQueries, [filenameTitle, "Invoice"]);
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
