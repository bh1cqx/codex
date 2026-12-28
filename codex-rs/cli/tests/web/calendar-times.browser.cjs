const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const epoch = Date.UTC(2027, 0, 1, 7, 59);
const day = 24 * 60;
const normalize = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const shortDate = { month: "short", day: "numeric" };
const samples = [
  ["archive", -370 * day],
  ["notes", -2 * day],
  ["invoices", -day],
  ["ledger", -20],
  ["daily", 21 * 60],
];
const turns = samples.map(([id, minutes]) => {
  const items = [];
  if (id !== "notes")
    items.push({
      type: "userMessage",
      id: "u-" + id,
      content: [{ type: "text", text: "Review " + id }],
    });
  items.push({
    type: "agentMessage",
    id: "a-" + id,
    text: "Measured " + id,
    ...(id === "archive" && { phase: "commentary" }),
  });
  return {
    id,
    items,
    startedAt: (epoch + minutes * 60_000) / 1000,
    status: "completed",
  };
});
const receiptTime = epoch + 3 * 60_000;
turns[3].items.at(-1).startedAtMs = receiptTime;
const threads = turns.map(({ id, startedAt }, i) => ({
  id: `00000000-0000-4000-8000-${String(i + 800).padStart(12, "0")}`,
  name: "Review " + id,
  cwd: "/studio",
  updatedAt: startedAt,
  status: { type: "idle" },
  historyMode: "paginated",
  canAcceptDirectInput: true,
}));

function verifyClock(actual, at, now, zone) {
  const format = (date, options) =>
    new Intl.DateTimeFormat("en-US", { timeZone: zone, ...options }).format(
      date,
    );
  const today =
    format(at, { ...shortDate, year: "numeric" }) ===
    format(now, { ...shortDate, year: "numeric" });
  const year = format(at, { year: "numeric" });
  const time = normalize(format(at, { hour: "numeric", minute: "2-digit" }));
  const text = normalize(actual);
  assert(
    text.includes(time) && text.indexOf(time) === text.lastIndexOf(time),
    `Expected the clock ${time} once in ${actual}`,
  );
  assert.equal(
    text.includes(normalize(format(at, shortDate))),
    !today,
    `Date in ${actual}`,
  );
  assert.equal(
    text.includes(year),
    year !== format(now, { year: "numeric" }),
    `Year in ${actual}`,
  );
}

async function check(browser, phone) {
  const zone = phone ? "Asia/Tokyo" : "America/Los_Angeles";
  const before = phone ? Date.UTC(2027, 0, 1, 14, 59) : epoch;
  const p = await browser.newPage({
    viewport: { width: phone ? 320 : 1512, height: 880 },
    isMobile: phone,
    hasTouch: phone,
    locale: "en-US",
    timezoneId: zone,
  });
  try {
    await p.clock.install({ time: new Date(before) });
    await fixture([threads[3].id], ({ peer, id, method, params }) => {
      let result;
      if (method === "web/preferences/get")
        result = {
          palette: "github",
          colorScheme: "light",
          desktopFontSizes: { other: 24 },
          mobileFontSizes: { other: 24 },
        };
      else if (method === "thread/list")
        result = {
          data:
            params.sectionId || params.archived || params.sourceKinds?.length
              ? []
              : threads,
          nextCursor: null,
        };
      else if (method === "thread/read" || method === "thread/resume")
        result = {
          thread: threads[3],
          initialTurnsPage: { data: turns.toReversed(), nextCursor: null },
        };
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(p);
    await p.goto(`${origin}/?thread=${threads[3].id}#token=fixture`);
    const stamp = (id) =>
      p.locator(`#messages [data-item-id="${id}"] time[datetime]`);
    await stamp("a-ledger").waitFor();
    if (phone) {
      const byline = stamp("a-archive").locator("..");
      const { lines, width, height } = await byline.evaluate((header) => {
        const range = document.createRange();
        range.selectNodeContents(header.querySelector("time"));
        const button = header
          .querySelector(".message-copy")
          .getBoundingClientRect();
        return {
          lines: new Set([...range.getClientRects()].map((line) => line.top))
            .size,
          width: button.width,
          height: button.height,
        };
      });
      assert(lines > 0 && lines <= 2, "Dated commentary fits in two lines");
      assert(width >= 44 && height >= 44, "Copy keeps its full touch target");
    }
    const sidebar = p.locator("#context-outline");
    if (!phone) await sidebar.locator("summary").click();
    const open = p.locator("#open-turn-outline");
    await (phone ? open.tap() : open.click());
    const finder = p.locator("#navigator[open]"),
      field = finder.locator("#navigator-search");
    const options = finder.locator(".navigator-option");
    await options.filter({ hasText: "Review ledger" }).waitFor();
    async function verifyRowTime(thread, at, now) {
      const rowTime = p.locator(
        `.session-row[data-thread-id="${thread.id}"] .row-time`,
      );
      const date = (value, options) =>
        new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          ...options,
        }).format(value);
      if (
        date(at, { ...shortDate, year: "numeric" }) !==
        date(now, { ...shortDate, year: "numeric" })
      ) {
        const year =
          date(at, { year: "numeric" }) === date(now, { year: "numeric" })
            ? {}
            : { year: "numeric" };
        assert.equal(
          normalize(await rowTime.textContent()),
          normalize(date(at, { ...shortDate, ...year })),
        );
      } else assert.match(await rowTime.textContent(), /ago|Just now/);
    }
    for (const now of [before, before + 125_000]) {
      if (now !== before) {
        await p.clock.fastForward(now - before);
        await p.evaluate(
          () =>
            new Promise((done) =>
              requestAnimationFrame(() => requestAnimationFrame(done)),
            ),
        );
      }
      for (const [i, turn] of turns.entries()) {
        const at = turn.startedAt * 1000,
          name =
            turn.id === "notes" ? /^Turn/ : new RegExp("Review " + turn.id);
        for (const list of phone
          ? [options]
          : [options, sidebar.locator("button")])
          verifyClock(
            await list.filter({ hasText: name }).textContent(),
            at,
            now,
            zone,
          );
        const first = turn.items[0];
        verifyClock(await stamp(first.id).textContent(), at, now, zone);
        if (!phone) await verifyRowTime(threads[i], at, now);
      }
      verifyClock(
        await stamp("a-ledger").textContent(),
        receiptTime,
        now,
        zone,
      );
      assert.equal(
        await stamp("a-ledger").getAttribute("datetime"),
        new Date(receiptTime).toISOString(),
      );
      assert(await field.evaluate((n) => n === document.activeElement));
    }
    const clipped = await p.evaluate(() => {
      const labels = document.querySelectorAll(
        "#navigator-list .outline-option small, #navigator-list .outline-clock, #context-outline-list .outline-clock",
      );
      if (!labels.length) return ["No visible calendar labels"];
      return [...labels]
        .filter((label) => {
          if (!label.checkVisibility()) return false;
          const range = document.createRange();
          range.selectNodeContents(label);
          const bounds = label.getBoundingClientRect();
          return [...range.getClientRects()].some(
            (box) =>
              box.left < bounds.left - 1 ||
              box.right > bounds.right + 1 ||
              box.bottom > bounds.bottom + 1,
          );
        })
        .map((label) => label.textContent);
    });
    assert.deepEqual(
      clipped,
      [],
      "Outline dates and times remain readable at 24px",
    );
    const invoices = options.filter({ hasText: "Review invoices" });
    const timestamp = await invoices.locator(".option-name small").innerText();
    await field.fill(timestamp);
    assert.equal(
      await options.count(),
      1,
      "Filter by the displayed date and time",
    );
    assert.equal(await invoices.locator("small mark").innerText(), timestamp);
    if (phone) await invoices.tap();
    else await field.press("Enter");
    await finder.waitFor({ state: "hidden" });
    await p
      .locator('[data-turn-start="invoices"][data-catchup-target]')
      .waitFor({ state: "attached" });
    if (phone) {
      await p.locator("#back").tap();
      for (const [i, turn] of turns.entries())
        await verifyRowTime(threads[i], turn.startedAt * 1000, before + 125_000);
    }
  } finally {
    await p.close();
  }
}

async function checkClockChanges(browser) {
  const chromium = browser.browserType().name() === "chromium";
  const page = await browser.newPage({ locale: "en-US", timezoneId: chromium ? undefined : "UTC" });
  const hour = 3_600_000;
  const at = Date.UTC(2027, 0, 1, 2, 0);
  const row = { ...threads[0], updatedAt: at / 1000 };
  try {
    const cdp = chromium && await page.context().newCDPSession(page);
    if (cdp) await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
    await page.clock.install({ time: new Date(at + 3 * hour + 120_000) });
    await fixture([], ({ peer, id, method, params }) => {
      if (method !== "thread/list") return false;
      const data = params.sectionId || params.archived || params.sourceKinds?.length ? [] : [row];
      peer.send(JSON.stringify({ id, result: { data, nextCursor: null } }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const label = page.locator(".session-row .row-time");
    await label.filter({ hasText: /^3h ago$/ }).waitFor();
    const initialTitle = await label.getAttribute("title");
    assert.equal(await label.getAttribute("aria-label"), initialTitle);
    for (const hours of [1, 5]) {
      await page.clock.setSystemTime(new Date(at + hours * hour + 120_000));
      await page.clock.runFor(4100);
      await label.filter({ hasText: hours + "h ago" }).waitFor();
    }
    if (cdp) {
      await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
      await page.clock.runFor(4100);
      await label.filter({ hasText: /^Dec 31, 2026$/ }).waitFor();
      const changedTitle = await label.getAttribute("title");
      assert.notEqual(changedTitle, initialTitle);
      assert.equal(await label.getAttribute("aria-label"), changedTitle);
    }
  } finally {
    await page.close();
  }
}

async function checkStaggeredTimes(browser) {
  const page = await browser.newPage({ locale: "en-US", timezoneId: "UTC" });
  const now = Date.UTC(2027, 0, 1, 12);
  const rows = threads.slice(0, 2).map((thread, i) => ({
    ...thread, updatedAt: now / 1000 - (i ? 119 : 61),
  }));
  let socket;
  try {
    await page.clock.install({ time: new Date(now) });
    await page.clock.pauseAt(new Date(now + 200));
    await fixture([], ({ peer, id, method, params }) => {
      socket = peer;
      if (method !== "thread/list") return false;
      const data = params.sectionId || params.archived || params.sourceKinds?.length ? [] : rows;
      peer.send(JSON.stringify({ id, result: { data, nextCursor: null } }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.clock.runFor(100);
    const labels = page.locator(".session-row .row-time");
    assert.deepEqual(await labels.allTextContents(), ["1m ago", "1m ago"]);
    await page.evaluate(() => {
      const list = document.getElementById("session-list");
      const query = list.querySelectorAll.bind(list);
      window.catalogTimeScans = 0;
      list.querySelectorAll = (selector) => {
        if (selector === ".row-time[datetime]") window.catalogTimeScans++;
        return query(selector);
      };
    });
    rows[0].name = "Updated session";
    socket.send(JSON.stringify({ method: "thread/name/updated",
      params: { threadId: rows[0].id, threadName: rows[0].name } }));
    await page.clock.runFor(100);
    await page.getByText("Updated session", { exact: true }).first().waitFor();
    await page.clock.runFor(1000);
    assert.deepEqual(await labels.allTextContents(), ["1m ago", "2m ago"]);
    assert.equal(await page.evaluate(() => window.catalogTimeScans), 0);
  } finally {
    await page.close();
  }
}

async function checkFinder(browser, phone) {
  const zone = phone ? "Asia/Tokyo" : "America/Los_Angeles";
  const before = phone ? Date.UTC(2026, 11, 31, 14, 59) : epoch;
  const rows = [-15, -90, -2 * day, -370 * day].map((minutes, i) => ({
    ...threads[i],
    updatedAt: before / 1000 + minutes * 60,
    createdAt: before / 1000 + (minutes - day) * 60,
  }));
  const p = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 840 },
    isMobile: phone, hasTouch: phone, locale: "en-US", timezoneId: zone,
  });
  const use = (node) => phone ? node.tap() : node.click();
  try {
    await p.clock.install({ time: new Date(before) });
    await fixture([], ({ peer, id, method, params }) => {
      let data;
      if (method === "thread/list") data = params.sectionId || params.archived || params.sourceKinds?.length ? [] : rows;
      else if (method === "thread/search") data = rows.map((thread) => ({ thread, snippet: null }));
      else return false;
      peer.send(JSON.stringify({ id, result: { data, nextCursor: null } }));
      return true;
    })(p);
    await p.goto(`${origin}/#token=test`);
    await p.locator("#session-list .session-row").first().waitFor();
    await use(p.locator("#switch-session"));
    const finder = p.locator("#navigator");
    const field = finder.locator("#navigator-search");
    await field.fill("Review");
    const options = finder.locator(".navigator-option");
    await options.nth(3).locator("time").waitFor();
    await field.press("ArrowDown");
    const selected = () => options.and(p.locator('[aria-selected="true"]')).locator("strong").innerText();
    const original = await selected();
    const fmt = (at, options) => new Intl.DateTimeFormat("en-US", { timeZone: zone, ...options }).format(at);
    async function verify(now, key) {
      for (const row of rows) {
        const at = row[key] * 1000;
        const sameDay = fmt(at, { dateStyle: "short" }) === fmt(now, { dateStyle: "short" });
        const sameYear = fmt(at, { year: "numeric" }) === fmt(now, { year: "numeric" });
        const label = fmt(at, sameDay ? { hour: "numeric", minute: "2-digit" } :
          { ...shortDate, ...(!sameYear && { year: "numeric" }) });
        const time = options.filter({ hasText: row.name }).locator("time");
        assert.equal(await time.getAttribute("datetime"), new Date(at).toISOString());
        assert.equal(normalize(await time.textContent()), normalize(label), row.name);
        const full = await time.getAttribute("title");
        assert.match(full, key === "createdAt" ? /^Created:/ : /^Last active:/);
        assert.equal(await time.getAttribute("aria-label"), full);
      }
    }
    await verify(before, "updatedAt");
    await p.clock.fastForward(125_000);
    await p.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await verify(before + 125_000, "updatedAt");
    assert.equal(await selected(), original);
    assert.equal(await field.inputValue(), "Review");
    await use(finder.locator("#navigator-sort"));
    await verify(before + 125_000, "createdAt");
  } finally {
    await p.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await checkClockChanges(browser);
    await checkStaggeredTimes(browser);
    for (const phone of [false, true]) {
      await check(browser, phone);
      await checkFinder(browser, phone);
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
