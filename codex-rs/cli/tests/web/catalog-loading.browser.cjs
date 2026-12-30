const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 750 },
    isMobile: width === 320,
    hasTouch: width === 320,
  });
  page.setDefaultTimeout(4000);
  const id = "00000000-0000-4000-8000-000000000001";
  const thread = {
    id,
    name: "A saved session",
    cwd: "/project",
    updatedAt: 1,
    status: { type: "idle" },
  };
  let rows = [],
    fail = false,
    pending,
    socket;
  const catalogLimits = [],
    savedReads = [];
  try {
    await fixture([id], ({ method, peer, params, id: seq }) => {
      socket = peer;
      if (
        method === "thread/search" ||
        (method === "thread/list" && params.searchTerm)
      )
        savedReads.push(method);
      if (method !== "thread/list") return false;
      const answer = (result) =>
        peer.send(JSON.stringify({ id: seq, ...result }));
      if (params.sectionId || params.sourceKinds?.length)
        answer({ result: { data: [], nextCursor: null } });
      else {
        catalogLimits.push(params.limit);
        const offset = Number(params.cursor || 0);
        const end = offset + params.limit;
        const result = {
          data: rows.slice(offset, end),
          nextCursor: end < rows.length ? String(end) : null,
        };
        pending = () =>
          answer(
            fail
              ? { error: { code: -32000, message: "Example read failed" } }
              : { result },
          );
      }
      return true;
    })(page);
    const nextRead = async () => {
      for (let i = 0; !pending && i < 80; i++)
        await new Promise((r) => setTimeout(r, 25));
      assert(pending, "A session list read is pending");
      const reply = pending;
      pending = undefined;
      return reply;
    };
    const finishRead = async () => (await nextRead())();
    await page.goto(origin + "/#token=test");
    await page.locator('#connection[data-state="connected"]').waitFor();
    const notice = page.locator("#list-empty");
    const row = page.locator(".session-row");
    const refresh = page.getByRole("button", { name: "Refresh sessions" });
    const clear = page.getByRole("button", {
      name: "Clear filters and search",
    });
    const query = page.locator("#query");
    const clearSearch = () =>
      width === 320 ? clear.tap() : clear.press("Enter");
    await notice.filter({ hasText: /^Loading sessions/ }).waitFor();
    await query.fill("saved");
    await clearSearch();
    assert.equal(await query.inputValue(), "");
    assert(await clear.isHidden());
    fail = true;
    await finishRead();
    await notice.filter({ hasText: "Could not load sessions" }).waitFor();
    assert.equal(await row.count(), 0);
    fail = false;
    await page.getByRole("button", { name: "Retry loading sessions" }).click();
    await notice.filter({ hasText: /^Loading sessions/ }).waitFor();
    await finishRead();
    await notice.filter({ hasText: /^No sessions yet/ }).waitFor();
    rows = [thread];
    await refresh.click();
    await finishRead();
    await row.getByText("A saved session").waitFor();
    fail = true;
    await refresh.click();
    await finishRead();
    await page.locator("#notice").getByText("Example read failed").waitFor();
    assert.equal(await row.count(), 1);
    assert.equal(await notice.isVisible(), false);
    await page.getByRole("button", { name: "Dismiss notice" }).click();

    rows = Array.from({ length: 82 }, (_, i) => ({
      ...thread,
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      name: `${[52, 77, 80].includes(i) ? "Review" : "Session"} ${i}`,
      updatedAt: 1000 - i,
    }));
    fail = false;
    await refresh.click();
    await finishRead();
    const more = page.getByRole("button", { name: "Load more sessions" });
    const activate = (action = more) =>
      width === 320 ? action.tap() : action.press("Enter");
    const focused = (control) =>
      control.evaluate((el) => document.activeElement === el);
    const retry = page.locator("#retry-catalog");
    const selected = page.locator(
      `.session-row[data-thread-id="${rows[1].id}"]`,
    );
    if (width === 320) {
      await page.locator("#select-sessions").tap();
      await selected.tap();
    } else await selected.click({ modifiers: ["Control"] });
    const limitsBeforeMore = catalogLimits.length;
    const lastLoaded = row.last();
    await lastLoaded.press("ArrowDown");
    assert(await focused(more));
    await page.keyboard.press("PageUp");
    assert(await focused(lastLoaded));
    await page.keyboard.press("PageDown");
    assert(await focused(more));
    assert.equal(catalogLimits.length, limitsBeforeMore);
    assert.equal(await selected.getAttribute("aria-pressed"), "true");
    fail = true;
    await activate();
    await finishRead();
    await page.locator("#notice").getByText("Example read failed").waitFor();
    assert(await retry.isVisible(), "A failed catalog page should offer Retry");
    assert(await more.isHidden());
    assert.equal(await row.count(), 25);
    assert.equal(await selected.getAttribute("aria-pressed"), "true");
    await lastLoaded.press("PageDown");
    assert(await focused(retry));
    await page.keyboard.press("ArrowUp");
    assert(await focused(lastLoaded));
    await page.keyboard.press("ArrowDown");
    assert(await focused(retry));
    fail = false;
    await activate(retry);
    assert(await focused(retry));
    await finishRead();
    await page
      .locator(`.session-row[data-thread-id="${rows[25].id}"]:focus`)
      .waitFor();
    assert.equal(await row.count(), 50);
    assert.equal(await selected.getAttribute("aria-pressed"), "true");
    assert.deepEqual(catalogLimits.slice(limitsBeforeMore), [50, 50]);

    const catalog = page.locator("#catalog");
    await more.scrollIntoViewIfNeeded();
    const hit = await more.boundingBox();
    const x = hit.x + hit.width / 2, y = hit.y + hit.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(hit.x - 4, y);
    await page.mouse.up();
    assert.equal(catalogLimits.length, limitsBeforeMore + 2);
    await page.mouse.move(x, y);
    const spacer = await more.evaluateHandle(control => {
      const block = document.createElement("li");
      block.style.height = "180px";
      control.addEventListener("pointerdown", () => document.getElementById("session-list").append(block), { once: true });
      return block;
    });
    await page.mouse.down();
    assert(await page.evaluate(([x,y]) => document.elementFromPoint(x,y)?.id !== "more-sessions", [x,y]));
    await page.mouse.up();
    await spacer.evaluate(block => block.remove());
    await spacer.dispose();
    await catalog.dispatchEvent(width === 320 ? "touchmove" : "wheel");
    await catalog.evaluate((el) => {
      el.scrollTop = 0;
    });
    await finishRead();
    await row.nth(74).waitFor({ state: "attached" });
    await page.waitForFunction(
      () =>
        !document.getElementById("more-sessions").hasAttribute("aria-disabled"),
    );
    assert(await focused(more));
    assert.equal(await catalog.evaluate((el) => el.scrollTop), 0);

    await page.reload();
    await finishRead();
    await query.fill("Review");
    await activate();
    assert(await focused(more));
    assert.equal(await more.getAttribute("aria-disabled"), "true");
    await more.press("Enter");
    await finishRead();
    await page.waitForFunction(
      () =>
        !document.getElementById("more-sessions").hasAttribute("aria-disabled"),
    );
    assert(await focused(more));
    assert.equal(await row.count(), 0);
    await page.keyboard.press("ArrowUp");
    assert(await focused(more));
    fail = true;
    await activate();
    await finishRead();
    await retry.waitFor();
    fail = false;
    const retryAt = catalogLimits.length;
    await activate(retry);
    await query.focus();
    await finishRead();
    await row.filter({ hasText: "Review 52" }).waitFor();
    assert(await focused(query));
    assert.equal(await query.inputValue(), "Review");
    assert.deepEqual(catalogLimits.slice(retryAt - 1), [75, 75]);
    assert.deepEqual(savedReads, []);
    await activate();
    await finishRead();
    await more.waitFor({ state: "hidden" });
    const focusedId = () =>
      page.evaluate(() => document.activeElement.dataset.threadId);
    assert.equal(await focusedId(), rows[77].id);
    await page.keyboard.press("ArrowDown");
    assert.equal(await focusedId(), rows[80].id);
    assert(!new URL(page.url()).searchParams.has("thread"));

    rows = rows.slice(0, 26);
    await page.reload();
    await finishRead();
    await query.fill("no match");
    await activate();
    await finishRead();
    await more.waitFor({ state: "hidden" });
    assert(await focused(page.locator("#reset-catalog-filters")));

    async function switchOwner(prefix) {
      rows = rows.map((r, i) => ({
        ...r,
        id: prefix + r.id.slice(8),
        name: `Session ${i} (${prefix})`,
      }));
      socket.send(JSON.stringify({ method: "account/updated", params: {} }));
      await finishRead();
      await row.first().getByText(rows[0].name, { exact: true }).waitFor();
    }
    await switchOwner("aaaaaaaa");
    assert(await focused(page.locator('[data-filter="all"]')));
    await activate();
    const oldPage = await nextRead();
    await switchOwner("bbbbbbbb");
    assert.equal(await more.getAttribute("aria-disabled"), null);
    assert(await focused(page.locator("#catalog-title")));
    await activate();
    const currentPage = await nextRead();
    oldPage();
    socket.send(
      JSON.stringify({
        method: "thread/name/updated",
        params: { threadId: rows[0].id, threadName: "Updated session" },
      }),
    );
    await row.first().getByText("Updated session").waitFor();
    assert.equal(await more.getAttribute("aria-disabled"), "true");
    currentPage();
    await more.waitFor({ state: "hidden" });
    assert.equal(await focusedId(), rows[25].id);
    assert.equal(await row.filter({ hasText: "aaaaaaaa" }).count(), 0);
    await query.fill("Updated session");
    await clear.waitFor();
    await socket.close({ code: 1000 });
    await page.locator('#connection[data-state="disconnected"]').waitFor();
    await clearSearch();
    assert.equal(await query.inputValue(), "");
    assert(await focused(page.locator('[data-filter="all"]')));
    console.log(
      `${width === 320 ? "Touch" : "Desktop"} catalog restores focus after pagination`,
    );
  } finally {
    await page.close();
  }
}

async function checkLinkedComposer(browser) {
  const page = await browser.newPage({ viewport: { width: 1360, height: 750 } });
  try {
    const ids = [1, 2].map(n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
    let release;
    const listed = new Promise(resolve => { release = resolve; });
    await fixture(ids, ({ id, method, params, peer }) => {
      if (method !== "thread/list" || params.sourceKinds?.length || params.sectionId) return false;
      const result = { data: ids.map((id, i) => ({ id, name: "Listed " + i, cwd: "/project",
        updatedAt: 2 - i, status: { type: "idle" }, source: "cli", historyMode: "paginated" })), nextCursor: null };
      release(() => peer.send(JSON.stringify({ id, result })));
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${ids[0]}#token=test`);
    const showRows = await listed;
    await page.locator("#conversation-title").getByText("Fixture 0", { exact: true }).waitFor();
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 250));
    const field = page.locator("#message"), rows = page.locator("#session-list .session-row");
    await field.focus();
    await field.press("x");
    showRows();
    await page.clock.runFor(32);
    assert.equal(await rows.count(), 0);
    await field.press("y");
    assert.equal(await field.inputValue(), "xy");
    await page.clock.runFor(180);
    await rows.last().getByText("Listed 1", { exact: true }).waitFor();
  } finally {
    await page.close();
  }
}

async function checkBackgroundPolling(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 750 },
    isMobile: width === 320,
    hasTouch: width === 320,
  });
  try {
    const thread = {
      id: "00000000-0000-4000-8000-000000000001",
      name: "Initial name",
      cwd: "/project",
      status: { type: "idle" },
    };
    let reads = 0;
    await fixture([thread.id], ({ id, method, params, peer }) => {
      if (method !== "thread/list") return false;
      reads++;
      const data =
        params.sectionId || params.sourceKinds?.length ? [] : [thread];
      peer.send(JSON.stringify({ id, result: { data, nextCursor: null } }));
      return true;
    })(page);
    await page.addInitScript(() => {
      let hidden = true;
      Object.defineProperties(document, {
        hidden: { get: () => hidden },
        visibilityState: { get: () => (hidden ? "hidden" : "visible") },
      });
      window.showTab = () => {
        hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
      };
    });
    await page.clock.install();
    await page.goto(origin + "/#token=test");
    const row = page.locator(".session-row");
    await row.getByText(thread.name, { exact: true }).waitFor();
    const initial = reads;
    thread.name = "Changed in another window";
    await page.clock.runFor(8500);
    assert.equal(reads, initial);
    await page.evaluate(() => window.showTab());
    await row
      .getByText(thread.name, { exact: true })
      .waitFor({ timeout: 2000 });
    thread.name = "Changed while visible";
    await page.clock.runFor(4000);
    await row.getByText(thread.name, { exact: true }).waitFor();
  } finally {
    await page.close();
  }
}

async function checkAnonymousFocus(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 750 } });
  const errors = [];
  const requests = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await fixture([], ({ method }) => {
      requests.push(method);
    })(page);
    await page.goto(origin);
    await page
      .getByText("Open the private URL printed by the Codex CLI to view your sessions.")
      .waitFor();
    await page.evaluate(() => {
      window.dispatchEvent(new FocusEvent("focus"));
      return new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
    assert.equal(await page.locator(".session-row").count(), 0);
  } finally {
    await page.close();
  }
}

async function verifyPageSize(browser, width) {
  const touch = width === 320;
  const page = await browser.newPage({
    viewport: { width, height: 750 }, hasTouch: touch, isMobile: touch,
  });
  try {
    const rows = Array.from({ length: 138 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      name: `Session ${i + 1}`, cwd: "/worktree", updatedAt: 1000 - i,
      status: { type: "idle" }, historyMode: "paginated",
    }));
    await fixture([], ({ id, peer, method, params }) => {
      if (method !== "thread/list") return false;
      const start = Number(params.cursor || 0);
      const end = start + params.limit;
      const data = params.sectionId || params.sourceKinds.length ? [] : rows.slice(start, end);
      peer.send(JSON.stringify({ id, result: {
        data, nextCursor: data.length && end < rows.length ? String(end) : null,
      } }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const size = page.getByRole("combobox", { name: "Sessions per load" });
    const more = page.locator("#more-sessions");
    const row = page.locator("#session-list .session-row");
    await size.waitFor();
    assert.equal(await size.inputValue(), "25");
    await size.selectOption("100");
    assert.equal(await row.count(), 25);
    if (touch) await more.tap(); else await more.press("Enter");
    await page.waitForFunction(id => document.activeElement?.dataset.threadId === id, rows[25].id);
    assert.deepEqual(await row.evaluateAll(nodes => nodes.map(n => n.dataset.threadId)),
      rows.slice(0, 125).map(r => r.id));
    assert.equal(await size.inputValue(), "100");
    await size.selectOption("25");
    if (touch) await more.tap(); else await more.press("Enter");
    await page.waitForFunction(id => document.activeElement?.dataset.threadId === id, rows[125].id);
    assert.equal(await row.count(), rows.length);
    assert(await more.isHidden() && await size.isHidden());
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await checkLinkedComposer(browser);
    for (const width of [1360, 320]) {
      await checkAnonymousFocus(browser, width);
      await verifyPageSize(browser, width);
      await verify(browser, width);
      await checkBackgroundPolling(browser, width);
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
