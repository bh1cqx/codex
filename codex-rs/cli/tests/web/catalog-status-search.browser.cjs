const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const approval = { type: "active", activeFlags: ["waitingOnApproval"] };
const idle = { type: "idle" };
const question = {
  id: "question",
  type: "agentMessage",
  text: "Select a report date",
  delivery: "async",
  phase: "final_answer",
  questions: [
    { title: "Select a report date", options: ["Tuesday", "Friday"] },
  ],
};

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 390 : 1280, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5500);
  const sessions = [approval, approval, idle, idle].map((status, i) => ({
    id: `00000000-0000-4000-8000-00000000000${i + 1}`,
    name: `Review ${i + 1}`,
    source: "cli",
    cwd: "/review",
    historyMode: "paginated",
    updatedAt: 200 - i,
    status,
  }));
  const [pinned, other, waiting, ready] = sessions;
  const row = (session) =>
    page.locator(`.session-row[data-thread-id="${session.id}"]`);
  const finder = page.locator("#navigator[open]");
  const option = (session) =>
    finder.locator(".navigator-option").filter({ hasText: session.name });
  const input = finder.locator("#navigator-search");
  const query = page.locator("#query");
  const searches = [];
  const attached = [];
  let socket;
  const changeStatus = (session, status) => {
    session.status = status;
    socket.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { threadId: session.id, status },
      }),
    );
  };
  async function results(term, expected) {
    await query.fill(term);
    await page.waitForFunction(
      (ids) => {
        const rows = [
          ...document.querySelectorAll("#session-list .session-row"),
        ];
        return (
          rows.length === ids.length &&
          rows.every((row) => ids.includes(row.dataset.threadId))
        );
      },
      expected.map((s) => s.id),
    );
  }
  try {
    await fixture([], ({ id, method, params, peer }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ webCatalogOccurrenceSearch: true, userAgent: "codex/0.174.0" });
      else if (method === "thread/list") {
        if (params.searchTerm) searches.push(params.searchTerm);
        const data =
          params.archived || params.sourceKinds?.length
            ? []
            : params.sectionId
              ? [pinned]
              : sessions;
        send({ data, nextCursor: null });
      } else if (method === "thread/turns/list")
        send({
          data: [{ id: "current", status: "completed", items: [] }],
          nextCursor: null,
        });
      else if (method === "thread/items/list")
        send({
          data: params.threadId === waiting.id ? [{ item: question }] : [],
          nextCursor: null,
        });
      else if (method === "thread/search") {
        searches.push(params.searchTerm);
        send({
          data: [
            {
              thread: { ...other, status: idle },
              snippet: "An earlier Approval note.",
            },
          ],
          nextCursor: null,
        });
      } else if (method === "web/catalog/searchOccurrences") {
        assert.equal(params.threadId, other.id);
        assert.equal(params.searchTerm, "Approval");
        send({ data: [{
          turnId: "earlier", itemId: "note", turnCursor: "earlier-anchor", role: "assistant",
          snippet: "An earlier Approval note.", snippetMatchRange: { start: 11, end: 19 },
        }], nextCursor: null });
      } else {
        if (method === "thread/resume") attached.push(params.threadId);
        return false;
      }
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await row(waiting).locator('.pill[data-status="input"]').waitFor();
    await results("aPPrOvAL", [pinned, other]);
    assert.equal(
      await row(pinned).locator(".pill mark").textContent(),
      "Approval",
    );
    assert.equal(
      await page.locator(".session-entry[data-pinned] .pill mark").count(),
      1,
    );
    await results("needs in", [waiting]);
    assert.equal(
      await row(waiting).locator(".pill mark").textContent(),
      "Needs in",
    );
    await results("Idle", [ready]);
    await results("Review command", []);
    assert.deepEqual(searches, []);

    await results("Approval", [pinned, other]);
    await row(pinned).focus();
    changeStatus(pinned, idle);
    await row(other).and(page.locator(":focus")).waitFor();
    await query.fill("");
    if (phone) await page.locator("#switch-session").tap();
    else await page.keyboard.press("Control+k");
    await input.fill("Approval");
    await option(other).locator(".pill mark").waitFor();
    await option(other).locator("small mark").waitFor();
    const result = await option(other).elementHandle();
    const action = finder.getByRole("button", {
      name: `Find matches in ${other.name}`,
    });
    const savedAction = await action.elementHandle();
    changeStatus(other, idle);
    await option(other).locator('.pill[data-status="idle"]').waitFor();
    assert.equal(await option(other).locator(".pill mark").count(), 0);
    assert.equal(
      await option(other).locator("small mark").textContent(),
      "Approval",
    );
    changeStatus(pinned, approval);
    await option(pinned).locator(".pill mark").waitFor();
    assert.deepEqual(searches, ["Approval"]);

    if (phone && browser.browserType() === chromium) {
      const touch = await page.context().newCDPSession(page);
      const bounds = await option(pinned).boundingBox();
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [
          { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
        ],
      });
      changeStatus(pinned, idle);
      changeStatus(ready, approval);
      await row(ready)
        .locator('.pill[data-status="approval"]')
        .waitFor({ state: "attached" });
      // Run deferred redraws before Chromium delivers the touch's compatibility click.
      await page.evaluate(() => {
        const pending = [];
        const original = window.setTimeout;
        window.setTimeout = (callback, delay, ...args) => {
          if (delay !== 0) return original(callback, delay, ...args);
          pending.push(() => callback(...args));
        };
        document.addEventListener(
          "touchend",
          () => {
            window.setTimeout = original;
            for (const callback of pending) callback();
          },
          { once: true },
        );
      });
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      assert.deepEqual(
        attached,
        [],
        "A delayed touch click cannot open the replacement result",
      );
      await option(ready).waitFor();
      assert(await finder.isVisible());
      changeStatus(ready, idle);
      changeStatus(pinned, approval);
      await option(pinned).waitFor();
    }

    changeStatus(pinned, idle);
    await option(pinned).waitFor({ state: "hidden" });
    changeStatus(pinned, approval);
    await option(pinned).locator(".pill mark").waitFor();
    assert(await result.evaluate((node) => node.isConnected));
    assert(await savedAction.evaluate((node) => node.isConnected));
    assert.deepEqual(searches, ["Approval"]);
    await input.fill("Needs input");
    await option(waiting).locator(".pill mark").waitFor();
    const box = await option(waiting).boundingBox();
    await input.focus();
    // Deliver a status change before the reader's next activation and before paint.
    await page.evaluate(() => {
      const schedule = window.requestAnimationFrame;
      const frames = [];
      window.requestAnimationFrame = (callback) => frames.push(callback);
      window.hasStatusFrame = () => frames.length > 0;
      window.releaseStatusFrames = () => {
        window.requestAnimationFrame = schedule;
        frames.forEach(schedule);
      };
    });
    changeStatus(waiting, approval);
    await page.waitForFunction(() => window.hasStatusFrame(), null, {
      polling: 10,
    });
    if (phone)
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    else await input.press("Enter");
    await page.evaluate(() => window.releaseStatusFrames());
    await option(waiting).waitFor({ state: "hidden" });
    assert(await finder.isVisible());
    assert.deepEqual(attached, []);
    await input.fill("Approval");
    await action.waitFor();
    const target = await action.elementHandle();
    if (!phone) {
      const bounds = await action.boundingBox();
      await page.mouse.move(
        bounds.x + bounds.width / 2,
        bounds.y + bounds.height / 2,
      );
      await page.mouse.down();
    }
    changeStatus(pinned, idle);
    await row(pinned)
      .locator('.pill[data-status="idle"]')
      .waitFor({ state: "attached" });
    if (phone) await option(pinned).waitFor({ state: "hidden" });
    assert(await target.evaluate((node) => node.isConnected));
    if (phone) await action.tap();
    else await page.mouse.up();
    await page.waitForFunction(
      (id) => new URL(location.href).searchParams.get("thread") === id,
      other.id,
    );
  } finally {
    await page.close();
  }
}

async function verifyScheduledSearch(browser, phone) {
  const checkFormatChange = !phone && browser.browserType().name() === "chromium";
  const page = await browser.newPage({
    viewport: { width: phone ? 390 : 1280, height: 800 },
    isMobile: phone,
    hasTouch: phone,
    locale: checkFormatChange ? undefined : "en-US",
    timezoneId: checkFormatChange ? undefined : "America/Los_Angeles",
  });
  const before = Date.parse("2027-01-01T07:59:58Z");
  const wake = { atMs: before + 40 * 60_000, check: true, unit: "daily" };
  const rows = ["Scheduled ledger", "Jan 1 receipts"].map((name, index) => ({
    id: `00000000-0000-4000-8000-00000000000${index + 1}`,
    name,
    cwd: "/ledger",
    status: idle,
    historyMode: "paginated",
    updatedAt: before / 1000,
  }));
  const [scheduled, saved] = rows;
  const searches = [];
  let catalogReads = 0;
  let socket;
  try {
    const cdp = checkFormatChange && await page.context().newCDPSession(page);
    if (cdp) {
      await cdp.send("Emulation.setLocaleOverride", {locale: "en-US"});
      await cdp.send("Emulation.setTimezoneOverride", {timezoneId: "America/Los_Angeles"});
    }
    await page.clock.install({ time: new Date(before) });
    await page.clock.pauseAt(new Date(before + 1000));
    await fixture([], ({ peer, method, params, id }) => {
      socket = peer;
      let result;
      if (method === "thread/list") {
        if (params.searchTerm) searches.push(params.searchTerm);
        const data =
          params.archived || params.sectionId || params.sourceKinds?.length
            ? []
            : rows;
        result = { data, nextCursor: null };
      } else if (
        method === "thread/turns/list" ||
        method === "thread/items/list"
      ) {
        catalogReads++;
        result = { data: [], nextCursor: null };
      } else if (method === "web/scheduledWakes") {
        result = { wakes: { [scheduled.id]: wake } };
      } else if (method === "thread/read" || method === "thread/resume") {
        result = { thread: scheduled, initialTurnsPage: { data: [], nextCursor: null } };
      } else if (method === "thread/search") {
        searches.push(params.searchTerm);
        result = {
          data: [{ thread: saved, snippet: "The Jan 1 receipts are ready." }],
        };
      } else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await page.clock.runFor(60);
    const query = page.locator("#query");
    const row = page.locator(`.session-row[data-thread-id="${scheduled.id}"]`);
    const switcher = page.locator("#switch-session");
    const finder = page.locator("#navigator[open]");
    const option = finder
      .locator(".navigator-option")
      .filter({ hasText: scheduled.name });
    const savedResult = finder.locator(`#navigator-session-${saved.id}`);
    const field = finder.locator("#navigator-search");
    await query.fill("Checks at");
    if (phone) await switcher.tap();
    else await switcher.click();
    await field.fill("Jan 1");
    assert.equal(await row.locator(".pill mark").textContent(), "Checks at");
    assert.equal(await option.locator(".pill mark").textContent(), "Jan 1");
    await page.clock.runFor(400);
    assert.deepEqual(searches, ["Jan 1"]);
    saved.name = "Jan 1 receipts received";
    socket.send(
      JSON.stringify({
        method: "thread/name/updated",
        params: { threadId: saved.id, threadName: saved.name },
      }),
    );
    await page.clock.runFor(60);
    await option.locator(".pill mark").waitFor();
    const readsBeforeMidnight = catalogReads;
    await page.clock.runFor(700);
    await row.locator(".wake-date").waitFor({ state: "detached" });
    assert.equal(await row.locator(".pill mark").textContent(), "Checks at");
    await option.waitFor({ state: "detached" });
    await savedResult.waitFor();
    assert.deepEqual(searches, ["Jan 1"]);
    await field.fill("Checks at");
    await page.clock.runFor(400);
    assert.equal(await option.locator(".pill mark").textContent(), "Checks at");
    assert.equal(await option.locator(".wake-date").count(), 0);
    assert.deepEqual(searches, ["Jan 1", "Checks at"]);
    await field.press("Escape");
    await query.fill("Jan 1");
    await row.waitFor({ state: "detached" });
    assert.deepEqual(searches, ["Jan 1", "Checks at"]);
    assert.equal(catalogReads, readsBeforeMidnight);
    await query.fill("");
    await page.clock.setSystemTime(wake.atMs - 2000);
    if (phone) await row.tap();
    else await row.click();
    await page.clock.runFor(100);
    const badge = await page.locator("#thread-status .pill.scheduled").elementHandle();
    socket.send(JSON.stringify({ method: "thread/name/updated",
      params: { threadId: scheduled.id, threadName: "Renamed scheduled ledger" } }));
    await page.clock.runFor(60);
    assert.equal(await page.locator("#conversation-title").textContent(), "Renamed scheduled ledger");
    assert(await badge.evaluate(node => node.isConnected));
    if (cdp) {
      await cdp.send("Emulation.setTimezoneOverride", {timezoneId: "UTC"});
      socket.send(JSON.stringify({method: "thread/name/updated",
        params: {threadId: scheduled.id, threadName: "Scheduled ledger in UTC"}}));
      await page.clock.runFor(60);
      const current = page.locator("#thread-status .pill.scheduled");
      const clock = new Date(wake.atMs).toISOString().slice(11, 19);
      assert((await current.textContent()).includes(clock));
      assert((await current.getAttribute("aria-label")).includes(clock));
      assert((await current.getAttribute("title")).includes("UTC"));
      await cdp.send("Emulation.setLocaleOverride", {locale: "ar-EG"});
      socket.send(JSON.stringify({method: "thread/name/updated",
        params: {threadId: scheduled.id, threadName: "Localized scheduled ledger"}}));
      await page.clock.runFor(60);
      const local = await page.evaluate(at => {
        const when = new Date(at);
        return [when.toLocaleTimeString(undefined, {hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}),
          when.toLocaleString(undefined, {timeZoneName:"short"})];
      }, wake.atMs);
      assert.notEqual(local[0], clock);
      assert((await current.textContent()).includes(local[0]));
      assert((await current.getAttribute("aria-label")).includes(local[0]));
      assert((await current.getAttribute("title")).endsWith(local[1]));
      await cdp.detach();
    }
    if (phone) {
      assert(await page.locator("#catalog").isHidden());
      await page.keyboard.press("Control+k");
      await field.fill("Checks at");
      await page.clock.runFor(400);
      assert.equal(await option.locator(".pill mark").textContent(), "Checks at");
      const reads = searches.length;
      await page.clock.runFor(1600);
      assert.equal(await option.count(), 0);
      assert.equal(searches.length, reads);
    }
  } finally {
    await page.close();
  }
}

async function verifyScheduledClockReuse(browser) {
  const page = await browser.newPage({ locale: "fr-FR", timezoneId: "Europe/Paris" });
  const now = Date.UTC(2027, 5, 1, 11);
  const rows = Array.from({ length: 24 }, (_, i) => ({
    id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
    name: "Report " + i, cwd: "/sample", status: idle, updatedAt: now / 1000 - i,
  }));
  rows.at(-1).status = { type: "notLoaded" };
  const wakes = Object.fromEntries(rows.map((row, i) => [row.id, { atMs: now + (i + 1) * 60_000, unit: "daily" }]));
  try {
    await page.clock.setFixedTime(new Date(now));
    await page.addInitScript(() => {
      const original = Intl.DateTimeFormat.prototype.resolvedOptions;
      window.clockLookups = 0;
      Intl.DateTimeFormat.prototype.resolvedOptions = function () {
        window.clockLookups++;
        return original.call(this);
      };
    });
    await fixture([], ({ id, method, params, peer }) => {
      let result;
      if (method === "thread/list") result = { data: params.sectionId || params.archived ? [] : rows, nextCursor: null };
      else if (method === "web/scheduledWakes") result = { wakes };
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const pills = page.locator("#session-list .pill.scheduled");
    await pills.nth(rows.length - 1).waitFor();
    await page.evaluate(() => { window.clockLookups = 0; });
    await page.locator("#query").fill("Wakes at");
    await pills.nth(rows.length - 1).locator("mark").waitFor();
    assert(await page.evaluate(() => window.clockLookups) < rows.length);
    const [clock, detail] = await page.evaluate(at => {
      const date = new Date(at);
      return [date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }),
        date.toLocaleString(undefined, { timeZoneName: "short" })];
    }, wakes[rows[0].id].atMs);
    const badge = page.locator(`.session-row[data-thread-id="${rows[0].id}"] .pill`);
    assert.equal(await badge.textContent(), "Idle · Wakes at " + clock);
    assert.equal(await badge.getAttribute("aria-label"), await badge.textContent());
    assert.equal(await badge.getAttribute("title"), "Idle · daily · " + detail);
    const saved = page.locator(`.session-row[data-thread-id="${rows.at(-1).id}"] .pill`);
    assert.match(await saved.textContent(), /^Saved · Wakes at /);
    assert.equal(await saved.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
    await page.locator("#query").fill("Idle");
    await badge.locator("mark").filter({ hasText: /^Idle$/ }).waitFor();
    await saved.waitFor({ state: "hidden" });
  } finally { await page.close(); }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await verifyScheduledClockReuse(browser);
    for (const phone of [false, true]) {
      await verify(browser, phone);
      await verifyScheduledSearch(browser, phone);
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
