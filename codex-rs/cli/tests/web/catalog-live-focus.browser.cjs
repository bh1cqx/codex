const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verifyActivityTime(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 800 },
    isMobile: phone,
    hasTouch: phone,
    locale: "en-US",
    timezoneId: "America/Los_Angeles",
  });
  const now = Date.UTC(2026, 0, 13, 1, 0, 50) / 1000;
  const threads = [
    ["Pinned notes", 0, now],
    ["Pinned sketch", now - 600, now],
    ["Updated metadata", now - 43200, now],
    ["Earlier client", null, now - 300],
    ["Recent work", now - 180, now - 86400],
  ].map(([name, recencyAt, updatedAt], i) => ({
    id: `00000000-0000-4000-9000-${String(i + 1).padStart(12, "0")}`,
    name,
    recencyAt,
    updatedAt,
    cwd: i < 3 ? "/pins" : "/notes",
    status: { type: "idle" },
  }));
  const row = (n) =>
    page.locator(`.session-row[data-thread-id="${threads[n].id}"]`);
  const stamp = (seconds) => new Date(seconds * 1000).toISOString();
  let pendingPage;
  try {
    await page.clock.install({ time: new Date(now * 1000) });
    await fixture([], ({ id, method, params, peer }) => {
      if (method !== "thread/list") return false;
      const data =
        params.archived || params.sourceKinds?.length
          ? []
          : params.sectionId
            ? threads.slice(0, 2)
            : threads;
      const send = () =>
        peer.send(JSON.stringify({ id, result: { data, nextCursor: null } }));
      if (pendingPage && !params.sectionId && !params.sourceKinds?.length)
        pendingPage.resolve(send);
      else send();
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    const time = row(2).locator(".row-time");
    await time.waitFor();
    assert.equal(
      await time.getAttribute("datetime"),
      stamp(threads[2].recencyAt),
      "A metadata edit must not count as session activity",
    );
    assert.equal(await time.innerText(), "12h ago");
    assert.match(await time.getAttribute("title"), /5:00:50\s*AM/i);
    const legacy = row(3).locator(".row-time");
    assert.equal(await legacy.innerText(), "5m ago");
    assert.equal(
      await legacy.getAttribute("datetime"),
      stamp(threads[3].updatedAt),
    );
    const epoch = row(0).locator(".row-time");
    assert.equal(await epoch.getAttribute("datetime"), stamp(0));
    assert((await epoch.innerText()).length);
    if (!phone)
      await page
        .locator(".column-labels")
        .getByText("Last active", { exact: true })
        .waitFor();
    const pinned = page.locator(".session-entry[data-pinned] .session-row");
    assert.deepEqual(
      await pinned.evaluateAll((nodes) => nodes.map((n) => n.dataset.threadId)),
      threads.slice(0, 2).map((t) => t.id),
    );
    await page.locator("#new-session").click();
    const choices = page.locator("#dialog[open] .directory-choice");
    await choices.nth(1).waitFor();
    assert.deepEqual(
      await choices.evaluateAll((buttons) => buttons.map((b) => b.value)),
      ["/notes", "/pins"],
    );
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator("#select-sessions").click();
    if (phone) await row(2).tap();
    else await row(2).click();
    await row(2).focus();
    await row(2).evaluate(button => {
      window.rowMoveBlurs = 0;
      button.addEventListener("blur", () => window.rowMoveBlurs++, { once: true });
    });
    for (const seconds of [now - 75, now - 70]) {
      threads[2].recencyAt = seconds;
      await page.locator("#refresh").evaluate((button) => button.click());
      await page.waitForFunction(
        ([id, iso]) =>
          document.querySelector(
            `.session-row[data-thread-id="${id}"] .row-time`,
          )?.dateTime === iso,
        [threads[2].id, stamp(seconds)],
      );
      assert.equal(await time.innerText(), "1m ago");
      assert.equal(await row(2).getAttribute("aria-pressed"), "true");
      assert(await row(2).evaluate((el) => document.activeElement === el));
      assert.equal(await page.evaluate(() => window.rowMoveBlurs), 0);
      assert.equal(
        await page
          .locator(".session-entry:not([data-pinned]) .session-row")
          .first()
          .getAttribute("data-thread-id"),
        threads[2].id,
      );
    }
    const focused = await row(2).elementHandle();
    pendingPage = Promise.withResolvers();
    await page.locator("#refresh").evaluate((button) => button.click());
    const release = await pendingPage.promise;
    await page.clock.fastForward(60_000);
    assert.equal(await time.innerText(), "2m ago");
    assert(
      await focused.evaluate(
        (el) =>
          el === document.activeElement &&
          el.getAttribute("aria-pressed") === "true",
      ),
    );
    pendingPage = null;
    release();
    await page.waitForFunction(
      () => !document.getElementById("refresh").disabled,
    );
    threads[2].recencyAt = 10 ** 16;
    await page.locator("#refresh").evaluate((button) => button.click());
    await time.locator("xpath=self::*[@datetime]").waitFor({ state: "hidden" });
    assert.equal(
      (await row(2).locator(".row-time").allTextContents()).join(""),
      "",
    );
  } finally {
    await page.close();
  }
}

async function verifyLiveMoves({ page, phone, ids, threads, socket, row, more, focusOn }) {
  await page.locator("#grouping").selectOption("status");
  const target = 22;
  const query = page.locator("#query");
  const selected = row(12);
  const opener = phone ? more(target) : row(target);
  const change = async (working, index = target) => {
    const status = working
      ? { type: "active", activeFlags: [] }
      : { type: "idle" };
    threads[index].status = status;
    socket.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { threadId: ids[index], status },
      }),
    );
    const label = working ? "working" : "idle";
    await row(index).locator(`.pill[data-status="${label}"]`)
      .waitFor({ state: "attached" });
  };
  const visibleFocus = (selector, within = `#session-entry-${ids[target]}`) =>
    assert.doesNotReject(
      page.waitForFunction(
        (selector) => {
          const el = document.querySelector(selector);
          if (!el || el !== document.activeElement) return false;
          const box = el.getBoundingClientRect();
          const pane = document
            .getElementById("catalog").getBoundingClientRect();
          return box.top >= pane.top - 1 && box.bottom <= pane.bottom + 1;
        },
        `${within} ${selector}`,
        { timeout: 4000 },
      ),
      "The live move must keep the focused session visible",
    );
  const focusTarget = async () => {
    await query.focus();
    await page.keyboard.press("ArrowDown");
    for (let i = 0; i <= threads.length; i++) {
      const focused = await page.evaluate(
        () => document.activeElement?.dataset.threadId,
      );
      if (focused === ids[target]) break;
      await page.keyboard.press("ArrowDown");
    }
    await focusOn(row(target));
  };
  await selected.click({ modifiers: ["Control"] });
  await focusTarget();
  await change(true);
  await visibleFocus(".session-row");
  await change(false);
  await visibleFocus(".session-row");
  assert.equal(await selected.getAttribute("aria-pressed"), "true");

  await change(true, 5);
  const groupSelector = '.group-toggle[data-group="working"]';
  const working = page.locator(groupSelector);
  await working.click();
  await focusTarget();
  await change(true);
  await row(target).waitFor({ state: "hidden" });
  await visibleFocus(groupSelector, "#session-list");
  await page.keyboard.press("Enter");
  await row(target).waitFor();
  assert.equal(await working.getAttribute("aria-expanded"), "true");
  await change(false);
  await focusTarget();

  if (phone) await opener.tap();
  else await page.keyboard.press("Shift+F10");
  const menu = page.locator("#row-menu");
  await menu.waitFor();
  await page.evaluate(({ id, selector }) => {
    const pane = document.getElementById("catalog");
    window.regroupedFocus = new Promise((resolve) => {
      const observer = new MutationObserver(() => {
        const entry = document.getElementById("session-entry-" + id);
        if (!entry?.querySelector('.pill[data-status="working"]') ||
            !document.getElementById("row-menu").hidden) return;
        observer.disconnect();
        const action = entry.querySelector(selector);
        const rect = action.getBoundingClientRect();
        const bounds = pane.getBoundingClientRect();
        resolve(action === document.activeElement &&
          rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1);
      });
      observer.observe(pane, { subtree: true, attributes: true, childList: true });
    });
  }, { id: ids[target], selector: phone ? ".row-more" : ".session-row" });
  await change(true);
  await menu.waitFor({ state: "hidden" });
  assert(await page.evaluate(() => window.regroupedFocus),
    "The first render after regrouping must keep the original control in view");
  await visibleFocus(phone ? ".row-more" : ".session-row");

  await query.focus();
  await change(false);
  await focusOn(query);
  await focusTarget();
  const offscreen = () => row(target).evaluate((el) => {
    const box = el.getBoundingClientRect();
    const pane = document.getElementById("catalog").getBoundingClientRect();
    return box.bottom <= pane.top || box.top >= pane.bottom;
  });
  await page.locator("#catalog").evaluate((pane) => {
    pane.scrollTop = pane.scrollHeight;
  });
  assert(await offscreen(), "The user scrolled away from the focused row");
  await change(true);
  await focusOn(row(target));
  assert(
    await offscreen(),
    "A live move must respect prior scrolling",
  );
  await page.keyboard.press("Enter");
  await page
    .getByRole("heading", { name: threads[target].name, exact: true })
    .waitFor();
  assert.equal(new URL(page.url()).searchParams.get("thread"), ids[target]);
}

async function verify(browser, phone, liveMoves = false) {
  const context = await browser.newContext({
    viewport: { width: phone ? 320 : 1280, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const ids = Array.from(
      { length: liveMoves ? 40 : 12 },
      (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    );
    const threads = ids.map((id, i) => ({
      id,
      name: `Report ${i + 1}`,
      cwd: "/workspace/notes",
      updatedAt: 1700000000 - i,
      status: { type: "idle" },
      historyMode: "paginated",
      canAcceptDirectInput: true,
    }));
    let socket;
    const readStates = Object.fromEntries(
      ids.map((id) => [
        id,
        { revision: "new", firstUnread: { type: "threadStart" } },
      ]),
    );
    await fixture(ids, ({ id, method, params, peer }) => {
      socket = peer;
      let result;
      if (method === "thread/loaded/list" && liveMoves)
        result = { data: ids, nextCursor: null };
      else if (method === "thread/list")
        result = {
          data:
            params.archived || params.sourceKinds?.length
              ? []
              : (params.sectionId ? threads.slice(0, 2) : threads).filter(
                  (thread) => !thread.archived,
                ),
          readStates,
          nextCursor: null,
        };
      else if (method === "thread/resume" || method === "thread/read")
        result = {
          thread: threads.find((t) => t.id === params.threadId),
          readState: readStates[params.threadId],
          initialTurnsPage: { data: [], nextCursor: null },
        };
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    const row = (i) => page.locator(`.session-row[data-thread-id="${ids[i]}"]`);
    const more = (i) => page.locator(`#session-entry-${ids[i]} .row-more`);
    const read = (i) => {
      const readState = (readStates[ids[i]] = {
        revision: "seen",
        firstUnread: null,
      });
      socket.send(
        JSON.stringify({
          method: "thread/readState/changed",
          params: { threadId: ids[i], readState },
        }),
      );
    };
    const focusOn = async (locator) =>
      assert(await locator.evaluate((el) => el === document.activeElement));
    await page.goto(origin + "/#token=test");
    if (liveMoves) {
      await row(ids.length - 1).waitFor();
      await verifyLiveMoves({
        page, phone, ids, threads, socket, row, more, focusOn,
      });
      return;
    }
    await row(11).waitFor();
    const filter = page.locator(
      phone ? "#more-filters" : '[data-filter="unread"]',
    );
    if (phone) await filter.selectOption("unread");
    else await filter.click();
    await page.locator("#grouping").selectOption("directory");
    await row(2).focus();
    read(2);
    await row(2).waitFor({ state: "hidden" });
    await focusOn(row(3));
    await page.keyboard.press("ArrowDown");
    await focusOn(row(4));

    const rename = (name) => {
      threads[4].name = name;
      socket.send(
        JSON.stringify({
          method: "thread/name/updated",
          params: { threadId: ids[4], threadName: name },
        }),
      );
    };
    await more(4).focus();
    const selectionLookups = await page.evaluateHandle(() => {
      const lookups = [];
      for (const entry of document.querySelectorAll("#session-list .session-entry")) {
        const query = entry.querySelector;
        entry.querySelector = function (selector) {
          if (selector === "button.session-row[data-thread-id]") lookups.push(this.id);
          return query.call(this, selector);
        };
      }
      return lookups;
    });
    rename("Updated report");
    await row(4)
      .locator(".row-title")
      .filter({ hasText: "Updated report" })
      .waitFor();
    await focusOn(more(4));
    assert.equal(await selectionLookups.evaluate((rows) => rows.length), 0,
      "renaming a row in place preserves the selection index");
    if (phone) await more(4).tap();
    else await row(4).click({ button: "right" });
    const menu = page.locator("#row-menu");
    await menu.waitFor();
    rename("Renamed report");
    await page
      .getByRole("menu", { name: "Actions for Renamed report" })
      .waitFor();
    read(4);
    await menu.waitFor({ state: "hidden" });
    await focusOn(row(5));
    assert(await selectionLookups.evaluate((rows) => rows.length > 0),
      "removing a member of the unread filter rebuilds the selection index");
    await selectionLookups.dispose();
    assert(!new URL(page.url()).searchParams.has("thread"));

    const query = page.locator("#query");
    await query.focus();
    read(5);
    await row(5).waitFor({ state: "hidden" });
    await focusOn(query);
    if (!phone) {
      await row(0).click();
      await page
        .locator("#conversation-title")
        .filter({ hasText: "Report 1" })
        .waitFor();
      await page.locator("#message:enabled").waitFor();
      await page.locator("#message").focus();
      await focusOn(page.locator("#message"));
      read(6);
      await row(6).waitFor({ state: "hidden" });
      await focusOn(page.locator("#message"));
      await page.locator("#back").click();
      await page.locator("#workspace.reading").waitFor({ state: "hidden" });
    }
    await row(11).focus();
    read(11);
    await row(11).waitFor({ state: "hidden" });
    await focusOn(row(10));
    for (const i of [0, 1, 3, 7, 8, 9, 6]) read(i);
    await page.waitForFunction(
      () =>
        document.querySelectorAll("#session-list .session-row").length === 1,
    );
    read(10);
    await row(10).waitFor({ state: "hidden" });
    await focusOn(filter);

    await page.locator('[data-filter="all"]').click();
    threads[4].cwd = "/workspace/revenue";
    await page.locator("#refresh").click();
    const group = (name) =>
      page.locator(`.group-toggle[data-group="directory//workspace/${name}"]`);
    await group("revenue").waitFor();
    await group("revenue").focus();
    for (const thread of threads)
      if (thread.cwd === "/workspace/notes") thread.cwd = "/workspace/yearly";
    await page.locator("#refresh").evaluate((button) => button.click());
    await group("yearly").waitFor();
    await focusOn(group("revenue"));
    threads[4].cwd = "/workspace/yearly";
    await page.locator("#refresh").evaluate((button) => button.click());
    await group("revenue").waitFor({ state: "hidden" });
    await focusOn(row(4));

    // A former group member can move into another, already collapsed group.
    threads[4].cwd = "/workspace/revenue";
    await page.locator("#refresh").click();
    await group("revenue").waitFor();
    await group("yearly").click();
    await row(2).waitFor({ state: "hidden" });
    await group("revenue").focus();
    threads[4].cwd = "/workspace/yearly";
    await page.locator("#refresh").evaluate((button) => button.click());
    await group("revenue").waitFor({ state: "hidden" });
    await focusOn(group("yearly"));
    await group("yearly").click();

    await row(3).focus();
    threads[4].updatedAt += 3600;
    threads[3].archived = true;
    await page.locator("#refresh").evaluate((button) => button.click());
    await page.waitForFunction(
      (id) =>
        document.querySelectorAll(
          ".session-entry:not([data-pinned]) .session-row",
        )[0]?.dataset.threadId === id,
      ids[4],
    );
    await row(3).waitFor({ state: "hidden" });
    await focusOn(row(4));
    await page.locator("#grouping").selectOption("status");
    const trigger = phone ? more(7) : row(7);
    const openMenu = () => (phone ? trigger.tap() : trigger.press("Shift+F10"));
    await openMenu();
    await menu.waitFor();
    const catalog = page.locator("#catalog");
    const scroll = await catalog.evaluate((el) => el.scrollTop);
    socket.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: {
          threadId: ids[7],
          status: { type: "active", activeFlags: [] },
        },
      }),
    );
    await row(7).getByText("Working", { exact: true }).waitFor();
    assert.equal(await catalog.evaluate((el) => el.scrollTop), scroll);
    assert(
      await menu.isHidden(),
      "The open menu stayed at the session's former position",
    );
    await focusOn(trigger);
    await openMenu();
    await menu.waitFor();
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await menu.waitFor({ state: "hidden" });
    await focusOn(page.locator("#catalog-title"));
  } finally {
    await context.close();
  }
}
async function verifyRowRenameShortcut(browser) {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  page.setDefaultTimeout(5000);
  try {
    const ids = [1, 2, 3].map((n) => `00000000-0000-4000-9000-00000000000${n}`);
    const writes = [];
    await fixture(ids, ({ method, params }) => {
      if (method === "thread/name/set") writes.push(params);
    })(page);
    await page.goto(`${origin}/#token=test`);
    const rows = page.locator(".session-row");
    const row = rows.nth(1);
    await row.focus();
    const dialog = page.getByRole("dialog", {
      name: "Rename session",
      exact: true,
    });
    const field = dialog.getByRole("textbox");
    await row.press("Shift+F2");
    await row.dispatchEvent("keydown", { key: "F2", isComposing: true });
    assert(!(await dialog.isVisible()));
    await row.press("F2");
    assert.equal(await field.inputValue(), "Fixture 1");
    await field.fill("Filed report");
    await field.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await row.getByText("Filed report", { exact: true }).waitFor();
    assert.deepEqual(writes, [{ threadId: ids[1], name: "Filed report" }]);
    assert.equal(new URL(page.url()).searchParams.get("thread"), null);

    await row.focus();
    assert.equal(await row.getAttribute("aria-keyshortcuts"), "F2 P");
    await row.press("Shift+F10");
    const rename = page.getByRole("menuitem", { name: "Rename", exact: true });
    assert.equal(await rename.locator("kbd").innerText(), "F2");
    await page.keyboard.press("Escape");
    await row.locator("xpath=ancestor::li[1]").locator(".row-pin").press("F2");
    await page.locator("#query").press("F2");
    assert(!(await dialog.isVisible()));
    await row.press("Escape");
    await rows.nth(0).click({ modifiers: ["Control"] });
    await row.click({ modifiers: ["Control"] });
    assert.equal(
      await rows.and(page.locator('[aria-pressed="true"]')).count(),
      2,
    );
    await row.press("F2");
    assert(!(await dialog.isVisible()));
    assert.equal(await row.getAttribute("aria-keyshortcuts"), "P");
    assert.equal(writes.length, 1);
  } finally {
    await page.close();
  }
}

async function verifyRenameWhileFiltered(browser) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  try {
    const ids = Array.from(
      { length: 24 },
      (_, i) => `00000000-0000-4000-9000-${String(i + 1).padStart(12, "0")}`,
    );
    const peers = new Set();
    const renames = [];
    const resumes = [];
    await fixture(ids, ({ peer, method, params }) => {
      peers.add(peer);
      if (method === "thread/resume") resumes.push(params.threadId);
      if (method !== "thread/name/set") return false;
      renames.push(params);
      // The fixture stores the name and acknowledges the writer first.
      queueMicrotask(() => {
        for (const viewer of peers)
          viewer.send(
            JSON.stringify({
              method: "thread/name/updated",
              params: { threadId: params.threadId, threadName: params.name },
            }),
          );
      });
      return false;
    })(context);
    const reader = await context.newPage();
    const editor = await context.newPage();
    reader.setDefaultTimeout(5000);
    editor.setDefaultTimeout(5000);
    const row = (page, i) =>
      page.locator(`.session-row[data-thread-id="${ids[i]}"]`);
    const query = reader.locator("#query");
    const dialog = reader.locator("#dialog");
    const field = dialog.getByRole("textbox");
    const startRename = async (page, i) => {
      await row(page, i).press("Shift+F10");
      await page
        .getByRole("menuitem", { name: "Rename", exact: true })
        .press("Enter");
    };
    for (const page of [reader, editor]) {
      await page.goto(`${origin}/#token=test`);
      await row(page, 23).waitFor();
    }
    for (const [target, filter, action, adjacent] of [
      [14, "Fixture", "save", 15],
      [23, "Fixture", "cancel", 22],
      [20, "Fixture 20", "cancel", null],
    ]) {
      await query.fill(filter);
      await startRename(reader, target);
      await field.fill("Reviewed locally");
      await startRename(editor, target);
      await editor.locator("#dialog input").fill("Reviewed elsewhere");
      await editor
        .getByRole("button", { name: "Save name", exact: true })
        .click();
      await row(reader, target).waitFor({ state: "detached" });
      await reader.bringToFront();
      await reader.evaluate(() => {
        document.dispatchEvent(new Event("visibilitychange"));
        // Refresh joins the foreground catalog read and exposes its completion.
        document.getElementById("refresh").click();
      });
      await reader.waitForFunction(
        () => !document.getElementById("refresh").disabled,
      );
      await reader.evaluate(() => new Promise(requestAnimationFrame));
      assert.equal(await row(reader, target).count(), 0);
      await field.press(action === "save" ? "Enter" : "Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await query.inputValue(), filter);
      assert.deepEqual(renames.splice(0), [
        { threadId: ids[target], name: "Reviewed elsewhere" },
        ...(action === "save"
          ? [{ threadId: ids[target], name: "Reviewed locally" }]
          : []),
      ]);
      if (adjacent === null) {
        await reader.locator("#query:focus, #filters :focus").waitFor();
        assert.equal(await reader.locator(".session-row").count(), 0);
        assert.deepEqual(resumes, []);
      } else {
        await row(reader, adjacent).and(reader.locator(":focus")).waitFor();
        await reader.keyboard.press("Enter");
        await reader.waitForURL(
          (url) => url.searchParams.get("thread") === ids[adjacent],
        );
        assert.deepEqual(resumes.splice(0), [ids[adjacent]]);
        await reader.locator("#back").click();
        await query.waitFor();
      }
    }
  } finally {
    await context.close();
  }
}

async function verifyPendingStatusPosition(browser) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 800 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });
  const threads = Array.from({ length: 120 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name: `Quarterly reconciliation ${String(i + 1).padStart(3, "0")} — ${["payment receipts", "rollout notes", "supplier reports", "field returns"][i % 4]}`,
    cwd: `/planning/${["fulfillment", "payments", "dispatch", "returns", "operations", "audits"][i % 6]}/quarterly-close`,
    source: "cli",
    historyMode: "paginated",
    status: { type: "idle" },
    canAcceptDirectInput: true,
    updatedAt: 1795363341 - i * 3,
    recencyAt: 1795363341 - i * 3,
  }));
  const frame = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
  let socket,
    held = 0;
  try {
    await fixture([], ({ peer, method, id, params }) => {
      socket = peer;
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.174.0" });
      else if (method === "web/preferences/get")
        reply({
          palette: "github",
          desktopFontSizes: { other: 14 },
          mobileFontSizes: { other: 16 },
          colorScheme: "light",
        });
      else if (method === "thread/list") {
        const rows =
          params.archived || params.sectionId || params.sourceKinds?.length
            ? []
            : params.includedThreadIds
              ? threads.filter((t) => params.includedThreadIds.includes(t.id))
              : threads;
        const start = Number(params.cursor || 0),
          end = start + params.limit;
        reply({
          data: rows.slice(start, end),
          nextCursor: end < rows.length ? String(end) : null,
        });
      } else if (method === "thread/turns/list")
        reply({
          data: [
            { id: "turn-" + params.threadId, status: "completed", items: [] },
          ],
          nextCursor: null,
        });
      else if (method === "thread/items/list") held++;
      else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const list = page.locator("#session-list");
    const target = list.locator(
      `.session-row[data-thread-id="${threads[60].id}"]`,
    );
    await list.locator(".session-row").first().waitFor();
    while ((await list.locator(".session-row").count()) < threads.length) {
      await page.locator("#more-sessions").press("Enter");
      await frame();
    }
    await target.evaluate((el) => {
      el.scrollIntoView({ block: "center" });
      el.focus({ preventScroll: true });
    });
    await frame();
    await page.waitForTimeout(250);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    await page.waitForTimeout(250);
    const offset = () =>
      target.evaluate(
        (el) =>
          el.getBoundingClientRect().top -
          document.getElementById("catalog").getBoundingClientRect().top,
      );
    const y = await offset();
    assert(held > 0);
    for (let n = 0; n < 22; n++) {
      const thread = threads[n % 18 === 0 ? 62 : (n * 19) % 114];
      thread.status = {
        type: thread.status.type === "active" ? "idle" : "active",
        activeFlags: [],
      };
      socket.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { threadId: thread.id, status: thread.status },
        }),
      );
      await page.waitForTimeout(40);
    }
    await frame();
    const end = await offset();
    assert.equal(
      await target.evaluate((el) => el === document.activeElement),
      true,
    );
    assert(
      Math.abs(end - y) <= 2,
      `Pending previews and status changes moved the focused row from ${y} to ${end}`,
    );
  } finally {
    await page.close();
  }
}

async function verifyPreviewReadingRow(browser) {
  const page = await browser.newPage({
    viewport: { width: 1320, height: 820 },
  });
  const threads = Array.from({ length: 100 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name: `Warehouse check ${i + 1}`,
    cwd: "/sales",
    historyMode: "paginated",
    status: { type: "idle" },
    updatedAt: 1700001000 - i,
    canAcceptDirectInput: true,
  }));
  const held = [];
  let hold = true;
  try {
    await fixture([], ({ peer, id, method, params }) => {
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "web/preferences/get")
        reply({ sessionListWidth: 355, desktopFontSizes: { other: 16 } });
      else if (method === "thread/list") {
        const eligible =
          params.sectionId || params.archived || params.sourceKinds?.length
            ? []
            : threads;
        const start = Number(params.cursor) || 0,
          end = start + params.limit;
        reply({
          data: eligible.slice(start, end),
          nextCursor: end < eligible.length ? String(end) : null,
        });
      } else if (method === "thread/turns/list")
        reply({
          data: [{ id: "turn", status: "completed", items: [] }],
          nextCursor: null,
        });
      else if (method === "thread/items/list") {
        const send = () =>
          reply({
            data: [
              {
                turnId: "turn",
                item: {
                  id: "reply",
                  type: "agentMessage",
                  text: "Checkout validation passed. Prepare the next review.",
                },
              },
              {
                turnId: "turn",
                item: {
                  id: "prompt",
                  type: "userMessage",
                  content: [
                    {
                      type: "text",
                      text: "Compare the two checkout runs before rollout.",
                    },
                  ],
                },
              },
            ],
            nextCursor: null,
          });
        if (hold) held.push(send);
        else send();
      } else if (method === "thread/read" || method === "thread/resume")
        reply({
          thread: threads.find((t) => t.id === params.threadId),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else return false;
      return true;
    })(page);
    await page.goto(`${origin}/#token=fixture`);
    const row = (i) =>
      page.locator(`.session-row[data-thread-id="${threads[i].id}"]`);
    await row(2).click();
    await page.locator("#message").focus();
    const more = page.locator("#more-sessions");
    for (let n = 25; n < threads.length; n += 25) {
      await more.click();
      await row(n).waitFor({ state: "attached" });
    }
    await page.locator("#message").focus();
    const clearPosition = await page.evaluate(async () => {
      const pane = document.getElementById("catalog");
      const list = document.getElementById("session-list");
      const query = document.getElementById("query");
      const search = (value) => {
        query.value = value;
        query.dispatchEvent(new Event("input", { bubbles: true }));
      };
      search("Warehouse check 1");
      await new Promise(requestAnimationFrame);
      pane.scrollTop = 210;
      await new Promise(requestAnimationFrame);
      const top = pane.getBoundingClientRect().top;
      const reader = [...list.children].find(node => node.getBoundingClientRect().top >= top);
      const before = reader.getBoundingClientRect().top - top;
      const summary = document.getElementById("catalog-search-summary");
      const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight").get;
      const reads = [];
      Object.defineProperty(pane, "clientHeight", {
        configurable: true,
        get() {
          if (list.childElementCount === 100) reads.push(summary.hidden);
          return clientHeight.call(this);
        },
      });
      try {
        search("");
      } finally {
        delete pane.clientHeight;
      }
      return { before, after: reader.getBoundingClientRect().top - top, rows: list.childElementCount, reads };
    });
    assert.equal(clearPosition.rows, 100);
    assert(clearPosition.reads.length && clearPosition.reads.every(Boolean),
      `The restored list was measured before the search summary was hidden: ${JSON.stringify(clearPosition.reads)}`);
    assert(Math.abs(clearPosition.after - clearPosition.before) <= 2,
      `Clearing search moved the preview reader from ${clearPosition.before} to ${clearPosition.after}px`);
    await row(50).evaluate(async (node) => {
      const pane = document.getElementById("catalog");
      for (let n = 0; n < 4; n++) {
        pane.scrollTop +=
          node.getBoundingClientRect().top -
          pane.getBoundingClientRect().top -
          14;
        await new Promise(requestAnimationFrame);
      }
    });
    const offset = () =>
      row(50).evaluate(
        (node) =>
          node.getBoundingClientRect().top -
          document.getElementById("catalog").getBoundingClientRect().top,
      );
    const before = await offset();
    assert(held.length > 0);
    const batch = held.splice(0);
    for (const send of batch) send();
    await page.waitForFunction(
      () =>
        document.querySelectorAll(".session-row .paired-preview").length > 0,
    );
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    const after = await offset();
    assert(
      Math.abs(after - before) <= 2,
      `Preview loading moved the visible session from ${before}px to ${after}px`,
    );

    // A scrollbar move can keep focus in the composer and emit no wheel or pointer event.
    const later = await page.evaluate(async (id) => {
      const pane = document.getElementById("catalog");
      const node = document.querySelector(`[data-thread-id="${id}"]`);
      for (let i = 0; i < 4; i++) {
        pane.scrollTop +=
          node.getBoundingClientRect().top -
          pane.getBoundingClientRect().top -
          12;
        await new Promise(requestAnimationFrame);
      }
      return (
        node.getBoundingClientRect().top - pane.getBoundingClientRect().top
      );
    }, threads[59].id);
    hold = false;
    for (const send of held) send();
    await page.waitForFunction(
      (n) =>
        document.querySelectorAll(".session-row .paired-preview").length >=
        n - 1,
      threads.length,
    );
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
        ),
    );
    const final = await row(59).evaluate(
      (node) =>
        node.getBoundingClientRect().top -
        document.getElementById("catalog").getBoundingClientRect().top,
    );
    assert(
      Math.abs(final - later) <= 2,
      `Preview loading overrode the later scroll from ${later}px to ${final}px`,
    );
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "message",
    );

    await row(0).click({ modifiers: ["Control"] });
    await row(0).press("Shift+End");
    const last = row(threads.length - 1);
    await last.and(page.locator(":focus")).waitFor();
    assert.equal(
      await page
        .locator('#session-list .session-row[aria-pressed="true"]')
        .count(),
      threads.length,
    );
    // Offscreen previews can resize the list several frames after a long jump.
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          const list = document.getElementById("session-list");
          let height = 0;
          let steady = 0;
          const settle = () => {
            const next = list.offsetHeight;
            steady = next === height ? steady + 1 : 0;
            height = next;
            if (steady === 4) resolve();
            else requestAnimationFrame(settle);
          };
          requestAnimationFrame(settle);
        }),
    );
    const inView = () => last.evaluate((node) => {
      const row = node.getBoundingClientRect();
      const pane = node.closest("#catalog").getBoundingClientRect();
      return row.top >= pane.top - 1 && row.bottom <= pane.bottom + 1 &&
        node.contains(document.elementFromPoint(row.x + row.width / 2, row.y + row.height / 2));
    });
    assert(await inView(), "Shift+End must leave the selected endpoint visible and clickable");

    const layout = await page.addStyleTag({ content: "#session-list {}" });
    const paint = () => page.evaluate(() =>
      new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const grow = async () => {
      await layout.evaluate((style) => {
        style.textContent = "#catalog { overflow-anchor: none; } #session-list > .session-entry:nth-child(-n+30) { padding-bottom: 22px; }";
      });
      await paint();
    };
    const reset = async () => {
      await layout.evaluate((style) => { style.textContent = ""; });
      await row(0).press("Shift+End");
      await last.and(page.locator(":focus")).waitFor();
      await paint();
    };

    await reset();
    await page.locator("#catalog").evaluate((pane) => { pane.scrollTop -= 16; });
    await paint();
    assert(await inView(), "The endpoint must still fit after the small scroll adjustment");
    await grow();
    assert(await inView(), "Measuring earlier rows must keep the selected endpoint visible after a scroll adjustment");

    for (const type of ["wheel", "touchstart", "keydown"]) {
      await reset();
      if (type === "wheel") {
        await page.locator("#catalog").hover();
        await page.mouse.wheel(0, -360);
      } else if (type === "touchstart") {
        await last.dispatchEvent("touchstart", { bubbles: true });
        await page.locator("#catalog").evaluate((pane) => { pane.scrollTop -= 360; });
      } else {
        await last.press("PageUp");
      }
      await paint();
      await grow();
      assert(!(await inView()), type + " must leave the reader at their new catalog position");
    }
    await reset();
    assert(await inView());
    const hit = await last.boundingBox();
    await page.mouse.click(hit.x + hit.width / 2, hit.y + hit.height / 2);
    await page.waitForFunction((id) => new URL(location.href).searchParams.get("thread") === id, threads.at(-1).id);
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      await verifyRowRenameShortcut(browser);
      await verifyRenameWhileFiltered(browser);
      await verifyPendingStatusPosition(browser);
      await verifyPreviewReadingRow(browser);
      for (const phone of [false, true]) {
        await verify(browser, phone, true);
        await verifyActivityTime(browser, phone);
        await verify(browser, phone);
      }
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
